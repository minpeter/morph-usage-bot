import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseAsString, parseAsStringLiteral, useQueryState, useQueryStates } from "nuqs";
import {
  ChevronRight,
  Copy,
  Lock,
  Monitor,
  Moon,
  RefreshCw,
  Search,
  Sun,
  X,
} from "lucide-react";
import { toast, Toaster } from "sonner";
import { AccountDetailDialog } from "@/components/AccountDetailDialog";
import { MorphLogo } from "@/components/MorphLogo";
import { MorphBreakdown } from "@/components/MorphBreakdown";
import { AllowanceDial, Fasteners } from "@/components/AllowanceDial";
import { RateLimits } from "@/components/RateLimits";
import { DisabledTrack, QuotaBar, StatusDot } from "@/components/QuotaPrimitives";
import { Timeline } from "@/components/Timeline";
import { ModelGlyph, modelKind } from "@/components/ModelGlyph";
import { copyText } from "@/lib/clipboard";
import { paintFavicon } from "@/lib/favicon";
import {
  accountScore,
  allShareDomain,
  burnLabel,
  computePoolStats,
  earliestResetTs,
  evaluateForecast,
  fmtAgo,
  fmtDelta,
  fmtDeltaCompact,
  formatResetClock,
  pacingTargetPct,
  runwaySecs,
  shortEmail,
  splitEmail,
  syncFreshness,
  textTone,
  usageVerdict,
  type TzConfig,
  windowLabelEn,
} from "@/lib/format";
import { formatMoney } from "@/lib/morph";
import type { Bucket, UsagePayload } from "@/lib/types";
import { cn } from "@/lib/utils";

const STATUS_OPTS = ["all", "usable", "exhausted"] as const;
type ThemePref = "system" | "dark" | "light";

async function fetchUsage(): Promise<UsagePayload> {
  const res = await fetch("/api/usage", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function useTheme() {
  const [pref, setPref] = useState<ThemePref>(() => {
    const saved = localStorage.getItem("morph-theme");
    return saved === "dark" || saved === "light" || saved === "system" ? saved : "dark";
  });
  const [sysDark, setSysDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSysDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const isDark = pref === "dark" || (pref === "system" && sysDark);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark);
    localStorage.setItem("morph-theme", pref);
  }, [isDark, pref]);

  const cycle = () => setPref((p) => (p === "dark" ? "light" : p === "light" ? "system" : "dark"));
  return { pref, isDark, cycle };
}

function BucketRow({
  bucket,
  nowSec,
  tz,
}: {
  bucket: Bucket;
  nowSec: number;
  tz: TzConfig;
}) {
  const isWeekly = bucket.window === "weekly" || bucket.window === "daily";
  const label = windowLabelEn(bucket.window);

  if (bucket.disabled) {
    // Same three-part rhythm as a live bucket (label row / bar / meta row) so the two
    // model columns in a card line up instead of drifting apart.
    return (
      <div className="space-y-1">
        <div className="flex h-5 items-baseline justify-between gap-2">
          <span
            className={cn(
              "text-xs",
              isWeekly ? "font-medium text-muted-foreground" : "text-muted-foreground"
            )}
          >
            {label}
          </span>
          <span className="whitespace-nowrap text-xs text-muted-foreground tnum">
            {bucket.reset_ts ? fmtDelta(bucket.reset_ts - nowSec) : null}
          </span>
        </div>
        <DisabledTrack size={isWeekly ? "primary" : "secondary"} />
        <div
          className="flex h-4 items-center gap-1 text-xs text-muted-foreground"
          title="This window unlocks on its own when the allowance resets"
        >
          <Lock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
          After daily reset
        </div>
      </div>
    );
  }

  const targetPct = pacingTargetPct(bucket.reset_ts, bucket.window, nowSec);
  const forecast = evaluateForecast(bucket, nowSec, tz);
  const urgent = Boolean(forecast?.urgent);
  const runway = runwaySecs(bucket, nowSec);

  return (
    <div className="space-y-1">
      <div className="flex h-5 items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2 whitespace-nowrap">
          <span
            className={cn(
              "text-xs",
              isWeekly ? "font-medium text-muted-foreground" : "text-muted-foreground"
            )}
          >
            {label}
          </span>
          <span
            className={cn(
              "font-semibold tracking-tight tnum",
              isWeekly ? "text-[15px]" : "text-[13px]",
              textTone(bucket.pct)
            )}
          >
            {bucket.pct}%
          </span>
          {runway !== null && (
            <span
              className="text-xs text-muted-foreground tnum"
              title="At the current burn rate, capped by the next reset"
            >
              ≈{fmtDeltaCompact(runway)}
            </span>
          )}
        </div>
        <span className="whitespace-nowrap text-xs text-muted-foreground tnum">
          {bucket.reset_ts ? fmtDelta(bucket.reset_ts - nowSec) : "Idle"}
        </span>
      </div>
      <QuotaBar
        pct={bucket.pct}
        size={isWeekly ? "primary" : "secondary"}
        targetPct={targetPct}
        urgent={urgent}
      />
      {/* Fixed-height meta row: buckets with no forecast still reserve the space, which is
          what keeps the sibling column's rows on the same baseline. */}
      <div className="flex h-4 items-baseline justify-between gap-2 text-xs tnum">
        {forecast && (
          <span
            className={cn(
              "truncate",
              urgent ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"
            )}
          >
            {forecast.summary}
          </span>
        )}
        {bucket.rate && (
          <span
            className={cn(
              "ml-auto shrink-0 font-mono",
              urgent ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"
            )}
          >
            {burnLabel(bucket.rate)}
          </span>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const qc = useQueryClient();
  const searchRef = useRef<HTMLInputElement>(null);
  const { pref: themePref, isDark, cycle: cycleTheme } = useTheme();

  const [params, setParams] = useQueryStates(
    {
      q: parseAsString.withDefault(""),
      status: parseAsStringLiteral(STATUS_OPTS).withDefault("all"),
    },
    { history: "replace", shallow: true }
  );

  // Use history: "push" for account detail so browser Back cleanly closes the dialog
  const [selectedEmail, setSelectedEmail] = useQueryState(
    "account",
    parseAsString.withOptions({ history: "push", shallow: true })
  );

  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  const { data, isLoading, isError } = useQuery({
    queryKey: ["usage"],
    queryFn: fetchUsage,
    refetchInterval: 15_000,
    staleTime: 15_000,
  });

  const [cooldownEnd, setCooldownEnd] = useState(0);
  useEffect(() => {
    if (data?.refresh_cooldown_left) {
      const now = Math.floor(Date.now() / 1000);
      setNowSec(now);
      setCooldownEnd(now + data.refresh_cooldown_left);
    }
  }, [data?.generated_at, data?.refresh_cooldown_left]);

  const cooldownLeft = Math.max(0, cooldownEnd - nowSec);

  // Tick every 1s when cooldown, live rate-limit counters, or a <1h reset timer is active
  const needsFastTick = useMemo(() => {
    if (cooldownLeft > 0) return true;
    if ((data?.accounts ?? []).some((a) => a.rate_limits && Object.keys(a.rate_limits).length > 0)) return true;
    return (data?.upcoming_resets ?? []).some((u) => u.reset_ts - nowSec > 0 && u.reset_ts - nowSec < 3600);
  }, [cooldownLeft, data?.accounts, data?.upcoming_resets, nowSec]);

  useEffect(() => {
    const id = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), needsFastTick ? 1000 : 15_000);
    return () => window.clearInterval(id);
  }, [needsFastTick]);

  const refreshMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/refresh", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      return { status: res.status, httpOk: res.ok, body };
    },
    onSuccess: ({ status, httpOk, body }) => {
      const now = Math.floor(Date.now() / 1000);
      if (status === 429 && body.retry_after) {
        setNowSec(now);
        setCooldownEnd(now + Number(body.retry_after));
        toast.info(`Cooldown active — wait ${Number(body.retry_after)}s`);
      } else if (status === 409) {
        toast.info("Poll already in progress");
      } else if (httpOk && body.ok) {
        setNowSec(now);
        setCooldownEnd(now + 60);
        toast.success("Polled all accounts");
      } else if (httpOk && body.rc === 2) {
        setNowSec(now);
        setCooldownEnd(now + 60);
        toast.warning("Poll finished — some accounts failed");
      } else {
        toast.error(body.error ? `Poll failed: ${body.error}` : "Poll failed");
      }
      qc.invalidateQueries({ queryKey: ["usage"] });
    },
    onError: () => toast.error("Poll request failed"),
  });

  const accounts = data?.accounts ?? [];
  const pool = useMemo(() => computePoolStats(accounts), [accounts]);
  const hideDomain = useMemo(() => allShareDomain(accounts), [accounts]);
  // Filter tabs appear as soon as there is more than one account to choose between;
  // the search box only earns its space once the list gets long.
  const showTabs = accounts.length >= 2;
  const showSearch = accounts.length >= 4;

  const tz: TzConfig = useMemo(
    () => ({ iana: data?.tz_iana ?? null, offsetMin: data?.tz_offset_min ?? 0 }),
    [data?.tz_iana, data?.tz_offset_min]
  );

  // Live browser tab title: remaining daily allowance and time to the UTC reset.
  useEffect(() => {
    if (!data) {
      document.title = "Morph Ultra Usage";
      return;
    }
    const best = pool.bestAccount;
    if (!best) {
      document.title = "0% Daily limit reached — Morph Ultra";
      paintFavicon(0, "empty");
      return;
    }
    const activeBuckets = best.groups
      .flatMap((g) => g.buckets)
      .filter((b) => !b.disabled && b.pct > 0);
    const active5h = activeBuckets.filter((b) => b.window === "5h").sort((a, b) => b.pct - a.pct);
    const activeWk = activeBuckets.filter((b) => b.window === "weekly" || b.window === "daily").sort((a, b) => b.pct - a.pct);
    const primary = active5h[0] ?? activeWk[0] ?? null;
    const pct = primary?.pct ?? 0;
    const soonest = primary?.reset_ts ?? null;
    document.title = soonest
      ? `${pct}% · ${fmtDeltaCompact(soonest - nowSec)} — Morph Ultra`
      : `${pct}% — Morph Ultra`;
    paintFavicon(pct, pct >= 20 ? "ok" : pct > 0 ? "warn" : "empty");
  }, [data, pool.bestAccount, nowSec, isDark]);

  // Keyboard shortcuts (disabled while detail dialog, modifier key, or input is active)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (selectedEmail || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        if (e.key === "Escape") (e.target as HTMLElement).blur();
        return;
      }
      if (e.key === "/" && showSearch) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "r") {
        if (!refreshMutation.isPending && !data?.refreshing && cooldownLeft === 0) {
          refreshMutation.mutate();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cooldownLeft, data?.refreshing, refreshMutation, selectedEmail, showSearch]);

  const filtered = useMemo(() => {
    const q = params.q.trim().toLowerCase();
    const list = accounts.filter((acc) => {
      if (q && !acc.email.toLowerCase().includes(q)) return false;
      if (params.status === "usable" && acc.status !== "ok" && acc.status !== "low") return false;
      if (params.status === "exhausted" && acc.status !== "exhausted") return false;
      return true;
    });
    list.sort((a, b) => {
      const scoreDiff = accountScore(b) - accountScore(a);
      if (Math.abs(scoreDiff) > 0.01) return scoreDiff;
      const aTs = earliestResetTs(a);
      const bTs = earliestResetTs(b);
      if (aTs === bTs) return a.email.localeCompare(b.email);
      return aTs - bTs;
    });
    return list;
  }, [accounts, params.q, params.status]);

  const newestSeen = Math.max(0, ...accounts.map((a) => a.last_seen || 0));
  const freshness = syncFreshness(newestSeen, nowSec);
  const selectedAccount = useMemo(
    () => (selectedEmail ? accounts.find((a) => a.email === selectedEmail) ?? null : null),
    [accounts, selectedEmail]
  );

  const nextRecovery = useMemo(() => {
    const resets = data?.upcoming_resets ?? [];
    const depleted = resets.find((r) => (r.window === "daily" || r.window === "weekly") && r.pct <= 0);
    return depleted ?? resets.find((r) => r.window === "daily" || r.window === "weekly") ?? resets[0] ?? null;
  }, [data?.upcoming_resets]);

  // Split cards into active/pending cards vs compact 1-line collapsed exhausted accounts
  const activeAccounts = useMemo(() => filtered.filter((a) => a.status !== "exhausted"), [filtered]);
  const exhaustedAccounts = useMemo(() => filtered.filter((a) => a.status === "exhausted"), [filtered]);

  // Hero verdict: does the recommended account hold until its next reset?
  const verdict = useMemo(
    () => usageVerdict(pool.bestAccount, nowSec, tz),
    [pool.bestAccount, nowSec, tz]
  );
  const morph = pool.bestAccount?.morph ?? accounts.find((a) => a.morph)?.morph ?? null;
  const today = morph?.days.find((d) => d.date === morph.ultraDailyAllowance?.date) ?? morph?.days.at(-1) ?? null;
  const cacheHitPct = today && today.inputTokens > 0 ? (today.cachedInputTokens / today.inputTokens) * 100 : null;
  const resetTs = morph?.ultraDailyAllowance?.resetsAt ? Date.parse(morph.ultraDailyAllowance.resetsAt) / 1000 : null;
  const dailyLimit = morph?.ultraDailyAllowance?.limit ?? null;
  const dailySpent = morph?.ultraDailyAllowance?.spent ?? null;
  const dailyLeft =
    dailyLimit !== null && dailySpent !== null ? Math.max(0, dailyLimit - dailySpent) : null;

  const handleCopyEmail = async (e: React.MouseEvent, email: string) => {
    e.stopPropagation();
    const ok = await copyText(email);
    if (ok) toast.success(`Copied ${email}`);
    else toast.error("Clipboard unavailable");
  };

  const statusDotColor = isError
    ? "bg-red-600 dark:bg-red-500"
    : data?.refreshing
      ? "bg-amber-600 dark:bg-amber-500 animate-pulse"
      : freshness === "fresh"
        ? "bg-emerald-600 dark:bg-emerald-500"
        : freshness === "stale"
          ? "bg-amber-600 dark:bg-amber-500"
          : "bg-red-600 dark:bg-red-500";

  // The header answers "is this current?" — so it pairs data age with when the next
  // automatic poll lands, and hides the timezone here (moved to the schedule header,
  // where the clock times that actually depend on it are rendered).
  const pctLeft = dailyLeft !== null && dailyLimit !== null && dailyLimit > 0 ? dailyLeft / dailyLimit * 100 : null;
  const nextPollTs = data?.next_poll_ts ?? null;
  const pollIntervalMin = data?.poll_interval_min ?? 30;
  const nextPollIn = nextPollTs ? nextPollTs - nowSec : null;

  const statusText = isError
    ? `Offline · ${fmtAgo(newestSeen, nowSec)}`
    : data?.refreshing
      ? "Polling…"
      : freshness === "fresh"
        ? `Synced ${fmtAgo(newestSeen, nowSec)}`
        : `Stale · ${fmtAgo(newestSeen, nowSec)}`;

  const nextPollText =
    !isError && !data?.refreshing && nextPollIn !== null
      ? nextPollIn > 60
        ? `next ${Math.round(nextPollIn / 60)}m`
        : "next <1m"
      : null;

  // Format exact timestamps in the *server's* zone, since that is the zone the
  // dashboard labels everything with (a browser in another zone would mislead).
  const fmtExact = (ts: number) => {
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: data?.tz_iana ?? undefined,
      }).format(new Date(ts * 1000));
    } catch {
      return new Date(ts * 1000).toLocaleString();
    }
  };

  const statusTooltip = [
    newestSeen ? `Last poll ${fmtExact(newestSeen)} (${data?.tz ?? "UTC"})` : "Not polled yet",
    nextPollTs ? `Next automatic poll ${fmtExact(nextPollTs)}` : null,
    `Timer runs every ${pollIntervalMin} min`,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div className="min-h-screen bg-background text-foreground">

      <header className="dashboard-header">
        <div className="brand-group">
          <MorphLogo className="brand-mark" />
          <strong className="brand-name">Morph Ultra</strong>
          {data && (
            <p
              title={statusTooltip}
              className={cn(
                "sync-status flex items-center gap-1.5 text-xs tnum",
                isError || freshness === "dead"
                  ? "text-red-600 dark:text-red-400"
                  : freshness === "stale"
                    ? "text-amber-700 dark:text-amber-400"
                    : "text-muted-foreground"
              )}
            >
              <span
                className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusDotColor)}
                aria-hidden="true"
              />
              <span className="truncate" role="status">
                {statusText}
              </span>
              {nextPollText && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground">
                    ·
                  </span>
                  <span className="shrink-0">{nextPollText}</span>
                </>
              )}
            </p>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={refreshMutation.isPending || data?.refreshing || cooldownLeft > 0}
            onClick={() => refreshMutation.mutate()}
            className="control"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", (refreshMutation.isPending || data?.refreshing) && "animate-spin")}
            />
            <span className="tnum">
              {refreshMutation.isPending || data?.refreshing
                ? "Polling"
                : cooldownLeft > 0
                  ? `${cooldownLeft}s`
                  : "Refresh"}
            </span>
          </button>

          <button
            type="button"
            aria-label={`Theme: ${themePref} (click to switch)`}
            title={`Theme: ${themePref}`}
            onClick={cycleTheme}
            className="control"
          >
            {themePref === "system" ? (
              <Monitor className="h-3.5 w-3.5" />
            ) : isDark ? (
              <Sun className="h-3.5 w-3.5" />
            ) : (
              <Moon className="h-3.5 w-3.5" />
            )}
            <span className="theme-label">Theme</span>
          </button>
        </div>
      </header>

      <main className="instrument">
        <div className="title-band">
          <div>
            <div className="eyebrow">Allowance instrument</div>
            <h1>Morph Ultra <span>/ Allowance deck</span></h1>
          </div>
          {newestSeen > 0 && <p className="timestamp">Updated <time dateTime={new Date(newestSeen * 1000).toISOString()}>
            {new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", month: "short", day: "2-digit",
              hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(newestSeen * 1000))} KST
          </time></p>}
        </div>

        {data && <section className="deck" aria-label="Allowance and rate limits">
          <div className="plate">
            <Fasteners />
            <div className="panel-label"><h2>Daily allowance</h2><span>{morph?.currency ?? "USD"} / 24h</span></div>
            <div className="gauge-readout">
              <AllowanceDial percent={pctLeft} />
              <div className="budget">
                <div className="eyebrow">Budget remaining</div>
                <strong>{dailyLeft === null ? "—" : formatMoney(dailyLeft, morph?.currency)}</strong>
                <div className="budget-limit">{dailyLimit === null ? "Awaiting allowance" : `left of ${formatMoney(dailyLimit, morph?.currency)}`}</div>
                {pool.bestAccount && accounts.length > 1 && (
                  <button className="best-account" type="button" onClick={() => setSelectedEmail(pool.bestAccount!.email)}>
                    Use {shortEmail(pool.bestAccount.email)}
                  </button>
                )}
                {accounts.length > 0 && !pool.bestAccount && <p className="text-xs">{verdict.text}</p>}
              </div>
            </div>
            <dl className="plate-stats">
              <div><dt>Today requests</dt><dd>{today?.requests.toLocaleString("en-US") ?? "—"}</dd></div>
              <div><dt>Prompt cache</dt><dd>{cacheHitPct === null ? "—" : `${cacheHitPct.toFixed(1)}%`}</dd></div>
              <div><dt>Next recovery</dt><dd>{nextRecovery ? <button type="button"
                title={formatResetClock(nextRecovery.reset_ts, nowSec, tz)} onClick={() => setSelectedEmail(nextRecovery.email)}>
                {fmtDeltaCompact(nextRecovery.reset_ts - nowSec)}
              </button> : "—"}</dd></div>
            </dl>
          </div>
          <RateLimits samples={pool.bestAccount?.rate_limits ?? accounts.find(a => a.rate_limits)?.rate_limits}
            nowSec={nowSec} resetTs={resetTs} tz={tz} />
        </section>}

        <section className="accounts-deck">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {showTabs ? (
              <div className="flex items-center gap-4 text-xs">
                <h2 className="sr-only">Accounts</h2>
                {(
                  [
                    { id: "all", label: "All", count: pool.total },
                    { id: "usable", label: "Usable", count: pool.active },
                    { id: "exhausted", label: "Exhausted", count: pool.exhausted },
                  ] as const
                ).map((tab) => {
                  const active = params.status === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setParams({ status: tab.id })}
                      className={cn(
                        "inline-flex items-baseline gap-1.5 border-b-2 pb-1 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer",
                        active
                          ? "border-foreground font-medium text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <span>{tab.label}</span>
                      <span className="text-xs text-muted-foreground tnum">{tab.count}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <h2 className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">
                Accounts
              </h2>
            )}

            <div className="flex items-center gap-2">
              {showSearch && (
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <input
                    ref={searchRef}
                    aria-label="Filter accounts by email"
                    value={params.q}
                    onChange={(e) => setParams({ q: e.target.value || null })}
                    placeholder="Filter..."
                    className="h-7 w-36 rounded-md bg-muted pl-7 pr-6 text-xs text-foreground placeholder:text-muted-foreground transition-all focus:w-48 focus:outline-none focus:ring-1 focus:ring-ring"
                  />
                  {params.q && (
                    <button
                      type="button"
                      onClick={() => setParams({ q: null })}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                      aria-label="Clear filter"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}

            </div>
          </div>

          {isLoading ? (
            <div className="border-y border-border py-10 text-center text-xs text-muted-foreground">
              Loading quota snapshot...
            </div>
          ) : !data && isError ? (
            <div className="border-y border-red-500/30 py-5 text-xs text-red-700 dark:text-red-400">
              Unable to reach `/api/usage`. Check that `morph-usage-web.service` is running.
            </div>
          ) : filtered.length === 0 ? (
            <div className="border-y border-border py-10 text-center text-xs text-muted-foreground">
              No accounts match current filters.
            </div>
          ) : (
            <div className="account-list">
              {activeAccounts.map((acc) => {
                const [user, domain] = splitEmail(acc.email);
                const isBest = acc.email === pool.bestEmail && activeAccounts.length > 1;
                return (
                  <article
                    key={acc.email}
                    className="group account-record"
                  >
                    <div className="account-strip">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <button
                            type="button"
                            onClick={() => setSelectedEmail(acc.email)}
                            className="truncate text-left text-[15px] font-semibold tracking-tight text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring after:absolute after:inset-0 cursor-pointer"
                          >
                            {user}
                          </button>
                          {!hideDomain && domain && (
                            <span className="truncate text-xs text-muted-foreground">{domain}</span>
                          )}
                          <StatusDot status={acc.status} />
                          {isBest && (
                            <span className="relative z-10 rounded-full bg-accent px-2 py-0.5 text-xs font-medium text-foreground">
                              Recommended
                            </span>
                          )}
                        </div>

                        <div className="relative z-10 flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => handleCopyEmail(e, acc.email)}
                            className="rounded-md p-1 text-muted-foreground/65 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                            aria-label={`Copy ${acc.email}`}
                            title="Copy email"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                          <ChevronRight
                            className="h-3.5 w-3.5 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-muted-foreground"
                            aria-hidden="true"
                          />
                        </div>
                      </div>

                      {acc.email === pool.bestEmail && <p className={cn("account-verdict", verdict.urgent && "text-amber-700 dark:text-amber-400")}>{verdict.text}</p>}
                      {acc.last_error && (
                        <p className="mt-2 truncate text-xs text-amber-700 dark:text-amber-400" title={acc.last_error}>
                          Last error{acc.last_error_at ? ` (${fmtAgo(acc.last_error_at, nowSec)})` : ""}: {acc.last_error}
                        </p>
                      )}

                      {acc.groups.length === 0 ? (
                        <div className="mt-4 text-xs text-muted-foreground">Awaiting first poll…</div>
                      ) : (
                        <div className={cn("mt-4 grid grid-cols-1 gap-6", acc.groups.length > 1 && "sm:grid-cols-2 sm:gap-12")}>
                          {acc.groups.map((g) => {
                            const ordered = [...g.buckets].sort((a, b) =>
                              a.window === "weekly" || a.window === "daily" ? -1 : b.window === "weekly" || b.window === "daily" ? 1 : 0
                            );
                            return (
                              <div key={g.name} className="space-y-2.5">
                                <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                                  <ModelGlyph kind={modelKind(g.name)} className="h-3.5 w-3.5" />
                                  {g.name}
                                </div>
                                <div className="space-y-3.5">
                                  {ordered.map((b) => (
                                    <BucketRow key={b.id} bucket={b} nowSec={nowSec} tz={tz} />
                                  ))}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {acc.morph && <MorphBreakdown usage={acc.morph} />}
                  </article>
                );
              })}

              {exhaustedAccounts.map((acc) => {
                const recoveryList = acc.groups
                  .flatMap((g) =>
                    g.buckets
                      .filter((b) => (b.window === "weekly" || b.window === "daily") && b.reset_ts)
                      .map((b) => ({ group: g.name, ts: b.reset_ts! }))
                  )
                  .sort((a, b) => a.ts - b.ts);
                const soonest = recoveryList[0];

                return (
                  <article
                    key={acc.email}
                    className="group account-record"
                  >
                    <div className="account-strip">
                      <div className="relative flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-3 min-w-0">
                          <button
                            type="button"
                            onClick={() => setSelectedEmail(acc.email)}
                            className="truncate text-[15px] font-medium tracking-tight text-muted-foreground transition-colors group-hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring after:absolute after:inset-0 cursor-pointer"
                          >
                            {hideDomain ? shortEmail(acc.email) : acc.email}
                          </button>
                          <StatusDot status={acc.status} />
                        </div>

                        <div className="flex items-center gap-2 text-xs text-muted-foreground tnum">
                          {soonest ? (
                            <span>
                              Recovers{" "}
                              <span className="font-medium text-foreground">
                                {formatResetClock(soonest.ts, nowSec, tz)}
                              </span>{" "}
                              <span className="text-muted-foreground">
                                · {soonest.group} · {fmtDelta(soonest.ts - nowSec)}
                              </span>
                            </span>
                          ) : (
                            <span>No reset scheduled</span>
                          )}
                          <ChevronRight
                            className="h-3.5 w-3.5 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-muted-foreground"
                            aria-hidden="true"
                          />
                        </div>
                      </div>
                      {acc.last_error && (
                        <p className="mt-2 truncate text-xs text-amber-700 dark:text-amber-400" title={acc.last_error}>
                          Last error{acc.last_error_at ? ` (${fmtAgo(acc.last_error_at, nowSec)})` : ""}: {acc.last_error}
                        </p>
                      )}
                    </div>
                    {acc.morph && <MorphBreakdown usage={acc.morph} />}
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {data && accounts.length > 0 && (
          <Timeline
            accounts={accounts}
            items={data.upcoming_resets}
            nowSec={nowSec}
            tz={tz}
            onSelectAccount={(email) => setSelectedEmail(email)}
          />
        )}
      </main>

      <AccountDetailDialog
        account={selectedAccount}
        nowSec={nowSec}
        tz={tz}
        onClose={() => setSelectedEmail(null)}
      />

      <Toaster position="bottom-right" theme={isDark ? "dark" : "light"} closeButton />
    </div>
  );
}
