import { useMemo } from "react";
import {
  bucketDryTs,
  buildMidnightCalendar,
  fmtDelta,
  fmtDeltaCompact,
  formatResetClock,
  projectAccountTotals,
  poolDryTs,
  runwaySecs,
  shortEmail,
  tzShortLabel,
  type TzConfig,
} from "@/lib/format";
import { ModelGlyph, modelKind } from "@/components/ModelGlyph";
import type { AccountUsage, UpcomingReset } from "@/lib/types";
import { cn } from "@/lib/utils";

const PLOT_H = 82;

/**
 * One timeline for the whole week, one row per account.
 *
 * The old design split this in two — a burn-down chart that only reached a few
 * hours, and a reset table that only showed refills. They were the same question
 * (what happens to this account over time) asked twice. Here each row carries
 * both halves: the weekly line falling under the current burn, and the refills
 * as model marks with their exact clock times.
 */
export function Timeline({
  accounts,
  items,
  nowSec,
  tz,
  onSelectAccount,
}: {
  accounts: AccountUsage[];
  items: UpcomingReset[];
  nowSec: number;
  tz: TzConfig;
  onSelectAccount: (email: string) => void;
}) {
  const isDaily = accounts.some((acc) => acc.groups.some((g) => g.buckets.some((b) => b.window === "daily")));
  const days = isDaily ? 1 : 7;
  const { endTs, bands, rangeLabel } = useMemo(
    () => buildMidnightCalendar(nowSec, tz, days),
    [nowSec, tz, days]
  );
  const span = Math.max(1, endTs - nowSec);
  const series = useMemo(() => projectAccountTotals(accounts, nowSec, days, 1800), [accounts, nowSec, days]);

  const shortTerm = items.filter((i) => i.window === "5h");
  const weekly = items.filter((i) => i.window !== "5h");
  const sharedShortAccount =
    new Set(shortTerm.map((i) => i.email)).size === 1 ? shortTerm[0].email : null;

  const rescues = new Map<string, UpcomingReset[]>();
  for (const item of weekly) {
    const arr = rescues.get(item.email) ?? [];
    arr.push(item);
    rescues.set(item.email, arr);
  }

  // Rows follow the account list, not just whoever has a reset coming.
  const rows = accounts.map((acc) => {
    const events = (rescues.get(acc.email) ?? []).sort((a, b) => a.reset_ts - b.reset_ts);
    const weeklyBuckets = acc.groups
      .flatMap((g) => g.buckets.map((b) => ({ group: g.name, bucket: b })))
      .filter((x) => (x.bucket.window === "weekly" || x.bucket.window === "daily") && !x.bucket.disabled)
      .sort((a, b) => b.bucket.pct - a.bucket.pct);
    const dimmer = weeklyBuckets[0] ?? null;
    const dryTs = dimmer ? bucketDryTs(dimmer.bucket, nowSec) : null;
    const line = series.find((s) => s.email === acc.email);
    return { acc, events, dimmer, dryTs, line };
  });

  const poolDry = useMemo(() => poolDryTs(accounts, nowSec), [accounts, nowSec]);

  return (
    <section className="forecast space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2.5">
          <h2 className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
            {isDaily ? "24h forecast" : "7-day forecast"}
          </h2>
          <span className="text-xs text-muted-foreground tnum">{rangeLabel}</span>
          <span
            className="text-xs text-muted-foreground tnum"
            title={`All clock times are shown in ${tz.iana ?? tzShortLabel(tz)}`}
          >
            · {tzShortLabel(tz)}
          </span>
        </div>
        <div className="flex items-center gap-4 text-xs text-muted-foreground">
          {isDaily ? (
            <span>Resets at 00:00 UTC</span>
          ) : (
            <>
          <span className="inline-flex items-center gap-1.5">
            <ModelGlyph kind="gemini" className="h-3.5 w-3.5 text-foreground" />
            <span>Gemini</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <ModelGlyph kind="claude" className="h-3.5 w-3.5 text-foreground" />
            <span>Claude·GPT</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className="h-2.5 w-3.5 rounded-[2px] bg-foreground/[0.07] ring-1 ring-inset ring-border"
              aria-hidden="true"
            />
            <span>Weekend</span>
          </span>
            </>
          )}
        </div>
      </div>

      <div className="border-t border-border">
        {shortTerm.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border py-2.5 text-xs">
            <span className="w-[132px] shrink-0 text-xs text-muted-foreground">
              5h windows{sharedShortAccount ? ` · ${shortEmail(sharedShortAccount)}` : ""}
            </span>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {shortTerm.map((item, idx) => {
                const secsLeft = item.reset_ts - nowSec;
                const imminent = secsLeft > 0 && secsLeft < 2 * 3600;
                return (
                  <div key={`${item.email}-${item.group}-5h`} className="inline-flex items-center gap-3">
                    {idx > 0 && <span className="h-3 w-px bg-border" aria-hidden="true" />}
                    <button
                      type="button"
                      onClick={() => onSelectAccount(item.email)}
                      className="inline-flex items-baseline gap-1.5 rounded px-1 py-0.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                    >
                      {imminent && (
                        <span
                          className="h-1 w-1 shrink-0 translate-y-[-1px] rounded-full bg-amber-600 dark:bg-amber-500"
                          aria-hidden="true"
                        />
                      )}
                      {!sharedShortAccount && (
                        <span className="font-medium text-foreground">{shortEmail(item.email)}</span>
                      )}
                      <span className="text-muted-foreground">{item.group}</span>
                      <span className="font-medium text-foreground tnum">
                        {formatResetClock(item.reset_ts, nowSec, tz)}
                      </span>
                      <span
                        className={cn(
                          "text-xs tnum",
                          imminent
                            ? "font-medium text-amber-700 dark:text-amber-400"
                            : "text-muted-foreground"
                        )}
                      >
                        {fmtDelta(item.reset_ts - nowSec)}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="relative">
          {/* Continuous midnight gridlines + weekend tint behind every row */}
          <div
            className="pointer-events-none absolute inset-0 hidden md:grid md:grid-cols-[132px_1fr_140px] md:gap-5"
            aria-hidden="true"
          >
            <div />
            <div className="relative h-full">
              {bands.map((band) =>
                !isDaily && band.isWeekend ? (
                  <span
                    key={`${band.key}-weekend`}
                    className="absolute inset-y-0 bg-foreground/[0.028] dark:bg-foreground/[0.055]"
                    style={{ left: `${band.leftPct}%`, width: `${band.widthPct}%` }}
                  />
                ) : null
              )}
              {bands.map((band, idx) => (
                <span
                  key={band.key}
                  className={cn(
                    "absolute inset-y-0 border-l border-border/70",
                    idx === 0 && "border-l-0"
                  )}
                  style={{ left: `${band.leftPct}%`, width: `${band.widthPct}%` }}
                />
              ))}
            </div>
            <div />
          </div>

          <div className="relative hidden h-4 border-b border-border/60 text-xs text-muted-foreground tnum md:mx-[152px] md:block">
            {bands.map((band) => (
              <span
                key={band.key}
                className={cn(
                  "absolute top-0 truncate rounded-[3px] py-0.5 text-center leading-4",
                  band.isToday
                    ? "font-medium text-foreground"
                    : band.isWeekend
                      ? "bg-foreground/[0.05] text-muted-foreground"
                      : "text-muted-foreground"
                )}
                style={{ left: `${band.leftPct}%`, width: `${band.widthPct}%` }}
              >
                {band.widthPct >= 9 ? band.label : ""}
              </span>
            ))}
          </div>

          <div className="divide-y divide-border/60">
            {rows.map(({ acc, events, dimmer, dryTs, line }) => {
              const pct = dimmer?.bucket.pct ?? 0;
              const runway = dimmer ? runwaySecs(dimmer.bucket, nowSec) : null;
              const points = line?.points ?? [];
              // Shared 0-100 scale across rows so accounts are comparable; each row is
              // tall enough that a 20% burn-down still reads as a slope.
              const yOf = (v: number) => PLOT_H - (Math.max(0, Math.min(100, v)) / 100) * (PLOT_H - 6) - 3;
              const path = points
                .map((p, i) => `${i === 0 ? "M" : "L"}${((p.ts - nowSec) / span) * 100},${yOf(p.pct)}`)
                .join(" ");

              return (
                <button
                  key={acc.email}
                  type="button"
                  onClick={() => onSelectAccount(acc.email)}
                  aria-label={`${shortEmail(acc.email)}. ${isDaily ? "Daily" : "Weekly"} ${pct} percent${
                    events.length ? `. Resets ${events.map((e) => `${e.group} ${formatResetClock(e.reset_ts, nowSec, tz)}`).join(", ")}` : ""
                  }. Open account details.`}
                  className="group relative -mx-2 grid w-[calc(100%+1rem)] cursor-pointer grid-cols-1 gap-2 rounded-lg px-2 py-3 text-left transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:grid-cols-[132px_1fr_140px] md:items-center md:gap-5"
                >
                  {/* Identity + the two numbers that decide whether to use it */}
                  <div className="min-w-0">
                    <div className="flex items-baseline gap-1.5">
                      <span className="truncate text-[13px] font-medium tracking-tight text-foreground">
                        {shortEmail(acc.email)}
                      </span>
                      <span className="text-xs text-muted-foreground tnum">{pct}%</span>
                    </div>
                    <div
                      className={cn(
                        "mt-0.5 truncate text-xs tnum",
                        dryTs
                          ? "text-amber-700 dark:text-amber-400"
                          : pct > 0
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-muted-foreground"
                      )}
                    >
                      {dryTs
                        ? `runs dry ${formatResetClock(dryTs, nowSec, tz)}`
                        : pct <= 0
                          ? events.length > 0
                            ? `empty until ${formatResetClock(events[0].reset_ts, nowSec, tz)}`
                            : "empty"
                          : runway !== null
                            ? `≈${fmtDeltaCompact(runway)} left`
                            : "no measurable burn"}
                    </div>
                  </div>

                  {/* Burn-down line and refills on one shared axis */}
                  <div className="relative">
                    <div className="scope-glass relative" style={{ height: PLOT_H }}>
                      <svg
                        viewBox={`0 0 100 ${PLOT_H}`}
                        preserveAspectRatio="none"
                        className="absolute inset-0 h-full w-full"
                        aria-hidden="true"
                      >
                        {points.length > 1 && <>
                          <path d={`${path} L100,${PLOT_H} L0,${PLOT_H} Z`} fill="var(--signal)" fillOpacity=".09" />
                          <path
                            d={path}
                            fill="none"
                            strokeWidth={1.25}
                            vectorEffect="non-scaling-stroke"
                            strokeLinejoin="round"
                            stroke={pct > 0 ? "var(--signal)" : "var(--muted-foreground)"}
                          />
                        </>}
                      </svg>

                      {events.map((ev, evIdx) => {
                        const posPct = Math.max(
                          1,
                          Math.min(99, ((ev.reset_ts - nowSec) / span) * 100)
                        );
                        // Sit the mark on the curve it caused, not at a fixed height:
                        // a refill that does not move the account should look like one.
                        const after = points.find((pt) => pt.ts >= ev.reset_ts);
                        const markY = after ? yOf(after.pct) : PLOT_H / 2;
                        const prev = events[evIdx - 1];
                        const prevPos = prev
                          ? Math.min(99, ((prev.reset_ts - nowSec) / span) * 100)
                          : null;
                        const crowded = prevPos !== null && posPct - prevPos < 2.5;
                        return (
                          <span
                            key={`${ev.group}-${ev.window}`}
                            title={`${ev.group} resets ${formatResetClock(ev.reset_ts, nowSec, tz)}`}
                            className={cn(
                              "absolute -translate-y-1/2 -translate-x-1/2",
                              ev.pct <= 0
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-foreground"
                            )}
                            style={{
                              left: `${posPct}%`,
                              top: crowded ? `${Math.max(2, markY - 12)}px` : `${markY}px`,
                            }}
                          >
                            <ModelGlyph
                              kind={modelKind(ev.group)}
                              className="h-3.5 w-3.5 drop-shadow-[0_0_2px_var(--background)]"
                            />
                          </span>
                        );
                      })}
                    </div>

                    <div className="scope-axis" aria-hidden="true">
                      {(isDaily ? ["Now", "+6h", "+12h", "+18h", "+24h"] : ["Now", "+1d", "+2d", "+3d", "+4d", "+5d", "+6d", "+7d"])
                        .map(label => <span key={label}>{label}</span>)}
                    </div>
                    {/* Repeat reset times below the trace on narrow screens */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs md:hidden">
                      {events.length === 0 && <span className="text-muted-foreground">no refill scheduled</span>}
                      {events.map((ev) => (
                        <span key={`${ev.group}-${ev.window}`} className="inline-flex items-center gap-1 tnum">
                          <ModelGlyph
                            kind={modelKind(ev.group)}
                            className={cn(
                              "h-2.5 w-2.5",
                              ev.pct <= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-foreground"
                            )}
                          />
                          <span className="text-foreground">{formatResetClock(ev.reset_ts, nowSec, tz)}</span>
                          <span className="text-muted-foreground">{fmtDeltaCompact(ev.reset_ts - nowSec)}</span>
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* Exact clock times — the only place a reader needs precision */}
                  <div className="hidden space-y-1 text-xs tnum md:block">
                    {events.length === 0 && <span className="text-muted-foreground">no refill</span>}
                    {events.map((ev) => (
                      <div key={`${ev.group}-${ev.window}`} className="flex items-baseline justify-end gap-1.5">
                        <ModelGlyph
                          kind={modelKind(ev.group)}
                          className={cn(
                            "h-2.5 w-2.5",
                            ev.pct <= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-foreground"
                          )}
                        />
                        <span className="font-medium text-foreground">
                          {formatResetClock(ev.reset_ts, nowSec, tz)}
                        </span>
                        <span className="text-muted-foreground">{fmtDeltaCompact(ev.reset_ts - nowSec)}</span>
                      </div>
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-2 text-xs text-muted-foreground">
          {poolDry
            ? `Everything is empty from ${formatResetClock(poolDry, nowSec, tz)} (${fmtDelta(poolDry - nowSec)}) — lines follow the current burn rate, refills assume the recorded reset times.`
            : "Lines follow the current burn rate; refills assume the recorded reset times."}
        </div>
      </div>
    </section>
  );
}
