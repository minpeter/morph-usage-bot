import type { ModelRateLimitSample, RateBucket } from "@/lib/types";
import { usedTokens, utilizationPct } from "@/lib/morph";
import { cn } from "@/lib/utils";
import { fmtDeltaCompact } from "@/lib/format";

function compact(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString();
}

function Meter({ bucket, label }: { bucket: RateBucket; label: string }) {
  const used = usedTokens(bucket);
  const usedPct = utilizationPct(bucket);
  const known = used !== null && usedPct !== null;
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[11px]">
        <span className="text-muted-foreground">{label}</span>
        <span className="tnum">
          {known ? (
            <>
              <span className="font-medium text-foreground">{compact(used)} used</span>
              <span className="text-muted-foreground"> · {compact(bucket.remaining)} left</span>
            </>
          ) : (
            <span className="text-muted-foreground">remaining unavailable</span>
          )}
          <span className="text-muted-foreground"> / {compact(bucket.limit)}/min</span>
        </span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-muted"
        role="meter"
        aria-label={`${label} used in the sampled minute`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={known ? Math.min(100, Math.round(usedPct)) : undefined}
      >
        <div
          className={cn(
            "h-full rounded-full",
            known ? (usedPct >= 80 ? "bg-amber-600 dark:bg-amber-500" : "bg-foreground/70") : "bg-transparent"
          )}
          style={{ width: known ? `${Math.min(100, usedPct)}%` : 0 }}
        />
      </div>
      <div className="flex justify-end text-[10px] text-muted-foreground tnum">
        {known ? `${usedPct.toFixed(usedPct >= 10 ? 1 : 2)}% used` : "live remaining not reported"}
      </div>
    </div>
  );
}

function BurstLine({ bucket, label, sample, nowSec }: { bucket: RateBucket; label: string; sample: ModelRateLimitSample; nowSec: number }) {
  const burst = bucket.burst;
  if (!burst.state && burst.limit === null && burst.remaining === null) return null;
  const resetLeft = burst.reset_secs === null ? null : sample.sampled_at + burst.reset_secs - nowSec;
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
      <span>{label} burst</span>
      <span className="tnum">
        <span className={cn(burst.state === "active" && "text-amber-700 dark:text-amber-400")}>{burst.state ?? "unknown"}</span>
        {" · "}{compact(burst.remaining)} / {compact(burst.limit)} left
        {resetLeft !== null && resetLeft > 0 ? ` · full in ${fmtDeltaCompact(resetLeft)}` : ""}
      </span>
    </div>
  );
}

function ModelLimits({ sample, nowSec }: { sample: ModelRateLimitSample; nowSec: number }) {
  const age = Math.max(0, nowSec - sample.sampled_at);
  const retryLeft = sample.retry_after_secs === null ? null : sample.sampled_at + sample.retry_after_secs - nowSec;
  const statusLabel = sample.status === "capacity" ? "capacity limited" : sample.status === "limited" ? "rate limited" : sample.status;
  const statusColor = sample.status === "ok"
    ? "bg-emerald-600 dark:bg-emerald-500"
    : sample.status === "error"
      ? "bg-red-600 dark:bg-red-500"
      : "bg-amber-600 dark:bg-amber-500";
  return (
    <div className="space-y-3 border-t border-border/60 pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <span className={cn("h-1.5 w-1.5 rounded-full", statusColor)} aria-hidden="true" />
          {sample.model}
        </h3>
        <span className="text-[10px] text-muted-foreground tnum" title={sample.api_id}>
          {statusLabel}
          {retryLeft !== null && retryLeft > 0 ? ` · retry in ${retryLeft}s` : ""}
          {" · "}{age < 60 ? `${age}s ago` : `${Math.round(age / 60)}m ago`}
        </span>
      </div>
      <Meter bucket={sample.input} label="Uncached input" />
      <Meter bucket={sample.output} label="Output" />
      <div className="space-y-1">
        <BurstLine sample={sample} bucket={sample.input} label="Input" nowSec={nowSec} />
        <BurstLine sample={sample} bucket={sample.output} label="Output" nowSec={nowSec} />
      </div>
      {sample.error && <p className="text-[10px] text-muted-foreground" title={sample.error}>{sample.error}</p>}
    </div>
  );
}

export function RateLimits({
  samples,
  nowSec,
}: {
  samples?: Record<string, ModelRateLimitSample>;
  nowSec: number;
}) {
  const ordered = Object.values(samples ?? {}).sort((a, b) => {
    const order = ["kimi", "deepseek"];
    return (order.indexOf(a.key) + 1 || 99) - (order.indexOf(b.key) + 1 || 99) || a.model.localeCompare(b.model);
  });
  const newest = Math.max(0, ...ordered.map((s) => s.sampled_at));
  return (
    <section className="space-y-3 border-y border-border py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Live rate limits</h2>
        <p className="text-[11px] text-muted-foreground tnum">
          30s probes{newest ? ` · latest ${Math.max(0, nowSec - newest)}s ago` : " · waiting for first sample"}
        </p>
      </div>
      {ordered.length > 0 ? (
        <div className="grid gap-x-10 gap-y-5 md:grid-cols-2">
          {ordered.map((sample) => <ModelLimits key={sample.key} sample={sample} nowSec={nowSec} />)}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">No response-header samples yet. The probe records limits and remaining tokens without retaining generated content.</p>
      )}
      <p className="text-[11px] leading-4 text-muted-foreground">
        Official response headers. Cached input is not metered here. Each model receives one max_tokens=1 probe per 30s; output remaining is reported before that response.
      </p>
    </section>
  );
}
