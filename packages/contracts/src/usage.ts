import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** Bump for incompatible UsageSummary changes; skipped unknown array variants need no bump. */
export const USAGE_CONTRACT_VERSION = 6 as const;

export const USAGE_MERGE_COMPATIBLE_SINCE = 4 as const;

export const UsageProviderKind = Schema.Literals([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
]);
export type UsageProviderKind = typeof UsageProviderKind.Type;

const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const UsageDay = TrimmedNonEmptyString.check(Schema.isPattern(USAGE_DAY_PATTERN)).pipe(
  Schema.brand("UsageDay"),
);
export type UsageDay = typeof UsageDay.Type;

export const UsageResolution = Schema.Literals(["day", "hour"]);
export type UsageResolution = typeof UsageResolution.Type;

export const UsageCostSource = Schema.Literals(["providerReported", "modelPriced", "unpriced"]);
export type UsageCostSource = typeof UsageCostSource.Type;

/** Sum uncached input, cache reads, and cache writes for input totals; reasoning is already included in output. */
export const UsageTokenTotals = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type UsageTokenTotals = typeof UsageTokenTotals.Type;

export const UsageCategoryCost = Schema.Struct({
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  output: Schema.Number,
});
export type UsageCategoryCost = typeof UsageCategoryCost.Type;

export const UsageBucket = Schema.Struct({
  day: UsageDay,
  hourStart: Schema.optional(TrimmedNonEmptyString),
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  sourcePath: Schema.optional(NonBlankString),
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  /** Cached input with a known rate, even when the provider supplies the total. Absent on older servers. */
  pricedCachedInputTokens: Schema.optional(NonNegativeInt),
  categoryCostUsd: Schema.optional(UsageCategoryCost),
  fastCostUsd: Schema.optional(Schema.Number),
  ultrafastCostUsd: Schema.optional(Schema.Number),
  speedPremiumUsd: Schema.optional(Schema.Number),
  costSource: UsageCostSource,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Absent from older servers; merges then estimate it from the unpriced record share. */
  unpricedTokens: Schema.optional(NonNegativeInt),
  sessions: NonNegativeInt,
});
export type UsageBucket = typeof UsageBucket.Type;

/** The working directory a session ran in, used as its project identity; empty when unknown. */
export const UsageProjectPath = Schema.String;
export type UsageProjectPath = typeof UsageProjectPath.Type;

/**
 * Usage rolled up per project across the whole window.
 *
 * Kept as its own axis rather than another key on {@link UsageBucket}: adding
 * project and session to that key multiplies its cardinality by both, and the
 * day/model grid is read far more often than either breakdown.
 */
export const UsageProjectBucket = Schema.Struct({
  projectPath: UsageProjectPath,
  provider: UsageProviderKind,
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  costSource: UsageCostSource,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Distinct transcript sessions that ran in this project. */
  sessions: NonNegativeInt,
  firstDay: UsageDay,
  lastDay: UsageDay,
});
export type UsageProjectBucket = typeof UsageProjectBucket.Type;

/** Usage rolled up per transcript session across the whole window. */
export const UsageSessionBucket = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  projectPath: UsageProjectPath,
  provider: UsageProviderKind,
  /**
   * Every model the session used, sorted. A long session commonly spans more
   * than one, so a single "the" model would misattribute the rest.
   */
  models: Schema.Array(TrimmedNonEmptyString),
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  costSource: UsageCostSource,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  firstDay: UsageDay,
  lastDay: UsageDay,
  /**
   * The T3 thread this session belongs to, when this server drove it.
   *
   * Null for sessions started outside T3 Code — a plain terminal run leaves an
   * identical transcript with nothing to link to. Only meaningful alongside the
   * environment that reported it, since thread ids are per-environment.
   */
  threadId: Schema.NullOr(TrimmedNonEmptyString),
  /** Thread title for {@link threadId}, when one is known. */
  threadTitle: Schema.NullOr(TrimmedNonEmptyString),
});
export type UsageSessionBucket = typeof UsageSessionBucket.Type;

export const UsageSourceFingerprint = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  provider: UsageProviderKind,
  resolvedHomePath: NonBlankString,
  /** Transcript directory device:inode distinguishes machines sharing a hostname and home path. */
  volumeId: Schema.String,
  /**
   * Opaque identity of a directory that the Windows server of a desktop install
   * reads natively and its managed WSL server reads through a drvfs mount. Path
   * and `volumeId` differ between the two sides, so clients treat sources with
   * an equal value as one directory in addition to the fields above.
   */
  physicalSourceId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type UsageSourceFingerprint = typeof UsageSourceFingerprint.Type;

export const UsageSourceStatus = Schema.Literals(["ok", "missing", "partial", "failed"]);
export type UsageSourceStatus = typeof UsageSourceStatus.Type;

export const UsageSource = Schema.Struct({
  fingerprint: UsageSourceFingerprint,
  status: UsageSourceStatus,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  malformedRecords: NonNegativeInt,
  /** Total this count; bucket counts double-count sessions spanning days or models. */
  distinctSessions: NonNegativeInt,
  message: Schema.NullOr(TrimmedNonEmptyString),
  /** Cached response during refresh; repeat with awaitRefresh for fresh data. */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
});
export type UsageSource = typeof UsageSource.Type;

export const UsagePricingStatus = Schema.Literals(["fresh", "cached", "unavailable"]);
export type UsagePricingStatus = typeof UsagePricingStatus.Type;

export const UsagePricing = Schema.Struct({
  status: UsagePricingStatus,
  source: TrimmedNonEmptyString,
  fetchedAt: Schema.NullOr(Schema.String),
  knownModels: NonNegativeInt,
});
export type UsagePricing = typeof UsagePricing.Type;

/**
 * Matches a provider's original model ID, before usage model aliases apply. Omit provider to
 * match any; a string provider lets older clients carry selectors for providers they lack.
 */
export const UsageModelSelector = Schema.Struct({
  provider: Schema.optional(TrimmedNonEmptyString),
  model: TrimmedNonEmptyString,
});
export type UsageModelSelector = typeof UsageModelSelector.Type;

/** Keeps records matching `include` (all when omitted) and not matching `exclude`. */
export const UsageModelFilter = Schema.Struct({
  include: Schema.optional(Schema.Array(UsageModelSelector)),
  exclude: Schema.optional(Schema.Array(UsageModelSelector)),
});
export type UsageModelFilter = typeof UsageModelFilter.Type;

export const UsageSummaryInput = Schema.Struct({
  sinceDay: UsageDay,
  untilDay: UsageDay,
  /** IANA bucketing zone; offsets fail across DST boundaries. */
  timeZone: TrimmedNonEmptyString,
  resolution: Schema.optional(UsageResolution),
  sinceTime: Schema.optional(TrimmedNonEmptyString),
  untilTime: Schema.optional(TrimmedNonEmptyString),
  awaitRefresh: Schema.optional(Schema.Boolean),
  /** Accept an immediate answer from the last scan; its sources are marked refreshing. */
  provisional: Schema.optional(Schema.Boolean),
  /** Reuse a completed scan covering this window when it finished within this many milliseconds. */
  maxStaleMs: Schema.optional(NonNegativeInt),
  modelFilter: Schema.optional(UsageModelFilter),
  /** Revision from a previous summary; when matched, the server omits `buckets` and sets `notModified`. */
  ifRevision: Schema.optional(TrimmedNonEmptyString),
});
export type UsageSummaryInput = typeof UsageSummaryInput.Type;

/** An enabled provider whose usage files T3 has not been allowed to read yet. Nothing was read. */
export const UsageAccessRequest = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  provider: UsageProviderKind,
  /** Folders a grant would let T3 read; empty when finding them would itself read the provider. */
  paths: Schema.Array(TrimmedNonEmptyString),
});
export type UsageAccessRequest = typeof UsageAccessRequest.Type;

export const UsageSummary = Schema.Struct({
  contractVersion: Schema.Number,
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: ForwardCompatibleArray(UsageBucket),
  /**
   * Per-project and per-session rollups over the same window as `buckets`.
   * Optional so summaries from servers without the fork's rollups (contract
   * v6, still merge-compatible) decode instead of failing the environment.
   */
  projects: Schema.optional(ForwardCompatibleArray(UsageProjectBucket)),
  sessions: Schema.optional(ForwardCompatibleArray(UsageSessionBucket)),
  sources: ForwardCompatibleArray(UsageSource),
  pricing: UsagePricing,
  scanDurationMs: NonNegativeInt,
  /** The filter the server applied; absent means unfiltered, including servers that predate filters. */
  modelFilter: Schema.optional(UsageModelFilter),
  /** Absent from servers that read every provider without asking. */
  accessRequests: Schema.optional(ForwardCompatibleArray(UsageAccessRequest)),
  /** Content digest of this summary's bucket payload for conditional `ifRevision` re-reads. */
  revision: Schema.optional(TrimmedNonEmptyString),
  /** True when `ifRevision` matched `revision`; `buckets` is empty and the caller reuses cached buckets. */
  notModified: Schema.optional(Schema.Literal(true)),
});
export type UsageSummary = typeof UsageSummary.Type;

/**
 * Cost of the transcript session a thread is currently running.
 *
 * Priced by the same code as the usage page, from the same transcript, so the
 * figure in a thread and the figure in the usage table cannot disagree.
 */
export const ThreadUsageCostInput = Schema.Struct({ threadId: ThreadId });
export type ThreadUsageCostInput = typeof ThreadUsageCostInput.Type;

export const ThreadUsageCost = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  costSource: UsageCostSource,
  records: NonNegativeInt,
});
export type ThreadUsageCost = typeof ThreadUsageCost.Type;

export const TurnUsageInput = Schema.Struct({ threadId: ThreadId, runId: RunId });
export type TurnUsageInput = typeof TurnUsageInput.Type;

/** One model's share of a turn, for the main agent or its subagents. */
export const TurnUsageModel = Schema.Struct({
  model: TrimmedNonEmptyString,
  subagent: Schema.Boolean,
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  categoryCostUsd: Schema.optional(UsageCategoryCost),
  /** Model requests, one per assistant message in the transcript. */
  records: NonNegativeInt,
});
export type TurnUsageModel = typeof TurnUsageModel.Type;

/** What one turn cost, priced from the transcript records written while it ran. */
export const TurnUsage = Schema.Struct({
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  costSource: UsageCostSource,
  records: NonNegativeInt,
  /** Costliest first. */
  models: Schema.Array(TurnUsageModel),
  /** What the whole thread had cost by the end of this turn, this turn included. */
  threadCostUsd: Schema.optional(Schema.Number),
  /** Context window use after the turn's last model request, as the provider reported it. */
  context: Schema.optional(
    Schema.Struct({ usedTokens: NonNegativeInt, maxTokens: Schema.NullOr(NonNegativeInt) }),
  ),
});
export type TurnUsage = typeof TurnUsage.Type;

/** One subscription week: what it cost here, and how much of the account's allowance was used anywhere. */
export const UsageWeek = Schema.Struct({
  startsAt: IsoDateTime,
  endsAt: IsoDateTime,
  costUsd: Schema.Number,
  totalTokens: NonNegativeInt,
  /** Costliest first. */
  models: Schema.Array(Schema.Struct({ model: TrimmedNonEmptyString, costUsd: Schema.Number })),
  /** Null when the limit was never read that week; above 100 when a reset refilled it midway. */
  usedPercent: Schema.NullOr(Schema.Number),
  /** What 1% cost that week; null when it can't split the week. Older servers omit it. */
  usdPerPercent: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type UsageWeek = typeof UsageWeek.Type;

export const UsageWeeksAccount = Schema.Struct({
  instanceId: ProviderInstanceId,
  provider: UsageProviderKind,
  /** Latest estimated API cost of 1% of the weekly limit; null until enough readings exist. */
  usdPerPercent: Schema.NullOr(Schema.Number),
  /** Newest first; the first one is in progress. */
  weeks: Schema.Array(UsageWeek),
});
export type UsageWeeksAccount = typeof UsageWeeksAccount.Type;

export const UsageWeeksReport = Schema.Struct({
  accounts: ForwardCompatibleArray(UsageWeeksAccount),
});
export type UsageWeeksReport = typeof UsageWeeksReport.Type;

export const UsageWeekSlotsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** A {@link UsageWeek}'s start. */
  startsAt: IsoDateTime,
});
export type UsageWeekSlotsInput = typeof UsageWeekSlotsInput.Type;

/** Half an hour of a subscription week. Percentages are estimated points of the weekly limit. */
export const UsageWeekSlot = Schema.Struct({
  startsAt: IsoDateTime,
  costUsd: Schema.Number,
  totalTokens: NonNegativeInt,
  models: Schema.Array(Schema.Struct({ model: TrimmedNonEmptyString, costUsd: Schema.Number })),
  /** Null until 1% of the limit can be priced. */
  herePercent: Schema.NullOr(Schema.Number),
  /** Also null when the limit was never read that week. */
  elsewherePercent: Schema.NullOr(Schema.Number),
  /** The limit went unread for hours around this slot, so use elsewhere is spread across them. */
  elsewhereSpread: Schema.Boolean,
});
export type UsageWeekSlot = typeof UsageWeekSlot.Type;

/** Slots without any use are left out. */
export const UsageWeekSlots = Schema.Struct({ slots: Schema.Array(UsageWeekSlot) });
export type UsageWeekSlots = typeof UsageWeekSlots.Type;

export class UsageReadError extends Schema.TaggedError<UsageReadError>()("UsageReadError", {
  reason: Schema.Literals(["scanFailed", "invalidWindow"]),
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Usage read failed (${this.reason}): ${this.detail}`;
  }
}
