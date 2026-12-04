import { Copy, Lock } from "lucide-react";
import { toast } from "sonner";
import { MorphLogo } from "@/components/MorphLogo";
import { DisabledTrack, QuotaBar, StatusDot } from "@/components/QuotaPrimitives";
import { ModelGlyph, modelKind } from "@/components/ModelGlyph";
import { Sparkline } from "@/components/Sparkline";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { copyText } from "@/lib/clipboard";
import {
  burnLabel,
  evaluateForecast,
  fmtAgo,
  fmtDelta,
  formatCopySummary,
  formatResetClock,
  historyStats,
  pacingTargetPct,
  shortEmail,
  splitEmail,
  textTone,
  type TzConfig,
  windowLabelEn,
} from "@/lib/format";
import type { AccountUsage } from "@/lib/types";

export function AccountDetailDialog({
  account,
  nowSec,
  tz,
  onClose,
}: {
  account: AccountUsage | null;
  nowSec: number;
  tz: TzConfig;
  onClose: () => void;
}) {
  const handleCopy = async () => {
    if (!account) return;
    const ok = await copyText(formatCopySummary([account], nowSec, tz));
    if (ok) toast.success("Copied summary");
    else toast.error("Clipboard unavailable");
  };

  const [, domain] = account ? splitEmail(account.email) : ["", ""];

  return (
    <Dialog open={!!account} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus();
        }}
        tabIndex={-1}
        className="gap-3 p-5 focus:outline-none"
      >
        {account && (
          <>
            <div className="flex items-start justify-between gap-2 pr-7">
              <div className="min-w-0">
                <div className="flex items-center gap-2.5">
                  <MorphLogo className="h-4 w-4 shrink-0 text-foreground" />
                  <DialogTitle className="min-w-0 truncate text-[15px] font-semibold tracking-tight leading-6">
                    {shortEmail(account.email)}
                    {domain && <span className="font-normal text-muted-foreground">{domain}</span>}
                  </DialogTitle>
                  <StatusDot status={account.status} />
                </div>
                <DialogDescription className="mt-0.5 text-xs">
                  Synced <span className="tnum">{fmtAgo(account.last_seen, nowSec)}</span>
                </DialogDescription>
                {account.last_error && (
                  <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-400 break-words">
                    Last error{account.last_error_at ? ` (${fmtAgo(account.last_error_at, nowSec)})` : ""}: {account.last_error}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={handleCopy}
                className="-mt-1 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
              >
                <Copy className="h-3.5 w-3.5" />
                Copy
              </button>
            </div>

            {account.groups.length === 0 ? (
              <div className="border-t border-border/70 py-6 text-center text-xs text-muted-foreground">
                Awaiting first quota poll for this account.
              </div>
            ) : (
              <div className="divide-y divide-border/70 border-t border-border/70">
                {account.groups.map((g, gIdx) => {
                  // Weekly first (primary constraint), 5h second (sub-window)
                  const ordered = [...g.buckets].sort((a, b) =>
                    a.window === "weekly" || a.window === "daily" ? -1 : b.window === "weekly" || b.window === "daily" ? 1 : 0
                  );
                  return (
                    <div key={g.name} className={gIdx > 0 ? "pt-3" : "py-3"}>
                      <div className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold tracking-tight text-foreground">
                        <ModelGlyph kind={modelKind(g.name)} className="h-4 w-4" />
                        {g.name}
                      </div>
                      <div className="space-y-3">
                        {ordered.map((b) => {
                          const isWeekly = b.window === "weekly" || b.window === "daily";
                          const stats = historyStats(b.history);
                          const targetPct = !b.disabled ? pacingTargetPct(b.reset_ts, b.window, nowSec) : null;
                          const forecast = evaluateForecast(b, nowSec, tz);
                          const urgent = Boolean(forecast?.urgent);

                          return (
                            <div key={b.id} className="space-y-1">
                              <div className="flex items-baseline justify-between gap-2">
                                <div className="flex items-baseline gap-2">
                                  <span
                                    className={
                                      isWeekly
                                        ? "text-xs font-medium text-muted-foreground"
                                        : "text-xs text-muted-foreground"
                                    }
                                  >
                                    {windowLabelEn(b.window)}
                                  </span>
                                  {!b.disabled && (
                                    <span
                                      className={`font-semibold tracking-tight tnum ${
                                        isWeekly ? "text-[15px]" : "text-[13px]"
                                      } ${textTone(b.pct)}`}
                                    >
                                      {b.pct}%
                                    </span>
                                  )}
                                </div>
                                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground tnum">
                                  {b.disabled ? (
                                    <>
                                      <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                                      After daily reset
                                    </>
                                  ) : b.reset_ts ? (
                                    `${formatResetClock(b.reset_ts, nowSec, tz)} · ${fmtDelta(b.reset_ts - nowSec)}`
                                  ) : (
                                    "Idle"
                                  )}
                                </span>
                              </div>

                              {b.disabled ? (
                                <DisabledTrack size={isWeekly ? "primary" : "secondary"} />
                              ) : (
                                <QuotaBar
                                  pct={b.pct}
                                  size={isWeekly ? "primary" : "secondary"}
                                  targetPct={targetPct}
                                  urgent={urgent}
                                  surface="card"
                                />
                              )}

                              {!b.disabled && (forecast || b.rate) && (
                                <div className="flex items-baseline justify-between gap-2 text-[11px] tnum">
                                  <span
                                    className={
                                      urgent
                                        ? "font-medium text-amber-700 dark:text-amber-400"
                                        : "text-muted-foreground"
                                    }
                                  >
                                    {forecast ? forecast.summary : ""}
                                  </span>
                                  {b.rate && (
                                    <span
                                      className={`shrink-0 font-mono ${
                                        urgent
                                          ? "font-medium text-amber-700 dark:text-amber-400"
                                          : "text-muted-foreground"
                                      }`}
                                    >
                                      {burnLabel(b.rate)}
                                    </span>
                                  )}
                                </div>
                              )}

                              {!b.disabled && stats.count >= 2 && (
                                stats.hasTrend ? (
                                  <div className="border-t border-border/60 pt-1.5">
                                    <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground tnum">
                                      <span>
                                        Range{" "}
                                        <span className="font-mono">
                                          {Math.min(Math.round(stats.min), b.pct)}%–
                                          {Math.max(Math.round(stats.max), b.pct)}%
                                        </span>
                                      </span>
                                      <span className="font-mono">
                                        {stats.spanLabel ? `${stats.spanLabel} · ` : ""}
                                        {stats.count} polls
                                      </span>
                                    </div>
                                    <Sparkline points={b.history} pct={b.pct} width={440} height={22} fluid />
                                  </div>
                                ) : (
                                  <div className="flex items-center justify-between text-[11px] text-muted-foreground tnum">
                                    <span>Steady at {b.pct}%</span>
                                    <span className="font-mono">
                                      {stats.spanLabel ? `${stats.spanLabel} · ` : ""}
                                      {stats.count} polls
                                    </span>
                                  </div>
                                )
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
