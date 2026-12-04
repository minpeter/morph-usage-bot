import type { MorphCounts, MorphModelUsage, MorphUsage } from "./types";

export interface ModelAllowanceShare {
  model: string;
  /** Raw list-price cost before reconciliation to the official shared total. */
  rawCostUsd: number;
  /** Share of the model's raw cost among all priced models (0–1). */
  fraction: number;
  /** Official shared spend apportioned by `fraction`. This is an estimate. */
  allocatedUsd: number;
  /** Allocated USD as a percentage of the shared daily limit. */
  limitPct: number;
}

export interface DailyAllowanceSplit {
  limitUsd: number;
  spentUsd: number;
  remainingUsd: number;
  models: ModelAllowanceShare[];
}

// Per-million-token list prices from https://www.morphllm.com/api/models/json.
// The account usage response uses dashboard names rather than API model IDs.
// Only mappings for included Ultra models are intentional: an unknown model
// must not produce an invented per-model monetary allocation.
const PRICING: { match: RegExp; prompt: number; cached: number; completion: number }[] = [
  { match: /deepseek v4\.1 flash 1017/i, prompt: 0.059, cached: 0.005, completion: 0.52 },
  { match: /deepseek v4\.1 flash/i, prompt: 0.045, cached: 0.004, completion: 0.4 },
  { match: /kimi k3\.1(?: pro)?/i, prompt: 1.375, cached: 0.172, completion: 9 },
];

export function listPriceCost(model: MorphModelUsage): number | null {
  const pricing = PRICING.find((p) => p.match.test(model.model));
  if (!pricing) return null;
  const uncached = Math.max(0, model.inputTokens - model.cachedInputTokens);
  return (
    (uncached * pricing.prompt + model.cachedInputTokens * pricing.cached + model.outputTokens * pricing.completion) /
    1_000_000
  );
}

/**
 * Estimate the model composition of the official shared daily allowance.
 *
 * Morph does not expose per-model Ultra allowance spend. Its per-model `spend`
 * is actual billed spend ($0 when included), not daily-limit consumption. We
 * therefore apportion the OFFICIAL total by each model's relative list-price
 * token cost. The chart must always identify these values as estimates.
 * Unknown models return null rather than receiving fabricated prices.
 */
export function estimateDailyAllowanceSplit(usage: MorphUsage): DailyAllowanceSplit | null {
  const allowance = usage.ultraDailyAllowance;
  if (!allowance || !Number.isFinite(allowance.limit) || allowance.limit <= 0) return null;
  const today = usage.days.find((d) => d.date === allowance.date) ?? usage.days.at(-1);
  if (!today || today.models.length === 0) return null;

  const priced = today.models.map((model) => ({ model, rawCostUsd: listPriceCost(model) }));
  if (priced.some((p) => p.rawCostUsd === null)) return null;
  const totalRaw = priced.reduce((sum, p) => sum + (p.rawCostUsd ?? 0), 0);
  const spent = Math.max(0, allowance.spent);

  // If all list prices are zero-cost usage, no monetary apportionment is
  // meaningful; an exact shared total of zero is still useful to display.
  const models = priced.map(({ model, rawCostUsd }) => {
    const fraction = totalRaw > 0 ? (rawCostUsd ?? 0) / totalRaw : 1 / priced.length;
    const allocatedUsd = spent * fraction;
    return {
      model: model.model,
      rawCostUsd: rawCostUsd ?? 0,
      fraction,
      allocatedUsd,
      limitPct: (allocatedUsd / allowance.limit) * 100,
    };
  });

  return {
    limitUsd: allowance.limit,
    spentUsd: spent,
    remainingUsd: Math.max(0, allowance.limit - spent),
    models,
  };
}

/** A direct (not estimated) token total for accessible chart descriptions. */
export function totalUncachedTokens(counts: MorphCounts): number {
  return Math.max(0, counts.inputTokens - counts.cachedInputTokens);
}
