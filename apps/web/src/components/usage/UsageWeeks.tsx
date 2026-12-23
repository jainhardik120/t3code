/* oxlint-disable t3code/no-untranslated-copy -- self-hosted feature, English only */
import { useAtomValue } from "@effect/atom-react";
import {
  usageDayLimitText,
  usageDayPartText,
  usageDaySplitText,
  usageHourChart,
  usageHourText,
  USAGE_SPREAD_NOTE,
  type UsageWeekDay,
  usageWeekDays,
  usageWeekNote,
  usageWeekPrice,
  usageWeekSplit,
  usageWeekSplitText,
} from "@t3tools/client-runtime/state/usage-weeks";
import type {
  EnvironmentId,
  UsageProviderKind,
  UsageWeek,
  UsageWeeksAccount,
} from "@t3tools/contracts";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { AsyncResult } from "effect/reactivity";
import { ChevronRightIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { resolveHour12 } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PROVIDER_PRESENTATION } from "./usageProviders";

const usageWeeksAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.usageWeeks({ environmentId, input: {} });

export function refreshUsageWeeks(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(usageWeeksAtom(environmentId));
}

const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

const WEEKDAY = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});

const percent = (value: number) => `${Math.round(value)}%`;
const wholeUsd = (value: number) => `$${Math.round(value).toLocaleString("en-US")}`;

function weekLabel(week: UsageWeek): string {
  return `${DAY.format(new Date(week.startsAt))} – ${DAY.format(new Date(week.endsAt))}`;
}

/** Each subscription week: what it cost here at API prices, beside the weekly limit it used. */
export function UsageWeeks({
  environments,
  hiddenProviders,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
}) {
  return (
    <div className="flex flex-col gap-12">
      {environments.map((environment) => (
        <EnvironmentWeeks
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environments.length > 1 ? environment.label : null}
          hiddenProviders={hiddenProviders}
        />
      ))}
    </div>
  );
}

function EnvironmentWeeks({
  environmentId,
  label,
  hiddenProviders,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
}) {
  const result = useAtomValue(usageWeeksAtom(environmentId));
  const report = AsyncResult.getOrElse(result, () => null);
  if (report === null) {
    return result._tag === "Failure" ? (
      <p className="text-sm text-muted-foreground">
        {label === null ? "" : `${label}: `}Could not read weekly usage.
      </p>
    ) : (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  const accounts = report.accounts.filter(({ provider }) => !hiddenProviders.has(provider));
  if (accounts.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {label === null ? "" : `${label}: `}No weekly limit has been read yet. Weeks appear here
        after Claude or Codex reports one.
      </p>
    );
  }
  return accounts.map((account) => (
    <AccountWeeks
      key={account.instanceId}
      environmentId={environmentId}
      account={account}
      environmentLabel={label}
    />
  ));
}

function AccountWeeks({
  environmentId,
  account,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: UsageWeeksAccount;
  readonly environmentLabel: string | null;
}) {
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const { provider, usdPerPercent, weeks } = account;
  const current = weeks[0];
  if (current === undefined) return null;
  const { label, color, driverKind } = PROVIDER_PRESENTATION[provider];
  const split = usageWeekSplit(current, usdPerPercent);
  const resets = new Date(current.endsAt).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12,
  });
  const peakCost = Math.max(...weeks.map((week) => week.costUsd));

  return (
    <section className="flex flex-col gap-6">
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ProviderInstanceIcon driverKind={driverKind} displayName={label} iconClassName="size-4" />
        {label}
        {environmentLabel === null ? null : (
          <span className="font-normal text-muted-foreground">{environmentLabel}</span>
        )}
      </h2>

      <div className="grid gap-6 sm:grid-cols-3">
        <Figure label="This week here" value={formatUsd(current.costUsd)}>
          API estimate · resets {resets}
        </Figure>
        <Figure
          label="Weekly limit used"
          value={current.usedPercent === null ? "Unknown" : percent(current.usedPercent)}
        >
          {usageWeekSplitText(split) ?? "Split between devices unknown"}
        </Figure>
        {usdPerPercent === null ? null : (
          <Figure label="A full week is worth" value={`≈${wholeUsd(usdPerPercent * 100)}`}>
            1% of the limit ≈ {wholeUsd(usdPerPercent)} at API prices, from the last 7 days
          </Figure>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <table className="w-full table-fixed text-sm">
          <colgroup>
            <col className="w-[28%] sm:w-[20%]" />
            <col className="w-[36%] sm:w-[34%]" />
            <col />
          </colgroup>
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="py-2 pe-4 font-normal">Week</th>
              <th className="py-2 pe-4 font-normal">API cost here</th>
              <th className="py-2 font-normal">Weekly limit used</th>
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, index) => (
              <WeekRows
                key={week.startsAt}
                environmentId={environmentId}
                instanceId={account.instanceId}
                week={week}
                isCurrent={index === 0}
                peakCost={peakCost}
                usdPerPercent={usdPerPercent}
                color={color}
              />
            ))}
          </tbody>
        </table>
        {usdPerPercent === null ? null : (
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <li className="flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-xs" style={{ backgroundColor: color }} />
              This server (estimate)
            </li>
            <li className="flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-xs bg-muted-foreground/50" />
              Your other devices (estimate)
            </li>
          </ul>
        )}
        <p className="max-w-3xl text-xs text-muted-foreground">{usageWeekNote(usdPerPercent)}</p>
      </div>
    </section>
  );
}

function Figure({
  label,
  value,
  children,
}: {
  readonly label: string;
  readonly value: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-3xl font-semibold text-foreground">{value}</p>
      <p className="text-xs text-muted-foreground">{children}</p>
    </div>
  );
}

function WeekRows({
  environmentId,
  instanceId,
  week,
  isCurrent,
  peakCost,
  usdPerPercent,
  color,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: UsageWeeksAccount["instanceId"];
  readonly week: UsageWeek;
  readonly isCurrent: boolean;
  readonly peakCost: number;
  readonly usdPerPercent: number | null;
  readonly color: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const split = usageWeekSplit(week, usdPerPercent);
  const here = split?.here ?? week.usedPercent ?? 0;
  const elsewhere = split?.elsewhere ?? 0;
  return (
    <>
      <UsageRow
        label={weekLabel(week)}
        detail={isCurrent ? "In progress" : null}
        expanded={expanded}
        onToggle={() => setExpanded(!expanded)}
        usage={week}
        peakCost={peakCost}
        limitText={week.usedPercent === null ? null : percent(week.usedPercent)}
        splitText={
          usageWeekSplitText(split) ?? (week.usedPercent === null ? null : "Split unknown")
        }
        isSplit={split !== null}
        here={here}
        elsewhere={elsewhere}
        // A week with a redeemed reset can pass 100%.
        limitMax={Math.max(100, here + elsewhere)}
        color={color}
      />
      {expanded ? (
        <DayRows
          environmentId={environmentId}
          instanceId={instanceId}
          week={week}
          usdPerPercent={usageWeekPrice(week, usdPerPercent)}
          color={color}
        />
      ) : null}
    </>
  );
}

function DayRows({
  environmentId,
  instanceId,
  week,
  usdPerPercent,
  color,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: UsageWeeksAccount["instanceId"];
  readonly week: UsageWeek;
  readonly usdPerPercent: number | null;
  readonly color: string;
}) {
  const [openedAt] = useState(() => Date.now());
  const [expandedDay, setExpandedDay] = useState<number | null>(null);
  const result = useAtomValue(
    serverEnvironment.usageWeekSlots({
      environmentId,
      input: { instanceId, startsAt: week.startsAt },
    }),
  );
  const slots = AsyncResult.getOrElse(result, () => null)?.slots;
  if (slots === undefined) {
    return (
      <tr className="border-b border-border/50 bg-muted/30">
        <td colSpan={3} className="px-3 py-3 text-xs text-muted-foreground">
          {result._tag === "Failure" ? "Could not read this week's days." : "Reading days…"}
        </td>
      </tr>
    );
  }
  const days = usageWeekDays(week, slots, openedAt);
  const peakCost = Math.max(...days.map((day) => day.costUsd));
  const limitMax = Math.max(
    ...days.map((day) => (day.herePercent ?? 0) + (day.elsewherePercent ?? 0)),
  );
  return days.map((day) => {
    const { herePercent, elsewherePercent } = day;
    const expanded = expandedDay === day.startMs;
    return (
      <Fragment key={day.startMs}>
        <UsageRow
          nested
          label={WEEKDAY.format(new Date(day.startMs))}
          detail={usageDayPartText(day)}
          expanded={expanded}
          onToggle={() => setExpandedDay(expanded ? null : day.startMs)}
          usage={day}
          peakCost={peakCost}
          limitText={usageDayLimitText(day)}
          splitText={usageDaySplitText(day)}
          isSplit={herePercent !== null}
          here={herePercent ?? 0}
          elsewhere={elsewherePercent ?? 0}
          limitMax={limitMax}
          color={color}
        />
        {expanded ? (
          <tr className="border-b border-border/50 bg-muted/30">
            <td colSpan={3} className="px-3 pt-2 pb-4 sm:px-6">
              <HourChart day={day} usdPerPercent={usdPerPercent} color={color} />
            </td>
          </tr>
        ) : null}
      </Fragment>
    );
  });
}

const HOUR_LABELS = [
  { hour: 0, label: "12 AM" },
  { hour: 6, label: "6 AM" },
  { hour: 12, label: "12 PM" },
  { hour: 18, label: "6 PM" },
];

function HourChart({
  day,
  usdPerPercent,
  color,
}: {
  readonly day: UsageWeekDay;
  readonly usdPerPercent: number | null;
  readonly color: string;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const { bars, max, ticks, hasSpread } = usageHourChart(day);
  const hour = hovered === null ? undefined : day.hours[hovered];
  return (
    <figure className="flex flex-col gap-3">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 text-xs text-muted-foreground">
        <span>{day.herePercent === null ? "API cost by hour" : "Weekly limit used by hour"}</span>
        <span className="text-foreground tabular-nums">
          {hour === undefined
            ? "Point at an hour for its numbers"
            : usageHourText(hour, usdPerPercent)}
        </span>
      </figcaption>
      <div className="relative ms-10 h-40" onPointerLeave={() => setHovered(null)}>
        {ticks.map(({ value, label }) => (
          <div
            key={value}
            aria-hidden
            className="absolute inset-x-0 border-t border-border/60"
            style={{ bottom: `${(value / max) * 100}%` }}
          >
            <span className="absolute end-full -translate-y-1/2 pe-2 text-2xs text-muted-foreground tabular-nums">
              {label}
            </span>
          </div>
        ))}
        <div className="absolute inset-0 flex">
          {bars.map((bar, index) => (
            <div
              key={bar.hour.startMs}
              aria-label={usageHourText(bar.hour, usdPerPercent)}
              className={cn(
                "flex h-full min-w-0 flex-1 flex-col justify-end gap-px px-px sm:px-0.5",
                hovered === index && "bg-foreground/5",
              )}
              role="img"
              onPointerEnter={() => setHovered(index)}
              onPointerDown={() => setHovered(index)}
            >
              <div
                className={cn(
                  "rounded-t-xs",
                  bar.hour.elsewhereSpread ? "bg-muted-foreground/25" : "bg-muted-foreground/50",
                )}
                style={{ height: `${(bar.elsewhere / max) * 100}%` }}
              />
              <div
                className={bar.elsewhere === 0 ? "rounded-t-xs" : undefined}
                style={{ height: `${(bar.here / max) * 100}%`, backgroundColor: color }}
              />
            </div>
          ))}
        </div>
      </div>
      <div aria-hidden className="relative ms-10 h-4 text-2xs text-muted-foreground">
        {HOUR_LABELS.map(({ hour: at, label }) => (
          <span key={at} className="absolute" style={{ insetInlineStart: `${(at / 24) * 100}%` }}>
            {label}
          </span>
        ))}
      </div>
      {hasSpread ? <p className="text-xs text-muted-foreground">{USAGE_SPREAD_NOTE}</p> : null}
    </figure>
  );
}

function UsageRow({
  label,
  detail,
  nested = false,
  expanded,
  onToggle,
  usage,
  peakCost,
  limitText,
  splitText,
  isSplit,
  here,
  elsewhere,
  limitMax,
  color,
}: {
  readonly label: string;
  readonly detail: string | null;
  readonly nested?: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly usage: Pick<UsageWeek, "costUsd" | "totalTokens" | "models">;
  readonly peakCost: number;
  readonly limitText: string | null;
  readonly splitText: string | null;
  /** Without a split, the bar is neutral instead of this server's color. */
  readonly isSplit: boolean;
  readonly here: number;
  readonly elsewhere: number;
  readonly limitMax: number;
  readonly color: string;
}) {
  const width = (value: number, max: number) => `${max > 0 ? (value / max) * 100 : 0}%`;
  return (
    <tr
      className={cn(
        "cursor-pointer border-b border-border/50 align-top hover:bg-muted/50",
        nested && "bg-muted/30",
      )}
      onClick={onToggle}
    >
      <td className={cn("py-3 pe-4 text-foreground", nested && "ps-3 sm:ps-6")}>
        <button
          type="button"
          aria-expanded={expanded}
          className="flex cursor-pointer items-start gap-1.5 rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
          />
          <span>
            {label}
            {detail === null ? null : (
              <span className="block text-xs text-muted-foreground">{detail}</span>
            )}
          </span>
        </button>
      </td>
      <td className="py-3 pe-4">
        <Tooltip>
          <TooltipTrigger render={<div className="flex flex-col gap-1.5" />}>
            <span className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="text-foreground tabular-nums">{formatUsd(usage.costUsd)}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatTokens(usage.totalTokens)} tokens
              </span>
            </span>
            <span aria-hidden className="flex h-2">
              <span
                className="rounded-e-full"
                style={{ width: width(usage.costUsd, peakCost), backgroundColor: color }}
              />
            </span>
          </TooltipTrigger>
          <TooltipPopup>
            {usage.models.length === 0
              ? "No usage here"
              : usage.models.map(({ model, costUsd }) => (
                  <span key={model} className="flex justify-between gap-4 tabular-nums">
                    <span>{model}</span>
                    <span>{formatUsd(costUsd)}</span>
                  </span>
                ))}
          </TooltipPopup>
        </Tooltip>
      </td>
      <td className={cn("py-3", nested && "pe-3")}>
        <div className="flex flex-col gap-1.5">
          <span className="flex flex-wrap items-baseline justify-between gap-x-2">
            <span
              className={
                limitText === null ? "text-muted-foreground" : "text-foreground tabular-nums"
              }
            >
              {limitText ?? "Not recorded"}
            </span>
            {splitText === null ? null : (
              <span className="text-xs text-muted-foreground tabular-nums">{splitText}</span>
            )}
          </span>
          <span aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full bg-muted">
            <span
              className={isSplit ? undefined : "bg-foreground/25"}
              style={{
                width: width(here, limitMax),
                backgroundColor: isSplit ? color : undefined,
              }}
            />
            <span
              className="rounded-e-full bg-muted-foreground/50"
              style={{ width: width(elsewhere, limitMax) }}
            />
          </span>
        </div>
      </td>
    </tr>
  );
}
