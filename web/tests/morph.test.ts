import { expect, test } from "bun:test";
import {
  burstIsDepleted,
  burstPct,
  burstRefillSecs,
  compactCount,
  depletedBurstLabel,
  formatMoney,
  latestSampleTime,
  modelRowKey,
  monthModels,
  pickAccountRateLimits,
  rateStatusLabel,
  retryHint,
  sumModels,
  totalUncachedTokens,
  usedTokens,
  utilizationPct,
} from "../src/lib/morph";
import type {
  ModelRateLimitSample,
  MorphCounts,
  MorphModelUsage,
  MorphUsage,
  RateBucket,
  RateBurst,
  RateWindow,
} from "../src/lib/types";

function burst(overrides: Partial<RateBurst> = {}): RateBurst {
  return { state: null, limit: null, remaining: null, reset_secs: null, ...overrides };
}

function bucket(limit: number | null, remaining: number | null, reserve: Partial<RateBurst> = {}): RateBucket {
  return { limit, remaining, burst: burst(reserve) };
}

function window(limit: number | null, remaining: number | null, reset_secs: number | null = 51): RateWindow {
  return { limit, remaining, reset_secs };
}

function sample(overrides: Partial<ModelRateLimitSample> = {}): ModelRateLimitSample {
  return {
    key: "kimi",
    model: "Kimi K3.1 Pro",
    api_id: "kimi-latest",
    sampled_at: 1_000,
    status: "ok",
    error: null,
    retry_after_secs: null,
    input: bucket(24_290, 24_200, { state: "refilling", limit: 72_870, remaining: 0, reset_secs: 2_122 }),
    output: bucket(6_162, 4_490, { state: "active", limit: 18_486, remaining: 17_144, reset_secs: 131 }),
    account: { requests: window(1_000, 997), tokens: window(10_000_000, 9_867_761) },
    ...overrides,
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

test("burst reserve reports depletion, share, and only counts refills while refilling", () => {
  const refilling = burst({ state: "refilling", limit: 72_870, remaining: 0, reset_secs: 2_122 });
  expect(burstIsDepleted(refilling)).toBe(true);
  expect(burstPct(refilling)).toBe(0);
  expect(burstRefillSecs(refilling, 1_000, 1_000)).toBe(2_122);
  expect(burstRefillSecs(refilling, 1_000, 2_500)).toBe(622);
  expect(burstRefillSecs(refilling, 1_000, 9_999)).toBe(0);

  const active = burst({ state: "active", limit: 18_486, remaining: 17_144, reset_secs: 131 });
  expect(burstIsDepleted(active)).toBe(false);
  expect(burstPct(active)).toBeCloseTo((17_144 / 18_486) * 100, 8);
  expect(burstRefillSecs(active, 1_000, 1_000)).toBeNull();

  expect(burstPct(burst({ state: "ready", limit: null, remaining: null }))).toBeNull();
  expect(burstPct(burst({ state: "ready", limit: 0, remaining: 5 }))).toBeNull();
});

test("a depleted reserve is named so the card can explain it", () => {
  expect(depletedBurstLabel(sample())).toBe("Input");
  expect(depletedBurstLabel(sample({
    input: bucket(24_290, 24_200, { state: "ready", limit: 72_870, remaining: 72_870 }),
  }))).toBeNull();
  expect(depletedBurstLabel(sample({
    input: bucket(24_290, 24_200, { state: "ready", limit: 72_870, remaining: 72_870 }),
    output: bucket(6_162, 0, { state: "refilling", limit: 18_486, remaining: 0, reset_secs: 60 }),
  }))).toBe("Output");
  expect(depletedBurstLabel(sample({
    output: bucket(6_162, 0, { state: "refilling", limit: 18_486, remaining: 0, reset_secs: 60 }),
  }))).toBe("Input & Output");
});

test("status labels separate daily budget, per-minute limits, and upstream outages", () => {
  expect(rateStatusLabel(sample())).toBe("Available");
  expect(rateStatusLabel(sample({ status: "daily_limit" }))).toBe("Daily budget reached");
  expect(rateStatusLabel(sample({ status: "capacity" }))).toBe("Upstream unavailable");
  expect(rateStatusLabel(sample({ status: "limited" }))).toBe("Your rate limit reached");
  expect(rateStatusLabel(sample({ status: "partial" }))).toBe("Limits partially reported");
  expect(rateStatusLabel(sample({ status: "error" }))).toBe("Probe failed");
});

test("retry hints format daily resets, rate-limit countdowns, and capacity backoffs cleanly", () => {
  const daily = sample({ status: "daily_limit", retry_after_secs: 39_977 });
  expect(retryHint(daily, 1_000)).toBe("Expected reset in 11h06m");
  expect(retryHint(daily, 50_000)).toBe("Awaiting next check");

  const limited = sample({ status: "limited", retry_after_secs: 10 });
  expect(retryHint(limited, 1_000)).toBe("Retry in 10s");
  expect(retryHint(limited, 1_005)).toBe("Retry in 5s");
  expect(retryHint(limited, 1_010)).toBe("Awaiting next check");

  const capacity = sample({ status: "capacity", retry_after_secs: 10 });
  expect(retryHint(capacity, 1_000)).toBe("Retry in 10s");
  expect(retryHint(capacity, 1_005)).toBe("Retry in 5s");
  expect(retryHint(capacity, 1_011)).toBe("Awaiting next check");

  expect(retryHint(sample(), 1_000)).toBeNull();
  expect(retryHint(sample({ status: "capacity", retry_after_secs: null }), 1_000)).toBeNull();
});

test("pickAccountRateLimits selects the newest sample with non-null account ceilings", () => {
  const emptyAccount = { requests: window(null, null, null), tokens: window(null, null, null) };
  const olderValid = sample({ key: "kimi", sampled_at: 1_010 });
  const newerEmpty = sample({ key: "deepseek", sampled_at: 1_050, account: emptyAccount });
  const picked = pickAccountRateLimits([olderValid, newerEmpty]);
  expect(picked).toEqual({ account: olderValid.account, sampledAt: 1_010 });
  expect(pickAccountRateLimits([newerEmpty])).toBeNull();
  expect(latestSampleTime([olderValid, newerEmpty])).toBe(1_050);
  expect(latestSampleTime([])).toBe(0);
});

test("starting a fresh account limit window does not imply zero remaining", () => {
  const fresh = window(1_000, null, null);
  expect(fresh.remaining).toBeNull();
  expect(compactCount(fresh.remaining)).toBe("—");
});

test("money formatting stays consistent across zero, sub-dollar, and full balances", () => {
  expect(formatMoney(3.236)).toBe("$3.24");
  expect(formatMoney(0.6)).toBe("$0.60");
  expect(formatMoney(66.76)).toBe("$66.76");
  expect(formatMoney(70)).toBe("$70.00");
  expect(formatMoney(0)).toBe("$0.00");
  expect(formatMoney(12.5, "EUR")).toBe("12.50 EUR");
  expect(formatMoney(-1)).toBe("—");
  expect(formatMoney(Number.NaN)).toBe("—");
});

test("compact counts round-trip the header and MTD magnitudes", () => {
  expect(compactCount(1_093_998_730)).toBe("1.09B");
  expect(compactCount(9_867_761)).toBe("9.9M");
  expect(compactCount(24_290)).toBe("24.3K");
  expect(compactCount(999)).toBe("999");
});

test("model rows stay unique when billing status differs", () => {
  const included = { model: "Kimi K3.1 Pro", includedInPlan: true };
  const billed = { model: "Kimi K3.1 Pro", includedInPlan: false };
  expect(modelRowKey(included as never)).not.toBe(modelRowKey(billed as never));
});

function usage(overrides: Partial<MorphUsage> = {}): MorphUsage {
  const empty = { spend: 0, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  return {
    account: "organization",
    currency: "USD",
    start: "2026-12-01",
    end: "2026-12-04",
    total: { ...empty },
    days: [],
    models: [],
    ultraDailyAllowance: null,
    ...overrides,
  };
}

function modelRow(name: string, requests: number, input: number, cached: number): MorphModelUsage {
  return {
    model: name,
    includedInPlan: true,
    spend: 0,
    requests,
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: 10,
  };
}

test("an empty top-level models array still yields month rows from days", () => {
  const data = usage({
    days: [
      { ...modelRow("Kimi K3.1 Pro", 3, 300, 100), date: "2026-12-01", models: [modelRow("Kimi K3.1 Pro", 3, 300, 100)] },
      { ...modelRow("Kimi K3.1 Pro", 2, 200, 50), date: "2026-12-02", models: [modelRow("Kimi K3.1 Pro", 2, 200, 50)] },
      { ...modelRow("DeepSeek V4.1 Flash", 1, 900, 0), date: "2026-12-02", models: [modelRow("DeepSeek V4.1 Flash", 1, 900, 0)] },
    ],
  });
  const rows = monthModels(data);
  const kimi = rows.find((r) => r.model === "Kimi K3.1 Pro");
  expect(rows.length).toBe(2);
  expect(kimi?.requests).toBe(5);
  expect(kimi?.inputTokens).toBe(500);
  expect(kimi?.cachedInputTokens).toBe(150);
  expect(rows[0].model).toBe("DeepSeek V4.1 Flash"); // sorted by input volume
  expect(sumModels(rows).requests).toBe(6);
  expect(sumModels(rows).inputTokens).toBe(1_400);
});

test("the API aggregate wins when it is populated", () => {
  const data = usage({ models: [modelRow("Kimi K3.1 Pro", 99, 9_900, 0)] });
  expect(monthModels(data)).toEqual(data.models);
});

test("month rollup never fabricates rows from an empty history", () => {
  expect(monthModels(usage())).toEqual([]);
  expect(sumModels([])).toEqual({ spend: 0, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
});
