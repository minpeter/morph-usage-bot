#!/usr/bin/env python3
"""morph-usage-bot web dashboard: zero-dependency local/LAN status UI & JSON API.

Reads /var/lib/morph-usage-bot/state.json without extra Morph API calls on page
load. Supports manual refresh (POST /api/refresh with 60s cooldown).

Config (in config.env or environment):
    WEB_HOST         bind address (default 127.0.0.1; use 0.0.0.0 for LAN)
    WEB_PORT         listen port (default 8788)
    WEB_BASIC_AUTH   optional "user:password" for HTTP Basic Auth
"""
import argparse
import base64
import datetime as dt
import hmac
import json
import mimetypes
import os
import subprocess
import sys
import threading
import time
import traceback
import zoneinfo
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import bot  # noqa: E402

REFRESH_COOLDOWN_SECS = 60
STATIC_DIR_OVERRIDE = os.environ.get("WEB_STATIC_DIR", "")

_refresh_lock = threading.Lock()
_refresh_state = {"running": False, "last_ts": 0.0}
_settings_lock = threading.Lock()
_settings_cache = {"key": None, "value": None}


def _describe_tz(tz_obj, now=None):
    """Return (tz_label, tz_iana_or_none, tz_offset_min) from an actually resolved tzinfo."""
    now = now or dt.datetime.now(dt.timezone.utc)
    iana = getattr(tz_obj, "key", None)
    off = tz_obj.utcoffset(now)
    off_min = int(off.total_seconds() // 60) if off is not None else 0
    if iana:
        return str(iana), str(iana), off_min
    if off_min == 0:
        return "UTC", "UTC", 0
    sign = "+" if off_min >= 0 else "-"
    a = abs(off_min)
    h, m = divmod(a, 60)
    label = "UTC%s%d:%02d" % (sign, h, m) if m else "UTC%s%d" % (sign, h)
    return label, None, off_min


def load_web_settings():
    """Reload env config (language, TZ, host/port/auth) safely with mtime caching."""
    path = bot.resolve_env_file()
    try:
        st = os.stat(path)
        file_sig = (path, st.st_mtime_ns, st.st_size)
    except OSError:
        file_sig = (path, None, None)
    env_sig = tuple(
        os.environ.get(k, "")
        for k in ("BOT_LANG", "TZ", "TZ_OFFSET", "WEB_HOST", "WEB_PORT", "WEB_BASIC_AUTH", "POLL_INTERVAL_MIN")
    )
    cache_key = (file_sig, env_sig)

    with _settings_lock:
        if _settings_cache["key"] == cache_key and _settings_cache["value"] is not None:
            return _settings_cache["value"]

    cfg = bot.load_env(path, quiet=True)

    def get(key, default=""):
        val = cfg.get(key)
        if val is not None and val != "":
            return val
        return os.environ.get(key, default)

    lang = get("BOT_LANG", "en").strip().lower()
    lang = lang if lang in bot.STRINGS else "en"
    resolved_tz = bot.resolve_timezone(
        get("TZ", "").strip() or None,
        get("TZ_OFFSET", "").strip() or None,
    )
    host = get("WEB_HOST", "127.0.0.1").strip() or "127.0.0.1"
    try:
        port = int(get("WEB_PORT", "8788"))
    except ValueError:
        port = 8788
    basic_auth = get("WEB_BASIC_AUTH", "").strip()
    try:
        poll_interval_min = int(float(get("POLL_INTERVAL_MIN", "30")))
    except ValueError:
        poll_interval_min = 30
    poll_interval_min = max(1, min(1440, poll_interval_min))
    tz_label, tz_iana, tz_offset_min = _describe_tz(resolved_tz)
    result = {
        "host": host,
        "port": port,
        "basic_auth": basic_auth,
        "lang": lang,
        "tz_obj": resolved_tz,
        "tz_label": tz_label,
        "tz_iana": tz_iana,
        "tz_offset_min": tz_offset_min,
        "poll_interval_min": poll_interval_min,
    }
    with _settings_lock:
        bot._runtime["lang"] = lang
        bot._runtime["tz"] = resolved_tz
        if basic_auth and basic_auth not in bot._secrets:
            bot._secrets.append(basic_auth)
        _settings_cache["key"] = cache_key
        _settings_cache["value"] = result
    return result


def _parse_rate_per_hour(rate_str):
    """Extract numeric burn rate in percentage points per hour (positive float) from rate string."""
    if not rate_str:
        return None
    s = rate_str.strip()
    try:
        if s.endswith("%/h"):
            val = abs(float(s[:-3]))
            return round(val, 2) if val > 0 else None
        if s.endswith("%/d"):
            val = abs(float(s[:-3])) / 24.0
            return round(val, 3) if val > 0 else None
    except ValueError:
        return None
    return None


def _group_from_bid(bid, label_text):
    low = (bid + " " + (label_text or "")).lower()
    if "ultra" in low:
        return "Ultra"
    if "gemini" in low:
        return "Gemini"
    if "3p" in low or "claude" in low or "gpt" in low:
        return "Claude·GPT"
    if "/" in bid:
        return bot.short_group(bid.split("/", 1)[0])
    return label_text or bid


def build_usage_payload(now=None):
    """Build sanitized JSON snapshot from state.json for the web UI."""
    now = now or dt.datetime.now(dt.timezone.utc)
    settings = load_web_settings()
    state = bot.load_state(bot.STATE_FILE)

    if state.get("version") == 2 and isinstance(state.get("accounts"), dict):
        raw_accounts = [(email, acc) for email, acc in sorted(state["accounts"].items())]
    elif state.get("buckets"):
        raw_accounts = [("default", state)]
    else:
        raw_accounts = []

    accounts_out = []
    upcoming = []

    for email, acc in raw_accounts:
        buckets_map = acc.get("buckets", {})
        history_map = acc.get("history", {})
        by_group = {}

        for bid, info in sorted(buckets_map.items()):
            if not isinstance(info, dict):
                continue
            try:
                w = bot.infer_window(bid, info)
                gname = _group_from_bid(bid, info.get("label", ""))
                raw_rem = info.get("remaining")
                rem = float(raw_rem) if raw_rem is not None else 0.0
                rem = max(0.0, min(1.0, rem))
                dis = bool(info.get("disabled", False))
                rt = bot.parse_time(info.get("reset"))
            except (TypeError, ValueError):
                continue
            b_obj = {
                "id": bid,
                "window": w,
                "remaining": rem,
                "disabled": dis,
                "reset": rt,
            }
            rate = bot.calc_burn_rate(b_obj, acc, now)
            rate_pct_per_hour = _parse_rate_per_hour(rate)
            hist_pts = []
            for entry in history_map.get(bid, []):
                if isinstance(entry, list) and len(entry) >= 2:
                    try:
                        hist_pts.append([int(entry[0]), round(float(entry[1]) * 100, 1)])
                    except (TypeError, ValueError):
                        continue

            reset_iso = rt.strftime("%Y-%m-%dT%H:%M:%SZ") if rt else None
            reset_ts = int(rt.timestamp()) if rt else None
            reset_local = bot.fmt_reset(rt, now, with_delta=False) if rt else None
            bucket_out = {
                "id": bid,
                "window": w,
                "label": bot.window_label(w, bid),
                "remaining": round(rem, 4),
                "pct": round(rem * 100),
                "disabled": dis,
                "reset": reset_iso,
                "reset_ts": reset_ts,
                "reset_local": reset_local,
                "rate": rate,
                "rate_pct_per_hour": rate_pct_per_hour,
                "history": hist_pts,
            }
            by_group.setdefault(gname, []).append(bucket_out)

            if rt and not dis and (rt - now).total_seconds() > 0:
                if w in ("daily", "weekly") or rem < 0.99:
                    upcoming.append({
                        "email": email,
                        "group": gname,
                        "window": w,
                        "label": "%s %s" % (gname, bot.window_label(w, bid)),
                        "pct": round(rem * 100),
                        "reset": reset_iso,
                        "reset_ts": reset_ts,
                        "reset_local": reset_local,
                        "secs_left": int((rt - now).total_seconds()),
                    })

        groups_out = []
        group_order = {"Gemini": 0, "Claude·GPT": 1}
        for gname in sorted(by_group.keys(), key=lambda x: (group_order.get(x, 99), x)):
            blist = sorted(by_group[gname], key=lambda x: 0 if x["window"] == "5h" else 1)
            groups_out.append({"name": gname, "buckets": blist})

        fail_streak = int(acc.get("fail_streak", 0) or 0)
        quota_buckets = [b for g in groups_out for b in g["buckets"] if b["window"] in ("daily", "weekly")]
        if fail_streak >= bot.FAIL_STREAK_ALERT:
            status = "error"
        elif not groups_out:
            status = "pending"
        elif quota_buckets and all(b["remaining"] < bot.WEEKLY_EXHAUSTED for b in quota_buckets):
            status = "exhausted"
        elif any(not b["disabled"] and b["remaining"] < 0.20 for g in groups_out for b in g["buckets"]):
            status = "low"
        else:
            status = "ok"

        accounts_out.append({
            "email": email,
            "status": status,
            "fail_streak": fail_streak,
            "last_error": acc.get("last_error") or None,
            "last_error_at": int(acc.get("last_error_at", 0) or 0),
            "last_seen": int(acc.get("last_seen", 0) or 0),
            "last_post": int(acc.get("last_post", 0) or 0),
            "groups": groups_out,
            "morph": acc.get("morph"),
            "rate_limits": acc.get("rate_limits", {}),
        })

    upcoming.sort(key=lambda x: x["reset_ts"])
    with _refresh_lock:
        running = _refresh_state["running"]
        elapsed = time.time() - _refresh_state["last_ts"]
        cooldown_left = max(0, int(REFRESH_COOLDOWN_SECS - elapsed)) if _refresh_state["last_ts"] else 0

    tz_label, tz_iana, tz_offset_min = _describe_tz(settings["tz_obj"], now)
    # The poll timer fires on wall-clock boundaries (`OnCalendar=*:0/30`), which are
    # exact multiples of the interval in epoch seconds, so the next run is arithmetic.
    interval_secs = settings["poll_interval_min"] * 60
    now_ts = int(now.timestamp())
    next_poll_ts = (now_ts // interval_secs + 1) * interval_secs
    return {
        "generated_at": now_ts,
        "lang": settings["lang"],
        "tz": tz_label,
        "tz_iana": tz_iana,
        "tz_offset_min": tz_offset_min,
        "poll_interval_min": settings["poll_interval_min"],
        "next_poll_ts": next_poll_ts,
        "refreshing": running,
        "refresh_cooldown_left": cooldown_left,
        "accounts": accounts_out,
        "upcoming_resets": upcoming,
    }


# Filled official Morph brand mark (viewBox 0 0 48 57).
MORPH_BRAND_PATH = (
    "M16.5586 10.5C17.4193 10.5 18.1838 11.0507 18.4561 11.8672L19.5439 15.1328C19.8162 15.9493 "
    "20.5807 16.5 21.4414 16.5H26.5586C27.4193 16.5 28.1838 15.9493 28.4561 15.1328L29.5439 "
    "11.8672C29.8162 11.0507 30.5807 10.5 31.4414 10.5H34.5586C35.4193 10.5 36.1838 11.0507 "
    "36.4561 11.8672L37.6523 15.458C37.8686 16.1067 38.402 16.6008 39.0654 16.7666L44.4854 "
    "18.1211C45.3756 18.3438 46 19.1439 46 20.0615V36.9385C46 37.8561 45.3756 38.6562 44.4854 "
    "38.8789L39.0654 40.2334C38.402 40.3992 37.8686 40.8933 37.6523 41.542L36.4561 45.1328C36.1838 "
    "45.9493 35.4193 46.5 34.5586 46.5H31.4414C30.5807 46.5 29.8162 45.9493 29.5439 45.1328L28.8779 "
    "43.1328C28.4463 41.8379 29.4095 40.5003 30.7744 40.5H36C37.1046 40.5 38 39.6046 38 38.5V18.5C38 "
    "17.3954 37.1046 16.5 36 16.5H30C28.8954 16.5 28 17.3954 28 18.5V32.5C28 33.6046 27.1046 34.5 26 "
    "34.5H22C20.8954 34.5 20 33.6046 20 32.5V18.5C20 17.3954 19.1046 16.5 18 16.5H12C10.8954 16.5 10 "
    "17.3954 10 18.5V38.5C10 39.6046 10.8954 40.5 12 40.5H17.2256C18.5905 40.5003 19.5537 41.8379 "
    "19.1221 43.1328L18.4561 45.1328C18.1838 45.9493 17.4193 46.5 16.5586 46.5H13.4414C12.5807 46.5 "
    "11.8162 45.9493 11.5439 45.1328L10.3477 41.542C10.1314 40.8933 9.59795 40.3992 8.93457 40.2334L3.51465 "
    "38.8789C2.62444 38.6562 2.00001 37.8561 2 36.9385V20.0615C2.00001 19.1439 2.62444 18.3438 3.51465 "
    "18.1211L8.93457 16.7666C9.59795 16.6008 10.1314 16.1067 10.3477 15.458L11.5439 11.8672C11.8162 "
    "11.0507 12.5807 10.5 13.4414 10.5H16.5586Z"
)


def _prom_escape(value):
    return (
        str(value)
        .replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
    )


def _prom_labels(pairs):
    if not pairs:
        return ""
    return "{" + ",".join('%s="%s"' % (k, _prom_escape(v)) for k, v in pairs) + "}"


def _build_health_payload(now=None):
    """Aggregate health & freshness snapshot without exposing secrets."""
    payload = build_usage_payload(now=now)
    accounts = payload.get("accounts") or []
    now_ts = int(payload.get("generated_at") or 0)
    poll_min = int(payload.get("poll_interval_min") or 30)
    last_seen = max((int(a.get("last_seen") or 0) for a in accounts), default=0)
    age = max(0, now_ts - last_seen) if last_seen > 0 else None
    stale_limit = poll_min * 60 * 2 + 120
    stale = bool(accounts) and (age is None or age > stale_limit)
    accounts_error = sum(1 for a in accounts if a.get("status") == "error")
    return {
        "ok": True,
        "stale": stale,
        "accounts": len(accounts),
        "accounts_error": accounts_error,
        "last_seen": last_seen,
        "last_seen_age_secs": age,
        "poll_interval_min": poll_min,
    }


def build_prometheus_metrics(payload):
    """Render Prometheus text exposition format (0.0.4) from a sanitized Morph usage payload."""
    accounts = payload.get("accounts") or []
    status_counts = {s: 0 for s in ("ok", "low", "exhausted", "error", "pending")}
    for acc in accounts:
        st = acc.get("status", "pending")
        if st in status_counts:
            status_counts[st] += 1

    lines = [
        "# HELP morph_up Whether morph-usage-bot web exporter is up.",
        "# TYPE morph_up gauge",
        "morph_up 1",
        "# HELP morph_accounts_total Number of monitored Morph accounts by status.",
        "# TYPE morph_accounts_total gauge",
    ]
    for st in ("ok", "low", "exhausted", "error", "pending"):
        lines.append("morph_accounts_total%s %d" % (_prom_labels([("status", st)]), status_counts[st]))

    sections = {
        "last_seen": [],
        "fail": [],
        "rem": [],
        "reset": [],
        "rate": [],
        "daily_limit": [],
        "daily_spent": [],
        "daily_rem": [],
        "mtd_spend": [],
        "mtd_req": [],
        "mtd_tok": [],
        "rl_status": [],
        "rl_ts": [],
        "rl_lim": [],
        "rl_rem": [],
        "rl_blim": [],
        "rl_brem": [],
        "rl_areq_lim": [],
        "rl_areq_rem": [],
    }

    rl_statuses = ("ok", "partial", "limited", "daily_limit", "capacity", "error")

    for acc in accounts:
        email = acc.get("email", "")
        al = _prom_labels([("account", email)])
        last_seen_val = int(acc.get("last_seen") or 0)
        if last_seen_val > 0:
            sections["last_seen"].append("morph_account_last_seen_timestamp_seconds%s %d" % (al, last_seen_val))
        sections["fail"].append("morph_account_fail_streak%s %d" % (al, int(acc.get("fail_streak") or 0)))
        for g in acc.get("groups") or []:
            gname = g.get("name", "")
            for b in g.get("buckets") or []:
                win = b.get("window", "")
                bl = _prom_labels([("account", email), ("group", gname), ("window", win)])
                if not b.get("disabled", False):
                    sections["rem"].append("morph_quota_remaining_ratio%s %.4f" % (bl, float(b.get("remaining") or 0.0)))
                if b.get("reset_ts") is not None:
                    sections["reset"].append("morph_quota_reset_timestamp_seconds%s %d" % (bl, int(b["reset_ts"])))
                if b.get("rate_pct_per_hour") is not None:
                    sections["rate"].append("morph_quota_burn_rate_pct_per_hour%s %.4f" % (bl, float(b["rate_pct_per_hour"])))

        morph_data = acc.get("morph") if isinstance(acc.get("morph"), dict) else None
        if morph_data:
            allowance = morph_data.get("ultraDailyAllowance")
            if isinstance(allowance, dict) and allowance.get("limit") is not None and allowance.get("spent") is not None:
                try:
                    lim = float(allowance["limit"])
                    spent = float(allowance["spent"])
                    sections["daily_limit"].append("morph_daily_allowance_limit_usd%s %.4f" % (al, lim))
                    sections["daily_spent"].append("morph_daily_allowance_spent_usd%s %.4f" % (al, spent))
                    sections["daily_rem"].append("morph_daily_allowance_remaining_usd%s %.4f" % (al, max(0.0, lim - spent)))
                except (TypeError, ValueError):
                    pass
            total = morph_data.get("total")
            if isinstance(total, dict):
                try:
                    sections["mtd_spend"].append("morph_mtd_spend_usd%s %.4f" % (al, float(total.get("spend") or 0)))
                    sections["mtd_req"].append("morph_mtd_requests_total%s %d" % (al, int(total.get("requests") or 0)))
                    for kind, key in (("input", "inputTokens"), ("cached_input", "cachedInputTokens"), ("output", "outputTokens")):
                        tl = _prom_labels([("account", email), ("kind", kind)])
                        sections["mtd_tok"].append("morph_mtd_tokens_total%s %d" % (tl, int(total.get(key) or 0)))
                except (TypeError, ValueError):
                    pass

        rate_limits = acc.get("rate_limits") if isinstance(acc.get("rate_limits"), dict) else {}
        for key in sorted(rate_limits):
            sample = rate_limits[key]
            if not isinstance(sample, dict):
                continue
            model = sample.get("model") or key
            api_id = sample.get("api_id") or key
            cur_status = str(sample.get("status") or "error")
            for st in rl_statuses:
                sl = _prom_labels([("account", email), ("model", model), ("api_id", api_id), ("status", st)])
                sections["rl_status"].append("morph_ratelimit_probe_status%s %d" % (sl, 1 if cur_status == st else 0))
            if sample.get("sampled_at") is not None:
                ml = _prom_labels([("account", email), ("model", model), ("api_id", api_id)])
                sections["rl_ts"].append("morph_ratelimit_sample_timestamp_seconds%s %d" % (ml, int(sample["sampled_at"])))
            for direction in ("input", "output"):
                bucket = sample.get(direction)
                if not isinstance(bucket, dict):
                    continue
                dl = _prom_labels([("account", email), ("model", model), ("direction", direction)])
                if bucket.get("limit") is not None:
                    sections["rl_lim"].append("morph_ratelimit_limit_tokens%s %d" % (dl, int(bucket["limit"])))
                if bucket.get("remaining") is not None:
                    sections["rl_rem"].append("morph_ratelimit_remaining_tokens%s %d" % (dl, int(bucket["remaining"])))
                burst = bucket.get("burst")
                if isinstance(burst, dict):
                    if burst.get("limit") is not None:
                        sections["rl_blim"].append("morph_ratelimit_burst_limit_tokens%s %d" % (dl, int(burst["limit"])))
                    if burst.get("remaining") is not None:
                        sections["rl_brem"].append("morph_ratelimit_burst_remaining_tokens%s %d" % (dl, int(burst["remaining"])))
            acct_req = (sample.get("account") or {}).get("requests") if isinstance(sample.get("account"), dict) else None
            if isinstance(acct_req, dict):
                al_m = _prom_labels([("account", email), ("model", model)])
                if acct_req.get("limit") is not None:
                    sections["rl_areq_lim"].append("morph_ratelimit_account_requests_limit%s %d" % (al_m, int(acct_req["limit"])))
                if acct_req.get("remaining") is not None:
                    sections["rl_areq_rem"].append("morph_ratelimit_account_requests_remaining%s %d" % (al_m, int(acct_req["remaining"])))

    meta = [
        ("last_seen", "morph_account_last_seen_timestamp_seconds", "Unix timestamp of last successful usage poll."),
        ("fail", "morph_account_fail_streak", "Consecutive usage poll failure count."),
        ("rem", "morph_quota_remaining_ratio", "Remaining quota ratio (0 to 1)."),
        ("reset", "morph_quota_reset_timestamp_seconds", "Next scheduled quota reset Unix timestamp."),
        ("rate", "morph_quota_burn_rate_pct_per_hour", "Observed quota burn rate in percentage points per hour."),
        ("daily_limit", "morph_daily_allowance_limit_usd", "Morph Ultra daily allowance limit in USD equivalent."),
        ("daily_spent", "morph_daily_allowance_spent_usd", "Morph Ultra daily allowance spent in USD equivalent."),
        ("daily_rem", "morph_daily_allowance_remaining_usd", "Morph Ultra daily allowance remaining in USD equivalent."),
        ("mtd_spend", "morph_mtd_spend_usd", "Month-to-date billed spend in USD."),
        ("mtd_req", "morph_mtd_requests_total", "Month-to-date total API requests."),
        ("mtd_tok", "morph_mtd_tokens_total", "Month-to-date token counts by kind."),
        ("rl_status", "morph_ratelimit_probe_status", "One-hot probe status per model (1=active status)."),
        ("rl_ts", "morph_ratelimit_sample_timestamp_seconds", "Unix timestamp of the latest rate-limit header sample."),
        ("rl_lim", "morph_ratelimit_limit_tokens", "Per-minute token limit from Ultra headers/catalog."),
        ("rl_rem", "morph_ratelimit_remaining_tokens", "Current-minute remaining tokens from Ultra headers."),
        ("rl_blim", "morph_ratelimit_burst_limit_tokens", "Burst reserve token capacity."),
        ("rl_brem", "morph_ratelimit_burst_remaining_tokens", "Burst reserve remaining tokens."),
        ("rl_areq_lim", "morph_ratelimit_account_requests_limit", "Account-wide request rate limit."),
        ("rl_areq_rem", "morph_ratelimit_account_requests_remaining", "Account-wide remaining requests."),
    ]
    for key, metric, help_text in meta:
        if sections[key]:
            lines.append("# HELP %s %s" % (metric, help_text))
            lines.append("# TYPE %s gauge" % metric)
            lines.extend(sections[key])

    return "\n".join(lines) + "\n"


def _svg_escape(text):
    return (
        str(text)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _svg_short_email(email):
    return email.split("@", 1)[0]


def _zone_from_iana(name):
    """ZoneInfo for an IANA name; raises for None/unknown so callers can fall back."""
    if not name:
        raise ValueError("no iana zone")
    return zoneinfo.ZoneInfo(str(name))


def _svg_tz(payload):
    """Resolve the server tzinfo for SVG timestamps (IANA zone, else fixed tz_offset_min, else UTC)."""
    try:
        return _zone_from_iana(payload.get("tz_iana"))
    except Exception:
        pass
    try:
        offset_min = int(payload.get("tz_offset_min") or 0)
        return dt.timezone(dt.timedelta(minutes=offset_min))
    except (TypeError, ValueError):
        return dt.timezone.utc


def _svg_clock(ts, payload):
    """Locale-free HH:MM in the server's zone, for the share card."""
    moment = dt.datetime.fromtimestamp(int(ts), dt.timezone.utc).astimezone(_svg_tz(payload))
    return moment.strftime("%a %H:%M")


def build_state_svg(payload, theme="dark"):
    """Render the current snapshot as a standalone SVG for chat/README sharing.

    Stdlib string templating only — no fonts to fetch, no browser to run, and it
    stays crisp at any size because it is vector.
    """
    dark = theme != "light"
    bg = "#09090b" if dark else "#fafafa"
    fg = "#f4f4f5" if dark else "#09090b"
    muted = "#8e8e98" if dark else "#52525b"
    line = "rgba(255,255,255,0.10)" if dark else "rgba(9,9,11,0.10)"
    track = "rgba(255,255,255,0.10)" if dark else "rgba(9,9,11,0.08)"
    amber = "#fbbf24" if dark else "#b45309"
    emerald = "#34d399" if dark else "#047857"

    accounts = payload.get("accounts") or []
    row_h = 92
    header_h = 108
    width = 720
    height = header_h + row_h * max(1, len(accounts)) + 28

    stamp = dt.datetime.fromtimestamp(payload.get("generated_at", 0), dt.timezone.utc).astimezone(_svg_tz(payload))
    when = stamp.strftime("%Y-%m-%d %H:%M")

    best = next((a["email"] for a in accounts if a.get("status") in ("ok", "low")), None)
    acct_noun = "account" if len(accounts) == 1 else "accounts"
    head_sub = (
        "use %s" % _svg_short_email(best) if best else "nothing usable"
    ) + " · %d %s · %s (%s)" % (len(accounts), acct_noun, when, payload.get("tz", "UTC"))

    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d" '
        'font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif">'
        % (width, height, width, height),
        '<rect width="%d" height="%d" rx="14" fill="%s"/>' % (width, height, bg),
        '<g transform="translate(28,23) scale(0.44)">'
        '<path fill="%s" d="%s"/></g>' % (fg, MORPH_BRAND_PATH),
        '<text x="54" y="44" fill="%s" font-size="15" font-weight="600" letter-spacing="-0.2">Morph Ultra</text>' % fg,
        '<text x="28" y="68" fill="%s" font-size="12">%s</text>' % (muted, _svg_escape(head_sub)),
        '<line x1="28" y1="88" x2="%d" y2="88" stroke="%s"/>' % (width - 28, line),
    ]

    y = header_h
    if not accounts:
        parts.append(
            '<text x="28" y="%d" fill="%s" font-size="13">No accounts polled yet.</text>'
            % (y + 24, muted)
        )

    for acc in accounts:
        status = acc.get("status", "ok")
        groups = acc.get("groups") or []
        weekly = []
        for g in groups:
            for b in g.get("buckets") or []:
                if b.get("window") in ("daily", "weekly"):
                    weekly.append((g.get("name", "model"), b))
        shown = weekly[:2] or [
            (g.get("name", "model"), b)
            for g in groups
            for b in (g.get("buckets") or [])
            if not b.get("disabled")
        ][:2]

        parts.append(
            '<text x="28" y="%d" fill="%s" font-size="14" font-weight="600">%s</text>'
            % (y + 18, fg, _svg_escape(_svg_short_email(acc.get("email", ""))))
        )
        status_color = emerald if status in ("ok",) else amber if status == "low" else muted
        parts.append(
            '<text x="28" y="%d" fill="%s" font-size="10" letter-spacing="0.6">%s</text>'
            % (y + 34, status_color, _svg_escape(status.upper()))
        )
        soonest = min(
            (b.get("reset_ts") for _, b in weekly if b.get("reset_ts")),
            default=None,
        )
        if soonest:
            parts.append(
                '<text x="28" y="%d" fill="%s" font-size="11">resets %s</text>'
                % (y + 50, muted, _svg_escape(_svg_clock(soonest, payload)))
            )

        bx = 200
        bw = width - bx - 28
        for i, (name, bucket) in enumerate(shown):
            top = y + 8 + i * 30
            pct = 0 if bucket.get("disabled") else int(round(bucket.get("pct", 0) or 0))
            tone = emerald if pct >= 20 else amber if pct > 0 else muted
            label = "Daily" if bucket.get("window") == "daily" else "Weekly" if bucket.get("window") == "weekly" else "5h"
            parts.append(
                '<text x="%d" y="%d" fill="%s" font-size="11">%s</text>'
                % (bx, top + 8, muted, _svg_escape("%s %s" % (name, label)))
            )
            parts.append(
                '<rect x="%d" y="%d" width="%d" height="6" rx="3" fill="%s"/>'
                % (bx, top + 16, bw, track)
            )
            parts.append(
                '<rect x="%d" y="%d" width="%d" height="6" rx="3" fill="%s"/>'
                % (bx, top + 16, max(4, int(bw * pct / 100)), tone)
            )
            parts.append(
                '<text x="%d" y="%d" fill="%s" font-size="11" font-weight="600" text-anchor="end">%d%%</text>'
                % (width - 28, top + 8, fg, pct)
            )

        y += row_h
        parts.append(
            '<line x1="28" y1="%d" x2="%d" y2="%d" stroke="%s"/>' % (y - 28, width - 28, y - 28, line)
        )

    parts.append("</svg>")
    return "\n".join(parts)


def trigger_refresh(runner=None):
    """Run `bot.py --poll-accounts` with lock + cooldown. Returns (status_code, dict)."""
    with _refresh_lock:
        if _refresh_state["running"]:
            return 409, {"ok": False, "error": "refresh already in progress"}
        now_t = time.time()
        elapsed = now_t - _refresh_state["last_ts"]
        if _refresh_state["last_ts"] and elapsed < REFRESH_COOLDOWN_SECS:
            left = max(1, int(REFRESH_COOLDOWN_SECS - elapsed))
            return 429, {"ok": False, "error": "cooldown", "retry_after": left}
        _refresh_state["running"] = True

    completed = False
    try:
        if runner is not None:
            rc = int(runner())
        else:
            poll_sh = os.path.join(HERE, "poll.sh")
            cmd = [poll_sh] if os.path.isfile(poll_sh) and os.access(poll_sh, os.X_OK) else [
                sys.executable, os.path.join(HERE, "bot.py"), "--poll-accounts",
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
            rc = proc.returncode
            if rc != 0 and proc.stderr:
                err_tail = proc.stderr.strip().splitlines()[-1][:240]
                sys.stderr.write("morph-usage-web: refresh exited rc=%d: %s\n" % (rc, err_tail))
        completed = True
        return 200, {"ok": rc == 0, "rc": rc}
    except subprocess.TimeoutExpired:
        sys.stderr.write("morph-usage-web: refresh timed out after 90s\n")
        return 504, {"ok": False, "error": "poll timed out"}
    except OSError as e:
        sys.stderr.write("morph-usage-web: refresh failed: %s\n" % e)
        return 500, {"ok": False, "error": str(e)}
    finally:
        with _refresh_lock:
            _refresh_state["running"] = False
            if completed:
                _refresh_state["last_ts"] = time.time()


HTML_PAGE = r"""<!doctype html>
<html lang="en" data-theme="auto">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Morph Ultra Usage</title>
<style>
:root {
  --bg: #0b0e14;
  --surface: #121722;
  --surface2: #182030;
  --border: #243044;
  --text: #e6edf7;
  --muted: #8b9bb4;
  --green: #34d399;
  --amber: #fbbf24;
  --red: #f87171;
  --blue: #60a5fa;
  --accent: #818cf8;
  --shadow: 0 8px 28px rgba(0, 0, 0, .35);
}
@media (prefers-color-scheme: light) {
  :root[data-theme="auto"] {
    --bg: #f5f7fb;
    --surface: #ffffff;
    --surface2: #f0f4fa;
    --border: #dbe3ef;
    --text: #0f172a;
    --muted: #64748b;
    --green: #059669;
    --amber: #d97706;
    --red: #dc2626;
    --blue: #2563eb;
    --accent: #4f46e5;
    --shadow: 0 4px 16px rgba(15, 23, 42, .06);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
.wrap { max-width: 1120px; margin: 0 auto; padding: 24px 18px 48px; }
header {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 14px; margin-bottom: 22px;
}
.brand { display: flex; align-items: center; gap: 10px; }
.logo {
  width: 34px; height: 34px; border-radius: 9px;
  background: linear-gradient(135deg, var(--accent), var(--blue));
  display: grid; place-items: center; font-weight: 800; font-size: 14px; color: #fff;
}
h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -.02em; }
.subtitle { font-size: 12px; color: var(--muted); }
.controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.meta-pill {
  font-size: 12px; color: var(--muted); background: var(--surface);
  border: 1px solid var(--border); padding: 6px 11px; border-radius: 999px;
  font-variant-numeric: tabular-nums;
}
button {
  cursor: pointer; border: 1px solid var(--border); background: var(--surface);
  color: var(--text); font-size: 13px; font-weight: 600; padding: 7px 14px;
  border-radius: 9px; transition: background .15s, border-color .15s, opacity .15s;
}
button:hover:not(:disabled) { background: var(--surface2); border-color: var(--accent); }
button:disabled { opacity: .5; cursor: not-allowed; }
.summary {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px; margin-bottom: 22px;
}
.stat {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 13px; padding: 14px 16px; box-shadow: var(--shadow);
}
.stat-label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.stat-val { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
.stat-sub { font-size: 12px; color: var(--muted); margin-top: 2px; font-variant-numeric: tabular-nums; }
.grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr));
  gap: 16px; margin-bottom: 24px;
}
.card {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 16px; padding: 18px; box-shadow: var(--shadow);
  display: flex; flex-direction: column; gap: 14px;
}
.card-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  border-bottom: 1px solid var(--border); padding-bottom: 12px;
}
.email { font-weight: 700; font-size: 15px; word-break: break-all; }
.seen { font-size: 11px; color: var(--muted); margin-top: 2px; }
.badge {
  font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 999px;
  white-space: nowrap; flex-shrink: 0;
}
.b-ok { background: rgba(52,211,153,.14); color: var(--green); }
.b-low { background: rgba(251,191,36,.15); color: var(--amber); }
.b-exhausted, .b-error { background: rgba(248,113,113,.15); color: var(--red); }
.group {
  background: var(--surface2); border: 1px solid var(--border);
  border-radius: 12px; padding: 12px 13px;
}
.group-name {
  font-size: 12px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .04em; color: var(--muted); margin-bottom: 10px;
}
.bucket { margin-bottom: 11px; }
.bucket:last-child { margin-bottom: 0; }
.bucket-row {
  display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
  font-size: 13px; margin-bottom: 5px;
}
.bucket-left { display: flex; align-items: center; gap: 7px; }
.b-label { font-weight: 600; }
.b-pct { font-weight: 700; font-variant-numeric: tabular-nums; }
.rate-pill {
  font-size: 11px; padding: 1px 6px; border-radius: 6px;
  background: rgba(248,113,113,.14); color: var(--red);
  font-variant-numeric: tabular-nums;
}
.b-reset { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; text-align: right; }
.bar-track {
  height: 7px; border-radius: 999px; background: rgba(148,163,184,.16); overflow: hidden;
}
.bar-fill { height: 100%; border-radius: 999px; transition: width .35s ease; }
.c-green { background: var(--green); }
.c-amber { background: var(--amber); }
.c-red { background: var(--red); }
.c-muted { background: var(--muted); opacity: .4; }
.spark-wrap { margin-top: 6px; display: flex; align-items: center; gap: 8px; }
.spark { width: 100%; height: 26px; display: block; }
.disabled-note { font-size: 12px; color: var(--muted); font-style: italic; }
.section-title {
  font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em;
  color: var(--muted); margin: 0 0 10px;
}
.timeline {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 14px; overflow: hidden; box-shadow: var(--shadow);
}
.tl-row {
  display: grid; grid-template-columns: minmax(140px, 1.3fr) minmax(110px, 1fr) 64px minmax(130px, 1fr);
  gap: 10px; align-items: center; padding: 11px 16px; font-size: 13px;
  border-bottom: 1px solid var(--border); font-variant-numeric: tabular-nums;
}
.tl-row:last-child { border-bottom: none; }
.tl-soon { background: rgba(129, 140, 248, .08); }
.tl-email { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tl-right { text-align: right; color: var(--muted); }
.empty {
  padding: 28px; text-align: center; color: var(--muted); font-size: 14px;
  background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
}
.toast {
  position: fixed; bottom: 18px; right: 18px; background: var(--surface2);
  border: 1px solid var(--border); color: var(--text); padding: 10px 14px;
  border-radius: 10px; font-size: 13px; box-shadow: var(--shadow);
  opacity: 0; pointer-events: none; transition: opacity .2s;
}
.toast.show { opacity: 1; }
@media (max-width: 640px) {
  .tl-row { grid-template-columns: 1fr auto; }
  .tl-hide-sm { display: none; }
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="logo">MORPH</div>
      <div>
        <h1 id="title">Morph Ultra Usage</h1>
        <div class="subtitle" id="tzInfo">Loading...</div>
      </div>
    </div>
    <div class="controls">
      <span class="meta-pill" id="updatedPill">—</span>
      <button id="refreshBtn" type="button">Refresh</button>
    </div>
  </header>

  <section class="summary" id="summary"></section>
  <section class="grid" id="cards"></section>

  <h2 class="section-title" id="tlTitle">Upcoming Resets</h2>
  <section class="timeline" id="timeline"></section>
</div>
<div class="toast" id="toast"></div>

<script>
const I18N = {
  en: {
    title: "Morph Ultra Usage Dashboard",
    refresh: "Refresh Now",
    refreshing: "Polling...",
    updated: "Updated",
    accounts: "Accounts",
    usable: "Usable Now",
    nextReset: "Next Reset",
    upcoming: "Upcoming Resets",
    noAccounts: "No usage data yet. Waiting for the first poll.",
    noResets: "No upcoming resets scheduled.",
    ok: "Available",
    low: "Low",
    exhausted: "Weekly 0%",
    error: "Fetch Error",
    disabled5h: "5h disabled (weekly exhausted)",
    disabled: "disabled",
    untouched: "Full (idle)",
    justNow: "just now",
    ago: (s) => `${s} ago`,
    refreshedOk: "Polled all accounts.",
    cooldown: (s) => `Wait ${s}s before polling again.`,
    refreshFail: "Refresh failed. Check server logs.",
    soon: "soon",
  },
  ko: {
    title: "Morph Ultra 사용량 대시보드",
    refresh: "지금 조회",
    refreshing: "조회 중...",
    updated: "갱신",
    accounts: "등록 계정",
    usable: "사용 가능",
    nextReset: "다음 리셋",
    upcoming: "다음 리셋 일정",
    noAccounts: "아직 수집된 사용량 데이터가 없습니다.",
    noResets: "예정된 리셋 일정이 없습니다.",
    ok: "사용 가능",
    low: "부족 주의",
    exhausted: "주간 소진",
    error: "조회 오류",
    disabled5h: "5h 비활성 (주간 소진)",
    disabled: "비활성",
    untouched: "미사용 (100%)",
    justNow: "방금",
    ago: (s) => `${s} 전`,
    refreshedOk: "전체 계정 조회 완료",
    cooldown: (s) => `${s}초 후 다시 조회할 수 있습니다.`,
    refreshFail: "조회 실패 (서버 로그 확인)",
    soon: "곧",
  },
};

let lastData = null;
let T = I18N.en;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function fmtDelta(secs) {
  secs = Math.floor(secs);
  if (secs <= 0) return T.soon;
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

function fmtAgo(ts) {
  if (!ts) return "—";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 15) return T.justNow;
  if (diff < 3600) return T.ago(`${Math.floor(diff / 60)}m`);
  if (diff < 86400) return T.ago(`${Math.floor(diff / 3600)}h`);
  return T.ago(`${Math.floor(diff / 86400)}d`);
}

function barColor(pct) {
  if (pct >= 50) return "c-green";
  if (pct >= 20) return "c-amber";
  return "c-red";
}

function buildSparkline(pts, pct) {
  if (!pts || pts.length < 2) return null;
  const W = 240, H = 26, PAD = 2;
  const minT = pts[0][0], maxT = pts[pts.length - 1][0];
  const spanT = Math.max(1, maxT - minT);
  const coords = pts.map(([t, v]) => {
    const x = PAD + ((t - minT) / spanT) * (W - PAD * 2);
    const y = H - PAD - (Math.max(0, Math.min(100, v)) / 100) * (H - PAD * 2);
    return [x.toFixed(1), y.toFixed(1)];
  });
  const line = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c[0]},${c[1]}`).join(" ");
  const area = `${line} L${coords[coords.length - 1][0]},${H - PAD} L${coords[0][0]},${H - PAD} Z`;
  const stroke = pct >= 50 ? "var(--green)" : pct >= 20 ? "var(--amber)" : "var(--red)";
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.classList.add("spark");
  const pArea = document.createElementNS(svgNS, "path");
  pArea.setAttribute("d", area);
  pArea.setAttribute("fill", stroke);
  pArea.setAttribute("fill-opacity", "0.14");
  const pLine = document.createElementNS(svgNS, "path");
  pLine.setAttribute("d", line);
  pLine.setAttribute("fill", "none");
  pLine.setAttribute("stroke", stroke);
  pLine.setAttribute("stroke-width", "1.6");
  pLine.setAttribute("stroke-linecap", "round");
  svg.appendChild(pArea);
  svg.appendChild(pLine);
  return svg;
}

function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(showToast._id);
  showToast._id = setTimeout(() => t.classList.remove("show"), 3200);
}

function render(data) {
  lastData = data;
  T = I18N[data.lang] || I18N.en;
  document.documentElement.lang = data.lang || "en";
  document.getElementById("title").textContent = T.title;
  document.getElementById("tlTitle").textContent = T.upcoming;
  document.getElementById("tzInfo").textContent = `TZ: ${data.tz}`;

  const btn = document.getElementById("refreshBtn");
  btn.disabled = data.refreshing || data.refresh_cooldown_left > 0;
  btn.textContent = data.refreshing
    ? T.refreshing
    : (data.refresh_cooldown_left > 0 ? `${T.refresh} (${data.refresh_cooldown_left}s)` : T.refresh);

  const newestSeen = Math.max(0, ...data.accounts.map(a => a.last_seen || 0));
  document.getElementById("updatedPill").textContent = `${T.updated}: ${fmtAgo(newestSeen)}`;

  // Summary stats
  const summary = document.getElementById("summary");
  summary.innerHTML = "";
  const totalAcc = data.accounts.length;
  const usableAcc = data.accounts.filter(a => a.status === "ok" || a.status === "low").length;
  const nextR = data.upcoming_resets[0] || null;

  const s1 = el("div", "stat");
  s1.append(el("div", "stat-label", T.accounts), el("div", "stat-val", totalAcc));
  const s2 = el("div", "stat");
  s2.append(el("div", "stat-label", T.usable), el("div", "stat-val", `${usableAcc} / ${totalAcc}`));
  const s3 = el("div", "stat");
  s3.append(
    el("div", "stat-label", T.nextReset),
    el("div", "stat-val", nextR ? fmtDelta(nextR.reset_ts - Date.now() / 1000) : "—"),
    el("div", "stat-sub", nextR ? `${nextR.email} · ${nextR.label}` : "")
  );
  if (nextR) s3.children[1].dataset.countdown = String(nextR.reset_ts);
  summary.append(s1, s2, s3);

  // Account cards
  const cards = document.getElementById("cards");
  cards.innerHTML = "";
  if (!data.accounts.length) {
    cards.append(el("div", "empty", T.noAccounts));
  }
  for (const acc of data.accounts) {
    const card = el("article", "card");
    const head = el("div", "card-head");
    const left = el("div");
    left.append(el("div", "email", acc.email), el("div", "seen", `${T.updated} ${fmtAgo(acc.last_seen)}`));
    const badge = el("span", `badge b-${acc.status}`, T[acc.status] || acc.status);
    head.append(left, badge);
    card.append(head);

    for (const g of acc.groups) {
      const box = el("div", "group");
      box.append(el("div", "group-name", g.name));
      for (const b of g.buckets) {
        const bDiv = el("div", "bucket");
        if (b.disabled) {
          bDiv.append(el("div", "disabled-note", b.window === "5h" ? T.disabled5h : `${b.label}: ${T.disabled}`));
          box.append(bDiv);
          continue;
        }
        const row = el("div", "bucket-row");
        const l = el("div", "bucket-left");
        l.append(el("span", "b-label", b.label), el("span", "b-pct", `${b.pct}%`));
        if (b.rate) l.append(el("span", "rate-pill", b.rate));
        const r = el("div", "b-reset");
        if (b.reset_ts) {
          const cd = el("span", "", fmtDelta(b.reset_ts - Date.now() / 1000));
          cd.dataset.countdown = String(b.reset_ts);
          r.append(el("span", "", `${b.reset_local} (`), cd, el("span", "", ")"));
        } else {
          r.textContent = T.untouched;
        }
        row.append(l, r);

        const track = el("div", "bar-track");
        const fill = el("div", `bar-fill ${barColor(b.pct)}`);
        fill.style.width = `${Math.max(b.pct > 0 ? 2 : 0, b.pct)}%`;
        track.append(fill);

        bDiv.append(row, track);
        const spark = buildSparkline(b.history, b.pct);
        if (spark) {
          const sw = el("div", "spark-wrap");
          sw.append(spark);
          bDiv.append(sw);
        }
        box.append(bDiv);
      }
      card.append(box);
    }
    cards.append(card);
  }

  // Upcoming resets timeline
  const tl = document.getElementById("timeline");
  tl.innerHTML = "";
  if (!data.upcoming_resets.length) {
    tl.append(el("div", "empty", T.noResets));
  } else {
    for (const item of data.upcoming_resets) {
      const secs = item.reset_ts - Date.now() / 1000;
      const row = el("div", `tl-row ${secs <= 3600 ? "tl-soon" : ""}`);
      const cd = el("span", "", fmtDelta(secs));
      cd.dataset.countdown = String(item.reset_ts);
      const right = el("div", "tl-right");
      right.append(el("span", "", `${item.reset_local} · `), cd);
      row.append(
        el("div", "tl-email", item.email),
        el("div", "tl-hide-sm", item.label),
        el("div", "tl-hide-sm", `${item.pct}%`),
        right
      );
      tl.append(row);
    }
  }
}

function tickCountdowns() {
  const nowSec = Date.now() / 1000;
  document.querySelectorAll("[data-countdown]").forEach(node => {
    const ts = Number(node.dataset.countdown);
    if (ts) node.textContent = fmtDelta(ts - nowSec);
  });
  if (lastData && lastData.refresh_cooldown_left > 0) {
    lastData.refresh_cooldown_left = Math.max(0, lastData.refresh_cooldown_left - 1);
    const btn = document.getElementById("refreshBtn");
    if (!lastData.refreshing) {
      btn.disabled = lastData.refresh_cooldown_left > 0;
      btn.textContent = lastData.refresh_cooldown_left > 0
        ? `${T.refresh} (${lastData.refresh_cooldown_left}s)` : T.refresh;
    }
  }
}

async function fetchUsage() {
  try {
    const r = await fetch("/api/usage", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    render(await r.json());
  } catch (e) {
    console.error("fetchUsage:", e);
  }
}

document.getElementById("refreshBtn").addEventListener("click", async () => {
  const btn = document.getElementById("refreshBtn");
  btn.disabled = true;
  btn.textContent = T.refreshing;
  try {
    const r = await fetch("/api/refresh", { method: "POST" });
    const body = await r.json().catch(() => ({}));
    if (r.status === 429 && body.retry_after) {
      showToast(T.cooldown(body.retry_after));
    } else if (r.ok) {
      showToast(T.refreshedOk);
    } else {
      showToast(T.refreshFail);
    }
  } catch {
    showToast(T.refreshFail);
  } finally {
    await fetchUsage();
  }
});

fetchUsage();
setInterval(fetchUsage, 60000);
setInterval(tickCountdowns, 1000);
</script>
</body>
</html>
"""


def _check_basic_auth(header_val, expected):
    if not expected:
        return True
    if not header_val or not header_val.startswith("Basic "):
        return False
    try:
        decoded = base64.b64decode(header_val[6:].strip()).decode("utf-8")
    except Exception:
        return False
    return hmac.compare_digest(decoded.encode("utf-8"), expected.encode("utf-8"))


def _check_same_origin_post(headers):
    """Reject cross-site browser POSTs (CSRF) while allowing same-origin and non-browser clients."""
    sfs = (headers.get("Sec-Fetch-Site") or "").strip().lower()
    if sfs and sfs not in ("same-origin", "none"):
        return False
    origin = (headers.get("Origin") or "").strip()
    host = (headers.get("Host") or "").strip()
    if origin and host:
        parsed = urlparse(origin)
        if parsed.netloc.lower() != host.lower():
            return False
    return True


def resolve_static_dir():
    candidates = [STATIC_DIR_OVERRIDE, os.path.join(HERE, "web-dist"), os.path.join(HERE, "web", "dist")]
    for c in candidates:
        if c and os.path.isfile(os.path.join(c, "index.html")):
            return os.path.realpath(c)
    return None


def make_handler(refresh_runner=None):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code, body, content_type, extra_headers=None, cache_control="no-store", send_body=True):
            data = body.encode("utf-8") if isinstance(body, str) else body
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", cache_control)
            for k, v in (extra_headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if send_body:
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        def _serve_static(self, rel_path, send_body=True):
            sdir = resolve_static_dir()
            if not sdir:
                return False
            rel = rel_path.lstrip("/") or "index.html"
            target = os.path.realpath(os.path.join(sdir, rel))
            if not (target == sdir or target.startswith(sdir + os.sep)):
                self._send(403, '{"error":"forbidden"}\n', "application/json; charset=utf-8", send_body=send_body)
                return True
            if not os.path.isfile(target):
                return False
            ctype, _ = mimetypes.guess_type(target)
            if not ctype:
                ctype = "application/octet-stream"
            elif ctype.startswith("text/") or ctype in ("application/javascript", "application/json", "image/svg+xml"):
                ctype += "; charset=utf-8"
            cc = "public, max-age=31536000, immutable" if rel.startswith("assets/") else "no-cache"
            with open(target, "rb") as f:
                self._send(200, f.read(), ctype, cache_control=cc, send_body=send_body)
            return True

        def _require_auth(self, send_body=True):
            settings = load_web_settings()
            if _check_basic_auth(self.headers.get("Authorization"), settings["basic_auth"]):
                return True
            self._send(401, "Unauthorized\n", "text/plain; charset=utf-8",
                       {"WWW-Authenticate": 'Basic realm="Morph Ultra Usage"'}, send_body=send_body)
            return False

        def _handle_get(self, send_body=True):
            path = urlparse(self.path).path
            if path in ("/healthz", "/readyz"):
                try:
                    health = _build_health_payload()
                except Exception:
                    traceback.print_exc(file=sys.stderr)
                    return self._send(500, '{"ok":false,"error":"internal error"}\n',
                                      "application/json; charset=utf-8", send_body=send_body)
                ready = (not health["stale"]) and (
                    health["accounts"] == 0 or health["accounts_error"] < health["accounts"]
                )
                code = 200 if (path == "/healthz" or ready) else 503
                return self._send(code, json.dumps(health) + "\n",
                                  "application/json; charset=utf-8", send_body=send_body)
            if not self._require_auth(send_body=send_body):
                return
            if path == "/metrics":
                try:
                    payload = build_usage_payload()
                    body = build_prometheus_metrics(payload)
                except Exception:
                    traceback.print_exc(file=sys.stderr)
                    return self._send(500, "# internal error\n", "text/plain; charset=utf-8", send_body=send_body)
                return self._send(200, body, "text/plain; version=0.0.4; charset=utf-8", send_body=send_body)
            if path == "/api/usage":
                try:
                    payload = build_usage_payload()
                except Exception:
                    traceback.print_exc(file=sys.stderr)
                    return self._send(500, '{"error":"internal error"}\n', "application/json; charset=utf-8",
                                      send_body=send_body)
                return self._send(200, json.dumps(payload), "application/json; charset=utf-8", send_body=send_body)
            if path == "/state.svg":
                theme = "light" if "light" in (urlparse(self.path).query or "") else "dark"
                try:
                    payload = build_usage_payload()
                    svg = build_state_svg(payload, theme)
                except Exception:
                    traceback.print_exc(file=sys.stderr)
                    return self._send(500, "internal error\n", "text/plain; charset=utf-8", send_body=send_body)
                return self._send(200, svg, "image/svg+xml; charset=utf-8",
                                  cache_control="no-cache", send_body=send_body)
            if path == "/" or path == "/index.html":
                if self._serve_static("index.html", send_body=send_body):
                    return
                return self._send(200, HTML_PAGE, "text/html; charset=utf-8", send_body=send_body)
            if self._serve_static(path, send_body=send_body):
                return
            self._send(404, '{"error":"not found"}\n', "application/json; charset=utf-8", send_body=send_body)

        def do_GET(self):
            self._handle_get(send_body=True)

        def do_HEAD(self):
            self._handle_get(send_body=False)

        def do_POST(self):
            path = urlparse(self.path).path
            if not self._require_auth():
                return
            if not _check_same_origin_post(self.headers):
                return self._send(403, '{"error":"cross-site request blocked"}\n', "application/json; charset=utf-8")
            if path == "/api/refresh":
                code, body = trigger_refresh(runner=refresh_runner)
                return self._send(code, json.dumps(body), "application/json; charset=utf-8")
            self._send(404, '{"error":"not found"}\n', "application/json; charset=utf-8")

        def log_message(self, fmt, *args):
            # Keep systemd journal concise
            sys.stderr.write("morph-usage-web: %s %s\n" % (self.address_string(), fmt % args))

    return Handler


def create_server(host, port, refresh_runner=None):
    class Server(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    return Server((host, port), make_handler(refresh_runner=refresh_runner))


def main(argv=None):
    settings = load_web_settings()
    ap = argparse.ArgumentParser(description="Morph Ultra usage web dashboard")
    ap.add_argument("--host", default=settings["host"], help="bind host (default from WEB_HOST or 127.0.0.1)")
    ap.add_argument("--port", type=int, default=settings["port"], help="bind port (default from WEB_PORT or 8788)")
    args = ap.parse_args(argv)
    srv = create_server(args.host, args.port)
    sys.stderr.write("morph-usage-web: listening on http://%s:%d\n" % (args.host, args.port))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
