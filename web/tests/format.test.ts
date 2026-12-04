import { describe, expect, test } from "bun:test";
import {
  accountScore,
  allShareDomain,
  buildMidnightCalendar,
  burnBasisSecs,
  burnLabel,
  forecastHorizonSecs,
  computePoolStats,
  evaluateForecast,
  findBucket,
  fmtDelta,
  formatResetClock,
  pacingTargetPct,
  poolDryTs,
  projectAccountTotals,
  poolPlan,
  projectPool,
  runwaySecs,
  syncFreshness,
  usageVerdict,
} from "../src/lib/format";
import type { AccountUsage, Bucket } from "../src/lib/types";

function makeBucket(overrides: Partial<Bucket> = {}): Bucket {
  return {
    id: "gemini-weekly",
    window: "weekly",
    label: "Weekly",
    remaining: 0.8,
    pct: 80,
    disabled: false,
    reset: null,
    reset_ts: null,
    reset_local: null,
    rate: null,
    rate_pct_per_hour: null,
    history: [],
    ...overrides,
  };
}

describe("buildMidnightCalendar", () => {
  test("covers full 7-day rolling horizon in Asia/Seoul (Dec 3 -> Dec 10)", () => {
    // 2026-12-03 19:30:00 KST = 2026-12-03 10:30:00 UTC
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 30, 0) / 1000);
    const cal = buildMidnightCalendar(nowSec, { iana: "Asia/Seoul", offsetMin: 540 });

    expect(cal.startTs).toBe(nowSec);
    expect(cal.endTs).toBe(nowSec + 7 * 86400);
    expect(cal.rangeLabel).toBe("Dec 3 – Dec 10");
    expect(cal.bands.length).toBe(8);
    expect(cal.bands[0].label).toBe("Today");
    expect(cal.bands[1].label).toBe("Fri 4");
    expect(cal.bands[7].label).toBe("Thu 10");

    // Total band widths sum to 100%
    const totalWidth = cal.bands.reduce((sum, b) => sum + b.widthPct, 0);
    expect(Math.abs(totalWidth - 100)).toBeLessThan(0.001);

    // 2026-12-10 18:35 KST lands inside Thu 10 band, never clamped into Wed 9
    const thuReset = Math.floor(Date.UTC(2026, 11, 10, 9, 35, 0) / 1000);
    const thuBand = cal.bands[7];
    expect(thuReset).toBeGreaterThanOrEqual(thuBand.startTs);
    expect(thuReset).toBeLessThanOrEqual(thuBand.endTs);
  });

  test("flags only Sat/Sun bands as weekend in Asia/Seoul", () => {
    // 2026-12-03 is a Thursday, so the 8 visible bands run Thu 3 .. Thu 10
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 30, 0) / 1000);
    const cal = buildMidnightCalendar(nowSec, { iana: "Asia/Seoul", offsetMin: 540 });
    const weekend = cal.bands.filter((b) => b.isWeekend).map((b) => b.label);

    expect(weekend).toEqual(["Sat 5", "Sun 6"]);
    expect(cal.bands[0].isWeekend).toBe(false);
    expect(cal.bands[cal.bands.length - 1].isWeekend).toBe(false);
  });

  test("treats a weekend 'Today' band as weekend without breaking the Today label", () => {
    // 2026-12-05 12:00 KST is a Saturday
    const nowSec = Math.floor(Date.UTC(2026, 11, 5, 3, 0, 0) / 1000);
    const cal = buildMidnightCalendar(nowSec, { iana: "Asia/Seoul", offsetMin: 540 });

    expect(cal.bands[0].label).toBe("Today");
    expect(cal.bands[0].isToday).toBe(true);
    expect(cal.bands[0].isWeekend).toBe(true);
    expect(cal.bands[1].label).toBe("Sun 6");
    expect(cal.bands[1].isWeekend).toBe(true);
    expect(cal.bands[2].isWeekend).toBe(false);
  });

  test("handles DST spring-forward (23h day) in America/New_York with zero skipped dates", () => {
    // 2026-03-07 12:00 EST (UTC-5) = 2026-03-07 17:00 UTC; DST starts Sun 2026-03-08 02:00
    const nowSec = Math.floor(Date.UTC(2026, 2, 7, 17, 0, 0) / 1000);
    const cal = buildMidnightCalendar(nowSec, { iana: "America/New_York", offsetMin: -300 });

    const keys = cal.bands.map((b) => b.key);
    expect(keys).toEqual([
      "2026-3-7",
      "2026-3-8",
      "2026-3-9",
      "2026-3-10",
      "2026-3-11",
      "2026-3-12",
      "2026-3-13",
      "2026-3-14",
    ]);
    // Sun Mar 8 is exactly 23 hours long (82800s)
    const sunBand = cal.bands[1];
    expect(sunBand.endTs - sunBand.startTs).toBe(23 * 3600);
    // Mon Mar 9 is back to 24 hours (86400s)
    const monBand = cal.bands[2];
    expect(monBand.endTs - monBand.startTs).toBe(24 * 3600);
  });

  test("handles DST fall-back (25h day) in America/New_York with zero duplicate dates", () => {
    // 2026-10-31 12:00 EDT (UTC-4) = 2026-10-31 16:00 UTC; DST ends Sun 2026-11-01 02:00
    const nowSec = Math.floor(Date.UTC(2026, 9, 31, 16, 0, 0) / 1000);
    const cal = buildMidnightCalendar(nowSec, { iana: "America/New_York", offsetMin: -240 });

    const sunBand = cal.bands[1];
    expect(sunBand.key).toBe("2026-11-1");
    expect(sunBand.endTs - sunBand.startTs).toBe(25 * 3600);
  });

  test("falls back cleanly to fixed UTC offset when IANA zone is null", () => {
    // 2026-12-03 12:00 UTC with UTC+5:30 (offsetMin = 330 -> 17:30 local)
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 12, 0, 0) / 1000);
    const cal = buildMidnightCalendar(nowSec, { iana: null, offsetMin: 330 });
    expect(cal.bands.length).toBe(8);
    expect(cal.bands[0].endTs - cal.bands[0].startTs).toBe(6.5 * 3600);
  });
});

describe("formatResetClock", () => {
  test("formats same-day reset as Today and future reset as Weekday HH:MM in server TZ", () => {
    // 2026-12-03 19:30 KST = 10:30 UTC
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 30, 0) / 1000);
    const tz = { iana: "Asia/Seoul", offsetMin: 540 };
    // 22:03 KST same day = 13:03 UTC
    const todayReset = Math.floor(Date.UTC(2026, 11, 3, 13, 3, 0) / 1000);
    // Tue Dec 8 12:34 KST = 03:34 UTC
    const tueReset = Math.floor(Date.UTC(2026, 11, 8, 3, 34, 0) / 1000);

    expect(formatResetClock(todayReset, nowSec, tz)).toBe("Today 22:03");
    expect(formatResetClock(tueReset, nowSec, tz)).toBe("Tue 12:34");
  });
});

describe("evaluateForecast", () => {
  const tz = { iana: "Asia/Seoul", offsetMin: 540 };

  test("flags urgent early depletion when burn exhausts quota before reset", () => {
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 0, 0) / 1000);
    const resetTs = nowSec + 5 * 86400; // 120h left
    // 60% left at 1.0%/h -> depletes in 60h (60h = 2d 12h early)
    const bucket = makeBucket({ pct: 60, remaining: 0.6, reset_ts: resetTs, rate_pct_per_hour: 1.0 });
    const res = evaluateForecast(bucket, nowSec, tz);
    expect(res?.urgent).toBe(true);
    expect(res?.summary).toContain("Runs out");
    expect(res?.summary).toContain("2d 12h before reset");
  });

  test("shows projected remaining percentage when pace clears reset safely", () => {
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 0, 0) / 1000);
    const resetTs = nowSec + 2 * 3600; // 2h left
    // 90% left at 5%/h -> ~80% left at reset
    const bucket = makeBucket({
      window: "5h",
      pct: 90,
      remaining: 0.9,
      reset_ts: resetTs,
      rate_pct_per_hour: 5.0,
    });
    const res = evaluateForecast(bucket, nowSec, tz);
    expect(res).toEqual({ urgent: false, summary: "Est. 80% left at reset" });
  });

  test("falls back to parsing legacy %/d string rate when numeric field is absent", () => {
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 0, 0) / 1000);
    const resetTs = nowSec + 2 * 86400;
    const bucket = makeBucket({ pct: 80, remaining: 0.8, reset_ts: resetTs, rate: "-12%/d" });
    const res = evaluateForecast(bucket, nowSec, tz);
    expect(res).toEqual({ urgent: false, summary: "Est. 56% left at reset" });
  });

  test("handles passed reset timestamps cleanly", () => {
    const nowSec = 2000;
    const bucket = makeBucket({ pct: 50, reset_ts: 1990, rate_pct_per_hour: 2 });
    expect(evaluateForecast(bucket, nowSec, tz)).toEqual({
      urgent: false,
      summary: "Reset passed — awaiting next poll",
    });
  });
});

describe("pool stats & helpers", () => {
  test("computes quota-unit pool sums and selects best usable account", () => {
    const accs: AccountUsage[] = [
      {
        email: "alice@gmail.com",
        status: "ok",
        fail_streak: 0,
        last_seen: 1000,
        last_post: 1000,
        groups: [
          {
            name: "Gemini",
            buckets: [
              makeBucket({ id: "g-w", window: "weekly", remaining: 0.78, pct: 78 }),
              makeBucket({ id: "g-5", window: "5h", remaining: 0.9, pct: 90 }),
            ],
          },
          {
            name: "Claude·GPT",
            buckets: [
              makeBucket({ id: "c-w", window: "weekly", remaining: 0.73, pct: 73 }),
              makeBucket({ id: "c-5", window: "5h", remaining: 0.46, pct: 46 }),
            ],
          },
        ],
      },
      {
        email: "bob@gmail.com",
        status: "exhausted",
        fail_streak: 0,
        last_seen: 1000,
        last_post: 1000,
        groups: [
          {
            name: "Gemini",
            buckets: [makeBucket({ id: "g-w", window: "weekly", remaining: 0, pct: 0 })],
          },
          {
            name: "Claude·GPT",
            buckets: [makeBucket({ id: "c-w", window: "weekly", remaining: 0, pct: 0 })],
          },
        ],
      },
    ];

    const stats = computePoolStats(accs);
    expect(stats.active).toBe(1);
    expect(stats.exhausted).toBe(1);
    expect(stats.bestEmail).toBe("alice@gmail.com");
    expect(stats.gemini.sumQuotas).toBe(0.8);
    expect(stats.gemini.totalQuotas).toBe(2);
    expect(stats.gemini.usable).toBe(1);
    expect(stats.claude.sumQuotas).toBe(0.7);
    expect(stats.claude.usable).toBe(1);
    expect(allShareDomain(accs)).toBe(true);

    // A model with no remaining weekly quota on any account reports 0 usable
    expect(computePoolStats(accs.filter((a) => a.email === "bob@gmail.com")).gemini.usable).toBe(0);
  });

  test("burnLabel turns a signed rate into unambiguous copy", () => {
    expect(burnLabel("-6.7%/h")).toBe("Burn 6.7%/h");
    expect(burnLabel("-12%/d")).toBe("Burn 12%/d");
    expect(burnLabel("5%/h")).toBe("Burn 5%/h");
    expect(burnLabel(null)).toBeNull();
    expect(burnLabel(undefined)).toBeNull();
    expect(burnLabel("unparsed")).toBe("unparsed");
  });

  test("usageVerdict answers whether the recommended account holds until reset", () => {
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 0, 0) / 1000);
    const tz2 = { iana: "Asia/Seoul", offsetMin: 540 };

    // Tightest usable weekly bucket drives the sentence
    const risky: AccountUsage = {
      email: "alice@gmail.com",
      status: "low",
      fail_streak: 0,
      last_seen: 1000,
      last_post: 1000,
      groups: [
        {
          name: "Gemini",
          buckets: [
            makeBucket({
              id: "g-w",
              window: "weekly",
              pct: 20,
              remaining: 0.2,
              reset_ts: nowSec + 5 * 86400,
              rate_pct_per_hour: 1.0,
            }),
          ],
        },
        {
          name: "Claude·GPT",
          buckets: [makeBucket({ id: "c-w", window: "weekly", pct: 0, remaining: 0 })],
        },
      ],
    };
    const urgent = usageVerdict(risky, nowSec, tz2);
    expect(urgent.urgent).toBe(true);
    expect(urgent.text).toBe("Runs out 4d 4h before reset");

    // Safe pace reports the projected remainder instead
    const safe: AccountUsage = {
      ...risky,
      groups: [
        {
          name: "Gemini",
          buckets: [
            makeBucket({
              id: "g-w",
              window: "weekly",
              pct: 90,
              remaining: 0.9,
              reset_ts: nowSec + 2 * 3600,
              rate_pct_per_hour: 5.0,
            }),
          ],
        },
      ],
    };
    expect(usageVerdict(safe, nowSec, tz2)).toEqual({ text: "Clears reset with ~80% to spare", urgent: false });

    // Nothing usable left
    const empty = usageVerdict(null, nowSec, tz2);
    expect(empty.urgent).toBe(true);
    expect(empty.text).toContain("No quota left");
  });

  test("daily Ultra allowance shares one quota and resets on a 24h window", () => {
    const now = 1_900_000_000;
    const daily = makeBucket({
      id: "ultra-daily",
      window: "daily",
      pct: 25,
      remaining: 0.25,
      reset_ts: now + 4 * 3600,
      rate_pct_per_hour: 25,
    });
    const account: AccountUsage = {
      email: "organization",
      status: "low",
      fail_streak: 0,
      last_seen: now,
      last_post: now,
      groups: [{ name: "Ultra", buckets: [daily] }],
    };
    expect(findBucket(account, "ultra", "daily")).toEqual(daily);
    expect(computePoolStats([account]).ultra.usable).toBe(1);
    expect(accountScore(account)).toBe(0.5);
    expect(usageVerdict(account, now, { iana: "UTC", offsetMin: 0 }).urgent).toBe(true);
    expect(pacingTargetPct(now + 12 * 3600, "daily", now)).toBe(50);

    const [series] = projectAccountTotals([account], now, 1, 3600);
    expect(series.points.find((p) => p.ts === now + 3600)?.pct).toBe(0);
    expect(series.points.find((p) => p.ts === now + 4 * 3600)?.pct).toBe(100);
    expect(series.points.find((p) => p.ts === now + 5 * 3600)?.pct).toBe(75);
  });

  test("syncFreshness, fmtDelta, and pacingTargetPct behave accurately", () => {
    expect(syncFreshness(1000, 1000 + 20 * 60)).toBe("fresh");
    expect(syncFreshness(1000, 1000 + 45 * 60)).toBe("stale");
    expect(syncFreshness(1000, 1000 + 3 * 3600)).toBe("dead");
    expect(fmtDelta(0)).toBe("reset · awaiting sync");
    expect(fmtDelta(3665)).toBe("1h 01m");
    // Halfway through 5h window -> 50% pacing target
    expect(pacingTargetPct(10000 + 2.5 * 3600, "5h", 10000)).toBe(50);
  });

  test("runwaySecs turns a percentage into hours and never exceeds the reset", () => {
    const now = 1_000_000;
    // 40% left burning 10%/h -> 4h runway
    expect(runwaySecs(makeBucket({ pct: 40, reset_ts: now + 10 * 3600, rate_pct_per_hour: 10 }), now)).toBe(4 * 3600);
    // Same quota but the window resets in 1h -> capped at 1h
    expect(runwaySecs(makeBucket({ pct: 40, reset_ts: now + 3600, rate_pct_per_hour: 10 }), now)).toBe(3600);
    // No measurable burn, empty, or locked -> no claim
    expect(runwaySecs(makeBucket({ pct: 40 }), now)).toBeNull();
    expect(runwaySecs(makeBucket({ pct: 0, rate_pct_per_hour: 5 }), now)).toBeNull();
    expect(runwaySecs(makeBucket({ pct: 40, disabled: true, rate_pct_per_hour: 5 }), now)).toBeNull();
    // Legacy "-12%/d" string rates are understood
    expect(runwaySecs(makeBucket({ pct: 24, reset_ts: now + 5 * 86400, rate: "-12%/d" }), now)).toBe(2 * 86400);
  });

  test("projectPool simulates depletion and weekly refills for the whole pool", () => {
    const now = 1_900_000_000;
    const accs: AccountUsage[] = [
      {
        email: "a@x.com",
        status: "ok",
        fail_streak: 0,
        last_seen: now,
        last_post: now,
        groups: [
          {
            name: "Gemini",
            buckets: [
              makeBucket({ pct: 40, reset_ts: now + 4 * 86400, rate_pct_per_hour: 10 }),
            ],
          },
        ],
      },
      {
        email: "b@x.com",
        status: "exhausted",
        fail_streak: 0,
        last_seen: now,
        last_post: now,
        groups: [
          {
            name: "Gemini",
            buckets: [makeBucket({ pct: 0, reset_ts: now + 2 * 86400, rate_pct_per_hour: 0 })],
          },
        ],
      },
    ];
    const pts = projectPool(accs, now, 7, 3600);
    // Starts at the average of both accounts: (40 + 0) / 2
    expect(pts[0].pct).toBeCloseTo(20, 5);
    expect(pts[0].usable).toBe(1);
    // After 4h the first account is dry and the second is still waiting
    const at5h = pts.find((p) => p.ts === now + 5 * 3600)!;
    expect(at5h.usable).toBe(0);
    // After the second account's reset the pool is back
    const at49h = pts.find((p) => p.ts === now + 49 * 3600)!;
    expect(at49h.usable).toBe(1);
    expect(at49h.pct).toBeGreaterThan(40);
  });

  test("poolPlan reports the handover points, not every sample", () => {
    const now = 1_900_000_000;
    const accs: AccountUsage[] = [
      {
        email: "a@x.com",
        status: "ok",
        fail_streak: 0,
        last_seen: now,
        last_post: now,
        groups: [
          {
            name: "Gemini",
            buckets: [makeBucket({ pct: 20, reset_ts: now + 3 * 86400, rate_pct_per_hour: 10 })],
          },
        ],
      },
      {
        email: "b@x.com",
        status: "exhausted",
        fail_streak: 0,
        last_seen: now,
        last_post: now,
        groups: [
          {
            name: "Gemini",
            buckets: [makeBucket({ pct: 0, reset_ts: now + 86400, rate_pct_per_hour: 0 })],
          },
        ],
      },
    ];
    const plan = poolPlan(accs, now);
    expect(plan[0]).toMatchObject({ kind: "empty", usable: 0, emails: ["a@x.com"] });
    expect(plan[0].ts).toBe(now + 2 * 3600); // 20% at 10%/h
    expect(plan[1]).toMatchObject({ kind: "refill", usable: 1, emails: ["b@x.com"] });

    // Resets that land within two hours collapse into a single row
    const clustered: AccountUsage[] = ["a@x.com", "b@x.com", "c@x.com"].map((email, i) => ({
      email,
      status: "exhausted" as const,
      fail_streak: 0,
      last_seen: now,
      last_post: now,
      groups: [
        {
          name: "Gemini",
          buckets: [makeBucket({ pct: 0, reset_ts: now + 86400 + i * 180, rate_pct_per_hour: 0 })],
        },
      ],
    }));
    const merged = poolPlan(clustered, now);
    expect(merged.length).toBe(1);
    expect(merged[0].kind).toBe("refill");
    expect(merged[0].emails.length).toBe(3);
    expect(merged[0].usable).toBe(3);
  });

  test("burnBasisSecs reports the shortest observed window and horizon stays bounded", () => {
    const now = 1_900_000_000;
    const withHistory = (email: string, spanH: number): AccountUsage => ({
      email,
      status: "ok",
      fail_streak: 0,
      last_seen: now,
      last_post: now,
      groups: [
        {
          name: "Gemini",
          buckets: [
            makeBucket({
              pct: 50,
              reset_ts: now + 86400,
              history: [
                [now - spanH * 3600, 60],
                [now, 50],
              ],
            }),
          ],
        },
      ],
    });

    // The weakest account sets the confidence of the whole forecast
    expect(burnBasisSecs([withHistory("a@x.com", 22), withHistory("b@x.com", 4)])).toBe(4 * 3600);
    expect(burnBasisSecs([withHistory("a@x.com", 22)])).toBe(22 * 3600);
    expect(burnBasisSecs([])).toBe(0);
    expect(burnBasisSecs([{ ...withHistory("c@x.com", 0), groups: [] }])).toBe(0);

    expect(forecastHorizonSecs(0)).toBe(24 * 3600);
    expect(forecastHorizonSecs(2 * 3600)).toBe(12 * 3600); // floor
    expect(forecastHorizonSecs(22 * 3600)).toBe(44 * 3600);
    expect(forecastHorizonSecs(100 * 3600)).toBe(72 * 3600); // ceiling
  });

  test("buildMidnightCalendar honours a shorter window", () => {
    // 2026-12-03 19:30 KST
    const nowSec = Math.floor(Date.UTC(2026, 11, 3, 10, 30, 0) / 1000);
    const tz = { iana: "Asia/Seoul", offsetMin: 540 };
    const two = buildMidnightCalendar(nowSec, tz, 2);
    expect(two.endTs).toBe(nowSec + 2 * 86400);
    expect(two.rangeLabel).toBe("Dec 3 – Dec 5");
    expect(two.bands.length).toBe(3); // today (partial) + Thu later today + Fri + Sat partial
    const total = two.bands.reduce((sum, b) => sum + b.widthPct, 0);
    expect(Math.abs(total - 100)).toBeLessThan(0.001);

    // The default stays a week so the reset schedule is unaffected
    expect(buildMidnightCalendar(nowSec, tz).endTs).toBe(nowSec + 7 * 86400);
  });

  test("poolDryTs finds when the last account gives out", () => {
    const now = 1_900_000_000;
    const acc = (email: string, pct: number, rate: number, resetInH = 100): AccountUsage => ({
      email,
      status: "ok",
      fail_streak: 0,
      last_seen: now,
      last_post: now,
      groups: [
        {
          name: "Gemini",
          buckets: [
            makeBucket({ pct, reset_ts: now + resetInH * 3600, rate_pct_per_hour: rate }),
          ],
        },
      ],
    });

    // The later of the two depletion points wins (10%/h -> 2h, 20%/h -> 1h)
    expect(poolDryTs([acc("a@x.com", 20, 10), acc("b@x.com", 20, 20)], now)).toBe(now + 2 * 3600);
    // An idle account that never burns means the pool never goes quiet
    expect(poolDryTs([acc("a@x.com", 20, 10), acc("b@x.com", 50, 0)], now)).toBeNull();
    // A reset that lands before depletion prevents the dry-out
    expect(poolDryTs([acc("a@x.com", 20, 10, 1)], now)).toBeNull();
    // An already-empty account can rescue the pool before the last active one dries.
    expect(poolDryTs([acc("a@x.com", 20, 10), acc("rescue@x.com", 0, 0, 1)], now)).toBeNull();
    // If that rescue lands later, the gap is real; at the same instant there is no gap.
    expect(poolDryTs([acc("a@x.com", 20, 10), acc("rescue@x.com", 0, 0, 3)], now)).toBe(now + 2 * 3600);
    expect(poolDryTs([acc("a@x.com", 20, 10), acc("rescue@x.com", 0, 0, 2)], now)).toBeNull();
    expect(poolDryTs([], now)).toBeNull();
  });

  test("projectAccountTotals follows the healthiest bucket and both refills", () => {
    const now = 1_900_000_000;
    const accs: AccountUsage[] = [
      {
        email: "a@x.com",
        status: "low",
        fail_streak: 0,
        last_seen: now,
        last_post: now,
        groups: [
          {
            name: "Gemini",
            buckets: [
              makeBucket({ pct: 20, reset_ts: now + 2 * 86400, rate_pct_per_hour: 10 }),
            ],
          },
          {
            name: "Claude·GPT",
            buckets: [
              makeBucket({ pct: 0, reset_ts: now + 86400, rate_pct_per_hour: 0 }),
            ],
          },
        ],
      },
    ];

    const [row] = projectAccountTotals(accs, now, 3, 3600);
    expect(row.points[0].pct).toBe(20); // max(20, 0), not the sum
    // Gemini (20% at 10%/h) is gone by hour 2; nothing refills until Claude's reset
    const at12h = row.points.find((p) => p.ts === now + 12 * 3600)!;
    expect(at12h.pct).toBe(0);
    const justBefore = row.points.find((p) => p.ts === now + 23 * 3600)!;
    expect(justBefore.pct).toBe(0);
    const at24h = row.points.find((p) => p.ts === now + 24 * 3600)!;
    expect(at24h.pct).toBe(100); // Claude reset lifts the row
    // Gemini refills later; the row is already at 100 so it stays at 100
    const at49h = row.points.find((p) => p.ts === now + 49 * 3600)!;
    expect(at49h.pct).toBe(100);
  });

  test("projectAccountTotals places depletion and refill boundaries exactly", () => {
    const now = 1_900_000_000;
    const make = (pct: number, rate: number, resetInSecs: number): AccountUsage => ({
      email: "exact@x.com",
      status: "low",
      fail_streak: 0,
      last_seen: now,
      last_post: now,
      groups: [
        {
          name: "Gemini",
          buckets: [makeBucket({ pct, reset_ts: now + resetInSecs, rate_pct_per_hour: rate })],
        },
      ],
    });

    const [refill] = projectAccountTotals([make(20, 10, 90 * 60)], now, 1, 3600);
    const beforeReset = refill.points.find((p) => p.ts === now + 90 * 60 - 1)!;
    const atReset = refill.points.find((p) => p.ts === now + 90 * 60)!;
    expect(beforeReset.pct).toBeCloseTo(5);
    expect(atReset.pct).toBe(100);

    const [depletion] = projectAccountTotals([make(25, 10, 86400)], now, 1, 3600);
    const dry = depletion.points.find((p) => p.ts === now + 2.5 * 3600)!;
    expect(dry).toBeDefined();
    expect(dry.pct).toBe(0);
  });
});
