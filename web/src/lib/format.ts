import type { AccountUsage, Bucket } from "./types";

export const STATUS_LABEL: Record<AccountUsage["status"], string> = {
  ok: "Active",
  low: "Low",
  exhausted: "Exhausted",
  error: "Error",
  pending: "Pending",
};

export interface TzConfig {
  iana?: string | null;
  offsetMin?: number;
}

export function windowLabelEn(win: string): string {
  if (win === "5h") return "5h";
  if (win === "daily") return "Daily";
  return "Weekly";
}

export function shortEmail(email: string): string {
  const at = email.indexOf("@");
  return at > 0 ? email.slice(0, at) : email;
}

export function splitEmail(email: string): [string, string] {
  const at = email.indexOf("@");
  return at > 0 ? [email.slice(0, at), email.slice(at)] : [email, ""];
}

export function allShareDomain(accounts: AccountUsage[]): boolean {
  if (accounts.length <= 1) return false;
  const first = splitEmail(accounts[0].email)[1];
  return Boolean(first) && accounts.every((a) => splitEmail(a.email)[1] === first);
}

export function fmtDelta(secs: number): string {
  const s = Math.floor(secs);
  if (s <= 0) return "reset · awaiting sync";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const remS = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(remS).padStart(2, "0")}s`;
  return `${remS}s`;
}

export function fmtDeltaCompact(secs: number): string {
  const s = Math.floor(secs);
  if (s <= 0) return "syncing";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return `${Math.max(1, m)}m`;
}

export function fmtAgo(ts: number, nowSec: number): string {
  if (!ts) return "never";
  const diff = Math.max(0, nowSec - ts);
  if (diff < 15) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export function syncFreshness(newestSeen: number, nowSec: number): "fresh" | "stale" | "dead" {
  if (!newestSeen) return "dead";
  const age = Math.max(0, nowSec - newestSeen);
  if (age <= 35 * 60) return "fresh";
  if (age <= 2 * 3600) return "stale";
  return "dead";
}

/**
 * Extract local calendar parts (year, month 1-12, day, weekday, hour, minute)
 * in the server's exact configured timezone (IANA ZoneInfo or fixed offset).
 */
function getZonedParts(epochSec: number, tz: TzConfig) {
  const ms = epochSec * 1000;
  if (tz.iana) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz.iana,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(ms));
      const map: Record<string, string> = {};
      for (const p of parts) map[p.type] = p.value;
      return {
        year: Number(map.year),
        month: Number(map.month),
        day: Number(map.day),
        weekday: map.weekday || "",
        hhmm: `${map.hour}:${map.minute}`,
      };
    } catch {
      // fall through to fixed offset
    }
  }
  const offMs = (tz.offsetMin ?? 0) * 60_000;
  const d = new Date(ms + offMs);
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: weekdays[d.getUTCDay()],
    hhmm: `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`,
  };
}

/**
 * Convert a calendar date (year, month 1-12, day) at 00:00:00 in the configured TZ
 * into an exact Unix epoch second — DST-safe for IANA zones.
 */
function zonedMidnightEpoch(year: number, month: number, day: number, tz: TzConfig): number {
  const utcGuess = Math.floor(Date.UTC(year, month - 1, day, 0, 0, 0) / 1000);
  if (!tz.iana) {
    return utcGuess - (tz.offsetMin ?? 0) * 60;
  }
  // Converge exact local midnight in IANA timezone (handles DST spring/fall cleanly)
  let ts = utcGuess - (tz.offsetMin ?? 0) * 60;
  for (let i = 0; i < 3; i++) {
    const p = getZonedParts(ts, tz);
    const [h, m] = p.hhmm.split(":").map(Number);
    const localDayUtc = Date.UTC(p.year, p.month - 1, p.day) / 1000;
    const targetDayUtc = Date.UTC(year, month - 1, day) / 1000;
    const diffSec = (localDayUtc - targetDayUtc) + h * 3600 + m * 60;
    if (diffSec === 0) break;
    ts -= diffSec;
  }
  return ts;
}

/**
 * Format a reset timestamp in the server's configured TZ:
 * "Today 22:03" or "Tue 12:34" (unambiguous, DST-safe, matches Reset Calendar).
 */
export function formatResetClock(resetTs: number | null, nowSec: number, tz: TzConfig): string {
  if (!resetTs) return "—";
  const r = getZonedParts(resetTs, tz);
  const n = getZonedParts(nowSec, tz);
  if (r.year === n.year && r.month === n.month && r.day === n.day) {
    return `Today ${r.hhmm}`;
  }
  return `${r.weekday} ${r.hhmm}`;
}

export interface CalendarBand {
  key: string;
  label: string;
  startTs: number;
  endTs: number;
  leftPct: number;
  widthPct: number;
  isToday: boolean;
  isWeekend: boolean;
}

/**
 * Build real midnight-aligned day bands in the server's configured timezone
 * spanning [nowSec .. midnight + 7 days], with zero DST skip/duplicate bugs.
 */
export function buildMidnightCalendar(
  nowSec: number,
  tz: TzConfig,
  days = 7
): {
  startTs: number;
  endTs: number;
  bands: CalendarBand[];
  rangeLabel: string;
} {
  const n = getZonedParts(nowSec, tz);
  const dayCount = Math.max(1, Math.ceil(days));
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  // 9 midnight boundaries covering [nowSec .. nowSec + 7d] (up to 8 calendar days, e.g. Thu 3 .. Thu 10)
  const midnights: { ts: number; year: number; month: number; day: number; weekday: string }[] = [];
  for (let i = 0; i <= dayCount + 1; i++) {
    const cal = new Date(Date.UTC(n.year, n.month - 1, n.day + i));
    const y = cal.getUTCFullYear();
    const m = cal.getUTCMonth() + 1;
    const d = cal.getUTCDate();
    const wd = weekdays[cal.getUTCDay()];
    midnights.push({ ts: zonedMidnightEpoch(y, m, d, tz), year: y, month: m, day: d, weekday: wd });
  }

  const startTs = nowSec;
  const endTs = nowSec + days * 86400;
  const totalSpan = Math.max(1, endTs - startTs);

  const bands: CalendarBand[] = [];
  let lastVisibleIdx = 0;
  for (let i = 0; i < dayCount + 1; i++) {
    const bStart = Math.max(startTs, midnights[i].ts);
    const bEnd = Math.min(endTs, midnights[i + 1].ts);
    if (bEnd <= bStart) continue;
    lastVisibleIdx = i;
    const leftPct = ((bStart - startTs) / totalSpan) * 100;
    const widthPct = ((bEnd - bStart) / totalSpan) * 100;
    bands.push({
      key: `${midnights[i].year}-${midnights[i].month}-${midnights[i].day}`,
      label: i === 0 ? "Today" : `${midnights[i].weekday} ${midnights[i].day}`,
      startTs: bStart,
      endTs: bEnd,
      leftPct,
      widthPct,
      isToday: i === 0,
      isWeekend: midnights[i].weekday === "Sat" || midnights[i].weekday === "Sun",
    });
  }

  const first = midnights[0];
  const last = midnights[lastVisibleIdx];
  const rangeLabel = `${monthNames[first.month - 1]} ${first.day} – ${monthNames[last.month - 1]} ${last.day}`;
  return { startTs, endTs, bands, rangeLabel };
}

export function findBucket(
  acc: AccountUsage,
  groupKey: "gemini" | "claude" | "ultra",
  win: "5h" | "weekly" | "daily"
): Bucket | undefined {
  const g = acc.groups.find((x) => {
    const name = x.name.toLowerCase();
    if (groupKey === "gemini") return name.includes("gemini");
    if (groupKey === "claude") return name.includes("claude");
    return name.includes("ultra");
  });
  return g?.buckets.find((b) => b.window === win);
}

export function accountScore(acc: AccountUsage): number {
  const gw = findBucket(acc, "gemini", "weekly")?.remaining ?? 0;
  const cw = findBucket(acc, "claude", "weekly")?.remaining ?? 0;
  const uw = findBucket(acc, "ultra", "daily")?.remaining ?? 0;
  const g5 = findBucket(acc, "gemini", "5h");
  const c5 = findBucket(acc, "claude", "5h");
  const s5 = (g5 && !g5.disabled ? g5.remaining : 0) + (c5 && !c5.disabled ? c5.remaining : 0);
  return gw * 2 + cw * 2 + uw * 2 + s5;
}

export function bucketSortScore(
  acc: AccountUsage,
  groupKey: "gemini" | "claude" | "ultra",
  win: "5h" | "weekly" | "daily"
): number {
  const b = findBucket(acc, groupKey, win);
  if (!b || b.disabled) return -1;
  return b.remaining;
}

export function earliestResetTs(acc: AccountUsage): number {
  let min = Number.POSITIVE_INFINITY;
  for (const g of acc.groups) {
    for (const b of g.buckets) {
      if (!b.disabled && b.reset_ts && ((b.window === "weekly" || b.window === "daily") || b.remaining < 0.99)) {
        if (b.reset_ts < min) min = b.reset_ts;
      }
    }
  }
  return min;
}

export function historyStats(points: [number, number][]): {
  count: number;
  min: number;
  max: number;
  hasTrend: boolean;
  spanLabel: string;
} {
  if (!points || points.length === 0) {
    return { count: 0, min: 0, max: 0, hasTrend: false, spanLabel: "" };
  }
  let min = Infinity;
  let max = -Infinity;
  for (const [, v] of points) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const spanSec = Math.max(0, points[points.length - 1][0] - points[0][0]);
  let spanLabel = "";
  if (spanSec >= 3600) {
    spanLabel = `${Math.round(spanSec / 3600)}h`;
  } else if (spanSec >= 60) {
    spanLabel = `${Math.round(spanSec / 60)}m`;
  }
  return {
    count: points.length,
    min,
    max,
    hasTrend: points.length >= 2 && max - min >= 2,
    spanLabel,
  };
}

export function windowElapsedPct(resetTs: number | null, win: string, nowSec: number): number | null {
  if (!resetTs) return null;
  const totalSec = win === "5h" ? 5 * 3600 : win === "daily" ? 86400 : 7 * 86400;
  const left = Math.max(0, resetTs - nowSec);
  const elapsed = Math.max(0, Math.min(totalSec, totalSec - left));
  return Math.round((elapsed / totalSec) * 100);
}

export function pacingTargetPct(resetTs: number | null, win: string, nowSec: number): number | null {
  const elapsed = windowElapsedPct(resetTs, win, nowSec);
  if (elapsed === null) return null;
  return Math.max(0, Math.min(100, 100 - elapsed));
}

/**
 * Outcome-focused forecast using numeric rate_pct_per_hour from server:
 * - Safe burn:  "~86% left at reset"
 * - Risky burn: "Depletes Sat 03:00 — 2d 9h early"
 */
export function evaluateForecast(
  bucket: Bucket,
  nowSec: number,
  tz: TzConfig
): { urgent: boolean; summary: string } | null {
  if (bucket.disabled || bucket.pct <= 0 || !bucket.reset_ts) return null;
  const secsToReset = bucket.reset_ts - nowSec;
  if (secsToReset <= 0) return { urgent: false, summary: "Reset passed — awaiting next poll" };

  let ratePerHr = bucket.rate_pct_per_hour ?? null;
  if (ratePerHr === null && bucket.rate) {
    const m = bucket.rate.match(/-?([\d.]+)%\/([hd])/);
    if (m) {
      const v = parseFloat(m[1]);
      if (Number.isFinite(v) && v > 0) ratePerHr = m[2] === "d" ? v / 24 : v;
    }
  }
  if (!ratePerHr || ratePerHr <= 0) return null;

  const hoursToReset = secsToReset / 3600;
  const projectedLoss = ratePerHr * hoursToReset;
  const projectedLeft = Math.round(bucket.pct - projectedLoss);

  if (projectedLeft > 0) {
    return {
      urgent: false,
      summary: `Est. ${projectedLeft}% left at reset`,
    };
  }
  const secsUntilEmpty = Math.max(60, (bucket.pct / ratePerHr) * 3600);
  const emptyTs = nowSec + secsUntilEmpty;
  const earlySecs = Math.max(60, secsToReset - secsUntilEmpty);
  return {
    urgent: true,
    summary: `Runs out ${formatResetClock(emptyTs, nowSec, tz)} — ${fmtDeltaCompact(earlySecs)} before reset`,
  };
}

export interface PoolModelSummary {
  sumQuotas: number;
  totalQuotas: number;
  /** Accounts with any weekly quota left for this model (pct > 0). */
  usable: number;
  active5hAvgPct: number | null;
  segments: { email: string; pct: number; status: AccountUsage["status"] }[];
}

export function computePoolStats(accounts: AccountUsage[]) {
  let active = 0;
  let exhausted = 0;
  let bestAccount: AccountUsage | null = null;
  let bestScore = -1;

  const buildModel = (key: "gemini" | "claude" | "ultra"): PoolModelSummary => {
    let sumRem = 0;
    let usable = 0;
    let active5hCount = 0;
    let active5hSum = 0;
    const segments: PoolModelSummary["segments"] = [];
    for (const acc of accounts) {
      const wk = findBucket(acc, key, key === "ultra" ? "daily" : "weekly");
      const b5 = findBucket(acc, key, "5h");
      const pct = wk && !wk.disabled ? wk.pct : 0;
      if (pct > 0) usable++;
      sumRem += pct / 100;
      if (b5 && !b5.disabled) {
        active5hCount++;
        active5hSum += b5.pct;
      }
      segments.push({ email: acc.email, pct, status: acc.status });
    }
    return {
      sumQuotas: Math.round(sumRem * 10) / 10,
      totalQuotas: accounts.length,
      usable,
      active5hAvgPct: active5hCount > 0 ? Math.round(active5hSum / active5hCount) : null,
      segments,
    };
  };

  for (const acc of accounts) {
    if (acc.status === "ok" || acc.status === "low") {
      active++;
      const s = accountScore(acc);
      if (s > bestScore) {
        bestScore = s;
        bestAccount = acc;
      }
    }
    if (acc.status === "exhausted") exhausted++;
  }

  return {
    total: accounts.length,
    active,
    exhausted,
    bestAccount,
    bestEmail: bestAccount?.email ?? null,
    gemini: buildModel("gemini"),
    claude: buildModel("claude"),
    ultra: buildModel("ultra"),
  };
}

export function barTone(pct: number): string {
  if (pct >= 20) return "bg-zinc-900 dark:bg-zinc-200";
  if (pct > 0) return "bg-amber-600 dark:bg-amber-500";
  // Empty is a normal resting state, not an alarm — red is reserved for fetch/auth errors.
  return "bg-zinc-400 dark:bg-zinc-600";
}

/** "-6.7%/h" -> "Burn 6.7%/h" so the sign is never mistaken for remaining quota. */
export function burnLabel(rate: string | null | undefined): string | null {
  if (!rate) return null;
  const m = rate.trim().match(/^([+-]?)([\d.]+)%\/([hd])$/);
  if (!m) return rate;
  return `Burn ${m[2]}%/${m[3]}`;
}

/**
 * One-sentence answer to "can I use this account right now?" for the hero.
 * Looks at the tightest still-usable weekly bucket of the recommended account.
 */
export function usageVerdict(
  acc: AccountUsage | null,
  nowSec: number,
  tz: TzConfig
): { text: string; urgent: boolean } {
  if (!acc) return { text: "No quota left on any account — waiting for a reset", urgent: true };

  const weekly = acc.groups
    .flatMap((g) => g.buckets)
    .filter((b) => (b.window === "weekly" || b.window === "daily") && !b.disabled && b.pct > 0)
    .sort((a, b) => a.pct - b.pct);

  if (weekly.length === 0) {
    return { text: "No quota left — waiting for a reset", urgent: true };
  }

  const tightest = weekly[0];
  const forecast = evaluateForecast(tightest, nowSec, tz);
  if (forecast) {
    // Deliberately timestamp-free: the account card below owns the exact clock time,
    // so the hero states the verdict instead of repeating the same string twice.
    if (forecast.urgent) {
      const m = forecast.summary.match(/— (.+) before reset$/);
      return {
        text: m ? `Runs out ${m[1]} before reset` : forecast.summary,
        urgent: true,
      };
    }
    const left = forecast.summary.match(/Est\. (\d+)% left at reset/);
    return {
      text: left ? `Clears reset with ~${left[1]}% to spare` : forecast.summary,
      urgent: false,
    };
  }
  if (tightest.reset_ts) {
    return {
      text: `Holds until reset ${formatResetClock(tightest.reset_ts, nowSec, tz)}`,
      urgent: false,
    };
  }
  return { text: "No reset scheduled", urgent: false };
}

export function textTone(pct: number): string {
  if (pct >= 20) return "text-foreground";
  if (pct > 0) return "text-amber-700 dark:text-amber-400";
  return "text-muted-foreground";
}

export function formatCopySummary(accounts: AccountUsage[], nowSec: number, tz: TzConfig): string {
  return accounts
    .map((acc) => {
      const lines = [acc.email];
      for (const g of acc.groups) {
        const active = g.buckets.filter((b) => !b.disabled);
        const parts = active.map((b) => {
          const meta: string[] = [];
          if (b.rate) meta.push(b.rate);
          if (b.reset_ts) {
            meta.push(`${formatResetClock(b.reset_ts, nowSec, tz)} · ${fmtDelta(b.reset_ts - nowSec)}`);
          }
          return `${windowLabelEn(b.window)} ${b.pct}%${meta.length ? ` (${meta.join(" · ")})` : ""}`;
        });
        lines.push(`${g.name}: ${parts.join(" · ") || "Locked"}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

/**
 * Compact zone label for headers: "Asia/Seoul" -> "Seoul", "UTC" -> "UTC",
 * fixed offsets -> "UTC+9". Full IANA names stay available in tooltips.
 */
export function tzShortLabel(tz: TzConfig): string {
  if (tz.iana) {
    if (tz.iana === "UTC" || tz.iana === "Etc/UTC") return "UTC";
    const city = tz.iana.split("/").pop();
    return city ? city.replace(/_/g, " ") : tz.iana;
  }
  const off = tz.offsetMin ?? 0;
  if (off === 0) return "UTC";
  const sign = off > 0 ? "+" : "-";
  const abs = Math.abs(off);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

/**
 * Seconds of usable quota left at the current burn, capped by the reset that will
 * refill it. Percentages are abstract; people reason in "how many hours".
 */
export function runwaySecs(bucket: Bucket, nowSec: number): number | null {
  if (bucket.disabled || bucket.pct <= 0) return null;
  const ratePerHr =
    bucket.rate_pct_per_hour ??
    (() => {
      const m = bucket.rate?.match(/-?([\d.]+)%\/([hd])/);
      if (!m) return null;
      const v = parseFloat(m[1]);
      return Number.isFinite(v) && v > 0 ? (m[2] === "d" ? v / 24 : v) : null;
    })();
  if (!ratePerHr || ratePerHr <= 0) return null;
  const fromBurn = (bucket.pct / ratePerHr) * 3600;
  const untilReset = bucket.reset_ts ? bucket.reset_ts - nowSec : Infinity;
  const secs = Math.min(fromBurn, untilReset);
  return secs > 0 ? secs : null;
}
/**
 * How much observed history backs the burn rate, in seconds (0 when nothing has
 * been sampled). The 7-day forecast is only as good as this window.
 */
export function burnBasisSecs(accounts: AccountUsage[]): number {
  let minSpan: number | null = null;
  for (const acc of accounts) {
    for (const g of acc.groups) {
      const wk = g.buckets.find((b) => (b.window === "weekly" || b.window === "daily") && !b.disabled);
      if (!wk || !wk.history || wk.history.length < 2) continue;
      const span = wk.history[wk.history.length - 1][0] - wk.history[0][0];
      if (span <= 0) continue;
      minSpan = minSpan === null ? span : Math.min(minSpan, span);
    }
  }
  return minSpan ?? 0;
}

/** Where extrapolation begins: twice the observed window, bounded to 12h–72h. */
export function forecastHorizonSecs(basisSecs: number): number {
  if (basisSecs <= 0) return 24 * 3600;
  return Math.max(12 * 3600, Math.min(72 * 3600, basisSecs * 2));
}

/** Exact depletion time for one bucket, or null when a reset/idle rate prevents it. */
export function bucketDryTs(bucket: Bucket, nowSec: number): number | null {
  if (bucket.disabled || bucket.pct <= 0.5) return null;
  const rate = ratePerHour(bucket);
  if (rate <= 0) return null;
  const at = nowSec + (bucket.pct / rate) * 3600;
  return !bucket.reset_ts || at < bucket.reset_ts ? at : null;
}

/**
 * Weekly trajectory per account: the healthiest weekly bucket at each moment, with
 * each bucket refilling at its own reset. "Max" rather than "sum" so the line stays
 * on a shared 0-100 scale and every row means the same thing.
 *
 * Besides the regular samples, include exact reset/depletion boundaries. A reset
 * gets a point one second before it plus one at the reset, so the SVG shows a
 * vertical refill at the marker instead of a 30-minute diagonal smear.
 */
export function projectAccountTotals(
  accounts: AccountUsage[],
  nowSec: number,
  days: number,
  stepSecs = 1800
): { email: string; points: { ts: number; pct: number }[] }[] {
  const end = nowSec + days * 86400;
  return accounts.map((acc) => {
    const buckets = acc.groups
      .flatMap((g) => g.buckets)
      .filter((b) => (b.window === "weekly" || b.window === "daily") && !b.disabled)
      .map((b) => ({ pct: b.pct, rate: ratePerHour(b), reset: b.reset_ts }));
    const valueAt = (ts: number) => {
      let best = 0;
      for (const b of buckets) {
        const pct = b.reset && ts >= b.reset
          ? 100 - b.rate * ((ts - b.reset) / 3600)
          : b.pct - b.rate * ((ts - nowSec) / 3600);
        best = Math.max(best, Math.max(0, Math.min(100, pct)));
      }
      return best;
    };

    const timestamps = new Set<number>();
    for (let ts = nowSec; ts <= end; ts += stepSecs) timestamps.add(ts);
    timestamps.add(end);
    for (const b of buckets) {
      if (b.reset && b.reset > nowSec && b.reset <= end) {
        timestamps.add(b.reset - 1);
        timestamps.add(b.reset);
      }
      if (b.rate > 0 && b.pct > 0) {
        const dry = nowSec + (b.pct / b.rate) * 3600;
        if (dry > nowSec && dry <= end && (!b.reset || dry < b.reset)) timestamps.add(dry);
        if (b.reset && b.reset >= nowSec) {
          const dryAfterReset = b.reset + (100 / b.rate) * 3600;
          if (dryAfterReset > nowSec && dryAfterReset <= end) timestamps.add(dryAfterReset);
        }
      }
    }

    const points = [...timestamps]
      .sort((a, b) => a - b)
      .map((ts) => ({ ts, pct: valueAt(ts) }));
    return { email: acc.email, points };
  });
}

export interface AccountSeries {
  email: string;
  points: { ts: number; pct: number }[];
}

/** Per-account weekly trajectory, so the decline is visible account by account. */
export function projectSeries(
  accounts: AccountUsage[],
  nowSec: number,
  days: number,
  stepSecs = 900
): AccountSeries[] {
  const drivers = weeklyDrivers(accounts);
  const end = nowSec + days * 86400;
  return drivers.map((d) => {
    const points: { ts: number; pct: number }[] = [];
    for (let ts = nowSec; ts <= end; ts += stepSecs) {
      const pct = Math.max(
        0,
        Math.min(
          100,
          d.reset && ts >= d.reset
            ? 100 - d.rate * ((ts - d.reset) / 3600)
            : d.pct - d.rate * ((ts - nowSec) / 3600)
        )
      );
      points.push({ ts, pct });
    }
    return { email: d.email, points };
  });
}

/**
 * The first future moment when no account is usable, including rescues from
 * accounts that are empty now but refill before the last active one runs dry.
 */
export function poolDryTs(accounts: AccountUsage[], nowSec: number): number | null {
  const drivers = weeklyDrivers(accounts);
  if (!drivers.some((d) => d.pct > 0.5)) return null;

  const events: { ts: number; kind: "empty" | "refill"; email: string }[] = [];
  for (const d of drivers) {
    if (d.pct > 0.5 && d.rate > 0) {
      const dry = nowSec + (d.pct / d.rate) * 3600;
      if (!d.reset || dry < d.reset) events.push({ ts: dry, kind: "empty", email: d.email });
    }
    // A reset matters even when the account is idle: it still buys the pool time.
    if (d.reset && d.reset > nowSec) {
      events.push({ ts: d.reset, kind: "refill", email: d.email });
    }
  }
  // At a simultaneous dry/reset, the refill wins: there is no empty interval.
  events.sort((a, b) => a.ts - b.ts || (a.kind === "refill" ? -1 : 1));

  const live = new Map(drivers.map((d) => [d.email, d.pct > 0.5]));
  for (const event of events) {
    live.set(event.email, event.kind === "refill");
    if (![...live.values()].some(Boolean)) return event.ts;
  }
  return null;
}

export interface ProjectionPoint {
  ts: number;
  /** Average weekly % across accounts (0-100). */
  pct: number;
  /** Accounts with any weekly quota left. */
  usable: number;
}

interface Driver {
  email: string;
  pct: number;
  rate: number;
  reset: number | null;
}

function ratePerHour(bucket: Bucket): number {
  if (bucket.rate_pct_per_hour && bucket.rate_pct_per_hour > 0) return bucket.rate_pct_per_hour;
  const m = bucket.rate?.match(/-?([\d.]+)%\/([hd])/);
  if (!m) return 0;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return m[2] === "d" ? v / 24 : v;
}

/** One row per account, using its healthiest weekly bucket as the driver. */
function weeklyDrivers(accounts: AccountUsage[]): Driver[] {
  const out: Driver[] = [];
  for (const acc of accounts) {
    const weekly = acc.groups
      .flatMap((g) => g.buckets)
      .filter((b) => (b.window === "weekly" || b.window === "daily") && !b.disabled)
      .sort((a, b) => b.pct - a.pct);
    const wk = weekly[0];
    if (!wk) continue;
    out.push({ email: acc.email, pct: wk.pct, rate: ratePerHour(wk), reset: wk.reset_ts });
  }
  return out;
}

/**
 * Simulate the pool for the next `days` at the current burn, refilling each
 * account to 100% at its weekly reset. A snapshot cannot answer "will I run dry
 * this week?"; this does.
 */
export function projectPool(
  accounts: AccountUsage[],
  nowSec: number,
  days = 7,
  stepSecs = 1800
): ProjectionPoint[] {
  const drivers = weeklyDrivers(accounts);
  if (drivers.length === 0) return [];

  const points: ProjectionPoint[] = [];
  const end = nowSec + days * 86400;
  for (let ts = nowSec; ts <= end; ts += stepSecs) {
    let sum = 0;
    let usable = 0;
    for (const d of drivers) {
      const pct = Math.max(
        0,
        Math.min(
          100,
          d.reset && ts >= d.reset
            ? 100 - d.rate * ((ts - d.reset) / 3600)
            : d.pct - d.rate * ((ts - nowSec) / 3600)
        )
      );
      sum += pct;
      if (pct > 0.5) usable++;
    }
    points.push({ ts, pct: sum / drivers.length, usable });
  }
  return points;
}

export interface PoolTransition {
  ts: number;
  kind: "empty" | "refill";
  /** Accounts taking part in this transition (collapsed when they land together). */
  emails: string[];
  usable: number;
}

/**
 * The action list behind the projection: when an account runs dry or comes back,
 * and how many accounts remain usable afterwards.
 */
export function poolPlan(accounts: AccountUsage[], nowSec: number, days = 7): PoolTransition[] {
  const drivers = weeklyDrivers(accounts);
  const end = nowSec + days * 86400;

  const events: { ts: number; kind: "empty" | "refill"; email: string }[] = [];
  for (const d of drivers) {
    if (d.pct > 0.5 && d.rate > 0) {
      const dryAt = nowSec + (d.pct / d.rate) * 3600;
      if (dryAt <= end && (!d.reset || dryAt < d.reset)) {
        events.push({ ts: Math.round(dryAt), kind: "empty", email: d.email });
      }
    }
    if (d.reset && d.reset > nowSec && d.reset <= end) {
      events.push({ ts: d.reset, kind: "refill", email: d.email });
    }
  }
  events.sort((a, b) => a.ts - b.ts || (a.kind === "refill" ? -1 : 1));

  const live = new Map(drivers.map((d) => [d.email, d.pct > 0.5]));
  const out: PoolTransition[] = [];
  let count = [...live.values()].filter(Boolean).length;
  const COLLAPSE_SECS = 2 * 3600;

  for (const ev of events) {
    if (ev.kind === "refill" && !live.get(ev.email)) {
      live.set(ev.email, true);
      count++;
    } else if (ev.kind === "empty" && live.get(ev.email)) {
      live.set(ev.email, false);
      count--;
    } else {
      continue;
    }
    // Resets cluster to the minute (three accounts refilling inside 4 minutes is
    // one event to a human, not three rows).
    const last = out[out.length - 1];
    if (last && last.kind === ev.kind && ev.ts - last.ts <= COLLAPSE_SECS) {
      last.emails.push(ev.email);
      last.usable = count;
      continue;
    }
    out.push({ ts: ev.ts, kind: ev.kind, emails: [ev.email], usable: count });
  }
  return out;
}
