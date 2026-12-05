import { compactCount, formatMoney, modelRowKey, monthModels, sumModels, totalUncachedTokens } from "@/lib/morph";
import type { MorphCounts, MorphModelUsage, MorphUsage } from "@/lib/types";

const tokens = compactCount;

function CacheShare({ counts }: { counts: MorphCounts }) {
  const pct = counts.inputTokens > 0 ? (counts.cachedInputTokens / counts.inputTokens) * 100 : 0;
  return <span className="tnum">{pct.toFixed(1)}%</span>;
}

function UsageTable({
  models,
  total,
  currency,
  emptyLabel,
}: {
  models: MorphModelUsage[];
  total: MorphCounts | null;
  currency: string;
  emptyLabel: string;
}) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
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
                {emptyLabel}
              </td>
            </tr>
          ) : (
            models.map((model) => (
              <tr key={modelRowKey(model)}>
                <td className="py-2.5 pr-4">
                  <div className="font-medium text-foreground">{model.model}</div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                    {model.includedInPlan ? "Included in Ultra" : formatMoney(model.spend, currency)}
                  </div>
                </td>
                <td className="px-3 py-2.5 text-right tnum">{model.requests.toLocaleString()}</td>
                <td className="px-3 py-2.5 text-right tnum">{tokens(totalUncachedTokens(model))}</td>
                <td className="px-3 py-2.5 text-right tnum">{tokens(model.cachedInputTokens)}</td>
                <td className="px-3 py-2.5 text-right tnum">{tokens(model.outputTokens)}</td>
                <td className="py-2.5 pl-3 text-right text-muted-foreground"><CacheShare counts={model} /></td>
              </tr>
            ))
          )}
        </tbody>
        {total && models.length > 0 && (
          <tfoot>
            <tr className="border-t border-border text-muted-foreground">
              <td className="pt-2.5 font-medium text-foreground">Total</td>
              <td className="px-3 pt-2.5 text-right tnum">{total.requests.toLocaleString()}</td>
              <td className="px-3 pt-2.5 text-right tnum">{tokens(totalUncachedTokens(total))}</td>
              <td className="px-3 pt-2.5 text-right tnum">{tokens(total.cachedInputTokens)}</td>
              <td className="px-3 pt-2.5 text-right tnum">{tokens(total.outputTokens)}</td>
              <td className="pt-2.5 pl-3 text-right"><CacheShare counts={total} /></td>
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

/** Exact per-model traffic. This never pretends to be a separate daily quota. */
export function MorphBreakdown({ usage }: { usage: MorphUsage }) {
  const allowance = usage.ultraDailyAllowance;
  const today = usage.days.find((d) => d.date === allowance?.date) ?? usage.days.at(-1) ?? null;
  const models = today?.models ?? [];
  const monthRollup = monthModels(usage);
  // Prefer the API aggregate when populated; fall back to summing the per-model rollup.
  const monthTotal = usage.total.requests > 0 ? usage.total : sumModels(monthRollup);
  const monthCachePct =
    monthTotal.inputTokens > 0 ? (monthTotal.cachedInputTokens / monthTotal.inputTokens) * 100 : null;
  const recentDays = [...usage.days].sort((a, b) => b.date.localeCompare(a.date));

  return (
    <section className="relative z-10 mt-6 space-y-4 border-t border-border/70 pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
          Usage today <span className="normal-case tracking-normal">· {today?.date ?? "—"} UTC</span>
        </h3>
        {allowance && (
          <p className="text-[11px] text-muted-foreground tnum">
            {formatMoney(allowance.spent, usage.currency)} used ·{" "}
            {formatMoney(Math.max(0, allowance.limit - allowance.spent), usage.currency)} left of{" "}
            {formatMoney(allowance.limit, usage.currency)}
          </p>
        )}
      </div>

      <UsageTable models={models} total={today} currency={usage.currency} emptyLabel="No model activity reported today." />

      <div className="space-y-2 border-t border-border/50 pt-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
            Month to date <span className="normal-case tracking-normal">· {usage.start} – {usage.end}</span>
          </h3>
          <p className="text-[11px] text-muted-foreground tnum">
            {monthTotal.requests.toLocaleString()} requests · {tokens(monthTotal.inputTokens)} input
            {monthCachePct !== null ? ` (${monthCachePct.toFixed(1)}% cached)` : ""} ·{" "}
            {tokens(monthTotal.outputTokens)} output · {formatMoney(monthTotal.spend, usage.currency)} actual spend
          </p>
        </div>
        <UsageTable models={monthRollup} total={monthTotal} currency={usage.currency} emptyLabel="No usage recorded in this period." />
      </div>

      {recentDays.length > 1 && (
        <div className="space-y-2 border-t border-border/50 pt-3">
          <h3 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
            Daily history <span className="normal-case tracking-normal">· {recentDays.length} days (UTC)</span>
          </h3>
          <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
            <table className="w-full min-w-[680px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border/60 text-[11px] text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">Date</th>
                  <th className="px-3 pb-2 text-right font-medium">Requests</th>
                  <th className="px-3 pb-2 text-right font-medium">Uncached input</th>
                  <th className="px-3 pb-2 text-right font-medium">Cached input</th>
                  <th className="px-3 pb-2 text-right font-medium">Output</th>
                  <th className="pb-2 pl-3 text-right font-medium">Cache share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {recentDays.map((day) => (
                  <tr key={day.date}>
                    <td className="py-2 pr-4 tnum">
                      <span className="font-medium text-foreground">{day.date}</span>
                      {day.date === today?.date && (
                        <span className="ml-1.5 text-[10px] text-muted-foreground">today</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right tnum">{day.requests.toLocaleString()}</td>
                    <td className="px-3 py-2 text-right tnum">{tokens(totalUncachedTokens(day))}</td>
                    <td className="px-3 py-2 text-right tnum">{tokens(day.cachedInputTokens)}</td>
                    <td className="px-3 py-2 text-right tnum">{tokens(day.outputTokens)}</td>
                    <td className="py-2 pl-3 text-right text-muted-foreground"><CacheShare counts={day} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
