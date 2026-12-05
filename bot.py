#!/usr/bin/env python3
"""morph-usage-bot: Morph Ultra daily allowance and usage notifier.

Posts quota updates to Telegram, Discord, and/or Slack. Dependency-free (Python 3.9+ stdlib).

    bot.py --poll-accounts             # fetch the configured Morph account
    bot.py --poll-accounts --force     # fetch and post a full snapshot
    bot.py --poll-accounts --dry-run   # fetch and print, send nothing
    bot.py --check-reminders           # check state.json for <=1h reset alerts
    morph-api-key credential helper    # any JSON API response can also be piped to stdin
    bot.py --test                      # send a "bot online" test message

Config (env file or environment variables; see .env.example):
    MORPH_BOT_ENV       env file path (default /etc/morph-usage-bot/config.env)
    MORPH_BOT_STATE     state file path (default /var/lib/morph-usage-bot/state.json)
    MORPH_API_KEY       API key used for /api/v1/account/usage
    MORPH_ACCOUNT_LABEL display name (default "organization")
    TELEGRAM_BOT_TOKEN  Telegram bot token (with TELEGRAM_CHAT_ID)
    TELEGRAM_CHAT_ID    Telegram target chat/channel/group ID
    DISCORD_WEBHOOK_URL Discord incoming webhook URL
    SLACK_WEBHOOK_URL   Slack incoming webhook URL
    BOT_LANG            message language: en (default) or ko
    TZ                  IANA timezone (e.g. Asia/Seoul, America/New_York, UTC)
    TZ_OFFSET           numeric UTC offset in hours (e.g. +9, -5) if TZ is unset
    DAILY_HOUR          hour (0-23) in local TZ for daily summary (default 9)

Posting policy:
    * first run per account                        -> post
    * a bucket drops below 20% / 10% / 5% left     -> post immediately (with hysteresis)
    * the daily allowance resets                    -> post immediately
    * <= 1 hour before reset when below 95% left   -> post once per reset
    * first run after DAILY_HOUR each day          -> combined daily summary
Exit codes: 0 ok, 1 notification failed, 2 bad/failed input, 3 config error.
"""
import argparse
import datetime as dt
import fcntl
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python 3.8 fallback
    ZoneInfo = None

DEFAULT_ENV_PATHS = (
    "/etc/morph-usage-bot/config.env",
    "/etc/morph-usage-bot/telegram.env",
)
ENV_FILE = os.environ.get("MORPH_BOT_ENV", "")
STATE_FILE = os.environ.get("MORPH_BOT_STATE", "/var/lib/morph-usage-bot/state.json")
MORPH_API_BASE = os.environ.get("MORPH_API_BASE", "https://api.morphllm.com").rstrip("/")
API_BASE = os.environ.get("TELEGRAM_API_BASE", "https://api.telegram.org").rstrip("/")

DAILY_SLACK_SECS = 3 * 3600  # a recent full post already counts as the daily one
ERROR_ALERT_SECS = 6 * 3600
DEFAULT_DAILY_HOUR = 9
THRESHOLDS = (0.20, 0.10, 0.05)  # level = number of thresholds we are below
RESET_JUMP = 0.10
WEEKLY_EXHAUSTED = 0.01  # weekly < 1% (rounds to 0%): suppress meaningless 5h bucket
FIVEH_ALERT_MAX = 0.20  # only alert 5h reset / 1h-before-reset when 5h is actually low (<20%)
REMIND_BEFORE_SECS = 3600  # alert once when <= 1h before reset
REMIND_MIN_SECS = 120  # don't send a "1h before" reminder < 2m before reset
REMIND_MAX_WEEKLY = 0.95  # skip virtually untouched weekly buckets
FAIL_STREAK_ALERT = 2  # require consecutive failures before alerting transient errors
RATE_MIN_SECS = 25 * 60  # need >= 25m elapsed to compute a stable burn rate
RATE_WINDOW_5H = 2 * 3600
RATE_WINDOW_WEEKLY = 24 * 3600
HISTORY_MAX = 48  # up to 24h of 30-min samples per bucket
MAX_STDIN_BYTES = 1024 * 1024
MORPH_TIMEOUT = 30
SEND_ATTEMPTS = 4
HTTP_TIMEOUT = 20

MORPH_USAGE_PATH = "/api/v1/account/usage"
MORPH_PUBLIC_BASE = os.environ.get("MORPH_PUBLIC_BASE", "https://www.morphllm.com").rstrip("/")
RATE_LIMIT_MODELS = (
    {"key": "kimi", "api_id": "kimi-latest", "name": "Kimi K3.1 Pro", "metadata_id": "morph-kimik31"},
    {"key": "deepseek", "api_id": "morph-dsv41flash-1017", "name": "DeepSeek V4.1 Flash", "metadata_id": "morph-dsv41flash-1017"},
)

STRINGS = {
    "en": {
        "weekly": "Weekly",
        "daily": "Daily",
        "disabled": "disabled",
        "soon": "soon",
        "reset_word": "reset",
        "remind_inline": "{label} resets in {delta}",
        "remind_header": "Reset in 1h",
        "remind_line": "{prefix}{label}: {when} (in {delta} · <b>{pct}%</b> left)",
        "fetch_failed": "Fetch failed",
        "fetch_hint": "(check MORPH_API_KEY on the host)",
        "online": "✅ <b>Morph Ultra bot online</b>\n{when}",
    },
    "ko": {
        "weekly": "주간",
        "daily": "일일",
        "disabled": "비활성",
        "soon": "곧",
        "reset_word": "리셋",
        "remind_inline": "{label} {delta} 후 리셋",
        "remind_header": "리셋 1시간 전",
        "remind_line": "{prefix}{label}: {when} ({delta} 후 · 잔여 <b>{pct}%</b>)",
        "fetch_failed": "조회 실패",
        "fetch_hint": "(서버의 MORPH_API_KEY를 확인하세요)",
        "online": "✅ <b>Morph Ultra bot online</b>\n{when}",
    },
}

_secrets = []  # strings that must never be written to logs
_runtime = {
    "lang": "en",
    "tz": dt.timezone.utc,
    "daily_hour": DEFAULT_DAILY_HOUR,
    "morph_api_key": "",
    "morph_account_label": "organization",
}


def tr(key, **kwargs):
    table = STRINGS.get(_runtime["lang"], STRINGS["en"])
    val = table.get(key, STRINGS["en"][key])
    return val.format(**kwargs) if kwargs else val


def tz_now(now):
    return now.astimezone(_runtime["tz"])


def redact(value):
    text = str(value)
    for secret in _secrets:
        if secret:
            text = text.replace(secret, "***")
    return text


def log(msg):
    print("morph-usage-bot: " + redact(msg), file=sys.stderr)


# ----------------------------------------------------------------- config
def resolve_env_file():
    if ENV_FILE:
        return ENV_FILE
    for p in DEFAULT_ENV_PATHS:
        if os.path.exists(p):
            return p
    return DEFAULT_ENV_PATHS[0]


def load_env(path, quiet=False):
    cfg = {}
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                if k.startswith("export "):
                    k = k[7:].strip()
                cfg[k] = v.strip().strip("'\"")
        if os.stat(path).st_mode & 0o077:
            log("warning: %s is accessible by group/others, chmod 600 it" % path)
    except OSError as e:
        if not quiet:
            log("cannot read env file %s: %s" % (path, e.strerror))
    return cfg


def resolve_timezone(tz_name=None, tz_offset=None):
    if tz_name and ZoneInfo is not None:
        try:
            return ZoneInfo(tz_name)
        except Exception:
            log("warning: unknown TZ %r, falling back to TZ_OFFSET/UTC" % tz_name)
    if tz_offset is not None and str(tz_offset).strip():
        try:
            hours = float(str(tz_offset).strip())
            return dt.timezone(dt.timedelta(hours=hours))
        except ValueError:
            log("warning: invalid TZ_OFFSET %r, falling back to UTC" % tz_offset)
    return dt.timezone.utc


def get_config(quiet=False):
    path = resolve_env_file()
    cfg = load_env(path, quiet)

    def get(key, default=""):
        val = cfg.get(key)
        if val is not None and val != "":
            return val
        return os.environ.get(key, default)

    lang = get("BOT_LANG", "en").strip().lower()
    _runtime["lang"] = lang if lang in STRINGS else "en"
    _runtime["tz"] = resolve_timezone(get("TZ", "").strip() or None, get("TZ_OFFSET", "").strip() or None)
    try:
        hour = int(get("DAILY_HOUR", str(DEFAULT_DAILY_HOUR)))
        _runtime["daily_hour"] = hour if 0 <= hour <= 23 else DEFAULT_DAILY_HOUR
    except ValueError:
        _runtime["daily_hour"] = DEFAULT_DAILY_HOUR

    def _remember_secret(val):
        if val and val not in _secrets:
            _secrets.append(val)

    _runtime["morph_api_key"] = get("MORPH_API_KEY")
    _runtime["morph_account_label"] = get("MORPH_ACCOUNT_LABEL", "organization").strip() or "organization"
    _remember_secret(_runtime["morph_api_key"])

    notifiers = []
    tg_token = get("TELEGRAM_BOT_TOKEN")
    tg_chat = get("TELEGRAM_CHAT_ID")
    if tg_token:
        _remember_secret(tg_token)
    if tg_token and tg_chat:
        notifiers.append({"type": "telegram", "token": tg_token, "chat": tg_chat})

    discord_url = get("DISCORD_WEBHOOK_URL")
    if discord_url:
        _remember_secret(discord_url)
        notifiers.append({"type": "discord", "url": discord_url})

    slack_url = get("SLACK_WEBHOOK_URL")
    if slack_url:
        _remember_secret(slack_url)
        notifiers.append({"type": "slack", "url": slack_url})

    if not notifiers:
        if quiet:
            return None
        log("no notification channel configured (set TELEGRAM_BOT_TOKEN+TELEGRAM_CHAT_ID, "
            "DISCORD_WEBHOOK_URL, or SLACK_WEBHOOK_URL in %s)" % path)
        return None
    return notifiers


# --------------------------------------------------------------- account
def discover_accounts(accounts_dir=None):
    """Return the single account represented by the configured Morph API key."""
    if not _runtime.get("morph_api_key"):
        return []
    label = _runtime["morph_account_label"]
    return [{"id": label, "email": label, "dir": label, "slug": label}]


def fetch_account_usage(account_dir=None):
    """Fetch month-to-date usage and today's shared Ultra daily allowance."""
    key = _runtime.get("morph_api_key")
    if not key:
        return "MORPH_API_KEY is not configured"
    req = urllib.request.Request(
        MORPH_API_BASE + MORPH_USAGE_PATH,
        headers={"Authorization": "Bearer " + key, "User-Agent": "morph-usage-bot/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=MORPH_TIMEOUT) as response:
            return response.read(MAX_STDIN_BYTES + 1).decode("utf-8")
    except urllib.error.HTTPError as e:
        snippet = e.read(500).decode("utf-8", "replace")
        e.close()
        return "Morph usage failed (HTTP %d) %s" % (e.code, snippet)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return "Morph usage failed (%s)" % getattr(e, "reason", e)


# ------------------------------------------------------- live rate limits
def _header_int(headers, name):
    value = headers.get(name.lower())
    if value is None:
        return None
    try:
        return max(0, int(str(value).rstrip("s")))
    except (TypeError, ValueError):
        return None


def _empty_rate_bucket():
    return {
        "limit": None,
        "remaining": None,
        "burst": {"state": None, "limit": None, "remaining": None, "reset_secs": None},
    }


def parse_rate_headers(spec, status=200, headers=None, error=None):
    """Convert official Ultra response headers into a sanitized model sample."""
    headers = {str(k).lower(): v for k, v in (headers or {}).items()}
    sample = {"key": spec["key"], "model": spec["name"], "api_id": spec["api_id"],
              "status": "ok", "error": error, "retry_after_secs": _header_int(headers, "retry-after"),
              "input": _empty_rate_bucket(), "output": _empty_rate_bucket()}
    for field, header_prefix in (("input", "uncached-input"), ("output", "output")):
        bucket = sample[field]
        base = "x-morph-ultra-%s-" % header_prefix
        bucket["limit"] = _header_int(headers, base + "limit")
        bucket["remaining"] = _header_int(headers, base + "remaining")
        bucket["burst"] = {
            "state": headers.get(base + "burst"),
            "limit": None,
            "remaining": _header_int(headers, base + "burst-remaining"),
            "reset_secs": _header_int(headers, base + "burst-reset"),
        }
    sample["account"] = {
        "requests": {
            "limit": _header_int(headers, "x-ratelimit-limit-requests"),
            "remaining": _header_int(headers, "x-ratelimit-remaining-requests"),
            "reset_secs": _header_int(headers, "x-ratelimit-reset-requests"),
        },
        "tokens": {
            "limit": _header_int(headers, "x-ratelimit-limit-tokens"),
            "remaining": _header_int(headers, "x-ratelimit-remaining-tokens"),
            "reset_secs": _header_int(headers, "x-ratelimit-reset-tokens"),
        },
    }
    if error:
        low = str(error).lower()
        metered_out = any(sample[field]["remaining"] == 0 for field in ("input", "output"))
        if status == 429 and ("ultra-daily-limit" in low or ("daily" in low and "limit" in low)):
            sample["status"] = "daily_limit"
        elif metered_out and "overload" not in low and "capacity" not in low:
            sample["status"] = "limited"
        else:
            sample["status"] = "capacity" if status == 429 else "error"
    elif sample["input"]["remaining"] is None or sample["output"]["remaining"] is None:
        sample["status"] = "partial"
    return sample


def fetch_ultra_plan_metadata(spec):
    """Read live configured limits (not remaining gauges) from Morph's public catalog."""
    url = MORPH_PUBLIC_BASE + "/api/models/json?prices=list"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "morph-usage-bot/1.0"})
        with urllib.request.urlopen(req, timeout=20) as response:
            data = json.loads(response.read(MAX_STDIN_BYTES).decode("utf-8"))
        for model in data.get("data", []):
            if model.get("id") != spec["metadata_id"] or model.get("variant"):
                continue
            plan = model.get("ultra_plan") or {}
            burst = plan.get("burst") or {}
            return {
                "input_limit": plan.get("uncached_input_tokens_per_minute"),
                "output_limit": plan.get("output_tokens_per_minute"),
                "input_burst_limit": burst.get("uncached_input_tokens"),
                "output_burst_limit": burst.get("output_tokens"),
            }
    except (OSError, ValueError, TypeError):
        pass
    return {}


def _apply_rate_metadata(sample, metadata):
    for field, prefix in (("input", "input"), ("output", "output")):
        bucket = sample[field]
        if bucket["limit"] is None:
            bucket["limit"] = metadata.get(prefix + "_limit")
        if bucket["burst"]["limit"] is None:
            bucket["burst"]["limit"] = metadata.get(prefix + "_burst_limit")
    return sample


def fetch_rate_limit_sample(spec):
    """One max_tokens=1 request captures live official headers; no tokens are inferred on page views."""
    key = _runtime.get("morph_api_key")
    if not key:
        return parse_rate_headers(spec, error="MORPH_API_KEY is not configured")
    body = json.dumps({
        "model": spec["api_id"],
        "messages": [{"role": "user", "content": "."}],
        "max_tokens": 1,
        "temperature": 0,
    }).encode("utf-8")
    req = urllib.request.Request(
        MORPH_API_BASE + "/v1/chat/completions", data=body, method="POST",
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json",
                 "User-Agent": "morph-usage-bot/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            # The response is at most one output token; headers are the payload we need.
            response.read(65536)
            return parse_rate_headers(spec, status=response.status, headers=response.headers)
    except urllib.error.HTTPError as e:
        headers = e.headers
        status = e.code
        raw = e.read(4096).decode("utf-8", "replace")
        e.close()
        message = "HTTP %d" % status
        try:
            parsed = json.loads(raw)
            error = parsed.get("error") if isinstance(parsed, dict) else None
            if isinstance(error, dict):
                message = error.get("message") or message
            elif isinstance(error, str) and error.strip():
                message = error.strip()
        except ValueError:
            pass
        return parse_rate_headers(spec, status=status, headers=headers, error=redact(message)[:240])
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return parse_rate_headers(spec, error=redact(getattr(e, "reason", e)))


def probe_rate_limits(now=None, dry_run=False, fetcher=None, metadata_fetcher=None):
    """Sample every included model and atomically update only live rate-limit state."""
    now = now or dt.datetime.now(dt.timezone.utc)
    fetcher = fetcher or fetch_rate_limit_sample
    metadata_fetcher = metadata_fetcher or fetch_ultra_plan_metadata
    previous = load_state(STATE_FILE).get("accounts", {}).get(
        _runtime["morph_account_label"], {}).get("rate_limits", {}) if not dry_run else {}
    samples = []
    for spec in RATE_LIMIT_MODELS:
        sample = fetcher(spec)
        old = previous.get(spec["key"], {})
        for field in ("input", "output"):
            # Response headers omit the reserve's total capacity. Reuse the last
            # known public setting without ever carrying forward a remaining value.
            if sample[field]["limit"] is None:
                sample[field]["limit"] = old.get(field, {}).get("limit")
            if sample[field]["burst"]["limit"] is None:
                sample[field]["burst"]["limit"] = old.get(field, {}).get("burst", {}).get("limit")
        if any(sample[field]["limit"] is None or sample[field]["burst"]["limit"] is None
               for field in ("input", "output")):
            sample = _apply_rate_metadata(sample, metadata_fetcher(spec))
        sample["sampled_at"] = int(now.timestamp())
        samples.append(sample)
    if dry_run:
        print(json.dumps(samples, indent=2, sort_keys=True))
        return 0

    os.makedirs(os.path.dirname(STATE_FILE) or ".", exist_ok=True)
    with open(STATE_FILE + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = load_state(STATE_FILE)
        ensure_v2_state(state, default_email=_runtime["morph_account_label"])
        account = state["accounts"].setdefault(
            _runtime["morph_account_label"], {"email": _runtime["morph_account_label"]})
        account.setdefault("email", _runtime["morph_account_label"])
        account["rate_limits"] = {sample["key"]: sample for sample in samples}
        save_state(STATE_FILE, state)
    log("rate limits sampled (%s)" % ", ".join("%s:%s" % (s["key"], s["status"]) for s in samples))
    return 0 if any(s["status"] != "error" for s in samples) else 2


# ---------------------------------------------------------------- parsing
def parse_time(s):
    if not s:
        return None
    try:
        t = dt.datetime.fromisoformat(str(s).replace("Z", "+00:00")).astimezone(dt.timezone.utc)
        # Ignore Unix epoch (1970-01-01) / Go zero-time (0001-01-01) sent for untouched 100% buckets
        return None if t.year < 2020 else t
    except ValueError:
        return None


def morph_report(data):
    """Map Morph's shared USD allowance onto the existing quota-bucket policy."""
    allowance = data.get("ultraDailyAllowance")
    if not isinstance(allowance, dict):
        raise ValueError("Morph Ultra daily allowance is unavailable for this API key")
    try:
        limit = float(allowance["limit"])
        spent = float(allowance["spent"])
        reset = parse_time(allowance["resetsAt"])
    except (KeyError, TypeError, ValueError):
        raise ValueError("invalid ultraDailyAllowance in Morph response")
    if limit <= 0 or spent < 0 or not reset:
        raise ValueError("invalid Ultra limit/spend/reset values")
    remaining = min(1.0, max(0.0, (limit - spent) / limit))
    return {
        "status": "SUCCESS",
        "command": {"data": {"groups": [{
            "name": "Ultra",
            "buckets": [{
                "id": "ultra-daily",
                "name": "Daily allowance",
                "window": "daily",
                "remaining_fraction": remaining,
                "reset_time": allowance["resetsAt"],
                "disabled": False,
            }],
        }]}},
    }


def sanitize_morph_usage(data):
    """Whitelist the public dashboard metrics; never persist incidental response fields."""
    count_keys = ("spend", "requests", "inputTokens", "cachedInputTokens", "outputTokens")

    def counts(obj):
        return {k: obj.get(k, 0) for k in count_keys}

    def model(obj):
        out = {"model": obj.get("model", "unknown"), "includedInPlan": bool(obj.get("includedInPlan"))}
        out.update(counts(obj))
        return out

    return {
        "account": data.get("account", "organization"),
        "currency": data.get("currency", "USD"),
        "start": data.get("start"),
        "end": data.get("end"),
        "total": counts(data.get("total", {})),
        "days": [
            dict({"date": day.get("date"), "models": [model(m) for m in day.get("models", [])]}, **counts(day))
            for day in data.get("days", []) if isinstance(day, dict)
        ],
        "models": [model(m) for m in data.get("models", []) if isinstance(m, dict)],
        "ultraDailyAllowance": data.get("ultraDailyAllowance"),
    }


def parse_report(data):
    """-> list of {"name", "buckets": [{id,name,window,remaining,reset,disabled}]}; raises ValueError."""
    if not isinstance(data, dict):
        raise ValueError("input is not a JSON object")
    if "ultraDailyAllowance" in data:
        data = morph_report(data)
    if str(data.get("status", "SUCCESS")).upper() != "SUCCESS":
        raise ValueError("Morph status=%s: %s" % (data.get("status"), str(data.get("response", ""))[:200]))
    groups = []
    try:
        for g in data["command"]["data"]["groups"]:
            buckets = []
            for b in g.get("buckets", []):
                disabled = bool(b.get("disabled", False))
                raw_rem = b.get("remaining_fraction")
                rem = 0.0 if raw_rem is None else float(raw_rem)
                buckets.append({
                    "id": b.get("id") or (g["name"] + "/" + str(b.get("window"))),
                    "name": b.get("name", ""),
                    "window": b.get("window", ""),
                    "remaining": min(1.0, max(0.0, rem)),
                    "reset": parse_time(b.get("reset_time")),
                    "disabled": disabled,
                })
            groups.append({"name": g["name"], "buckets": buckets})
    except (KeyError, TypeError):
        groups = _parse_tsv(str(data.get("response", "")))
    if not any(g["buckets"] for g in groups):
        raise ValueError("no usage buckets found in Morph response")
    # If weekly is effectively exhausted (<1%, rounds to 0%), 5h quota is unusable;
    # suppress 5h so tiny API float drift (e.g. weekly 0.0034) cannot spam 5h alerts.
    for g in groups:
        weekly_empty = any(b["window"] == "weekly" and not b.get("disabled") and b["remaining"] < WEEKLY_EXHAUSTED
                           for b in g["buckets"])
        if weekly_empty:
            for b in g["buckets"]:
                if b["window"] == "5h":
                    b["disabled"] = True
    return groups


def _parse_tsv(text):
    """Fallback: 'group<TAB>label<TAB>NN%<TAB>reset' lines."""
    by = {}
    for line in text.splitlines():
        p = line.split("\t")
        if len(p) < 3:
            continue
        val = p[2].strip()
        disabled = val.lower() == "disabled"
        if disabled:
            rem = 0.0
        elif val.endswith("%"):
            try:
                rem = float(val[:-1]) / 100.0
            except ValueError:
                continue
        else:
            continue
        window = "5h" if "five" in p[1].lower() or "5" in p[1] else "weekly" if "week" in p[1].lower() else p[1]
        by.setdefault(p[0], []).append({
            "id": "%s/%s" % (p[0], window), "name": p[1], "window": window,
            "remaining": rem, "reset": parse_time(p[3]) if len(p) > 3 else None,
            "disabled": disabled})
    return [{"name": k, "buckets": v} for k, v in by.items()]


# ---------------------------------------------------------------- policy
def level(remaining):
    return sum(1 for t in THRESHOLDS if remaining < t)


def short_group(name):
    low = name.lower()
    if "ultra" in low:
        return "Ultra"
    return name


def window_label(window, fallback=""):
    if window == "5h":
        return "5h"
    if window == "weekly":
        return tr("weekly")
    if window == "daily":
        return tr("daily")
    return window or fallback


def label(group, bucket):
    return "%s %s" % (short_group(group["name"]), window_label(bucket["window"], bucket["name"]))


def fallback_label(bid, stored=None):
    std = {
        "ultra-daily": "Ultra %s" % tr("daily"),
    }.get(bid)
    return std or stored or bid


def already_reminded(state, bid, reset_dt):
    prev = parse_time(state.get("reminded", {}).get(bid))
    return bool(prev and abs((prev - reset_dt).total_seconds()) < 600)


def infer_window(bid, info=None):
    if info and info.get("window"):
        return info["window"]
    if "daily" in bid:
        return "daily"
    return "5h" if ("5h" in bid or "five" in bid.lower()) else "weekly"


def is_remind_due(remaining, disabled, reset_dt, state, bid, now, window=None):
    if disabled or not reset_dt:
        return False
    w = window or infer_window(bid)
    max_rem = FIVEH_ALERT_MAX if w == "5h" else REMIND_MAX_WEEKLY
    if remaining >= max_rem:
        return False
    secs = (reset_dt - now).total_seconds()
    return REMIND_MIN_SECS <= secs <= REMIND_BEFORE_SECS and not already_reminded(state, bid, reset_dt)


def decide(groups, state, now, force=False, include_daily=True):
    """-> list of (kind, text) reasons to post; empty = stay quiet."""
    reasons = []
    prev = state.get("buckets", {})
    if force:
        reasons.append(("force", "manual"))
    if not state.get("last_post"):
        reasons.append(("first", "first report"))
    for g in groups:
        for b in g["buckets"]:
            if b.get("disabled"):
                continue
            if is_remind_due(b["remaining"], False, b["reset"], state, b["id"], now, window=b["window"]):
                secs = (b["reset"] - now).total_seconds()
                reasons.append(("remind", tr("remind_inline", label=label(g, b), delta=fmt_delta(secs))))
            p = prev.get(b["id"])
            if not isinstance(p, dict) or p.get("disabled"):
                continue
            rt_prev = parse_time(p.get("reset"))
            prev_rem = float(p["remaining"]) if p.get("remaining") is not None else 0.0
            lv = level(b["remaining"])
            # Hysteresis: within the same reset cycle, don't re-alert a threshold already crossed.
            prev_lv = p.get("max_level", p.get("level", 0)) if same_cycle(rt_prev, b["reset"]) else 0
            if lv > prev_lv:
                reasons.append(("low", "%s <%d%%" % (label(g, b), round(THRESHOLDS[lv - 1] * 100))))
            jumped = b["remaining"] - prev_rem >= RESET_JUMP
            rolled = (b["reset"] and rt_prev and b["reset"] > rt_prev + dt.timedelta(minutes=30)
                      and b["remaining"] >= prev_rem + 0.05 and b["remaining"] >= 0.80)
            # For 5h buckets, only announce a reset if the user was actually low/blocked (<20%).
            if (jumped or rolled) and (b["window"] != "5h" or prev_rem < FIVEH_ALERT_MAX):
                reasons.append(("reset", "%s %s" % (label(g, b), tr("reset_word"))))
    if include_daily:
        local = tz_now(now)
        if (local.hour >= _runtime["daily_hour"] and state.get("last_daily") != local.strftime("%Y-%m-%d")
                and now.timestamp() - state.get("last_post", 0) >= DAILY_SLACK_SECS):
            reasons.append(("daily", "daily summary"))
    return reasons


def is_daily_due(root_state, now):
    local = tz_now(now)
    if local.hour < _runtime["daily_hour"]:
        return False
    if root_state.get("last_daily") == local.strftime("%Y-%m-%d"):
        return False
    # Only a recent full/combined post suppresses the daily summary (single-account events don't starve other accounts)
    last_post = int(root_state.get("last_daily_post", 0) or 0)
    return now.timestamp() - last_post >= DAILY_SLACK_SECS


# ------------------------------------------------------------ formatting
def fmt_delta(secs):
    secs = int(max(0, secs))
    if secs < 60:
        return tr("soon")
    d, rem = divmod(secs, 86400)
    h, rem = divmod(rem, 3600)
    m = rem // 60
    if d:
        return "%dd%dh" % (d, h)
    if h:
        return "%dh%02dm" % (h, m)
    return "%dm" % m


def fmt_reset(reset, now, with_delta=False):
    if not reset:
        return "?"
    loc = tz_now(reset)
    same_day = loc.date() == tz_now(now).date()
    when = loc.strftime("%H:%M") if same_day else loc.strftime("%m/%d %H:%M")
    if with_delta:
        secs = (reset - now).total_seconds()
        return "%s · %s" % (when, fmt_delta(secs)) if secs >= 60 else when
    return when


def same_cycle(reset_a, reset_b):
    if reset_a and reset_b:
        return abs((reset_a - reset_b).total_seconds()) < 600
    return reset_a is None and reset_b is None


def calc_burn_rate(bucket, state, now):
    """Return formatted burn rate like '-12%/h' or '-15%/d', or None if idle/unknown."""
    if bucket.get("disabled") or bucket["remaining"] < 0.005:
        return None
    hist = state.get("history", {}).get(bucket["id"], [])
    if not hist:
        return None
    now_ts = now.timestamp()
    window = RATE_WINDOW_5H if bucket["window"] == "5h" else RATE_WINDOW_WEEKLY
    cur_reset = bucket["reset"]
    ref = None
    for entry in sorted((e for e in hist if isinstance(e, list) and len(e) >= 2), key=lambda e: e[0]):
        ts, rem = entry[0], entry[1]
        rt = parse_time(entry[2]) if len(entry) > 2 else None
        age = now_ts - ts
        if age < RATE_MIN_SECS or age > window:
            continue
        if not same_cycle(rt, cur_reset):
            continue
        if rem < bucket["remaining"] - 0.01:
            continue
        ref = (ts, rem)
        break
    if not ref:
        return None
    dt_secs = now_ts - ref[0]
    drop = ref[1] - bucket["remaining"]
    if drop < 0.005 or dt_secs < RATE_MIN_SECS:
        return None
    pct_per_hour = (drop * 100.0) / (dt_secs / 3600.0)
    if round(pct_per_hour, 1) >= 10.0:
        return "-%d%%/h" % round(pct_per_hour)
    if pct_per_hour >= 1.0:
        return "-%.1f%%/h" % pct_per_hour
    pct_per_day = pct_per_hour * 24.0
    if pct_per_day >= 1.0 and dt_secs >= 2 * 3600:
        return "-%d%%/d" % round(pct_per_day)
    return None


def compute_rates(groups, state, now):
    return {
        b["id"]: calc_burn_rate(b, state, now)
        for g in groups for b in g["buckets"]
    }


def _alert_tags(reasons):
    alerts = []
    for kind, text in reasons:
        if kind == "low":
            alerts.append("⚠️ " + html.escape(text))
        elif kind == "reset":
            alerts.append("🔄 " + html.escape(text))
        elif kind == "remind":
            alerts.append("⏰ " + html.escape(text))
    return alerts


def _format_groups(groups, now, rates=None):
    rates = rates or {}
    lines = []
    for g in groups:
        ordered = sorted(g["buckets"], key=lambda x: 0 if x["window"] == "5h" else 1)
        active = [b for b in ordered if not b.get("disabled")]
        if not active:
            lines.append("%s %s" % (html.escape(short_group(g["name"])), tr("disabled")))
            continue
        single = len(active) == 1
        parts = []
        for b in active:
            w = html.escape(window_label(b["window"], b["name"]))
            pct = round(b["remaining"] * 100)
            reset_str = fmt_reset(b["reset"], now, with_delta=single) if b["reset"] else None
            rate = rates.get(b["id"])
            meta_parts = [x for x in (rate, reset_str) if x]
            if meta_parts:
                parts.append("%s <b>%d%%</b> (%s)" % (w, pct, " · ".join(meta_parts)))
            else:
                parts.append("%s <b>%d%%</b>" % (w, pct))
        lines.append("%s %s" % (html.escape(short_group(g["name"])), " · ".join(parts)))
    return lines


def format_message(groups, reasons, now, rates=None, email=None):
    loc = tz_now(now)
    head = "<b>Morph Ultra</b>"
    if email:
        head += " · %s" % html.escape(email)
    head += " · %s" % loc.strftime("%m/%d %H:%M")
    alerts = _alert_tags(reasons)
    if alerts:
        head += " · " + ", ".join(alerts)
    return "\n".join([head] + _format_groups(groups, now, rates=rates))


def format_multi_message(entries, now):
    """Format 1 or more account reports into a single compact HTML message."""
    if len(entries) == 1:
        e = entries[0]
        return format_message(e["groups"], e["reasons"], now, rates=e.get("rates"), email=e["email"])
    loc = tz_now(now)
    out = ["<b>Morph Ultra</b> · %s" % loc.strftime("%m/%d %H:%M")]
    for e in entries:
        out.append("")
        sub = "<b>%s</b>" % html.escape(e["email"])
        alerts = _alert_tags(e["reasons"])
        if alerts:
            sub += " · " + ", ".join(alerts)
        out.append(sub)
        out.extend(_format_groups(e["groups"], now, rates=e.get("rates")))
    return "\n".join(out)


def format_reminder_message(due, now):
    loc = tz_now(now)
    emails = sorted({item.get("email") for item in due if item.get("email")})
    if len(emails) == 1:
        head = "<b>Morph Ultra</b> · %s · %s · ⏰ %s" % (
            html.escape(emails[0]), loc.strftime("%m/%d %H:%M"), tr("remind_header"))
    else:
        head = "<b>Morph Ultra</b> · %s · ⏰ %s" % (loc.strftime("%m/%d %H:%M"), tr("remind_header"))
    out = [head]
    show_email = len(emails) > 1
    for item in due:
        when = fmt_reset(item["reset"], now, with_delta=False)
        delta = fmt_delta((item["reset"] - now).total_seconds())
        pct = round(item["remaining"] * 100)
        prefix = ("%s · " % html.escape(item["email"])) if show_email and item.get("email") else ""
        out.append(tr("remind_line", prefix=prefix, label=html.escape(item["label"]),
                      when=when, delta=delta, pct=pct))
    return "\n".join(out)


def html_to_markdown(text, bold="**", slack_escape=False):
    """Convert our minimal HTML subset (<b>, <i>, entities) to Discord/Slack markdown."""
    s = re.sub(r"<b>(.*?)</b>", lambda m: bold + m.group(1) + bold, text, flags=re.S)
    s = re.sub(r"<i>(.*?)</i>", lambda m: "_" + m.group(1) + "_", s, flags=re.S)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s)
    if slack_escape:
        s = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return s


# ----------------------------------------------------------- notifications
def _http_post_json(url, payload, label_name, check_telegram_ok=False):
    body = json.dumps(payload).encode()
    delay = 2
    for attempt in range(1, SEND_ATTEMPTS + 1):
        wait = delay
        try:
            req = urllib.request.Request(
                url, body, {"Content-Type": "application/json", "User-Agent": "morph-usage-bot/1.0"})
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
                raw = r.read()
            if check_telegram_ok:
                resp = json.loads(raw.decode() or "{}")
                if resp.get("ok"):
                    return True
                log("telegram replied not ok: %s" % resp.get("description"))
                return False
            return True
        except urllib.error.HTTPError as e:
            hdr_retry = e.headers.get("Retry-After") if e.headers else None
            try:
                parsed = json.loads(e.read().decode() or "{}")
                err = parsed if isinstance(parsed, dict) else {}
            except Exception:
                err = {}
            finally:
                e.close()
            desc = err.get("description") or err.get("message") or e.reason
            if e.code == 429:
                params = err.get("parameters")
                params = params if isinstance(params, dict) else {}
                retry_after = (params.get("retry_after")
                               or err.get("retry_after") or hdr_retry or delay)
                try:
                    wait = min(60, int(float(retry_after)) + 1)
                except (TypeError, ValueError):
                    wait = delay
            elif e.code < 500:
                log("%s HTTP %d: %s (not retrying)" % (label_name, e.code, desc))
                return False
            log("%s HTTP %d: %s (attempt %d/%d)" % (label_name, e.code, desc, attempt, SEND_ATTEMPTS))
        except (urllib.error.URLError, OSError, ValueError) as e:
            log("%s request failed: %s (attempt %d/%d)" % (label_name, e, attempt, SEND_ATTEMPTS))
        if attempt < SEND_ATTEMPTS:
            time.sleep(wait)
            delay *= 2
    return False


def send_telegram(token, chat, text, html_mode=True):
    url = "%s/bot%s/sendMessage" % (API_BASE, token)
    payload = {"chat_id": chat, "text": text, "disable_web_page_preview": True}
    if html_mode:
        payload["parse_mode"] = "HTML"
    return _http_post_json(url, payload, "telegram", check_telegram_ok=True)


def send_discord(webhook_url, text):
    return _http_post_json(webhook_url, {"content": html_to_markdown(text, bold="**")}, "discord")


def send_slack(webhook_url, text):
    return _http_post_json(webhook_url, {"text": html_to_markdown(text, bold="*", slack_escape=True)}, "slack")


def send_notifications(notifiers, text):
    """Send to all configured channels; return True if every channel succeeded."""
    # API errors can echo credentials. Redact centrally so no notifier can leak one.
    text = redact(text)
    all_ok = True
    for n in notifiers:
        kind = n["type"]
        if kind == "telegram":
            ok = send_telegram(n["token"], n["chat"], text)
        elif kind == "discord":
            ok = send_discord(n["url"], text)
        elif kind == "slack":
            ok = send_slack(n["url"], text)
        else:
            ok = False
        all_ok = all_ok and ok
    return all_ok


# ---------------------------------------------------------------- avatar
AVATAR_DIR = (os.environ.get("MORPH_AVATAR_DIR")
              or os.path.join(os.path.dirname(os.path.abspath(__file__)), "avatars"))
AVATAR_MIN_SECS = 30 * 60  # at most one profile-photo upload per 30 minutes
AVATAR_RETRY_SECS = 10 * 60  # back off after a failed upload


def avatar_bucket(fraction):
    """Round a 0..1 fraction down to a 5% step (0..100); None if unusable."""
    try:
        f = float(fraction)
    except (TypeError, ValueError):
        return None
    if f != f:
        return None
    f = min(1.0, max(0.0, f))
    return int(f * 100 + 1e-6) // 5 * 5


def avatar_fraction(entries):
    """Remaining quota of the best account: per group the tightest enabled window, per account its best group."""
    best = None
    for e in entries:
        for g in e["groups"]:
            rems = [b["remaining"] for b in g["buckets"] if not b.get("disabled")]
            if rems:
                best = max(best if best is not None else 0.0, min(rems))
    return best


def set_profile_photo(token, path):
    """setMyProfilePhoto with a fresh multipart JPG upload (profile photos cannot be reused)."""
    with open(path, "rb") as f:
        data = f.read()
    boundary = "usagebot%x" % int(time.time() * 1e6)
    photo = json.dumps({"type": "static", "photo": "attach://avatar"})
    body = b"".join([
        ("--%s\r\nContent-Disposition: form-data; name=\"photo\"\r\n\r\n%s\r\n" % (boundary, photo)).encode(),
        ("--%s\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"%s\"\r\n"
         "Content-Type: image/jpeg\r\n\r\n" % (boundary, os.path.basename(path))).encode(),
        data, ("\r\n--%s--\r\n" % boundary).encode(),
    ])
    req = urllib.request.Request("%s/bot%s/setMyProfilePhoto" % (API_BASE, token), body, {
        "Content-Type": "multipart/form-data; boundary=" + boundary, "User-Agent": "morph-usage-bot/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            resp = json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            resp = json.loads(e.read().decode() or "{}")
        except ValueError:
            resp = {}
        finally:
            e.close()
        raise RuntimeError("HTTP %d: %s" % (e.code, resp.get("description") or e.reason))
    if not resp.get("ok"):
        raise RuntimeError("telegram replied not ok: %s" % resp.get("description"))
    return True


def maybe_update_avatar(notifiers, state, fraction, now):
    """Upload the ring avatar for a new 5% bucket. Never raises: a poll must not fail over cosmetics."""
    av = None
    try:
        bucket = avatar_bucket(fraction)
        tg = next((n for n in notifiers if n.get("type") == "telegram"), None)
        if bucket is None or tg is None:
            return False
        av = state.setdefault("avatar", {})
        ts = int(now.timestamp())
        if bucket == av.get("last_bucket"):
            return False
        if ts - int(av.get("last_upload_ts") or 0) < AVATAR_MIN_SECS:
            return False
        if ts - int(av.get("last_error_ts") or 0) < AVATAR_RETRY_SECS:
            return False
        set_profile_photo(tg["token"], os.path.join(AVATAR_DIR, "ring-%03d.jpg" % bucket))
        av.update(last_bucket=bucket, last_upload_ts=ts)
        av.pop("last_error", None)
        av.pop("last_error_ts", None)
        log("avatar updated to %d%%" % bucket)
        return True
    except Exception as e:  # noqa: BLE001 - avatar is best-effort
        msg = redact(str(e))[:200]
        log("avatar update failed: %s" % msg)
        if isinstance(av, dict):
            av["last_error"] = msg
            av["last_error_ts"] = int(now.timestamp())
        return False


# ----------------------------------------------------------------- state
def load_state(path):
    try:
        with open(path) as f:
            s = json.load(f)
        return s if isinstance(s, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


def ensure_v2_state(state, default_email=None):
    """Upgrade legacy single-account state dict in place to v2 multi-account schema."""
    if state.get("version") == 2 and isinstance(state.get("accounts"), dict):
        return state
    accounts = {}
    if state.get("buckets") and default_email:
        acc = {
            "email": default_email,
            "buckets": state.get("buckets", {}),
            "history": state.get("history", {}),
            "reminded": state.get("reminded", {}),
            "last_post": state.get("last_post", 0),
            "last_seen": state.get("last_seen", 0),
        }
        if "last_error_alert" in state:
            acc["last_error_alert"] = state["last_error_alert"]
        if "fail_streak" in state:
            acc["fail_streak"] = state["fail_streak"]
        accounts[default_email] = acc
    v2 = {
        "version": 2,
        "accounts": accounts,
    }
    if state.get("last_daily"):
        v2["last_daily"] = state["last_daily"]
    if state.get("last_post"):
        v2["last_daily_post"] = state["last_post"]
    state.clear()
    state.update(v2)
    return state


def observe(groups, state, now, posted, reasons, update_daily=True):
    """Update an account state dict in place with the latest observation."""
    now_ts = int(now.timestamp())
    prev_buckets = state.get("buckets", {})
    new_buckets = {}
    for g in groups:
        for b in g["buckets"]:
            bid = b["id"]
            lv = level(b["remaining"])
            p = prev_buckets.get(bid)
            if not isinstance(p, dict):
                p = {}
            rt_prev = parse_time(p.get("reset"))
            prev_rem = float(p["remaining"]) if p.get("remaining") is not None else 0.0
            same = same_cycle(rt_prev, b["reset"]) and b["remaining"] <= prev_rem + 0.05
            max_lv = max(lv, p.get("max_level", p.get("level", 0))) if same and not b.get("disabled") else lv
            new_buckets[bid] = {
                "label": label(g, b), "window": b["window"], "remaining": round(b["remaining"], 4),
                "level": lv, "max_level": max_lv,
                "reset": b["reset"].strftime("%Y-%m-%dT%H:%M:%SZ") if b["reset"] else None,
                "disabled": bool(b.get("disabled", False)),
            }
    state["buckets"] = new_buckets
    history = state.setdefault("history", {})
    for g in groups:
        for b in g["buckets"]:
            bid = b["id"]
            if b.get("disabled"):
                history.pop(bid, None)
                continue
            rem = round(b["remaining"], 4)
            rt_iso = b["reset"].strftime("%Y-%m-%dT%H:%M:%SZ") if b["reset"] else None
            hist = [e for e in history.get(bid, []) if isinstance(e, list) and len(e) >= 2]
            if hist:
                last_ts, last_rem = hist[-1][0], hist[-1][1]
                last_rt = parse_time(hist[-1][2]) if len(hist[-1]) > 2 else None
                if not same_cycle(last_rt, b["reset"]) or rem > last_rem + 0.02:
                    hist = []  # new reset cycle -> reset burn-rate baseline
                elif now_ts - last_ts < 600 and abs(rem - last_rem) < 0.01:
                    history[bid] = hist[-HISTORY_MAX:]
                    continue
            hist.append([now_ts, rem, rt_iso])
            history[bid] = hist[-HISTORY_MAX:]
    if posted:
        reminded = state.setdefault("reminded", {})
        for g in groups:
            for b in g["buckets"]:
                if is_remind_due(b["remaining"], b.get("disabled", False), b["reset"], state, b["id"], now,
                                 window=b["window"]):
                    reminded[b["id"]] = b["reset"].strftime("%Y-%m-%dT%H:%M:%SZ")
    state["last_seen"] = now_ts
    if posted:
        state["last_post"] = now_ts
    if update_daily:
        local = tz_now(now)
        if local.hour >= _runtime["daily_hour"] and now.timestamp() - state.get("last_post", 0) < DAILY_SLACK_SECS:
            state["last_daily"] = local.strftime("%Y-%m-%d")


def _bad_input_snippet(raw, exc):
    stripped = raw.strip()
    if not stripped:
        return "empty input"
    if stripped.startswith("{"):
        return str(exc)
    return "Morph API: " + stripped[:200]


def _handle_fetch_error(notifiers, acc_state, raw, exc, now, dry_run=False, email=None):
    snippet = _bad_input_snippet(raw, exc)
    log("bad input%s: %s" % ((" (%s)" % email) if email else "", snippet))
    if dry_run:
        return
    streak = int(acc_state.get("fail_streak", 0)) + 1
    acc_state["fail_streak"] = streak
    acc_state["last_error"] = redact(snippet)[:240]
    acc_state["last_error_at"] = int(now.timestamp())
    low_snip = snippet.lower()
    is_auth_err = any(k in low_snip for k in ("sign in", "login", "auth", "credential", "token"))
    if ((streak >= FAIL_STREAK_ALERT or is_auth_err)
            and now.timestamp() - acc_state.get("last_error_alert", 0) >= ERROR_ALERT_SECS):
        prefix = ("<b>Morph Ultra</b> · %s · ⚠️ %s" % (html.escape(email), tr("fetch_failed"))
                  if email else "<b>Morph Ultra</b> · ⚠️ %s" % tr("fetch_failed"))
        msg = "%s\n%s\n%s" % (prefix, html.escape(snippet[:200]), tr("fetch_hint"))
        if send_notifications(notifiers, msg):
            acc_state["last_error_alert"] = int(now.timestamp())


# ------------------------------------------------------------ operations
def check_reminders(notifiers, now, dry_run=False):
    """Inspect saved state.json and send <=1h reset heads-up once per reset."""
    if not dry_run:
        os.makedirs(os.path.dirname(STATE_FILE) or ".", exist_ok=True)
    lock = None
    if not dry_run:
        lock = open(STATE_FILE + ".lock", "a")
        fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        state = load_state(STATE_FILE)
        due = []
        if state.get("version") == 2 and isinstance(state.get("accounts"), dict):
            targets = [(email, acc) for email, acc in sorted(state["accounts"].items())]
        else:
            targets = [(None, state)]
        for email, acc_state in targets:
            for bid, info in sorted(acc_state.get("buckets", {}).items()):
                if not isinstance(info, dict):
                    continue
                rt = parse_time(info.get("reset"))
                raw_rem = info.get("remaining")
                try:
                    rem = 1.0 if raw_rem is None else float(raw_rem)
                except (TypeError, ValueError):
                    continue
                dis = bool(info.get("disabled", False))
                if is_remind_due(rem, dis, rt, acc_state, bid, now, window=infer_window(bid, info)):
                    due.append({
                        "email": email,
                        "acc_state": acc_state,
                        "id": bid,
                        "label": fallback_label(bid, info.get("label")),
                        "remaining": rem,
                        "reset": rt,
                    })
        if not due:
            return 0
        text = format_reminder_message(due, now)
        if dry_run:
            print(text)
            return 0
        if not send_notifications(notifiers, text):
            return 1
        now_ts = int(now.timestamp())
        for item in due:
            acc = item["acc_state"]
            acc.setdefault("reminded", {})[item["id"]] = item["reset"].strftime("%Y-%m-%dT%H:%M:%SZ")
            acc["last_post"] = now_ts
        if state.get("version") == 2:
            reminded_emails = {i["email"] for i in due if i.get("email")}
            all_emails = set(state.get("accounts", {}).keys())
            if all_emails and reminded_emails >= all_emails:
                state["last_daily_post"] = now_ts
        save_state(STATE_FILE, state)
        log("reminded (%s)" % ", ".join(
            ("%s:%s" % (i["email"], i["id"])) if i["email"] else i["id"] for i in due))
        return 0
    finally:
        if lock:
            lock.close()


def poll_accounts(notifiers, now, force=False, dry_run=False, fetcher=None):
    """Poll the configured Morph account and emit event notifications."""
    accounts = discover_accounts()
    if not accounts:
        log("MORPH_API_KEY is not configured")
        return 3
    fetcher = fetcher or fetch_account_usage

    poll_lock = None
    if not dry_run:
        os.makedirs(os.path.dirname(STATE_FILE) or ".", exist_ok=True)
        # Serialize concurrent polls (timer + manual web refresh) so notifications
        # and history writes cannot race, without blocking reminders.
        poll_lock = open(STATE_FILE + ".poll.lock", "a")
        fcntl.flock(poll_lock, fcntl.LOCK_EX)

    try:
        # Fetch all accounts BEFORE holding state.json.lock so slow network calls don't block reminders
        fetched = [(acc, fetcher(acc["dir"])) for acc in accounts]

        lock = None
        if not dry_run:
            lock = open(STATE_FILE + ".lock", "a")
            fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            state = load_state(STATE_FILE)
            ensure_v2_state(state, default_email=accounts[0]["email"] if len(accounts) == 1 else None)

            # Prune state entries for removed accounts so stale reminders never fire
            active_emails = {acc["email"] for acc in accounts}
            for stale in [k for k in list(state["accounts"]) if k not in active_emails]:
                state["accounts"].pop(stale, None)

            daily_due = is_daily_due(state, now)
            parsed_ok = []
            any_error = False

            for acc, raw in fetched:
                email = acc["email"]
                acc_state = state["accounts"].setdefault(email, {"email": email})
                acc_state["email"] = email
                try:
                    raw_data = json.loads(raw)
                    groups = parse_report(raw_data)
                    if isinstance(raw_data, dict) and "ultraDailyAllowance" in raw_data:
                        acc_state["morph"] = sanitize_morph_usage(raw_data)
                except ValueError as e:
                    any_error = True
                    _handle_fetch_error(notifiers, acc_state, raw, e, now, dry_run=dry_run, email=email)
                    continue
                reasons = decide(groups, acc_state, now, force=force, include_daily=False)
                if daily_due:
                    reasons.append(("daily", "daily summary"))
                rates = compute_rates(groups, acc_state, now)
                parsed_ok.append({
                    "email": email,
                    "acc_state": acc_state,
                    "groups": groups,
                    "reasons": reasons,
                    "rates": rates,
                })

            if not parsed_ok:
                if not dry_run:
                    save_state(STATE_FILE, state)
                return 2

            avatar_frac = avatar_fraction(parsed_ok)

            # Combined report if daily/force, otherwise include only accounts with active events
            if force or daily_due:
                to_post = parsed_ok
            else:
                to_post = [e for e in parsed_ok if e["reasons"]]

            if not to_post:
                log("nothing to report")
                if not dry_run:
                    for e in parsed_ok:
                        observe(e["groups"], e["acc_state"], now, False, [], update_daily=False)
                        e["acc_state"].pop("fail_streak", None)
                        e["acc_state"].pop("last_error_alert", None)
                        e["acc_state"].pop("last_error", None)
                        e["acc_state"].pop("last_error_at", None)
                    maybe_update_avatar(notifiers, state, avatar_frac, now)
                    save_state(STATE_FILE, state)
                return 2 if any_error else 0

            text = format_multi_message(to_post, now)
            if dry_run:
                print(text)
                return 0
            if not send_notifications(notifiers, text):
                # Still persist error streak for any failed accounts, leave ok accounts untouched for retry
                if any_error:
                    save_state(STATE_FILE, state)
                return 1

            posted_emails = {e["email"] for e in to_post}
            log("posted (%s)" % ", ".join(
                "%s:[%s]" % (e["email"], ",".join(r[0] for r in e["reasons"])) for e in to_post))
            for e in parsed_ok:
                was_posted = e["email"] in posted_emails
                observe(e["groups"], e["acc_state"], now, was_posted, e["reasons"], update_daily=False)
                e["acc_state"].pop("fail_streak", None)
                e["acc_state"].pop("last_error_alert", None)
                e["acc_state"].pop("last_error", None)
                e["acc_state"].pop("last_error_at", None)

            now_ts = int(now.timestamp())
            if daily_due or (not any_error and (force or len(to_post) == len(accounts))):
                state["last_daily_post"] = now_ts
                local = tz_now(now)
                if local.hour >= _runtime["daily_hour"]:
                    state["last_daily"] = local.strftime("%Y-%m-%d")
            maybe_update_avatar(notifiers, state, avatar_frac, now)
            save_state(STATE_FILE, state)
            return 2 if any_error else 0
        finally:
            if lock:
                lock.close()
    finally:
        if poll_lock:
            poll_lock.close()


# ------------------------------------------------------------------ main
def run(args, stdin=None, now=None, fetcher=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    probe_only = getattr(args, "probe_rate_limits", False)
    notifiers = get_config(quiet=args.dry_run or probe_only) or ([] if args.dry_run else None)
    if probe_only:
        return probe_rate_limits(now=now, dry_run=args.dry_run)
    if notifiers is None:
        return 3

    if args.test:
        loc = tz_now(now)
        tz_abbr = loc.tzname() or ""
        when = ("%s %s" % (loc.strftime("%Y-%m-%d %H:%M"), tz_abbr)).strip()
        ok = send_notifications(notifiers, tr("online", when=when))
        return 0 if ok else 1

    if getattr(args, "check_reminders", False):
        return check_reminders(notifiers, now, dry_run=args.dry_run)

    if getattr(args, "poll_accounts", False):
        return poll_accounts(notifiers, now, force=args.force, dry_run=args.dry_run, fetcher=fetcher)

    raw = (stdin if stdin is not None else sys.stdin).read(MAX_STDIN_BYTES)

    os.makedirs(os.path.dirname(STATE_FILE) or ".", exist_ok=True) if not args.dry_run else None
    lock = None
    if not args.dry_run:
        lock = open(STATE_FILE + ".lock", "a")
        fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        state = load_state(STATE_FILE)
        try:
            groups = parse_report(json.loads(raw))
        except ValueError as e:  # includes JSONDecodeError
            _handle_fetch_error(notifiers, state, raw, e, now, dry_run=args.dry_run)
            if not args.dry_run:
                save_state(STATE_FILE, state)
            return 2

        reasons = decide(groups, state, now, force=args.force)
        if not reasons:
            log("nothing to report")
            if not args.dry_run:
                observe(groups, state, now, False, reasons)
                state.pop("fail_streak", None)
                state.pop("last_error_alert", None)
                state.pop("last_error", None)
                state.pop("last_error_at", None)
                save_state(STATE_FILE, state)
            return 0
        text = format_message(groups, reasons, now, rates=compute_rates(groups, state, now))
        if args.dry_run:
            print(text)
            return 0
        if not send_notifications(notifiers, text):
            return 1  # state untouched -> next run retries
        log("posted (%s)" % ", ".join(r[0] for r in reasons))
        observe(groups, state, now, True, reasons)
        state.pop("last_error_alert", None)
        state.pop("fail_streak", None)
        state.pop("last_error", None)
        state.pop("last_error_at", None)
        save_state(STATE_FILE, state)
        return 0
    finally:
        if lock:
            lock.close()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--test", action="store_true", help="send a test message and exit")
    ap.add_argument("--dry-run", action="store_true", help="print the message instead of sending")
    ap.add_argument("--force", action="store_true", help="post regardless of schedule")
    ap.add_argument("--check-reminders", action="store_true",
                    help="check saved state for buckets resetting within 1 hour")
    ap.add_argument("--poll-accounts", action="store_true",
                    help="poll the configured Morph account and send notifications")
    ap.add_argument("--probe-rate-limits", action="store_true",
                    help="sample live per-model rate-limit headers with max_tokens=1")
    args = ap.parse_args(argv)
    if (not args.test and not args.check_reminders and not args.poll_accounts
            and not args.probe_rate_limits and sys.stdin.isatty()):
        ap.error("pipe Morph usage JSON into stdin (or use --poll-accounts / --check-reminders / --test)")
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
