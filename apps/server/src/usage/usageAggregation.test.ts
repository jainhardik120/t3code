import { describe, expect, it, vi } from "@effect/vitest";

import {
  makeUsageDayFormatter,
  preAggregateFileRecords,
  resolveModelAliases,
  UsageAggregator,
} from "./usageAggregation.ts";
import type { RateTable } from "./usagePricing.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

const rates: RateTable = new Map([
  [
    "claude-fable-5",
    {
      inputCostPerToken: 1e-5,
      outputCostPerToken: 5e-5,
      cacheReadCostPerToken: 1e-6,
      cacheCreationCostPerToken: 1.25e-5,
      cacheCreation1hCostPerToken: 2e-5,
      fast: {
        inputCostPerToken: 2e-5,
        outputCostPerToken: 1e-4,
        cacheReadCostPerToken: 2e-6,
        cacheCreationCostPerToken: 2.5e-5,
        cacheCreation1hCostPerToken: 4e-5,
      },
      ultrafast: null,
      contextTiers: [],
    },
  ],
]);

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    model: "claude-fable-5",
    sessionId: "session-a",
    projectPath: "/home/dev/alpha",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...overrides,
  };
}

function aggregate(
  records: readonly UsageRecord[],
  timeZone = "UTC",
  resolution: "day" | "hour" = "day",
) {
  const hourlyBounds =
    resolution === "hour"
      ? {
          sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
          untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
        }
      : {};
  const aggregator = new UsageAggregator({
    timeZone,
    sinceDay: "2026-08-01",
    untilDay: "2026-08-31",
    resolution,
    ...hourlyBounds,
    rates,
  });
  for (const item of records) aggregator.add(item);
  return aggregator.finish();
}

describe("UsageAggregator", () => {
  it("splits a bucket's cost by category and speed", () => {
    const [bucket] = aggregate([record(), record({ speed: "fast" })]).buckets;

    expect(bucket).toMatchObject({
      costUsd: expect.closeTo(0.016875),
      categoryCostUsd: {
        input: expect.closeTo(0.003),
        cacheRead: expect.closeTo(0.003),
        cacheWrite: expect.closeTo(0.000375),
        output: expect.closeTo(0.0075),
      },
      fastCostUsd: expect.closeTo(0.01125),
      speedPremiumUsd: expect.closeTo(0.005625),
    });
    expect(bucket).not.toHaveProperty("ultrafastCostUsd");
  });

  it("merges partial copies of a key by channel maximum in the first copy's bucket", () => {
    const zeroTotals = {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    const partial = record({
      dedupeKey: "msg_1:",
      speed: "fast",
      reportedCostUsd: 1,
      totals: { ...record().totals, cachedInputTokens: 1200, outputTokens: 3, reasoningTokens: 5 },
    });
    const complete = record({
      dedupeKey: "msg_1:",
      model: "claude-fable-5[1m]",
      timestampMs: Date.parse("2026-08-08T12:00:00Z"),
      sessionId: "session-fork",
      reportedCostUsd: 2,
      totals: {
        uncachedInputTokens: 2,
        cachedInputTokens: 1000,
        cacheCreationTokens: 40,
        outputTokens: 264,
        reasoningTokens: 135,
      },
    });
    const zero = { ...partial, totals: zeroTotals, reportedCostUsd: null };
    const merged = {
      reportedCostUsd: 2,
      totals: { ...complete.totals, uncachedInputTokens: 100, cachedInputTokens: 1200 },
    };

    for (const copies of [
      [zero, partial, complete, complete],
      [complete, partial, zero, zero],
    ]) {
      const aggregator = new UsageAggregator({
        timeZone: "UTC",
        sinceDay: "2026-08-01",
        untilDay: "2026-08-31",
        rates,
      });
      copies.forEach((copy, index) => aggregator.add(copy, `${index}.jsonl`));
      const result = aggregator.finish();
      const expected = aggregate([{ ...copies[0]!, ...merged }]).buckets[0];

      expect(result.buckets).toEqual([{ ...expected, sourcePath: "0.jsonl" }]);
    }
  });

  it("buckets by the day in the requested time zone", () => {
    const utc = aggregate([record()], "UTC");
    const losAngeles = aggregate([record()], "America/Los_Angeles");

    expect(utc.buckets[0]?.day).toBe("2026-08-07");
    expect(losAngeles.buckets[0]?.day).toBe("2026-08-06");
  });

  it("splits an hourly request into fixed buckets anchored to its exact start", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-07T02:40:13.944Z") }),
        record({ timestampMs: Date.parse("2026-08-07T03:40:13.944Z") }),
      ],
      "America/Los_Angeles",
      "hour",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.hourStart])).toEqual([
      ["2026-08-06", "2026-08-07T02:37:00.000Z"],
      ["2026-08-06", "2026-08-07T03:37:00.000Z"],
    ]);
  });

  it("keeps reported costs separate from cache savings coverage without a model rate", () => {
    const result = aggregate([record({ model: "kimi-k3" })]);

    expect(result.buckets[0]?.costUsd).toBe(0);
    expect(result.buckets[0]?.costSource).toBe("unpriced");
    expect(result.buckets[0]?.unpricedRecords).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);

    const reported = record({ model: "kimi-k3", reportedCostUsd: 2 });
    const rows = [reported, { ...reported, rateModel: "claude-fable-5" }];
    const options = { timeZone: "UTC", rates, sinceDay: "2026-08-01", untilDay: "2026-08-31" };
    const cached = new UsageAggregator(options);
    for (const entry of preAggregateFileRecords(rows, options).buckets) {
      cached.addPreAggregated(entry);
    }
    const direct = aggregate(rows).buckets;
    expect(cached.finish().buckets).toEqual(direct);
    expect(direct[0]).toMatchObject({
      costUsd: 4,
      unpricedRecords: 0,
      pricedCachedInputTokens: 1000,
      cacheSavingsUsd: expect.closeTo(0.009),
    });
  });

  it("folds a mapped model into its target and prices it there", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelAliases: resolveModelAliases({ "example-preview": "claude-fable-5" }),
      rateModel: () => "claude-fable",
    });
    aggregator.add(record());
    aggregator.add(record({ model: "example-preview", rateModel: "example-preview-high" }));
    const result = aggregator.finish();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.model).toBe("claude-fable-5");
    expect(result.buckets[0]?.records).toBe(2);
    expect(result.buckets[0]?.costUsd).toBeCloseTo(0.00925, 9);
    expect(result.buckets[0]?.unpricedRecords).toBe(0);
  });

  it("keeps sessions when a file switches model and then returns", () => {
    const rows = [
      record(),
      record({ sessionId: "s2" }),
      record({ model: "other" }),
      record({ sessionId: "s3" }),
    ];
    const { buckets } = preAggregateFileRecords(rows, { rates, timeZone: "UTC" });
    expect(buckets.map((b) => [b.model, b.records, b.sessionIds])).toEqual([
      ["claude-fable-5", 3, ["session-a", "s2", "s3"]],
      ["other", 1, ["session-a"]],
    ]);
  });
});

describe("makeUsageDayFormatter", () => {
  it("reuses Intl results across a non-UTC day", () => {
    const dayStart = Date.UTC(2026, 9, 14);
    const timestamps = Array.from({ length: 96 }, (_, i) => dayStart + i * 15 * 60 * 1000 + 1000);
    const toDay = makeUsageDayFormatter("America/New_York");
    using format = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    const labels = timestamps.map(toDay);
    expect(new Set(labels)).toEqual(new Set(["2026-10-13", "2026-10-14"]));
    expect(format.mock.calls.length).toBeGreaterThan(0);
    expect(format.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("keeps exact labels when a clock rollback crosses back over midnight", () => {
    // St. John's fell back from 00:01 to 23:01 on 2010-11-07, re-entering November 6.
    const toDay = makeUsageDayFormatter("America/St_Johns");
    expect(toDay(Date.parse("2010-11-07T02:35:00Z"))).toBe("2010-11-06");
    expect(toDay(Date.parse("2010-11-07T02:00:00Z"))).toBe("2010-11-06");
    expect(toDay(Date.parse("2010-11-07T02:30:30Z"))).toBe("2010-11-07");
  });
});

describe("project and session rollups", () => {
  it("anchors a session to the directory it started in", () => {
    // Claude rewrites cwd when the agent changes directory mid-session, and a subagent
    // transcript (same session id, later records) may be read before the main one.
    const later = Date.parse("2026-08-07T09:00:00.000Z");
    const result = aggregate([
      record({ sessionId: "s1", projectPath: "/home/dev/repo/web/src", timestampMs: later }),
      record({ sessionId: "s1", projectPath: "/home/dev/repo" }),
      record({ sessionId: "s1", projectPath: "/home/dev/repo/packages/api", timestampMs: later }),
    ]);

    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]?.projectPath).toBe("/home/dev/repo");
    expect(result.projects[0]?.records).toBe(3);
    expect(result.sessions[0]?.projectPath).toBe("/home/dev/repo");
  });

  it("rolls usage up by project, keyed per provider", () => {
    const result = aggregate([
      record({ projectPath: "/home/dev/alpha", sessionId: "s1" }),
      record({ projectPath: "/home/dev/alpha", sessionId: "s2" }),
      record({ projectPath: "/home/dev/beta", sessionId: "s3" }),
    ]);

    expect(result.projects).toHaveLength(2);
    const alpha = result.projects.find((row) => row.projectPath === "/home/dev/alpha");
    expect(alpha?.records).toBe(2);
    expect(alpha?.sessions).toBe(2);
    // Every axis folds the same records, so project cost totals to bucket cost.
    const bucketCost = result.buckets.reduce((sum, row) => sum + row.costUsd, 0);
    const projectCost = result.projects.reduce((sum, row) => sum + row.costUsd, 0);
    expect(projectCost).toBeCloseTo(bucketCost, 10);
  });

  it("rolls usage up by session, spanning days and models", () => {
    const result = aggregate([
      record({
        sessionId: "long",
        model: "claude-fable-5",
        timestampMs: Date.parse("2026-08-05T10:00:00.000Z"),
      }),
      record({
        sessionId: "long",
        model: "claude-opus-5",
        timestampMs: Date.parse("2026-08-07T10:00:00.000Z"),
      }),
      // Out of order on purpose: the span must widen from both ends.
      record({
        sessionId: "long",
        model: "claude-fable-5",
        timestampMs: Date.parse("2026-08-03T10:00:00.000Z"),
      }),
    ]);

    expect(result.sessions).toHaveLength(1);
    const session = result.sessions[0];
    expect(session?.records).toBe(3);
    expect(session?.models).toEqual(["claude-fable-5", "claude-opus-5"]);
    expect(session?.firstDay).toBe("2026-08-03");
    expect(session?.lastDay).toBe("2026-08-07");
  });

  it("rolls pre-aggregated files up like their records", () => {
    const records = [
      record({ sessionId: "s1", projectPath: "/home/dev/repo" }),
      record({ sessionId: "s1", projectPath: "/home/dev/repo/web", model: "unpriced-model" }),
      record({
        sessionId: "s2",
        projectPath: "/home/dev/beta",
        timestampMs: Date.parse("2026-08-09T10:00:00.000Z"),
      }),
    ];
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
    });
    for (const bucket of preAggregateFileRecords(records, { timeZone: "UTC", rates }).buckets) {
      aggregator.addPreAggregated(bucket);
    }
    const { projects, sessions } = aggregate(records);
    expect(aggregator.finish()).toMatchObject({ projects, sessions });
    expect(projects.map((row) => row.projectPath).toSorted()).toEqual([
      "/home/dev/beta",
      "/home/dev/repo",
    ]);
  });

  it("keeps records with no declared project in their own row", () => {
    const result = aggregate([
      record({ sessionId: "s0", projectPath: "" }),
      record({ sessionId: "s1", projectPath: "/home/dev/a" }),
    ]);

    expect(result.projects.map((row) => row.projectPath).toSorted()).toEqual(["", "/home/dev/a"]);
  });

  it("excludes duplicate and out-of-window records from every axis", () => {
    const result = aggregate([
      record({ dedupeKey: "dup", sessionId: "s1" }),
      record({ dedupeKey: "dup", sessionId: "s1" }),
      record({ sessionId: "s2", timestampMs: Date.parse("2026-09-15T10:00:00.000Z") }),
    ]);

    // The dropped duplicate is counted once and the out-of-window record never
    // appears, so no session row exists for it.
    expect(result.sessions.map((row) => row.sessionId)).toEqual(["s1"]);
    expect(result.sessions[0]?.records).toBe(1);
  });
});
