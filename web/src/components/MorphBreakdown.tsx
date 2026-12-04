import { estimateDailyAllowanceSplit, totalUncachedTokens, type DailyAllowanceSplit } from "@/lib/morph";
import type { MorphCounts, MorphUsage } from "@/lib/types";

function tokens(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString();
}

function money(value: number): string {
  return `$${value.toFixed(2)}`;
}

function CacheShare({ counts }: { counts: MorphCounts }) {
  const pct = counts.inputTokens > 0 ? (counts.cachedInputTokens / counts.inputTokens) * 100 : 0;
  return <span className="tnum">{pct.toFixed(1)}%</span>;
}

const SEGMENT_COLORS = ["bg-foreground", "bg-foreground/45", "bg-foreground/25"];

function AllowanceComposition({ split }: { split: DailyAllowanceSplit }) {
  const scale = Math.max(split.limitUsd, split.spentUsd, 1);
  const description = [
    ...split.models.map((m) => `${m.model} approximately ${money(m.allocatedUsd)} (${m.limitPct.toFixed(1)} percent)`),
    `Available ${money(split.remainingUsd)}`,
  ].join(", ");

  return (
    <div className="space-y-2.5 border-b border-border/60 pb-4">
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="text-xs font-medium text-foreground">Daily limit by model</h4>
        <span className="text-[11px] text-muted-foreground">Estimated allocation</span>
      </div>
      <div
        className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={`Estimated shared daily limit composition. ${description}`}
      >
        {split.models.map((model, i) => (
          <span
            key={model.model}
            className={SEGMENT_COLORS[i % SEGMENT_COLORS.length]}
            style={{ width: `${(model.allocatedUsd / scale) * 100}%` }}
          />
        ))}
        <span
          className="bg-foreground/[0.07] ring-1 ring-inset ring-border"
          style={{ width: `${(split.remainingUsd / scale) * 100}%` }}
        />
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[11px]">
        {split.models.map((model, i) => (
          <div
            key={model.model}
            className="flex items-center gap-1.5"
            title="Estimated from exact uncached/cached input and output token counts at public list prices, then reconciled to the official shared total."
          >
            <span className={`h-2 w-2 rounded-[2px] ${SEGMENT_COLORS[i % SEGMENT_COLORS.length]}`} aria-hidden="true" />
            <span className="text-muted-foreground">{model.model}</span>
            <span className="font-medium text-foreground tnum">≈{money(model.allocatedUsd)}</span>
            <span className="text-muted-foreground tnum">{model.limitPct.toFixed(1)}%</span>
          </div>
        ))}
        <div className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-[2px] bg-foreground/[0.07] ring-1 ring-inset ring-border" aria-hidden="true" />
          <span className="text-muted-foreground">Available</span>
          <span className="font-medium text-foreground tnum">{money(split.remainingUsd)}</span>
        </div>
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">
        Model shares are estimated from token counts and public list prices, then normalized to the official shared total. They are not separate official model quotas.
      </p>
    </div>
  );
}

/**
 * Model usage is deliberately separate from the allowance quota: every Ultra
 * model shares the same daily USD-equivalent limit, so repeating that percentage
 * per model would invent two independent budgets where only one exists.
 */
export function MorphBreakdown({ usage }: { usage: MorphUsage }) {
  const allowance = usage.ultraDailyAllowance;
  const today = usage.days.find((d) => d.date === allowance?.date) ?? usage.days.at(-1) ?? null;
  const models = today?.models ?? [];
  const split = estimateDailyAllowanceSplit(usage);

  return (
    <section className="relative z-10 mt-6 space-y-4 border-t border-border/70 pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
          Usage today <span className="normal-case tracking-normal">· {today?.date ?? "—"} UTC</span>
        </h3>
        {allowance && (
          <p className="text-[11px] text-muted-foreground tnum">
            {money(allowance.spent)} used · {money(Math.max(0, allowance.limit - allowance.spent))} left of{" "}
            {money(allowance.limit)}
          </p>
        )}
      </div>

      {split && <AllowanceComposition split={split} />}

      <div className="overflow-x-auto">
        <table className="w-full min-w-[680px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-border/60 text-[11px] text-muted-foreground">
              <th className="pb-2 pr-4 font-medium">Model</th>
              <th className="px-3 pb-2 text-right font-medium">Requests</th>
              <th className="px-3 pb-2 text-right font-medium" title="Input tokens minus cached input tokens">
                Uncached input
              </th>
              <th className="px-3 pb-2 text-right font-medium">Cached input</th>
              <th className="px-3 pb-2 text-right font-medium">Output</th>
              <th className="pb-2 pl-3 text-right font-medium">Cache share</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {models.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-4 text-muted-foreground">
                  No model activity reported today.
                </td>
              </tr>
            ) : (
              models.map((model) => (
                <tr key={`${model.model}-${model.includedInPlan}`}>
                  <td className="py-2.5 pr-4">
                    <div className="font-medium text-foreground">{model.model}</div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      {model.includedInPlan ? "Included in Ultra" : money(model.spend)}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-right tnum">{model.requests.toLocaleString()}</td>
                  <td className="px-3 py-2.5 text-right tnum">
                    {tokens(totalUncachedTokens(model))}
                  </td>
                  <td className="px-3 py-2.5 text-right tnum">{tokens(model.cachedInputTokens)}</td>
                  <td className="px-3 py-2.5 text-right tnum">{tokens(model.outputTokens)}</td>
                  <td className="py-2.5 pl-3 text-right text-muted-foreground">
                    <CacheShare counts={model} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
          {today && models.length > 0 && (
            <tfoot>
              <tr className="border-t border-border text-muted-foreground">
                <td className="pt-2.5 font-medium text-foreground">Total</td>
                <td className="px-3 pt-2.5 text-right tnum">{today.requests.toLocaleString()}</td>
                <td className="px-3 pt-2.5 text-right tnum">
                  {tokens(totalUncachedTokens(today))}
                </td>
                <td className="px-3 pt-2.5 text-right tnum">{tokens(today.cachedInputTokens)}</td>
                <td className="px-3 pt-2.5 text-right tnum">{tokens(today.outputTokens)}</td>
                <td className="pt-2.5 pl-3 text-right"><CacheShare counts={today} /></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-[11px] text-muted-foreground">
        <span>
          Month to date · {usage.start} – {usage.end}
        </span>
        <span className="tnum">
          {usage.total.requests.toLocaleString()} requests · {tokens(usage.total.outputTokens)} output ·{" "}
          {money(usage.total.spend)} actual spend
        </span>
      </div>
    </section>
  );
}
