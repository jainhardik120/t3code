/* oxlint-disable t3code/no-untranslated-copy -- Self-hosted screens ship in English only. */
import {
  USAGE_SPREAD_NOTE,
  usageDayPartText,
  usageDaySplitText,
  usageHourChart,
  usageHourText,
  type UsageWeekDay,
  usageWeekDays,
  usageWeekNote,
  usageWeekSplit,
  usageWeekSplitText,
} from "@t3tools/client-runtime/state/usage-weeks";
import type { EnvironmentId, UsageWeek, UsageWeeksAccount } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { AsyncResult } from "effect/reactivity";
import { use, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import type { EnvironmentUsageStatus } from "../../state/usage";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { SettingsSection } from "../settings/components/SettingsSection";
import { PROVIDER_LABEL, useProviderColors } from "./usageProviders";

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
const RESET = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** Yoga leaves space unfilled when flex values add up to less than 1. */
const grow = (value: number, max: number) => (max > 0 ? Math.max(0, (value / max) * 100) : 0);

/** Each subscription week: what it cost on the server at API prices, beside the limit it used. */
export function UsageWeeksSection(props: {
  readonly environments: readonly EnvironmentUsageStatus[];
}) {
  return (
    <>
      {props.environments.map((environment) => (
        <EnvironmentWeeks
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={props.environments.length > 1 ? environment.label : null}
        />
      ))}
    </>
  );
}

function EnvironmentWeeks(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const result = useAtomValueWhileVisible(
    usageWeeksAtom(props.environmentId),
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const report = AsyncResult.getOrElse(result, () => null);
  if (report === null || report.accounts.length === 0) {
    const message =
      report !== null
        ? "No weekly limit has been read yet."
        : result._tag === "Failure"
          ? "Could not read weekly usage."
          : "Reading weekly usage…";
    return (
      <Text className="py-16 text-center text-base text-foreground-muted">
        {props.label === null ? message : `${props.label}: ${message}`}
      </Text>
    );
  }
  return report.accounts.map((account) => (
    <AccountWeeks
      key={account.instanceId}
      environmentId={props.environmentId}
      account={account}
      environmentLabel={props.label}
    />
  ));
}

function AccountWeeks(props: {
  readonly environmentId: EnvironmentId;
  readonly account: UsageWeeksAccount;
  readonly environmentLabel: string | null;
}) {
  const { provider, usdPerPercent, weeks } = props.account;
  const color = useProviderColors()[provider];
  const current = weeks[0];
  if (current === undefined) return null;
  const label = PROVIDER_LABEL[provider];
  return (
    <>
      <View className="gap-4 rounded-[24px] border-continuous bg-grouped-card p-4">
        <View className="gap-0.5">
          <Text className="text-sm text-foreground-muted">
            {props.environmentLabel === null ? label : `${label} · ${props.environmentLabel}`} this
            week
          </Text>
          <Text className="text-4xl font-t3-bold tabular-nums text-foreground">
            {formatUsd(current.costUsd)}
          </Text>
          <Text className="text-sm text-foreground-muted">
            At API prices · resets {RESET.format(new Date(current.endsAt))}
          </Text>
        </View>
        <View className="flex-row gap-4">
          <Figure
            label="Weekly limit used"
            value={current.usedPercent === null ? "Unknown" : `${Math.round(current.usedPercent)}%`}
          />
          {usdPerPercent === null ? null : (
            <Figure
              label="A full week is worth"
              value={`≈$${Math.round(usdPerPercent * 100).toLocaleString("en-US")}`}
            />
          )}
        </View>
      </View>
      <SettingsSection title="Weeks" footer={usageWeekNote(usdPerPercent)}>
        {weeks.map((week, index) => (
          <WeekRow
            key={week.startsAt}
            environmentId={props.environmentId}
            instanceId={props.account.instanceId}
            week={week}
            first={index === 0}
            usdPerPercent={usdPerPercent}
            color={color}
          />
        ))}
      </SettingsSection>
    </>
  );
}

function Figure(props: { readonly label: string; readonly value: string }) {
  return (
    <View className="min-w-0 flex-1 gap-0.5">
      <Text className="text-xs text-foreground-muted">{props.label}</Text>
      <Text className="text-xl font-t3-bold tabular-nums text-foreground">{props.value}</Text>
    </View>
  );
}

function WeekRow(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: UsageWeeksAccount["instanceId"];
  readonly week: UsageWeek;
  readonly first: boolean;
  readonly usdPerPercent: number | null;
  readonly color: string;
}) {
  const { week } = props;
  const [expanded, setExpanded] = useState(false);
  const split = usageWeekSplit(week, props.usdPerPercent);
  const here = split?.here ?? week.usedPercent ?? 0;
  const elsewhere = split?.elsewhere ?? 0;
  const limit =
    week.usedPercent === null ? "Limit not recorded" : `${Math.round(week.usedPercent)}% of limit`;
  return (
    <View className={cn(!props.first && "border-t border-border-subtle")}>
      <UsageRow
        label={`${DAY.format(new Date(week.startsAt))} – ${DAY.format(new Date(week.endsAt))}`}
        expanded={expanded}
        onPress={() => setExpanded(!expanded)}
        costUsd={week.costUsd}
        detail={[limit, usageWeekSplitText(split)].filter((text) => text !== null).join(" · ")}
        here={here}
        elsewhere={elsewhere}
        limitMax={Math.max(100, here + elsewhere)}
        color={props.color}
      />
      {expanded ? (
        <DayRows
          environmentId={props.environmentId}
          instanceId={props.instanceId}
          week={week}
          usdPerPercent={props.usdPerPercent}
          color={props.color}
        />
      ) : null}
    </View>
  );
}

function DayRows(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: UsageWeeksAccount["instanceId"];
  readonly week: UsageWeek;
  readonly usdPerPercent: number | null;
  readonly color: string;
}) {
  const [openedAt] = useState(() => Date.now());
  const [expandedDay, setExpandedDay] = useState<number | null>(null);
  const result = useAtomValueWhileVisible(
    serverEnvironment.usageWeekSlots({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, startsAt: props.week.startsAt },
    }),
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const slots = AsyncResult.getOrElse(result, () => null)?.slots;
  if (slots === undefined) {
    return (
      <Text className="px-4 pb-4 text-sm text-foreground-muted">
        {result._tag === "Failure" ? "Could not read this week's days." : "Reading days…"}
      </Text>
    );
  }
  const days = usageWeekDays(props.week, slots, openedAt);
  const limitMax = Math.max(
    ...days.map((day) => (day.herePercent ?? 0) + (day.elsewherePercent ?? 0)),
  );
  return days.map((day) => {
    const expanded = expandedDay === day.startMs;
    return (
      <View key={day.startMs} className="border-t border-border-subtle bg-subtle/40 ps-3">
        <UsageRow
          label={[WEEKDAY.format(new Date(day.startMs)), usageDayPartText(day)]
            .filter((text) => text !== null)
            .join(" · ")}
          expanded={expanded}
          onPress={() => setExpandedDay(expanded ? null : day.startMs)}
          costUsd={day.costUsd}
          detail={usageDaySplitText(day)}
          here={day.herePercent ?? 0}
          elsewhere={day.elsewherePercent ?? 0}
          limitMax={limitMax}
          color={props.color}
        />
        {expanded ? (
          <HourChart day={day} usdPerPercent={props.usdPerPercent} color={props.color} />
        ) : null}
      </View>
    );
  });
}

const HOUR_LABELS = ["12 AM", "6 AM", "12 PM", "6 PM"];

function HourChart(props: {
  readonly day: UsageWeekDay;
  readonly usdPerPercent: number | null;
  readonly color: string;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const { bars, max, ticks, hasSpread } = usageHourChart(props.day);
  const hour = selected === null ? undefined : props.day.hours[selected];
  return (
    <View className="gap-2 px-4 pb-4">
      <Text className="text-sm text-foreground-muted">
        {hour === undefined
          ? "Tap an hour for its numbers"
          : usageHourText(hour, props.usdPerPercent)}
      </Text>
      <View className="h-36 flex-row gap-2">
        <View className="-my-2 justify-between">
          {[...ticks].reverse().map(({ value, label }) => (
            <Text key={value} className="text-xs tabular-nums text-foreground-tertiary">
              {label}
            </Text>
          ))}
        </View>
        <View className="flex-1 flex-row border-b border-border-subtle">
          {bars.map((bar, index) => (
            <Pressable
              key={bar.hour.startMs}
              accessibilityLabel={usageHourText(bar.hour, props.usdPerPercent)}
              accessibilityRole="button"
              className={cn("flex-1 px-px", selected === index && "bg-foreground/10")}
              onPress={() => setSelected(index)}
            >
              <View style={{ flex: grow(max - bar.here - bar.elsewhere, max) }} />
              <View
                className={cn(
                  "bg-foreground-muted",
                  bar.hour.elsewhereSpread ? "opacity-30" : "opacity-60",
                )}
                style={{ flex: grow(bar.elsewhere, max) }}
              />
              <View style={{ flex: grow(bar.here, max), backgroundColor: props.color }} />
            </Pressable>
          ))}
        </View>
      </View>
      <View className="flex-row ps-8">
        {HOUR_LABELS.map((label) => (
          <Text key={label} className="flex-1 text-xs text-foreground-tertiary">
            {label}
          </Text>
        ))}
      </View>
      {hasSpread ? (
        <Text className="text-xs text-foreground-muted">{USAGE_SPREAD_NOTE}</Text>
      ) : null}
    </View>
  );
}

function UsageRow(props: {
  readonly label: string;
  readonly expanded: boolean;
  readonly onPress: () => void;
  readonly costUsd: number;
  readonly detail: string | null;
  readonly here: number;
  readonly elsewhere: number;
  readonly limitMax: number;
  readonly color: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.expanded }}
      className="gap-2 p-4 active:bg-subtle"
      onPress={props.onPress}
    >
      <View className="flex-row items-center justify-between gap-3">
        <View className="shrink flex-row items-center gap-1.5">
          <SymbolView
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={14}
            tintColorClassName="accent-chevron"
          />
          <Text className="shrink text-base text-foreground">{props.label}</Text>
        </View>
        <Text className="text-lg tabular-nums text-foreground">{formatUsd(props.costUsd)}</Text>
      </View>
      <View className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle">
        <View style={{ flex: grow(props.here, props.limitMax), backgroundColor: props.color }} />
        <View
          className="bg-foreground-muted opacity-60"
          style={{ flex: grow(props.elsewhere, props.limitMax) }}
        />
        <View
          style={{ flex: grow(props.limitMax - props.here - props.elsewhere, props.limitMax) }}
        />
      </View>
      {props.detail === null ? null : (
        <Text className="text-sm text-foreground-muted">{props.detail}</Text>
      )}
    </Pressable>
  );
}
