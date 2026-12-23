import type {
  TurnUsage,
  TurnUsageModel,
  UsageBucket,
  UsageCategoryCost,
  UsageCostSource,
  UsageTokenTotals,
} from "@t3tools/contracts";

export type TurnUsageTotals = Omit<TurnUsage, "startedAt" | "completedAt">;

function addTotals(left: UsageTokenTotals, right: UsageTokenTotals): UsageTokenTotals {
  return {
    uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheCreationTokens: left.cacheCreationTokens + right.cacheCreationTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
  };
}

function addCategories(
  left: UsageCategoryCost | undefined,
  right: UsageCategoryCost | undefined,
): UsageCategoryCost | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return {
    input: left.input + right.input,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    output: left.output + right.output,
  };
}

function combinedCostSource(sources: ReadonlyArray<UsageCostSource>): UsageCostSource {
  if (sources.every((source) => source === "unpriced")) return "unpriced";
  if (sources.every((source) => source === "providerReported")) return "providerReported";
  return "modelPriced";
}

const EMPTY: UsageTokenTotals = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

/** One row per model and agent kind; buckets tagged `subagents` came from subagent transcripts. */
export function summarizeTurnBuckets(buckets: ReadonlyArray<UsageBucket>): TurnUsageTotals | null {
  if (buckets.length === 0) return null;
  const rows = new Map<string, TurnUsageModel>();
  for (const bucket of buckets) {
    const subagent = bucket.sourcePath === "subagents";
    const key = `${subagent ? "s" : "m"}\u0000${bucket.model}`;
    const held = rows.get(key);
    const categoryCostUsd = addCategories(held?.categoryCostUsd, bucket.categoryCostUsd);
    rows.set(key, {
      model: bucket.model,
      subagent,
      totals: addTotals(held?.totals ?? EMPTY, bucket.totals),
      costUsd: (held?.costUsd ?? 0) + bucket.costUsd,
      ...(categoryCostUsd === undefined ? {} : { categoryCostUsd }),
      records: (held?.records ?? 0) + bucket.records,
    });
  }
  const models = [...rows.values()].sort(
    (a, b) => b.costUsd - a.costUsd || a.model.localeCompare(b.model),
  );
  return {
    totals: models.reduce((sum, row) => addTotals(sum, row.totals), EMPTY),
    costUsd: models.reduce((sum, row) => sum + row.costUsd, 0),
    costSource: combinedCostSource(buckets.map((bucket) => bucket.costSource)),
    records: models.reduce((sum, row) => sum + row.records, 0),
    models,
  };
}
