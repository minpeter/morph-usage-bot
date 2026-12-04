import { expect, test } from "bun:test";
import { estimateDailyAllowanceSplit, listPriceCost, totalUncachedTokens } from "../src/lib/morph";
import type { MorphCounts, MorphModelUsage, MorphUsage } from "../src/lib/types";

function model(name: string, input: number, cached: number, output: number): MorphModelUsage {
  return {
    model: name,
    includedInPlan: true,
    spend: 0,
    requests: 1,
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
  };
}

function usage(spent: number, models: MorphModelUsage[]): MorphUsage {
  const total: MorphCounts = {
    spend: 0,
    requests: models.length,
    inputTokens: models.reduce((n, m) => n + m.inputTokens, 0),
    cachedInputTokens: models.reduce((n, m) => n + m.cachedInputTokens, 0),
    outputTokens: models.reduce((n, m) => n + m.outputTokens, 0),
  };
  return {
    account: "organization",
    currency: "USD",
    start: "2026-12-01",
    end: "2026-12-04",
    total,
    days: [{ date: "2026-12-04", models, ...total }],
    models,
    ultraDailyAllowance: {
      date: "2026-12-04",
      limit: 70,
      spent,
      resetsAt: "2026-12-05T00:00:00.000Z",
    },
  };
}

test("model allocation reconciles estimates to the exact official shared total", () => {
  const split = estimateDailyAllowanceSplit(usage(55.898635, [
    model("DeepSeek V4.1 Flash", 307_486_995, 302_342_656, 1_023_009),
    model("Kimi K3.1 Pro", 122_454_556, 118_235_648, 514_897),
  ]));
  expect(split).not.toBeNull();
  expect(split!.models).toHaveLength(2);
  expect(split!.models[1].fraction).toBeGreaterThan(split!.models[0].fraction);
  expect(split!.models[0].fraction + split!.models[1].fraction).toBeCloseTo(1);
  expect(split!.models.reduce((n, m) => n + m.allocatedUsd, 0)).toBeCloseTo(55.898635, 8);
  expect(split!.models.reduce((n, m) => n + m.limitPct, 0)).toBeCloseTo((55.898635 / 70) * 100, 8);
  expect(split!.remainingUsd).toBeCloseTo(70 - 55.898635, 8);
});

test("list-price cost separates uncached input, cached input, and output", () => {
  const value = listPriceCost(model("Kimi K3.1 Pro", 2000, 1000, 100));
  // 1000 * 1.375 + 1000 * 0.172 + 100 * 9, all divided by one million
  expect(value).toBeCloseTo(0.002447, 12);
});

test("unknown models and over-limit totals never invent prices or remaining quota", () => {
  expect(estimateDailyAllowanceSplit(usage(10, [model("New mystery model", 100, 50, 10)]))).toBeNull();
  const split = estimateDailyAllowanceSplit(usage(84, [model("Kimi K3.1 Pro", 1000, 500, 100)]));
  expect(split!.remainingUsd).toBe(0);
  expect(split!.models[0].allocatedUsd).toBe(84);
  expect(split!.models[0].limitPct).toBe(120);
});

test("zero spend and uncached token arithmetic stay finite", () => {
  const split = estimateDailyAllowanceSplit(usage(0, [
    model("DeepSeek V4.1 Flash", 1000, 750, 25),
    model("Kimi K3.1 Pro", 2000, 1000, 30),
  ]));
  expect(split!.models.every((m) => m.allocatedUsd === 0 && m.limitPct === 0)).toBe(true);
  expect(split!.remainingUsd).toBe(70);
  expect(totalUncachedTokens({ inputTokens: 5, cachedInputTokens: 9 } as MorphCounts)).toBe(0);
});
