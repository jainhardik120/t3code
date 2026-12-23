/* oxlint-disable t3code/no-untranslated-copy -- self-hosted feature, English only */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RunId, ThreadId, TurnUsage } from "@t3tools/contracts";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { CoinsIcon } from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

interface TurnRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

/** Opens what one turn cost, priced from the provider transcript like the Usage page. */
export function TurnUsageButton(props: TurnRef) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label="Turn usage"
        title="Turn usage"
        render={<Button type="button" size="xs" variant="ghost" />}
      >
        <CoinsIcon className="size-3" />
      </PopoverTrigger>
      {open ? (
        <PopoverPopup side="top" align="start" width="md" padding="compact">
          <TurnUsageDetails {...props} />
        </PopoverPopup>
      ) : null}
    </Popover>
  );
}

function TurnUsageDetails(props: TurnRef) {
  const result = useAtomValue(
    serverEnvironment.turnUsage({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId: props.runId },
    }),
  );
  if (AsyncResult.isFailure(result)) {
    return <p className="text-muted-foreground text-xs">Usage could not be read for this turn.</p>;
  }
  if (!AsyncResult.isSuccess(result)) {
    return <p className="text-muted-foreground text-xs">Reading the transcript…</p>;
  }
  const usage = result.value;
  if (usage === null) {
    return (
      <p className="text-muted-foreground text-xs">
        No model requests were recorded for this turn on this machine.
      </p>
    );
  }
  return <TurnUsageReport usage={usage} />;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function TurnUsageReport({ usage }: { readonly usage: TurnUsage }) {
  const { totals } = usage;
  const estimated = usage.costSource === "modelPriced";
  const category = usage.models.reduce(
    (sum, row) =>
      row.categoryCostUsd === undefined
        ? sum
        : {
            input: sum.input + row.categoryCostUsd.input,
            cacheRead: sum.cacheRead + row.categoryCostUsd.cacheRead,
            cacheWrite: sum.cacheWrite + row.categoryCostUsd.cacheWrite,
            output: sum.output + row.categoryCostUsd.output,
          },
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  );
  const hasCategories = usage.models.some((row) => row.categoryCostUsd !== undefined);
  const totalTokens =
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens;
  const durationMs =
    usage.completedAt === null ? null : Date.parse(usage.completedAt) - Date.parse(usage.startedAt);
  const facts = [
    durationMs === null ? "Still running" : formatDuration(durationMs),
    `${formatCount(usage.records)} model ${usage.records === 1 ? "request" : "requests"}`,
  ];
  const tokenRows = [
    { label: "Input", tokens: totals.uncachedInputTokens, cost: category.input },
    { label: "Cache read", tokens: totals.cachedInputTokens, cost: category.cacheRead },
    { label: "Cache write", tokens: totals.cacheCreationTokens, cost: category.cacheWrite },
    { label: "Output", tokens: totals.outputTokens, cost: category.output },
  ];
  const maxModelCost = Math.max(...usage.models.map((row) => row.costUsd), 0);

  return (
    <div className="flex flex-col gap-3 text-xs tabular-nums">
      <div>
        <div className="flex items-baseline justify-between gap-3">
          <span className="font-medium text-foreground">Turn usage</span>
          <span className="font-semibold text-base text-foreground">
            {formatUsd(usage.costUsd)}
            {estimated ? "*" : ""}
          </span>
        </div>
        <p className="text-muted-foreground">{facts.join(" · ")}</p>
        {usage.threadCostUsd === undefined ? null : (
          <div className="mt-1 flex items-baseline justify-between gap-3">
            <span className="text-muted-foreground">Thread total up to this turn</span>
            <span className="font-medium text-foreground">
              {formatUsd(usage.threadCostUsd)}
              {estimated ? "*" : ""}
            </span>
          </div>
        )}
      </div>

      {usage.context ? <TurnContext {...usage.context} /> : null}

      <table className="w-full">
        <thead className="text-muted-foreground">
          <tr>
            <th className="pb-1 text-left font-normal">Tokens</th>
            <th className="pb-1 text-right font-normal">Count</th>
            {hasCategories ? <th className="pb-1 text-right font-normal">Cost</th> : null}
          </tr>
        </thead>
        <tbody>
          {tokenRows.map((row) => (
            <tr key={row.label}>
              <td className="py-0.5">{row.label}</td>
              <td className="py-0.5 text-right">{formatTokens(row.tokens)}</td>
              {hasCategories ? <td className="py-0.5 text-right">{formatUsd(row.cost)}</td> : null}
            </tr>
          ))}
          {totals.reasoningTokens > 0 ? (
            <tr className="text-muted-foreground">
              <td className="py-0.5 pl-3">of which thinking</td>
              <td className="py-0.5 text-right">{formatTokens(totals.reasoningTokens)}</td>
              {hasCategories ? <td /> : null}
            </tr>
          ) : null}
          <tr className="border-border border-t font-medium">
            <td className="pt-1">Total</td>
            <td className="pt-1 text-right">{formatTokens(totalTokens)}</td>
            {hasCategories ? <td className="pt-1 text-right">{formatUsd(usage.costUsd)}</td> : null}
          </tr>
        </tbody>
      </table>

      <div className="flex flex-col gap-1.5">
        <span className="text-muted-foreground">By model</span>
        {usage.models.map((row) => (
          <div key={`${row.subagent ? "s" : "m"}:${row.model}`} className="flex flex-col gap-0.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate">
                {row.model}
                {row.subagent ? <span className="text-muted-foreground"> · subagents</span> : null}
              </span>
              <span>{formatUsd(row.costUsd)}</span>
            </div>
            <div className="h-1 rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary/70"
                style={{
                  width: `${maxModelCost > 0 ? Math.max(2, (row.costUsd / maxModelCost) * 100) : 0}%`,
                }}
              />
            </div>
            <span className="text-muted-foreground">
              {formatTokens(
                row.totals.uncachedInputTokens +
                  row.totals.cachedInputTokens +
                  row.totals.cacheCreationTokens +
                  row.totals.outputTokens,
              )}{" "}
              tokens · {formatCount(row.records)} {row.records === 1 ? "request" : "requests"}
            </span>
          </div>
        ))}
      </div>

      {estimated ? <p className="text-muted-foreground">* Estimated at full API rates.</p> : null}
    </div>
  );
}

function TurnContext({
  usedTokens,
  maxTokens,
}: {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
}) {
  const share = maxTokens !== null && maxTokens > 0 ? Math.min(1, usedTokens / maxTokens) : null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-3">
        <span>Context at end of turn</span>
        <span>
          {formatTokens(usedTokens)}
          {maxTokens === null ? null : (
            <span className="text-muted-foreground">
              {" "}
              / {formatTokens(maxTokens)} ({Math.round((share ?? 0) * 100)}%)
            </span>
          )}
        </span>
      </div>
      {share === null ? null : (
        <div className="h-1 rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary/70"
            style={{ width: `${Math.max(1, share * 100)}%` }}
          />
        </div>
      )}
    </div>
  );
}
