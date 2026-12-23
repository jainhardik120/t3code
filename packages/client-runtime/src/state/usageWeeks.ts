/* oxlint-disable t3code/no-untranslated-copy -- self-hosted feature, English only */
// oxlint-disable effecttsgo/global-date -- Calendar days and hours in the viewer's own zone.
import type { UsageWeek, UsageWeekSlot } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";

/** The price that splits a week. Servers that price weeks alike send only the account's. */
export const usageWeekPrice = (week: UsageWeek, accountUsdPerPercent: number | null) =>
  week.usdPerPercent === undefined ? accountUsdPerPercent : week.usdPerPercent;

/** Splits a week's limit, in whole percents, between this server and the account's other devices. */
export function usageWeekSplit(week: UsageWeek, accountUsdPerPercent: number | null) {
  const usdPerPercent = usageWeekPrice(week, accountUsdPerPercent);
  if (usdPerPercent === null) return null;
  const used = week.usedPercent === null ? null : Math.round(week.usedPercent);
  const here = Math.min(Math.round(week.costUsd / usdPerPercent), used ?? Infinity);
  return { here, elsewhere: used === null ? null : used - here };
}

export function usageWeekSplitText(split: ReturnType<typeof usageWeekSplit>): string | null {
  if (split === null) return null;
  const here = `Up to ≈${split.here}% here`;
  if (split.elsewhere === null) return here;
  return split.elsewhere === 0
    ? `${here} · too little elsewhere to tell`
    : `${here} · at least ≈${split.elsewhere}% elsewhere`;
}

interface UsageSpan {
  readonly startMs: number;
  readonly costUsd: number;
  /** Estimated points of the weekly limit; null when unknown. */
  readonly herePercent: number | null;
  readonly elsewherePercent: number | null;
  readonly elsewhereSpread: boolean;
}

export interface UsageWeekDay extends UsageSpan {
  /** A week starts and ends partway through a day. */
  readonly endMs: number;
  readonly totalTokens: number;
  readonly models: UsageWeek["models"];
  /** Every hour of the calendar day, including those outside the week. */
  readonly hours: readonly UsageSpan[];
}

function sumUsageSlots(startMs: number, slots: readonly UsageWeekSlot[]): UsageSpan {
  const add = (pick: (slot: UsageWeekSlot) => number | null) =>
    slots.reduce<number | null>((sum, slot) => {
      const value = pick(slot);
      return sum === null || value === null ? null : sum + value;
    }, 0);
  return {
    startMs,
    costUsd: slots.reduce((sum, slot) => sum + slot.costUsd, 0),
    herePercent: add((slot) => slot.herePercent),
    elsewherePercent: add((slot) => slot.elsewherePercent),
    elsewhereSpread: slots.some((slot) => slot.elsewhereSpread),
  };
}

/** A subscription week by the viewer's calendar days, newest first. */
export function usageWeekDays(
  week: UsageWeek,
  slots: readonly UsageWeekSlot[],
  nowMs: number,
): readonly UsageWeekDay[] {
  const weekStartMs = Date.parse(week.startsAt);
  const weekEndMs = Math.min(Date.parse(week.endsAt), nowMs);
  const at = new Date(weekStartMs);
  const instant = (day: number, hour: number) =>
    new Date(at.getFullYear(), at.getMonth(), at.getDate() + day, hour).getTime();
  const within = (fromMs: number, toMs: number) =>
    slots.filter((slot) => {
      const startMs = Date.parse(slot.startsAt);
      return startMs >= fromMs && startMs < toMs;
    });
  const days: UsageWeekDay[] = [];
  for (let day = 0; instant(day, 0) < weekEndMs; day += 1) {
    const startMs = Math.max(instant(day, 0), weekStartMs);
    const endMs = Math.min(instant(day + 1, 0), Date.parse(week.endsAt));
    const inDay = within(startMs, endMs);
    const byModel = new Map<string, number>();
    for (const { model, costUsd } of inDay.flatMap((slot) => slot.models)) {
      byModel.set(model, (byModel.get(model) ?? 0) + costUsd);
    }
    days.unshift({
      ...sumUsageSlots(startMs, inDay),
      endMs,
      totalTokens: inDay.reduce((sum, slot) => sum + slot.totalTokens, 0),
      models: [...byModel]
        .map(([model, costUsd]) => ({ model, costUsd }))
        .sort((a, b) => b.costUsd - a.costUsd),
      hours: Array.from({ length: 24 }, (_, hour) => {
        const hourMs = instant(day, hour);
        return sumUsageSlots(hourMs, within(hourMs, instant(day, hour + 1)));
      }),
    });
  }
  return days;
}

const points = (value: number) => `≈${value.toFixed(1)}%`;

/** "≈1.4% here · ≈0.8% elsewhere" for a day; null when the split is unknown. */
export function usageDaySplitText(day: UsageWeekDay): string | null {
  if (day.herePercent === null) return null;
  const here = `${points(day.herePercent)} here`;
  if (day.elsewherePercent === null) return here;
  return day.elsewherePercent < 0.05
    ? `${here} · too little elsewhere to tell`
    : `${here} · ${points(day.elsewherePercent)} elsewhere`;
}

/** The two rounded shares added up, so the total matches what is shown beside it. */
export function usageDayLimitText(day: UsageWeekDay): string | null {
  if (day.herePercent === null || day.elsewherePercent === null) return null;
  return points(Number(day.herePercent.toFixed(1)) + Number(day.elsewherePercent.toFixed(1)));
}

const CLOCK_HOUR = new Intl.DateTimeFormat("en-US", { hour: "numeric" });
const CLOCK_TIME = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

/** When a day of the week was cut short by a reset, the part it covers. */
export function usageDayPartText(day: UsageWeekDay): string | null {
  if (day.startMs > day.hours[0]!.startMs)
    return `From ${CLOCK_TIME.format(new Date(day.startMs))}`;
  if (day.endMs <= day.hours[23]!.startMs) return `Until ${CLOCK_TIME.format(new Date(day.endMs))}`;
  return null;
}

/** "2 PM to 3 PM: $36.20 here (≈1.4%) · ≈$20.90 elsewhere (≈0.8%)" */
export function usageHourText(hour: UsageSpan, usdPerPercent: number | null): string {
  const from = CLOCK_HOUR.format(new Date(hour.startMs));
  const to = CLOCK_HOUR.format(new Date(hour.startMs + 3_600_000));
  const here = `${formatUsd(hour.costUsd)} here${hour.herePercent === null ? "" : ` (${points(hour.herePercent)})`}`;
  if (hour.elsewherePercent === null || usdPerPercent === null) return `${from} to ${to}: ${here}`;
  return hour.elsewherePercent < 0.05
    ? `${from} to ${to}: ${here} · too little elsewhere to tell`
    : `${from} to ${to}: ${here} · ≈${formatUsd(hour.elsewherePercent * usdPerPercent)} elsewhere (${points(hour.elsewherePercent)})`;
}

/** Bar heights for a day's hours: points of the limit, or dollars when those are unknown. */
export function usageHourChart(day: UsageWeekDay) {
  const inPercent = day.herePercent !== null;
  const bars = day.hours.map((hour) => ({
    hour,
    here: hour.herePercent ?? hour.costUsd,
    elsewhere: hour.elsewherePercent ?? 0,
  }));
  const peak = Math.max(0, ...bars.map(({ here, elsewhere }) => here + elsewhere));
  const magnitude = 10 ** Math.floor(Math.log10(peak / 3 || 1));
  const step = magnitude * ([1, 2, 5].find((factor) => magnitude * factor * 3 >= peak) ?? 10);
  return {
    bars,
    max: step * 3,
    ticks: [0, 1, 2, 3].map((index) => {
      const value = Number((index * step).toPrecision(6));
      return { value, label: inPercent ? `${value}%` : `$${value}` };
    }),
    hasSpread: day.hours.some((hour) => hour.elsewhereSpread),
  };
}

export function usageWeekNote(usdPerPercent: number | null): string {
  return `The weekly limit is shared by every device on the account, while the API cost covers only this server. ${
    usdPerPercent === null
      ? "An estimate of each side's share appears once enough limit readings are recorded."
      : "The split is an estimate. 1% of the limit is priced from this server's costliest stretch in the 7 days before each week's end, so use elsewhere during that stretch makes the share here look larger than it was."
  }`;
}

export const USAGE_SPREAD_NOTE =
  "Lighter grey: the limit was not read for a few hours, so use elsewhere is spread evenly across them.";
