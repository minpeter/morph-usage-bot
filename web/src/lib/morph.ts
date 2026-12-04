import { fmtDeltaCompact } from "./format";
import type {
  AccountRateLimits,
  ModelRateLimitSample,
  MorphCounts,
  MorphModelUsage,
  MorphUsage,
  RateBucket,
  RateBurst,
} from "./types";

export function compactCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString();
}

/** Consistent currency formatting ($0.00, $3.24, $70.00 for USD). */
export function formatMoney(value: number, currency = "USD"): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  const formatted = value.toFixed(2);
  if (!currency || currency.toUpperCase() === "USD") return `$${formatted}`;
  return `${formatted} ${currency}`.trim();
}

export function burstPct(burst: RateBurst): number | null {
  if (burst.limit === null || burst.remaining === null || burst.limit <= 0) return null;
  return Math.min(100, Math.max(0, (burst.remaining / burst.limit) * 100));
}

export function burstIsDepleted(burst: RateBurst): boolean {
  return burst.remaining === 0;
}

/** A depleted reserve refills at reset_secs; an active one expires into the per-minute counter. */
export function burstRefillSecs(burst: RateBurst, sampledAt: number, nowSec: number): number | null {
  if (burst.reset_secs === null || burst.state !== "refilling") return null;
  return Math.max(0, sampledAt + burst.reset_secs - nowSec);
}

export function latestSampleTime(samples: ModelRateLimitSample[]): number {
  return Math.max(0, ...samples.map((s) => s.sampled_at));
}

export function retryHint(sample: ModelRateLimitSample, nowSec: number): string | null {
  if (sample.retry_after_secs === null || !["limited", "daily_limit", "capacity"].includes(sample.status)) {
    return null;
  }
  if (sample.status === "daily_limit") {
    const left = Math.max(0, sample.sampled_at + sample.retry_after_secs - nowSec);
    return left > 0 ? `Resets in ${fmtDeltaCompact(left)}` : "Resets soon";
  }
  if (sample.status === "limited") {
    const left = Math.max(0, sample.sampled_at + sample.retry_after_secs - nowSec);
    return left >= 60 ? `Retry-After ${fmtDeltaCompact(left)}` : `Retry-After ${left}s`;
  }
  // Server 429 backoff is not proof of recovery: do not repeat a misleading countdown.
  return `Backoff ${sample.retry_after_secs}s suggested · next sample in 30s`;
}

export function rateStatusLabel(sample: ModelRateLimitSample): string {
  switch (sample.status) {
    case "ok": return "Available";
    case "daily_limit": return "Daily budget reached";
    case "capacity": return "Upstream unavailable";
    case "limited": return "Your rate limit reached";
    case "partial": return "Limits partially reported";
    case "error": return "Probe failed";
    default: return sample.status || "Unknown";
  }
}

/** Name the depleted burst reserve(s); null when both reserves still hold capacity. */
export function depletedBurstLabel(sample: ModelRateLimitSample): string | null {
  const empty: string[] = [];
  if (burstIsDepleted(sample.input.burst)) empty.push("Input");
  if (burstIsDepleted(sample.output.burst)) empty.push("Output");
  return empty.length > 0 ? empty.join(" & ") : null;
}

/** Pick the freshest sample that actually reported account-wide rate-limit windows. */
export function pickAccountRateLimits(
  samples: ModelRateLimitSample[]
): { account: AccountRateLimits; sampledAt: number } | null {
  const newestFirst = [...samples].sort((a, b) => b.sampled_at - a.sampled_at);
  for (const sample of newestFirst) {
    const { requests, tokens } = sample.account;
    if (
      requests.limit !== null ||
      requests.remaining !== null ||
      tokens.limit !== null ||
      tokens.remaining !== null
    ) {
      return { account: sample.account, sampledAt: sample.sampled_at };
    }
  }
  return null;
}

export function modelRowKey(model: MorphModelUsage): string {
  return `${model.model}-${model.includedInPlan ? "included" : "billed"}`;
}

/**
 * The API can return an empty top-level `models` array while `days` still carries
 * per-model activity. Roll the days up so the month-to-date table never claims
 * "no usage" next to populated totals.
 */
export function monthModels(usage: MorphUsage): MorphModelUsage[] {
  if (usage.models.length > 0) return usage.models;
  const rolled = new Map<string, MorphModelUsage>();
  for (const day of usage.days) {
    for (const model of day.models) {
      const key = modelRowKey(model);
      const entry = rolled.get(key);
      if (!entry) {
        rolled.set(key, { ...model });
        continue;
      }
      entry.spend += model.spend;
      entry.requests += model.requests;
      entry.inputTokens += model.inputTokens;
      entry.cachedInputTokens += model.cachedInputTokens;
      entry.outputTokens += model.outputTokens;
    }
  }
  return [...rolled.values()].sort((a, b) => b.inputTokens - a.inputTokens);
}

/** Sum a set of per-model rows, used when the aggregate `total` is absent. */
export function sumModels(models: MorphModelUsage[]): MorphCounts {
  return models.reduce<MorphCounts>(
    (acc, m) => ({
      spend: acc.spend + m.spend,
      requests: acc.requests + m.requests,
      inputTokens: acc.inputTokens + m.inputTokens,
      cachedInputTokens: acc.cachedInputTokens + m.cachedInputTokens,
      outputTokens: acc.outputTokens + m.outputTokens,
    }),
    { spend: 0, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
  );
}

/** Exact tokens consumed in the sampled per-minute window. */
export function usedTokens(bucket: RateBucket): number | null {
  if (bucket.limit === null || bucket.remaining === null) return null;
  return Math.max(0, bucket.limit - bucket.remaining);
}

/** Utilization in the current minute, independent of the separate daily cap. */
export function utilizationPct(bucket: RateBucket): number | null {
  const used = usedTokens(bucket);
  if (used === null || !bucket.limit || bucket.limit <= 0) return null;
  return Math.min(999, (used / bucket.limit) * 100);
}

/** A direct (not estimated) token total for the exact usage table. */
export function totalUncachedTokens(counts: MorphCounts): number {
  return Math.max(0, counts.inputTokens - counts.cachedInputTokens);
}
