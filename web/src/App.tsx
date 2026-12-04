import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseAsString, parseAsStringLiteral, useQueryState, useQueryStates } from "nuqs";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  Copy,
  LayoutGrid,
  Lock,
  Monitor,
  Moon,
  RefreshCw,
  Search,
  Sun,
  Table2,
  X,
} from "lucide-react";
import { toast, Toaster } from "sonner";
import { AccountDetailDialog } from "@/components/AccountDetailDialog";
import { MorphLogo } from "@/components/MorphLogo";
import { MorphBreakdown } from "@/components/MorphBreakdown";
import { RateLimits } from "@/components/RateLimits";
import { DisabledTrack, QuotaBar, StatusDot } from "@/components/QuotaPrimitives";
import { Timeline } from "@/components/Timeline";
import { ModelGlyph, modelKind } from "@/components/ModelGlyph";
import { copyText } from "@/lib/clipboard";
import { paintFavicon } from "@/lib/favicon";
import {
  accountScore,
  allShareDomain,
  bucketSortScore,
  burnLabel,
  computePoolStats,
  earliestResetTs,
  evaluateForecast,
  findBucket,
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
import type { AccountUsage, Bucket, UsagePayload } from "@/lib/types";
import { cn } from "@/lib/utils";

const STATUS_OPTS = ["all", "usable", "exhausted"] as const;
const SORT_KEYS = ["default", "email", "g5", "gw", "c5", "cw"] as const;
const SORT_DIRS = ["desc", "asc"] as const;
const VIEW_OPTS = ["auto", "cards", "table"] as const;
type ThemePref = "system" | "dark" | "light";

async function fetchUsage(): Promise<UsagePayload> {
  const res = await fetch("/api/usage", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function useTheme() {
  const [pref, setPref] = useState<ThemePref>(() => {
    const saved = localStorage.getItem("morph-theme");
    return saved === "dark" || saved === "light" || saved === "system" ? saved : "system";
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
  hideLabel = false,
}: {
  bucket: Bucket;
  nowSec: number;
  tz: TzConfig;
  hideLabel?: boolean;
}) {
  const isWeekly = bucket.window === "weekly" || bucket.window === "daily";
  const label = windowLabelEn(bucket.window);

  // Table cells compare many accounts at once, so they carry only the two values
  // that differ across rows (percent + time left). Burn rate and forecasts live in
  // the detail dialog; squeezing them in here made the columns collide.
  if (hideLabel) {
    if (bucket.disabled) {
      return (
        <div
          className="space-y-1"
          title="Unlocks on its own when the allowance resets"
        >
          <div className="flex items-baseline justify-between gap-2 whitespace-nowrap">
            <span className="inline-flex items-center gap-1 text-[13px] text-muted-foreground">
              <Lock className="h-2 w-2" aria-hidden="true" />
              —
            </span>
            <span className="text-[11px] text-muted-foreground tnum">
              {bucket.reset_ts ? fmtDelta(bucket.reset_ts - nowSec) : ""}
            </span>
          </div>
          <DisabledTrack size={isWeekly ? "primary" : "secondary"} />
        </div>
      );
    }

    const cellForecast = evaluateForecast(bucket, nowSec, tz);
    return (
      <div
        className="space-y-1"
        title={[cellForecast?.summary, burnLabel(bucket.rate)].filter(Boolean).join(" · ") || undefined}
      >
        <div className="flex items-baseline justify-between gap-2 whitespace-nowrap">
          <span className={cn("text-[13px] font-semibold tracking-tight tnum", textTone(bucket.pct))}>
            {bucket.pct}%
          </span>
          <span className="text-[11px] text-muted-foreground tnum">
            {bucket.reset_ts ? fmtDelta(bucket.reset_ts - nowSec) : "Idle"}
          </span>
        </div>
        <QuotaBar
          pct={bucket.pct}
          size={isWeekly ? "primary" : "secondary"}
          targetPct={pacingTargetPct(bucket.reset_ts, bucket.window, nowSec)}
          urgent={Boolean(cellForecast?.urgent)}
        />
      </div>
    );
  }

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
          <span className="whitespace-nowrap text-[11px] text-muted-foreground tnum">
            {bucket.reset_ts ? fmtDelta(bucket.reset_ts - nowSec) : null}
          </span>
        </div>
        <DisabledTrack size={isWeekly ? "primary" : "secondary"} />
        <div
          className="flex h-4 items-center gap-1 text-[11px] text-muted-foreground"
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
              className="text-[11px] text-muted-foreground tnum"
              title="At the current burn rate, capped by the next reset"
            >
              ≈{fmtDeltaCompact(runway)}
            </span>
          )}
        </div>
        <span className="whitespace-nowrap text-[11px] text-muted-foreground tnum">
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
      <div className="flex h-4 items-baseline justify-between gap-2 text-[11px] tnum">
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
      sort: parseAsStringLiteral(SORT_KEYS).withDefault("default"),
      dir: parseAsStringLiteral(SORT_DIRS).withDefault("desc"),
      view: parseAsStringLiteral(VIEW_OPTS).withDefault("auto"),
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
  const effectiveView: "cards" | "table" =
    accounts.length <= 1 ? "cards" : params.view === "auto" ? (accounts.length >= 5 ? "table" : "cards") : params.view;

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
      } else if (e.key === "1") {
        setParams({ view: "cards" });
      } else if (e.key === "2") {
        setParams({ view: "table" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cooldownLeft, data?.refreshing, refreshMutation, selectedEmail, setParams, showSearch]);

  const filtered = useMemo(() => {
    const q = params.q.trim().toLowerCase();
    const list = accounts.filter((acc) => {
      if (q && !acc.email.toLowerCase().includes(q)) return false;
      if (params.status === "usable" && acc.status !== "ok" && acc.status !== "low") return false;
      if (params.status === "exhausted" && acc.status !== "exhausted") return false;
      return true;
    });
    const mult = params.dir === "asc" ? -1 : 1;
    list.sort((a, b) => {
      if (params.sort === "email") return a.email.localeCompare(b.email) * (params.dir === "asc" ? 1 : -1);
      if (params.sort === "g5") return (bucketSortScore(b, "gemini", "5h") - bucketSortScore(a, "gemini", "5h")) * mult;
      if (params.sort === "gw")
        return (bucketSortScore(b, "gemini", "weekly") - bucketSortScore(a, "gemini", "weekly")) * mult;
      if (params.sort === "c5") return (bucketSortScore(b, "claude", "5h") - bucketSortScore(a, "claude", "5h")) * mult;
      if (params.sort === "cw")
        return (bucketSortScore(b, "claude", "weekly") - bucketSortScore(a, "claude", "weekly")) * mult;
      const scoreDiff = accountScore(b) - accountScore(a);
      if (Math.abs(scoreDiff) > 0.01) return scoreDiff;
      const aTs = earliestResetTs(a);
      const bTs = earliestResetTs(b);
      if (aTs === bTs) return a.email.localeCompare(b.email);
      return aTs - bTs;
    });
    return list;
  }, [accounts, params.q, params.status, params.sort, params.dir]);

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

  const toggleSort = (key: Exclude<(typeof SORT_KEYS)[number], "default">) => {
    if (params.sort !== key) {
      setParams({ sort: key, dir: key === "email" ? "asc" : "desc" });
    } else if (params.dir === "desc") {
      setParams({ dir: "asc" });
    } else {
      setParams({ sort: "default", dir: "desc" });
    }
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
      <div className="mx-auto max-w-[940px] px-5 py-4 sm:px-8 space-y-5">
        {/* Whisper-Quiet Single-Line Header — zero bordered button boxes */}
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-3.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <MorphLogo className="h-[18px] w-[18px] shrink-0 text-foreground" />
            <h1 className="text-sm font-semibold tracking-tight text-foreground">Morph Ultra</h1>
            {data && (
              <p
                title={statusTooltip}
                className={cn(
                  "flex items-center gap-1.5 truncate text-xs tnum",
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
                    <span aria-hidden="true" className="text-border">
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
              className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-45 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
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
            <span className="mx-1 h-3.5 w-px bg-border" aria-hidden="true" />
            <button
              type="button"
              aria-label={`Theme: ${themePref} (click to switch)`}
              title={`Theme: ${themePref}`}
              onClick={cycleTheme}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
            >
              {themePref === "system" ? (
                <Monitor className="h-3.5 w-3.5" />
              ) : isDark ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </header>

        {/* Open-Canvas Focal Overview — one sentence verdict, then readable pool counts */}
        {data && (
          <section className="flex flex-col justify-between gap-5 border-b border-border pb-5 md:flex-row md:items-end">
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">
                {pool.bestAccount ? "Use now" : "Nothing left"}
              </div>
              {pool.bestAccount ? (
                <div className="mt-1.5 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedEmail(pool.bestAccount!.email)}
                    className="truncate text-[28px] font-semibold tracking-[-0.03em] leading-none text-foreground hover:opacity-80 transition-opacity focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                  >
                    {shortEmail(pool.bestAccount.email)}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => handleCopyEmail(e, pool.bestAccount!.email)}
                    className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                    aria-label={`Copy ${pool.bestAccount.email}`}
                    title="Copy email"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <div className="mt-1.5 text-[28px] font-semibold tracking-[-0.03em] leading-none text-muted-foreground">
                  All exhausted
                </div>
              )}
              {/* Counts live in the filter tabs below, so the hero only states the verdict. */}
              <p className="mt-2 text-xs tnum">
                <span
                  className={cn(
                    "font-medium",
                    verdict.urgent ? "text-amber-700 dark:text-amber-400" : "text-foreground"
                  )}
                >
                  {verdict.text}
                </span>
              </p>
            </div>

            <div className="flex flex-wrap items-end gap-x-8 gap-y-4 sm:gap-x-10">
              <div>
                <div className="text-xs text-muted-foreground">Today</div>
                <div className="mt-1 flex items-baseline gap-1 tnum">
                  <span className="text-xl font-semibold tracking-[-0.02em] text-foreground">
                    {today ? today.requests.toLocaleString() : "—"}
                  </span>
                  <span className="text-xs text-muted-foreground">requests</span>
                </div>
              </div>

              <div>
                <div className="text-xs text-muted-foreground">Prompt cache</div>
                <div className="mt-1 flex items-baseline gap-1 tnum">
                  <span className="text-xl font-semibold tracking-[-0.02em] text-foreground">
                    {cacheHitPct === null ? "—" : `${cacheHitPct.toFixed(1)}%`}
                  </span>
                  <span className="text-xs text-muted-foreground">of input tokens</span>
                </div>
              </div>

              <div>
                <div className="text-xs text-muted-foreground">Daily budget</div>
                <div className="mt-1 flex items-baseline gap-1 tnum">
                  <span className="text-xl font-semibold tracking-[-0.02em] text-foreground">
                    {dailyLeft === null ? "—" : formatMoney(dailyLeft, morph?.currency)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {dailyLeft === null ? "reserved" : `left of ${formatMoney(dailyLimit ?? 0, morph?.currency)}`}
                  </span>
                </div>
              </div>

              <div>
                <div className="text-xs text-muted-foreground">Next recovery</div>
                {nextRecovery ? (
                  <div className="mt-1 flex items-baseline gap-2 tnum">
                    <button
                      type="button"
                      onClick={() => setSelectedEmail(nextRecovery.email)}
                      className="text-xl font-semibold tracking-[-0.02em] text-foreground hover:opacity-80 transition-opacity focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                    >
                      {formatResetClock(nextRecovery.reset_ts, nowSec, tz)}
                    </button>
                    <span className="text-xs text-muted-foreground">
                      {fmtDelta(nextRecovery.reset_ts - nowSec)}
                    </span>
                  </div>
                ) : (
                  <div className="mt-1 text-sm text-muted-foreground">—</div>
                )}
              </div>
            </div>
          </section>
        )}

        {data && accounts.length > 0 && (
          <RateLimits
            samples={pool.bestAccount?.rate_limits ?? accounts.find((a) => a.rate_limits)?.rate_limits}
            nowSec={nowSec}
          />
        )}

        {/* Accounts Section — unified open-canvas hairline list (zero stacked rounded card boxes) */}
        <section className="space-y-3">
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
                      <span className="text-[11px] text-muted-foreground tnum">{tab.count}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <h2 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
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

              {/* Borderless view switcher */}
              {accounts.length > 1 && (
              <div className="inline-flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label="Detail view"
                  aria-pressed={effectiveView === "cards"}
                  onClick={() => setParams({ view: "cards" })}
                  className={cn(
                    "inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer",
                    effectiveView === "cards"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  )}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Table view"
                  aria-pressed={effectiveView === "table"}
                  onClick={() => setParams({ view: "table" })}
                  className={cn(
                    "inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer",
                    effectiveView === "table"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  )}
                >
                  <Table2 className="h-3.5 w-3.5" />
                </button>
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
          ) : effectiveView === "cards" ? (
            <div className="divide-y divide-border border-y border-border">
              {/* Active accounts — open canvas rows with generous breathing room */}
              {activeAccounts.map((acc) => {
                const [user, domain] = splitEmail(acc.email);
                const isBest = acc.email === pool.bestEmail && activeAccounts.length > 1;
                return (
                  <article
                    key={acc.email}
                    className="group relative -mx-2 rounded-lg px-2 py-4 transition-colors hover:bg-accent/35"
                  >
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
                          <span className="relative z-10 rounded-full bg-accent px-2 py-0.5 text-[10px] font-medium text-foreground">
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
                    {acc.morph && <MorphBreakdown usage={acc.morph} />}
                  </article>
                );
              })}

              {/* Exhausted accounts — quiet 1-line row directly under the same hairline */}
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
                    className="group -mx-2 rounded-lg px-2 py-3.5 transition-colors hover:bg-accent/35"
                  >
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
                    {acc.morph && <MorphBreakdown usage={acc.morph} />}
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto border-y border-border">
              <table className="w-full table-fixed border-collapse text-left min-w-[760px]">
                <thead>
                  <tr className="border-b border-border text-[11px] font-medium text-muted-foreground">
                    {(
                      [
                        { key: "email", label: "Account", cls: "w-[180px] py-2.5 pr-4" },
                        { key: null, label: "Status", cls: "w-[96px] px-3 py-2.5" },
                        { key: "gw", label: "Gemini Weekly", cls: "px-3 py-2.5" },
                        { key: "g5", label: "Gemini 5h", cls: "px-3 py-2.5" },
                        { key: "cw", label: "Claude·GPT Weekly", cls: "px-3 py-2.5" },
                        { key: "c5", label: "Claude·GPT 5h", cls: "py-2.5 pl-3" },
                      ] as const
                    ).map((col) => {
                      const isActive = col.key !== null && params.sort === col.key;
                      return (
                        <th
                          key={col.label}
                          aria-sort={
                            isActive ? (params.dir === "asc" ? "ascending" : "descending") : undefined
                          }
                          className={cn(col.cls, "font-medium")}
                        >
                          {col.key ? (
                            <button
                              type="button"
                              onClick={() => toggleSort(col.key)}
                              className={cn(
                                "inline-flex items-center gap-1 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer",
                                isActive && "text-foreground"
                              )}
                            >
                              <span>{col.label}</span>
                              {isActive ? (
                                params.dir === "asc" ? (
                                  <ArrowUp className="h-3 w-3" />
                                ) : (
                                  <ArrowDown className="h-3 w-3" />
                                )
                              ) : (
                                <ArrowUpDown className="h-2.5 w-2.5 opacity-45" />
                              )}
                            </button>
                          ) : (
                            col.label
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {filtered.map((acc: AccountUsage) => {
                    const gw = findBucket(acc, "gemini", "weekly");
                    const g5 = findBucket(acc, "gemini", "5h");
                    const cw = findBucket(acc, "claude", "weekly");
                    const c5 = findBucket(acc, "claude", "5h");
                    const isBest = acc.email === pool.bestEmail && activeAccounts.length > 1;
                    return (
                      <tr key={acc.email} className="group transition-colors hover:bg-accent/35">
                        <td className="py-3.5 pr-4 align-middle">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <button
                              type="button"
                              onClick={() => setSelectedEmail(acc.email)}
                              className="truncate text-left text-[13px] font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                            >
                              {hideDomain ? shortEmail(acc.email) : acc.email}
                            </button>
                            {isBest && (
                              <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                                Recommended
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={(e) => handleCopyEmail(e, acc.email)}
                              className="shrink-0 rounded p-0.5 text-muted-foreground/65 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                              aria-label={`Copy ${acc.email}`}
                            >
                              <Copy className="h-3 w-3" />
                            </button>
                          </div>
                        </td>
                        <td className="px-3 py-3.5 align-middle">
                          <StatusDot status={acc.status} />
                        </td>
                        {[gw, g5, cw, c5].map((b, i) => (
                          <td
                            key={i}
                            className={cn("py-3.5 align-middle", i === 3 ? "pl-3" : "px-3")}
                          >
                            {b ? (
                              <BucketRow bucket={b} nowSec={nowSec} tz={tz} hideLabel />
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* One timeline per account: the burn-down and the refills share an axis */}
        {data && accounts.length > 0 && (
          <Timeline
            accounts={accounts}
            items={data.upcoming_resets}
            nowSec={nowSec}
            tz={tz}
            onSelectAccount={(email) => setSelectedEmail(email)}
          />
        )}
      </div>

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
