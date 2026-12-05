import { useState } from "react";
import { compactCount, formatMoney, modelRowKey, monthModels, sumModels, totalUncachedTokens } from "@/lib/morph";
import type { MorphCounts, MorphDayUsage, MorphModelUsage, MorphUsage } from "@/lib/types";

const tokens = compactCount;

function CacheShare({ counts }: { counts: MorphCounts }) {
  const pct = counts.inputTokens > 0 ? (counts.cachedInputTokens / counts.inputTokens) * 100 : 0;
  return <span className="tnum">{pct.toFixed(1)}%</span>;
}

function RequestTrace({ values, label }: { values: number[]; label: string }) {
  if (!values.length) return null;
  const peak = Math.max(1, ...values);
  const points = values.map((v, i) => [3 + i / Math.max(1, values.length - 1) * 84, 23 - v / peak * 20]);
  const end = points[points.length - 1];
  return <svg className="request-trace" viewBox="0 0 90 26" role="img" aria-label={label}>
    <title>{label}</title>
    <path d="M 2 24 H 88" stroke="var(--border)" />
    <polyline points={points.map(p => p.join(",")).join(" ")} fill="none" stroke="currentColor" strokeWidth="1.8" />
    <circle cx={end[0]} cy={end[1]} r="2.5" fill="currentColor" />
  </svg>;
}

function UsageTable({
  models,
  days,
  total,
  currency,
  emptyLabel,
}: {
  models: MorphModelUsage[];
  days: MorphDayUsage[];
  total: MorphCounts | null;
  currency: string;
  emptyLabel: string;
}) {
  return (
    <>
    <div className="mobile-usage">
      <div className="mobile-usage-heading"><span>Model</span><span>Requests</span></div>
      {models.length === 0 && <p>{emptyLabel}</p>}
      {models.map(model => <details key={modelRowKey(model)}>
        <summary><span>{model.model}</span><strong>{model.requests.toLocaleString()}</strong></summary>
        <dl>
          <dt>Spend</dt><dd>{model.includedInPlan ? "Included in Ultra" : formatMoney(model.spend, currency)}</dd>
          <dt>Uncached input</dt><dd>{tokens(totalUncachedTokens(model))}</dd>
          <dt>Cached input</dt><dd>{tokens(model.cachedInputTokens)}</dd>
          <dt>Output</dt><dd>{tokens(model.outputTokens)}</dd>
          <dt>Cache share</dt><dd><CacheShare counts={model} /></dd>
          {days.length > 0 && <><dt>Request trend</dt><dd><RequestTrace label="Daily requests" values={days.map(d => d.models.find(m => modelRowKey(m) === modelRowKey(model))?.requests ?? 0)} /></dd></>}
        </dl>
      </details>)}
      {total && models.length > 0 && <div className="mobile-usage-total"><strong>Total</strong><strong>{total.requests.toLocaleString()}</strong></div>}
    </div>
    <div className="table-scroll" role="region" tabIndex={0} aria-label="Scrollable usage table">
      <table className="w-full min-w-[680px] border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-border/60 text-xs text-muted-foreground">
            <th className="pb-2 pr-4 font-medium">Model</th>
            {days.length > 0 && <th className="px-3 pb-2 text-right font-medium">Request trend</th>}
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
              <td colSpan={days.length ? 7 : 6} className="py-4 text-muted-foreground">
                {emptyLabel}
              </td>
            </tr>
          ) : (
            models.map((model) => (
              <tr key={modelRowKey(model)}>
                <td className="py-2.5 pr-4">
                  <div className="font-medium text-foreground">{model.model}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {model.includedInPlan ? "Included in Ultra" : formatMoney(model.spend, currency)}
                  </div>
                </td>
                {days.length > 0 && <td><RequestTrace label={`${model.model} daily requests, ${days[0]?.date} to ${days.at(-1)?.date}`}
                  values={days.map(day => day.models.find(m => modelRowKey(m) === modelRowKey(model))?.requests ?? 0)} /></td>}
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
              {days.length > 0 && <td><RequestTrace values={days.map(d => d.requests)} label="Daily requests across all models" /></td>}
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
    </>
  );
}

/** Exact per-model traffic. This never pretends to be a separate daily quota. */
export function MorphBreakdown({ usage }: { usage: MorphUsage }) {
  const [period, setPeriod] = useState<"day" | "month">("day");
  const allowance = usage.ultraDailyAllowance;
  const dayDate = allowance?.date ?? new Date().toISOString().slice(0, 10);
  const today = usage.days.find(d => d.date === dayDate) ?? null;
  const models = today?.models ?? [];
  const monthRollup = monthModels(usage);
  // Prefer the API aggregate when populated; fall back to summing the per-model rollup.
  const monthTotal = usage.total.requests > 0 ? usage.total : sumModels(monthRollup);
  const days = [...usage.days].sort((a, b) => a.date.localeCompare(b.date));
  const recentDays = [...days].reverse();

  return (
    <div className="breakdown">
      <article className="register">
        <div className="usage-period">
          <h3>Model usage</h3>
          <div role="group" aria-label="Usage period">
            <button aria-pressed={period === "day"} onClick={() => setPeriod("day")}>Today</button>
            <button aria-pressed={period === "month"} onClick={() => setPeriod("month")}>Month to date</button>
          </div>
        </div>
        <p className="period-date">{period === "day" ? dayDate : usage.start + " – " + usage.end} UTC</p>
        <UsageTable days={period === "day" ? [] : days} models={period === "day" ? models : monthRollup}
          total={period === "day" ? today : monthTotal} currency={usage.currency}
          emptyLabel="No model activity reported in this period." />
      </article>

      {recentDays.length > 0 && (
        <details className="register">
          <summary className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
            Daily history <span className="normal-case tracking-normal">· {recentDays.length} days (UTC)</span>
          </summary>
          <RequestTrace values={days.map(d => d.requests)} label="Daily request history, oldest to newest" />
          <div className="table-scroll" role="region" tabIndex={0} aria-label="Scrollable usage table">
            <table className="w-full min-w-[680px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border/60 text-xs text-muted-foreground">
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
                        <span className="ml-1.5 text-xs text-muted-foreground">today</span>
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
        </details>
      )}
    </div>
  );
}
