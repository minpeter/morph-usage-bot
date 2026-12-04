export interface Bucket {
  id: string;
  window: "5h" | "weekly" | string;
  label: string;
  remaining: number;
  pct: number;
  disabled: boolean;
  reset: string | null;
  reset_ts: number | null;
  reset_local: string | null;
  rate: string | null;
  rate_pct_per_hour?: number | null;
  history: [number, number][];
}

export interface ModelGroup {
  name: string;
  buckets: Bucket[];
}

export interface MorphCounts {
  spend: number;
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface MorphModelUsage extends MorphCounts {
  model: string;
  includedInPlan: boolean;
}

export interface MorphDayUsage extends MorphCounts {
  date: string;
  models: MorphModelUsage[];
}

export interface MorphUsage {
  account: "personal" | "organization" | string;
  currency: "USD" | string;
  start: string;
  end: string;
  total: MorphCounts;
  days: MorphDayUsage[];
  models: MorphModelUsage[];
  ultraDailyAllowance: {
    date: string;
    limit: number;
    spent: number;
    resetsAt: string;
  } | null;
}

export interface RateBurst {
  state: "active" | "ready" | "refilling" | string | null;
  limit: number | null;
  remaining: number | null;
  reset_secs: number | null;
}

export interface RateBucket {
  limit: number | null;
  remaining: number | null;
  burst: RateBurst;
}

export interface RateWindow {
  limit: number | null;
  remaining: number | null;
  reset_secs: number | null;
}

export interface AccountRateLimits {
  requests: RateWindow;
  tokens: RateWindow;
}

export interface ModelRateLimitSample {
  key: string;
  model: string;
  api_id: string;
  sampled_at: number;
  status: "ok" | "partial" | "limited" | "daily_limit" | "capacity" | "error" | string;
  error: string | null;
  retry_after_secs: number | null;
  input: RateBucket;
  output: RateBucket;
  account: AccountRateLimits;
}

export interface AccountUsage {
  email: string;
  status: "ok" | "low" | "exhausted" | "error" | "pending";
  fail_streak: number;
  last_error?: string | null;
  last_error_at?: number;
  last_seen: number;
  last_post: number;
  groups: ModelGroup[];
  morph?: MorphUsage | null;
  rate_limits?: Record<string, ModelRateLimitSample>;
}

export interface UpcomingReset {
  email: string;
  group: string;
  window: "5h" | "weekly" | string;
  label: string;
  pct: number;
  reset: string;
  reset_ts: number;
  reset_local: string;
  secs_left: number;
}

export interface UsagePayload {
  generated_at: number;
  lang: "en" | "ko" | string;
  tz: string;
  tz_iana?: string | null;
  tz_offset_min?: number;
  /** Minutes between automatic polls (mirrors the systemd timer). */
  poll_interval_min?: number;
  /** Next scheduled poll, epoch seconds. */
  next_poll_ts?: number | null;
  refreshing: boolean;
  refresh_cooldown_left: number;
  accounts: AccountUsage[];
  upcoming_resets: UpcomingReset[];
}
