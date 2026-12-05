import type { ModelRateLimitSample, RateBucket, RateWindow } from "@/lib/types";
import { burstPct, burstRefillSecs, compactCount, depletedBurstLabel, latestSampleTime,
  pickAccountRateLimits, rateStatusLabel, retryHint, usedTokens, utilizationPct } from "@/lib/morph";
import { fmtDeltaCompact, formatResetClock, type TzConfig } from "@/lib/format";
import { Fasteners } from "./AllowanceDial";

function LedBar({ pct, label, reserve = false }: { pct: number | null; label: string; reserve?: boolean }) {
  const fillPercent = Math.max(0, Math.min(100, pct ?? 0));
  const color = pct !== null && pct <= 10 ? "var(--danger)" : reserve || (pct !== null && pct < 30) ? "var(--amber)" : "var(--signal)";
  return (
    <svg className="led-bar" viewBox="0 0 224 10" preserveAspectRatio="none" role="img"
      aria-label={`${label}: ${pct === null ? "unavailable" : pct.toFixed(1) + "% remaining"}`}>
      <rect width="100%" height="100%" fill="var(--meter-track)" />
        <rect width={fillPercent + "%"} height="100%" fill={color} />
      </svg>
  );
}

function Channel({ label, bucket, reserve = false }: { label: string; bucket: RateBucket; reserve?: boolean }) {
  const { remaining, limit } = reserve ? bucket.burst : bucket;
  const pct = reserve ? burstPct(bucket.burst) : remaining !== null && limit !== null && limit > 0 ? remaining / limit * 100 : null;
  return <div className="channel">
    <span>{label}</span>
    <LedBar pct={pct} label={label} reserve={reserve} />
    <span className="fraction" title={`${remaining ?? "Unknown"} remaining of ${limit ?? "unknown"}`}>
      {compactCount(remaining)} <span>/</span> {compactCount(limit)}
    </span>
  </div>;
}

function ModelLimits({ sample, nowSec }: { sample: ModelRateLimitSample; nowSec: number }) {
  const age = Math.max(0, nowSec - sample.sampled_at);
  const retry = retryHint(sample, nowSec);
  const empty = depletedBurstLabel(sample);
  const state = sample.status === "ok" ? "good" : sample.status === "error" ? "bad" : "warn";
  return <div className="probe">
    <div className="probe-title"><h3>{sample.model}</h3><span className="probe-state">
      <i className={`beacon ${state}`} />{rateStatusLabel(sample)}</span></div>
    {empty && sample.status === "ok" && <p className="probe-alert">{empty} reserve empty — traffic draws on the per-minute bucket.</p>}
    {retry && <p className="probe-alert">{retry}</p>}
    {sample.error && <p className="probe-alert">{sample.status === "capacity" && "Upstream server unavailable. "}{sample.error}</p>}
    <details className="probe-details">
      <summary>Token limits and probe details</summary>
    <Channel label="Uncached input" bucket={sample.input} />
    <Channel label="Output" bucket={sample.output} />
    <Channel label="Input burst" bucket={sample.input} reserve />
    <Channel label="Output burst" bucket={sample.output} reserve />

      <p>{sample.api_id} · sampled {age < 60 ? `${age}s` : `${Math.round(age / 60)}m`} ago</p>
      {([["Input", sample.input], ["Output", sample.output]] as const).map(([name, bucket]) => {
        const pct = utilizationPct(bucket);
        const refill = burstRefillSecs(bucket.burst, sample.sampled_at, nowSec);
        return <p key={name}>{name} · {compactCount(usedTokens(bucket))} used
          {pct !== null && ` (${pct.toFixed(pct >= 10 ? 1 : 2)}% of minute limit)`}
          {" · "}burst {bucket.burst.state ?? "unknown"}{refill !== null && refill > 0 && ` · full in ${fmtDeltaCompact(refill)}`}</p>;
      })}
      <p>Limits come from response headers. Each probe requests one output token. Cached input is unmetered and output remaining is sampled before the response.</p>
    </details>
  </div>;
}

function WindowReadout({ label, window, age }: { label: string; window: RateWindow; age: number }) {
  if (window.limit === null && window.remaining === null) return null;
  const reset = window.reset_secs === null ? null : Math.max(0, window.reset_secs - age);
  return <div><dt>{label}</dt><dd>{compactCount(window.remaining)} / {compactCount(window.limit)}</dd>
    {reset !== null && <small>Resets in {reset >= 60 ? fmtDeltaCompact(reset) : `${reset}s`}</small>}
  </div>;
}

export function RateLimits({ samples, nowSec, resetTs, tz }: {
  samples?: Record<string, ModelRateLimitSample>; nowSec: number; resetTs: number | null; tz: TzConfig;
}) {
  const order = ["kimi", "deepseek"];
  const ordered = Object.values(samples ?? {}).sort((a, b) =>
    (order.indexOf(a.key) + 1 || 99) - (order.indexOf(b.key) + 1 || 99) || a.model.localeCompare(b.model));
  const newest = latestSampleTime(ordered);
  const shared = pickAccountRateLimits(ordered);
  const untilReset = resetTs && Number.isFinite(resetTs) ? Math.max(0, resetTs - nowSec) : null;
  return <div className="distribution">
    <Fasteners />
    <div className="panel-label"><span>Model probes</span><span title={newest ? `Latest sample ${Math.max(0, nowSec - newest)}s ago` : "Waiting for first sample"}>{newest ? "Last sampled " + Math.max(0, Math.floor((nowSec - newest) / 60)) + "m ago" : "Awaiting probe"}</span></div>
    <h2>Model availability</h2>
    <div className="probe-grid">{ordered.map(sample => <ModelLimits key={sample.key} sample={sample} nowSec={nowSec} />)}</div>
    {!newest && <p className="probe-alert">Waiting for the first response-header sample.</p>}
    {shared && <div className="shared-limits">
      <h3 className="eyebrow">Shared account ceilings</h3>
      <dl><WindowReadout label="Requests/min" window={shared.account.requests} age={nowSec - shared.sampledAt} />
        <WindowReadout label="Tokens/min" window={shared.account.tokens} age={nowSec - shared.sampledAt} /></dl>
    </div>}
    <div className="reset"><div><span className="eyebrow">Allowance reset</span>
      <span>{untilReset === null ? "No reset scheduled" : `${formatResetClock(resetTs!, nowSec, tz)} · ${fmtDeltaCompact(untilReset)}`}</span></div>
      {untilReset !== null && <div className="reset-track"><i style={{ left: `${100 - Math.min(100, untilReset / 864)}%` }} /></div>}
    </div>
  </div>;
}
