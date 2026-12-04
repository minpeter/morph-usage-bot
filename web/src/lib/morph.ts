import type { MorphCounts, RateBucket } from "./types";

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
