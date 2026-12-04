import { expect, test } from "bun:test";
import { totalUncachedTokens, usedTokens, utilizationPct } from "../src/lib/morph";
import type { MorphCounts, RateBucket } from "../src/lib/types";

function bucket(limit: number | null, remaining: number | null): RateBucket {
  return {
    limit,
    remaining,
    burst: { state: null, limit: null, remaining: null, reset_secs: null },
  };
}

test("current-minute used tokens and utilization come from official remaining headers", () => {
  const input = bucket(24_290, 23_815);
  expect(usedTokens(input)).toBe(475);
  expect(utilizationPct(input)).toBeCloseTo((475 / 24_290) * 100, 8);

  const output = bucket(6_162, 6_162);
  expect(usedTokens(output)).toBe(0);
  expect(utilizationPct(output)).toBe(0);
});

test("missing capacity samples never become fabricated zero usage", () => {
  for (const sample of [bucket(400_000, null), bucket(null, 400_000), bucket(null, null)]) {
    expect(usedTokens(sample)).toBeNull();
    expect(utilizationPct(sample)).toBeNull();
  }
  expect(utilizationPct(bucket(0, 0))).toBeNull();
});

test("fully used and reset buckets read correctly", () => {
  expect(usedTokens(bucket(70_000, 0))).toBe(70_000);
  expect(utilizationPct(bucket(70_000, 0))).toBe(100);
  expect(usedTokens(bucket(24_290, 24_290))).toBe(0);
});

test("exact daily usage table still separates uncached input", () => {
  expect(totalUncachedTokens({ inputTokens: 1000, cachedInputTokens: 750 } as MorphCounts)).toBe(250);
  expect(totalUncachedTokens({ inputTokens: 5, cachedInputTokens: 9 } as MorphCounts)).toBe(0);
});
