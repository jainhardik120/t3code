import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UsageProviderKind,
  type UsageReadError,
  type UsageWeekSlots,
  type UsageWeekSlotsInput,
  type UsageWeeksReport,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageService from "./UsageService.ts";
import {
  isSameWeeklyWindow,
  priceStretches,
  SLOT_MS,
  splitUsageWeek,
  summarizeUsageWeeks,
  usageSlots,
  usdPerPercentAt,
  WEEK_MS,
  weekUsdPerPercent,
  weekWindows,
} from "./usageWeekMath.ts";

// Inside the default 92-day usage retention.
const MAX_WEEKS = 12;

/** Limits how often an unchanged percentage rewrites the history file. */
const REPEAT_INTERVAL_MS = 10 * 60 * 1000;

/** Drivers whose weekly limit covers all their usage; others split theirs into model pools. */
const PROVIDER_BY_DRIVER: Readonly<Record<string, UsageProviderKind>> = {
  claudeAgent: "claude",
  codex: "codex",
};

const HistoryFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    accounts: Schema.Array(
      Schema.Struct({
        instanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
        readings: Schema.Array(
          Schema.Struct({
            observedAtMs: Schema.Number,
            resetsAtMs: Schema.Number,
            usedPercent: Schema.Number,
          }),
        ),
      }),
    ),
  }),
);
type History = typeof HistoryFile.Type;
const decodeHistory = Schema.decodeUnknownEffect(HistoryFile);
const encodeHistory = Schema.encodeEffect(HistoryFile);

function withReadings(history: History, providers: readonly ServerProvider[]): History {
  let accounts = history.accounts;
  for (const { instanceId, driver, usageLimits } of providers) {
    if (PROVIDER_BY_DRIVER[driver] === undefined) continue;
    const window = usageLimits?.windows.find(
      ({ kind, id }) => kind === "weekly" && (driver !== "claudeAgent" || id === "seven_day"),
    );
    if (usageLimits === undefined || window?.resetsAt === undefined) continue;
    const reading = {
      observedAtMs: Date.parse(usageLimits.checkedAt),
      resetsAtMs: Date.parse(window.resetsAt),
      usedPercent: window.usedPercent,
    };
    // Codex moves the reset of an unused window forward, so 0% starts no week.
    if (reading.usedPercent <= 0 || !(reading.resetsAtMs > reading.observedAtMs)) continue;
    const account = accounts.find((entry) => entry.instanceId === instanceId);
    const readings = account?.readings ?? [];
    const last = readings.at(-1);
    if (last !== undefined && reading.observedAtMs <= last.observedAtMs) continue;
    const repeats = (other: typeof last) =>
      other !== undefined &&
      other.usedPercent === reading.usedPercent &&
      isSameWeeklyWindow(reading, other);
    // An unchanged percentage keeps its first and latest reading, which time the next rise.
    const repeatsBoth = repeats(last) && repeats(readings.at(-2));
    if (repeats(last) && reading.observedAtMs - last!.observedAtMs < REPEAT_INTERVAL_MS) continue;
    accounts = [
      ...accounts.filter((entry) => entry !== account),
      {
        instanceId,
        driver,
        readings: [...(repeatsBoth ? readings.slice(0, -1) : readings), reading],
      },
    ];
  }
  return accounts === history.accounts ? history : { ...history, accounts };
}

export class UsageWeeks extends Context.Service<
  UsageWeeks,
  {
    /** API cost per subscription week, beside how much of the weekly limit the account used. */
    readonly read: Effect.Effect<UsageWeeksReport, UsageReadError>;
    /** One of those weeks by half hour. */
    readonly readSlots: (
      input: UsageWeekSlotsInput,
    ) => Effect.Effect<UsageWeekSlots, UsageReadError>;
  }
>()("t3/usage/UsageWeeks") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const usage = yield* UsageService.UsageService;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const historyPath = path.join(config.stateDir, "usage-weekly-limits-v1.json");

  const readHistory = Effect.gen(function* () {
    if (!(yield* fileSystem.exists(historyPath))) return null;
    return yield* decodeHistory(yield* fileSystem.readFileString(historyPath));
  }).pipe(
    Effect.catchCause((cause) =>
      // Providers report no past weeks, so keep an unreadable file instead of overwriting it.
      Effect.logWarning("could not read the weekly limit history", { cause }).pipe(
        Effect.andThen(fileSystem.rename(historyPath, `${historyPath}.unreadable`)),
        Effect.ignore({ log: true }),
        Effect.as(null),
      ),
    ),
  );
  let history: History = (yield* readHistory) ?? { version: 1, accounts: [] };

  const record = Effect.fn("UsageWeeks.record")(
    function* (providers: readonly ServerProvider[]) {
      const next = withReadings(history, providers);
      if (next === history) return;
      history = next;
      yield* encodeHistory(next).pipe(
        Effect.flatMap((contents) =>
          writeFileStringAtomically({ filePath: historyPath, contents }),
        ),
        Effect.provideContext(context),
      );
    },
    Effect.ignoreCause({ log: true }),
  );

  yield* Stream.concat(Stream.fromEffect(registry.getProviders), registry.streamChanges).pipe(
    Stream.runForEach(record),
    Effect.forkScoped,
  );

  // Other machines use the account while nothing runs or watches here.
  yield* registry.getProviders.pipe(
    Effect.flatMap(
      Effect.forEach((provider) =>
        provider.enabled && PROVIDER_BY_DRIVER[provider.driver] !== undefined
          ? registry.refreshUsageLimits(provider.instanceId)
          : Effect.void,
      ),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.schedule(Schedule.spaced("30 minutes")),
    Effect.forkScoped,
  );

  const readAccount = Effect.fn("UsageWeeks.readAccount")(function* (
    account: History["accounts"][number],
    nowMs: number,
  ) {
    const provider = PROVIDER_BY_DRIVER[account.driver];
    const windows = weekWindows(account.readings, nowMs - MAX_WEEKS * WEEK_MS, nowMs);
    const sinceTimeMs = windows[0]?.startMs;
    if (provider === undefined || sinceTimeMs === undefined) return null;
    const buckets = yield* usage.readSpan({ sinceTimeMs, untilTimeMs: nowMs, bucketMs: SLOT_MS });
    const slots = usageSlots(buckets.filter((bucket) => bucket.provider === provider));
    return {
      provider,
      windows,
      slots,
      stretches: priceStretches(account.readings, slots),
    };
  });

  const read = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const accounts = yield* Effect.forEach(history.accounts, (account) =>
      Effect.map(readAccount(account, nowMs), (usage) =>
        usage === null
          ? []
          : [
              {
                instanceId: account.instanceId,
                provider: usage.provider,
                usdPerPercent: usdPerPercentAt(usage.stretches, nowMs),
                weeks: summarizeUsageWeeks(usage.windows, usage.slots, usage.stretches, nowMs),
              },
            ],
      ),
    );
    return { accounts: accounts.flat() };
  }).pipe(Effect.withSpan("UsageWeeks.read"));

  const readSlots = Effect.fn("UsageWeeks.readSlots")(function* (input: UsageWeekSlotsInput) {
    const nowMs = yield* Clock.currentTimeMillis;
    const account = history.accounts.find(({ instanceId }) => instanceId === input.instanceId);
    const usage = account === undefined ? null : yield* readAccount(account, nowMs);
    const startMs = Date.parse(input.startsAt);
    const window = usage?.windows.find((candidate) => candidate.startMs === startMs);
    return {
      slots:
        usage === null || window === undefined
          ? []
          : splitUsageWeek(
              window,
              usage.slots,
              weekUsdPerPercent(window, usage.slots, usage.stretches, nowMs),
              nowMs,
            ),
    };
  });

  return UsageWeeks.of({ read, readSlots });
});

export const layer = Layer.effect(UsageWeeks, make);
