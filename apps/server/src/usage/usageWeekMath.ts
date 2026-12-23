import type { UsageBucket, UsageWeek, UsageWeekSlot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const HOUR_MS = 60 * 60 * 1000;
export const WEEK_MS = 7 * 24 * HOUR_MS;
/** Half an hour, so a client in any common time zone can group slots into its own hours and days. */
export const SLOT_MS = HOUR_MS / 2;
/** The server reads the limit every half hour, so a longer gap means it was off or offline. */
const UNREAD_GAP_MS = 3 * HOUR_MS;
/** Reads of one window report resets seconds apart. */
const SAME_WINDOW_MS = HOUR_MS;
/** Readings wobble by a point; a larger drop is a redeemed reset credit. */
const REFILL_DROP_PERCENT = 5;
/** Long enough that whole-number readings time it well, short enough to follow a price change. */
const STRETCH_PERCENT = 8;
/** Readings are whole numbers, and can trail the usage. */
const READING_ERROR_PERCENT = 1;

export interface WeeklyLimitReading {
  readonly observedAtMs: number;
  readonly resetsAtMs: number;
  readonly usedPercent: number;
}

interface WeekWindow {
  readonly startMs: number;
  readonly endMs: number;
  readonly usedPercent: number | null;
  readonly readings: readonly WeeklyLimitReading[];
}

export const isSameWeeklyWindow = (a: WeeklyLimitReading, b: WeeklyLimitReading) =>
  Math.abs(a.resetsAtMs - b.resetsAtMs) < SAME_WINDOW_MS;

function groupByWindow(readings: readonly WeeklyLimitReading[]): WeeklyLimitReading[][] {
  const groups: WeeklyLimitReading[][] = [];
  for (const reading of readings) {
    const group = groups.at(-1);
    if (group !== undefined && isSameWeeklyWindow(group[0]!, reading)) group.push(reading);
    else groups.push([reading]);
  }
  return groups;
}

/** What was used by each reading, counting again from a redeemed reset. */
function cumulativeUsedPercent(readings: readonly WeeklyLimitReading[]): number[] {
  let refilled = 0;
  let peak = 0;
  return readings.map(({ usedPercent }) => {
    if (usedPercent < peak - REFILL_DROP_PERCENT) {
      refilled += peak;
      peak = usedPercent;
    } else peak = Math.max(peak, usedPercent);
    return refilled + peak;
  });
}

interface Slot {
  readonly startMs: number;
  readonly model: string;
  readonly costUsd: number;
  readonly tokens: number;
}

export function usageSlots(buckets: readonly UsageBucket[]): readonly Slot[] {
  return buckets.flatMap(({ hourStart, model, costUsd, totals }) =>
    hourStart === undefined
      ? []
      : [
          {
            startMs: Date.parse(hourStart),
            model,
            costUsd,
            tokens:
              totals.uncachedInputTokens +
              totals.cachedInputTokens +
              totals.cacheCreationTokens +
              totals.outputTokens,
          },
        ],
  );
}

function costBetween(slots: readonly Slot[], fromMs: number, toMs: number): number {
  return slots.reduce((sum, { startMs, costUsd }) => {
    const overlap = Math.min(toMs, startMs + SLOT_MS) - Math.max(fromMs, startMs);
    return overlap > 0 ? sum + (costUsd * overlap) / SLOT_MS : sum;
  }, 0);
}

function summarizeSlots(slots: readonly Slot[]) {
  const byModel = new Map<string, number>();
  for (const { model, costUsd } of slots) byModel.set(model, (byModel.get(model) ?? 0) + costUsd);
  return {
    costUsd: slots.reduce((sum, slot) => sum + slot.costUsd, 0),
    totalTokens: slots.reduce((sum, slot) => sum + slot.tokens, 0),
    models: [...byModel]
      .map(([model, costUsd]) => ({ model, costUsd }))
      .sort((a, b) => b.costUsd - a.costUsd),
  };
}

const slotsIn = (slots: readonly Slot[], window: WeekWindow) =>
  slots.filter(({ startMs }) => startMs >= window.startMs && startMs < window.endMs);

const isoFromMs = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** The account's weeks, oldest first, ending with the one in progress. Weeks nobody read are null. */
export function weekWindows(
  readings: readonly WeeklyLimitReading[],
  sinceMs: number,
  nowMs: number,
): readonly WeekWindow[] {
  const weeks: WeekWindow[] = [];
  for (const group of groupByWindow(readings)) {
    const endMs = Math.round(group[0]!.resetsAtMs / 60_000) * 60_000;
    if (endMs <= sinceMs) continue;
    const startMs = endMs - WEEK_MS;
    // An early reset cuts the week before it short.
    while ((weeks.at(-1)?.startMs ?? -Infinity) >= startMs) weeks.pop();
    const previous = weeks.at(-1);
    if (previous !== undefined && previous.endMs > startMs) {
      weeks[weeks.length - 1] = { ...previous, endMs: startMs };
    }
    const gapStartMs = weeks.at(-1)?.endMs;
    const unread: WeekWindow[] = [];
    for (let end = startMs; end > (gapStartMs ?? sinceMs); end -= WEEK_MS) {
      const start = end - WEEK_MS;
      if (gapStartMs === undefined && start < sinceMs) break;
      unread.unshift({
        startMs: Math.max(start, gapStartMs ?? start),
        endMs: end,
        usedPercent: null,
        readings: [],
      });
    }
    const usedPercent = cumulativeUsedPercent(group).at(-1) ?? null;
    weeks.push(...unread, { startMs, endMs, usedPercent, readings: group });
  }
  for (let last = weeks.at(-1); last !== undefined && last.endMs <= nowMs; last = weeks.at(-1)) {
    weeks.push({
      startMs: last.endMs,
      endMs: last.endMs + WEEK_MS,
      usedPercent: null,
      readings: [],
    });
  }
  return weeks;
}

interface PriceStretch {
  readonly fromMs: number;
  readonly toMs: number;
  readonly usdPerPercent: number;
}

/** What each run of points cost here, timed by the first reading of every new peak. */
export function priceStretches(
  readings: readonly WeeklyLimitReading[],
  slots: readonly Slot[],
): readonly PriceStretch[] {
  const firstSlotMs = slots.reduce((first, { startMs }) => Math.min(first, startMs), Infinity);
  return groupByWindow(readings).flatMap((group) => {
    const fromMs = group[0]!.observedAtMs;
    const toMs = group.at(-1)!.observedAtMs;
    const inGroup = slots.filter(({ startMs }) => startMs + SLOT_MS > fromMs && startMs < toMs);
    const peaks: { atMs: number; percent: number; costUsd: number }[] = [];
    for (const [index, value] of cumulativeUsedPercent(group).entries()) {
      const percent = Math.round(value);
      const atMs = group[index]!.observedAtMs;
      if (atMs < firstSlotMs || percent <= (peaks.at(-1)?.percent ?? -1)) continue;
      peaks.push({ atMs, percent, costUsd: costBetween(inGroup, fromMs, atMs) });
    }
    return peaks.flatMap((from) => {
      const to = peaks.find(({ percent }) => percent - from.percent >= STRETCH_PERCENT);
      const costUsd = to === undefined ? 0 : to.costUsd - from.costUsd;
      return to === undefined || costUsd <= 0
        ? []
        : [
            {
              fromMs: from.atMs,
              toMs: to.atMs,
              usdPerPercent: costUsd / (to.percent - from.percent),
            },
          ];
    });
  });
}

/**
 * API dollars per 1% of the limit, as known at `atMs`. Other machines raise the percentage without
 * raising the cost seen here, so the costliest stretch is the closest to the real price, and still
 * at or below it. Only a recent one counts, because the provider changes what a point is worth.
 */
export function usdPerPercentAt(stretches: readonly PriceStretch[], atMs: number): number | null {
  const known = stretches.filter(({ toMs }) => toMs <= atMs);
  if (known.length === 0) return null;
  const latestMs = Math.max(...known.map(({ fromMs }) => fromMs));
  // After a quiet week, the last known price is better than none.
  const sinceMs = Math.min(atMs - WEEK_MS, latestMs);
  return Math.max(
    ...known.filter(({ fromMs }) => fromMs >= sinceMs).map(({ usdPerPercent }) => usdPerPercent),
  );
}

/** The price that splits a week, or null when it puts more use here than the whole account had. */
export function weekUsdPerPercent(
  window: WeekWindow,
  slots: readonly Slot[],
  stretches: readonly PriceStretch[],
  nowMs: number,
): number | null {
  const price = usdPerPercentAt(stretches, Math.min(window.endMs, nowMs));
  if (price === null || window.usedPercent === null) return price;
  const { costUsd } = summarizeSlots(slotsIn(slots, window));
  return costUsd / price > window.usedPercent + READING_ERROR_PERCENT ? null : price;
}

/** Prices each week, newest first. */
export function summarizeUsageWeeks(
  windows: readonly WeekWindow[],
  slots: readonly Slot[],
  stretches: readonly PriceStretch[],
  nowMs: number,
): UsageWeek[] {
  const weeks: UsageWeek[] = [];
  for (const window of windows.toReversed()) {
    const inWeek = slotsIn(slots, window);
    // Past the oldest saved usage, a $0 row would read as a week without any.
    if (weeks.length > 0 && inWeek.length === 0 && window.usedPercent === null) break;
    weeks.push({
      startsAt: isoFromMs(window.startMs),
      endsAt: isoFromMs(window.endMs),
      ...summarizeSlots(inWeek),
      usedPercent: window.usedPercent,
      usdPerPercent: weekUsdPerPercent(window, slots, stretches, nowMs),
    });
  }
  return weeks;
}

/** The closest sequence that never falls, by pooling neighbors that do (isotonic regression). */
function nonDecreasing(values: readonly number[]): number[] {
  const pools: { sum: number; count: number }[] = [];
  for (const value of values) {
    let pool = { sum: value, count: 1 };
    for (
      let last = pools.at(-1);
      last !== undefined && last.sum / last.count > pool.sum / pool.count;
      last = pools.at(-1)
    ) {
      pools.pop();
      pool = { sum: pool.sum + last.sum, count: pool.count + last.count };
    }
    pools.push(pool);
  }
  return pools.flatMap(({ sum, count }) => Array.from({ length: count }, () => sum / count));
}

/**
 * Splits a week's limit by half hour. Adds up to the week's own split: cost sets what was used
 * here, and whatever the readings rose beyond it was used elsewhere between those two readings.
 */
export function splitUsageWeek(
  window: WeekWindow,
  slots: readonly Slot[],
  usdPerPercent: number | null,
  nowMs: number,
): UsageWeekSlot[] {
  const inWeek = slotsIn(slots, window);
  const lastMs = Math.min(window.endMs, nowMs);
  const used = window.usedPercent;
  const pricedHere = usdPerPercent === null ? null : summarizeSlots(inWeek).costUsd / usdPerPercent;
  const totalHere = pricedHere === null ? null : Math.min(pricedHere, used ?? Infinity);
  const herePerUsd =
    usdPerPercent === null ? null : totalHere === 0 ? 0 : totalHere! / pricedHere! / usdPerPercent;

  const steps: { fromMs: number; toMs: number; gained: number }[] = [];
  if (herePerUsd !== null && used !== null) {
    const totalElsewhere = used - totalHere!;
    const cumulative = cumulativeUsedPercent(window.readings);
    const points = window.readings.flatMap(({ observedAtMs }, index) =>
      observedAtMs > window.startMs && observedAtMs <= lastMs
        ? [
            {
              atMs: observedAtMs,
              elsewhere:
                cumulative[index]! - costBetween(inWeek, window.startMs, observedAtMs) * herePerUsd,
            },
          ]
        : [],
    );
    let fromMs = window.startMs;
    let reached = 0;
    for (const [index, value] of nonDecreasing(points.map((point) => point.elsewhere)).entries()) {
      const toMs = points[index]!.atMs;
      const elsewhere =
        index === points.length - 1 ? totalElsewhere : Math.min(totalElsewhere, Math.max(0, value));
      if (elsewhere > reached) steps.push({ fromMs, toMs, gained: elsewhere - reached });
      fromMs = toMs;
      reached = elsewhere;
    }
  }

  const result: UsageWeekSlot[] = [];
  for (let startMs = window.startMs; startMs < lastMs; startMs += SLOT_MS) {
    const usage = summarizeSlots(inWeek.filter((slot) => slot.startMs === startMs));
    let elsewhere = 0;
    let spread = 0;
    for (const { fromMs, toMs, gained } of steps) {
      const overlap = Math.min(toMs, startMs + SLOT_MS) - Math.max(fromMs, startMs);
      if (overlap <= 0) continue;
      const share = (gained * overlap) / (toMs - fromMs);
      elsewhere += share;
      if (toMs - fromMs > UNREAD_GAP_MS) spread += share;
    }
    if (usage.costUsd === 0 && usage.totalTokens === 0 && elsewhere < 0.001) continue;
    result.push({
      startsAt: isoFromMs(startMs),
      ...usage,
      herePercent: herePerUsd === null ? null : usage.costUsd * herePerUsd,
      elsewherePercent: herePerUsd === null || used === null ? null : elsewhere,
      elsewhereSpread: spread > elsewhere / 2,
    });
  }
  return result;
}
