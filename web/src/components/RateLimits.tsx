import type { AccountRateLimits, ModelRateLimitSample, RateBucket, RateWindow } from "@/lib/types";
import {
  burstPct,
  burstRefillSecs,
  compactCount,
  depletedBurstLabel,
  pickAccountRateLimits,
  rateStatusLabel,
  retryHint,
  usedTokens,
  utilizationPct,
} from "@/lib/morph";
import { cn } from "@/lib/utils";
import { fmtDeltaCompact } from "@/lib/format";

const compact = compactCount;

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
  const pct = burstPct(burst);
  const refillLeft = burstRefillSecs(burst, sample.sampled_at, nowSec);
  const depleted = burst.remaining === 0;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
        <span>
          {label} burst
          {depleted && <span className="ml-1 font-medium text-amber-700 dark:text-amber-400">· empty</span>}
        </span>
        <span className="tnum">
          <span
            className={cn(
              depleted && "font-medium text-amber-700 dark:text-amber-400",
              !depleted && burst.state === "active" && "text-amber-700 dark:text-amber-400"
            )}
          >
            {burst.state ?? "unknown"}
          </span>
          {" · "}
          <span className={cn(depleted && "font-medium text-amber-700 dark:text-amber-400")}>{compact(burst.remaining)}</span>
          {" / "}{compact(burst.limit)} left
          {refillLeft !== null && refillLeft > 0 ? ` · full in ${fmtDeltaCompact(refillLeft)}` : ""}
        </span>
      </div>
      {pct !== null && (
        <div className="h-[3px] overflow-hidden rounded-full bg-muted" aria-hidden="true">
          <div
            className={cn("h-full rounded-full", depleted ? "bg-amber-600 dark:bg-amber-500" : "bg-foreground/35")}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
    </div>
  );
}

function AccountWindow({ window: win, label, sampledAt, nowSec }: { window: RateWindow; label: string; sampledAt: number; nowSec: number }) {
  if (win.limit === null && win.remaining === null) return null;
  const resetLeft = win.reset_secs === null ? null : Math.max(0, sampledAt + win.reset_secs - nowSec);
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
      <span>{label}</span>
      <span className="tnum">
        <span className="font-medium text-foreground">{compact(win.remaining)}</span>
        {" / "}{compact(win.limit)} left
        {resetLeft !== null ? ` · window resets in ${resetLeft >= 60 ? fmtDeltaCompact(resetLeft) : `${resetLeft}s`}` : ""}
      </span>
    </div>
  );
}

/** Account-wide request/token ceilings. These are shared by every model, so they are rendered once. */
function AccountLimits({ account, sampledAt, nowSec }: { account: AccountRateLimits; sampledAt: number; nowSec: number }) {
  return (
    <div className="space-y-1">
      <AccountWindow window={account.requests} label="Account requests/min" sampledAt={sampledAt} nowSec={nowSec} />
      <AccountWindow window={account.tokens} label="Account tokens/min" sampledAt={sampledAt} nowSec={nowSec} />
    </div>
  );
}

function ModelLimits({ sample, nowSec }: { sample: ModelRateLimitSample; nowSec: number }) {
  const age = Math.max(0, nowSec - sample.sampled_at);
  const retry = retryHint(sample, nowSec);
  const statusLabel = rateStatusLabel(sample);
  const statusColor = sample.status === "ok"
    ? "bg-emerald-600 dark:bg-emerald-500"
    : sample.status === "error"
      ? "bg-red-600 dark:bg-red-500"
      : "bg-amber-600 dark:bg-amber-500";
  const emptyBurst = depletedBurstLabel(sample);
  return (
    <div className="space-y-3 border-t border-border/60 pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <span className={cn("h-1.5 w-1.5 rounded-full", statusColor)} aria-hidden="true" />
          {sample.model}
          <span className="font-normal text-muted-foreground/70">{sample.api_id}</span>
        </h3>
        <span className="text-[10px] text-muted-foreground tnum">
          {statusLabel}
          {" · "}{age < 60 ? `${age}s ago` : `${Math.round(age / 60)}m ago`}
        </span>
      </div>
      <Meter bucket={sample.input} label="Uncached input" />
      <Meter bucket={sample.output} label="Output" />
      <div className="space-y-1.5">
        <BurstLine sample={sample} bucket={sample.input} label="Input" nowSec={nowSec} />
        <BurstLine sample={sample} bucket={sample.output} label="Output" nowSec={nowSec} />
      </div>
      {emptyBurst && sample.status === "ok" && (
        <p className="text-[10px] font-medium text-amber-700 dark:text-amber-400">
          {emptyBurst} reserve empty — traffic now draws on the refilling per-minute bucket.
        </p>
      )}
      {retry && <p className="text-[10px] text-muted-foreground tnum">{retry}</p>}
      {sample.error && (
        <p className="text-[10px] text-muted-foreground">
          {sample.status === "capacity" ? "Model limits stay hidden while the upstream server refuses work. " : ""}
          <span title={sample.error}>{sample.error}</span>
        </p>
      )}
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
  const accountSample = pickAccountRateLimits(ordered);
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
      {accountSample && (
        <div className="space-y-1 border-t border-border/60 pt-3">
          <AccountLimits account={accountSample.account} sampledAt={accountSample.sampledAt} nowSec={nowSec} />
          <p className="text-[10px] text-muted-foreground">
            Account ceilings are shared by every model, so they appear once here instead of inside each card.
          </p>
        </div>
      )}
      <p className="text-[11px] leading-4 text-muted-foreground">
        Official response headers. Cached input is not metered here. Each model receives one max_tokens=1 probe per 30s; output remaining is reported before that response.
        Per-minute limits describe what the model is allowed to spend, while the shared Ultra daily allowance below is the budget that actually runs out.
      </p>
    </section>
  );
}
