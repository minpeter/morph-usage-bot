import base64
import datetime as dt
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import bot  # noqa: E402
import web  # noqa: E402

UTC = dt.timezone.utc


class WebTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        bot.STATE_FILE = os.path.join(self.tmp.name, "state.json")
        bot.ENV_FILE = os.path.join(self.tmp.name, "config.env")
        with open(bot.ENV_FILE, "w") as f:
            f.write("TELEGRAM_BOT_TOKEN=123456:SECRET_TOKEN\nTELEGRAM_CHAT_ID=-100123\nBOT_LANG=ko\nTZ=Asia/Seoul\n")
        os.chmod(bot.ENV_FILE, 0o600)
        web._refresh_state["running"] = False
        web._refresh_state["last_ts"] = 0.0

        # Seed a realistic v2 state
        now = dt.datetime.now(UTC)
        future_5h = (now + dt.timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
        future_wk = (now + dt.timedelta(days=4)).strftime("%Y-%m-%dT%H:%M:%SZ")
        now_ts = int(now.timestamp())
        state = {
            "version": 2,
            "last_daily": "2026-12-03",
            "accounts": {
                "alice@gmail.com": {
                    "email": "alice@gmail.com",
                    "last_seen": now_ts - 60,
                    "last_post": now_ts - 3600,
                    "buckets": {
                        "gemini-5h": {"label": "Gemini 5h", "window": "5h", "remaining": 0.72,
                                      "level": 0, "reset": future_5h, "disabled": False},
                        "gemini-weekly": {"label": "Gemini 주간", "window": "weekly", "remaining": 0.65,
                                          "level": 0, "reset": future_wk, "disabled": False},
                    },
                    "history": {
                        "gemini-5h": [[now_ts - 3600, 0.90, future_5h], [now_ts - 60, 0.72, future_5h]],
                    },
                },
                "bob@gmail.com": {
                    "email": "bob@gmail.com",
                    "last_seen": now_ts - 120,
                    "last_post": now_ts - 7200,
                    "buckets": {
                        "gemini-5h": {"label": "Gemini 5h", "window": "5h", "remaining": 0.5,
                                      "level": 0, "reset": None, "disabled": True},
                        "gemini-weekly": {"label": "Gemini 주간", "window": "weekly", "remaining": 0.0,
                                          "level": 3, "reset": future_wk, "disabled": False},
                    },
                    "history": {},
                },
            },
        }
        bot.save_state(bot.STATE_FILE, state)

        self.refresh_calls = 0

        def fake_refresh():
            self.refresh_calls += 1
            return 0

        self.srv = web.create_server("127.0.0.1", 0, refresh_runner=fake_refresh)
        self.port = self.srv.server_port
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.srv.shutdown)
        self.addCleanup(self.srv.server_close)

    def req(self, path, method="GET", headers=None):
        r = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path),
                                   data=b"" if method == "POST" else None,
                                   method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(r, timeout=5) as resp:
                return resp.status, dict(resp.headers), resp.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8")
            hdrs = dict(e.headers)
            e.close()
            return e.code, hdrs, body

    def test_healthz_and_dashboard_html(self):
        code, hdrs, body = self.req("/healthz")
        self.assertEqual(code, 200)
        hd = json.loads(body)
        self.assertTrue(hd["ok"])
        self.assertIn("stale", hd)

        code, hdrs, html_body = self.req("/")
        self.assertEqual(code, 200)
        self.assertIn("Morph", html_body)
        self.assertEqual(hdrs.get("X-Content-Type-Options"), "nosniff")

    def test_api_usage_and_no_secret_leak(self):
        code, _, body = self.req("/api/usage")
        self.assertEqual(code, 200)
        self.assertNotIn("SECRET_TOKEN", body)
        data = json.loads(body)
        self.assertEqual(data["lang"], "ko")
        self.assertEqual(data["tz"], "Asia/Seoul")
        self.assertEqual([a["email"] for a in data["accounts"]], ["alice@gmail.com", "bob@gmail.com"])
        alice, bob = data["accounts"]
        self.assertEqual(alice["status"], "ok")
        self.assertEqual(bob["status"], "exhausted")
        # Burn rate computed for alice's gemini-5h (0.90 -> 0.72 in ~1h = -18%/h)
        g5 = alice["groups"][0]["buckets"][0]
        self.assertEqual(g5["rate"], "-18%/h")
        self.assertEqual(len(g5["history"]), 2)
        # Upcoming resets sorted soonest first (2h before 4d)
        self.assertEqual(data["upcoming_resets"][0]["email"], "alice@gmail.com")
        self.assertEqual(data["upcoming_resets"][0]["window"], "5h")

    def test_refresh_endpoint_and_cooldown(self):
        code, _, body = self.req("/api/refresh", method="POST")
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(body), {"ok": True, "rc": 0})
        self.assertEqual(self.refresh_calls, 1)

        # Second immediate call hits cooldown 429
        code2, _, body2 = self.req("/api/refresh", method="POST")
        self.assertEqual(code2, 429)
        self.assertGreater(json.loads(body2)["retry_after"], 0)
        self.assertEqual(self.refresh_calls, 1)

    def test_optional_basic_auth(self):
        with open(bot.ENV_FILE, "a") as f:
            f.write("WEB_BASIC_AUTH=admin:s3cr3t\n")
        # /healthz remains accessible
        self.assertEqual(self.req("/healthz")[0], 200)
        # /api/usage requires auth
        code, hdrs, _ = self.req("/api/usage")
        self.assertEqual(code, 401)
        self.assertIn("Basic", hdrs.get("WWW-Authenticate", ""))
        # Wrong password rejected
        bad = base64.b64encode(b"admin:wrong").decode()
        self.assertEqual(self.req("/api/usage", headers={"Authorization": "Basic " + bad})[0], 401)
        # Valid credentials accepted
        good = base64.b64encode(b"admin:s3cr3t").decode()
        self.assertEqual(self.req("/api/usage", headers={"Authorization": "Basic " + good})[0], 200)

    def test_static_spa_serving_and_traversal_blocked(self):
        dist = os.path.join(self.tmp.name, "web-dist")
        assets = os.path.join(dist, "assets")
        os.makedirs(assets)
        with open(os.path.join(dist, "index.html"), "w") as f:
            f.write("<!doctype html><title>Morph Usage SPA</title><div id=root></div>")
        with open(os.path.join(assets, "app.js"), "w") as f:
            f.write("console.log('ok');")

        orig_dir = web.STATIC_DIR_OVERRIDE
        web.STATIC_DIR_OVERRIDE = dist
        self.addCleanup(setattr, web, "STATIC_DIR_OVERRIDE", orig_dir)

        code, _, body = self.req("/")
        self.assertEqual(code, 200)
        self.assertIn("Morph Usage SPA", body)

        code_js, hdrs_js, body_js = self.req("/assets/app.js")
        self.assertEqual(code_js, 200)
        self.assertIn("console.log", body_js)
        self.assertIn("immutable", hdrs_js.get("Cache-Control", ""))

        # Path traversal attempt must not escape dist
        code_trav, _, body_trav = self.req("/assets/../../config.env")
        self.assertNotIn("SECRET_TOKEN", body_trav)
        self.assertIn(code_trav, (403, 404))

    def test_non_ascii_basic_auth_and_csrf_post_guard(self):
        with open(bot.ENV_FILE, "a") as f:
            f.write("WEB_BASIC_AUTH=관리자:비밀번호123\n")
        good = base64.b64encode("관리자:비밀번호123".encode("utf-8")).decode("ascii")
        self.assertEqual(self.req("/api/usage", headers={"Authorization": "Basic " + good})[0], 200)
        # Cross-site POST rejected even with valid auth
        code_csrf, _, _ = self.req(
            "/api/refresh",
            method="POST",
            headers={"Authorization": "Basic " + good, "Sec-Fetch-Site": "cross-site"},
        )
        self.assertEqual(code_csrf, 403)
        self.assertEqual(self.refresh_calls, 0)

    def test_morph_daily_allowance_and_metrics_payload(self):
        now = dt.datetime.now(UTC)
        now_ts = int(now.timestamp())
        reset = (now + dt.timedelta(hours=12)).strftime("%Y-%m-%dT%H:%M:%SZ")
        with open(os.path.join(HERE, "sample_usage.json")) as f:
            sample = json.load(f)
        rate_sample = bot.parse_rate_headers(bot.RATE_LIMIT_MODELS[0], headers={
            "x-morph-ultra-uncached-input-limit": "24290",
            "x-morph-ultra-uncached-input-remaining": "23815",
            "x-morph-ultra-output-limit": "6162",
            "x-morph-ultra-output-remaining": "6162",
        })
        rate_sample["sampled_at"] = now_ts
        state = {"version": 2, "accounts": {"organization": {
            "email": "organization",
            "last_seen": now_ts,
            "buckets": {"ultra-daily": {
                "label": "Ultra Daily", "window": "daily", "remaining": 0.5,
                "reset": reset, "disabled": False,
            }},
            "history": {"ultra-daily": [[now_ts - 3600, 0.60, reset], [now_ts, 0.50, reset]]},
            "morph": sample,
            "rate_limits": {"kimi": rate_sample},
        }}}
        bot.save_state(bot.STATE_FILE, state)
        code, _, body = self.req("/api/usage")
        self.assertEqual(code, 200)
        data = json.loads(body)
        account = data["accounts"][0]
        self.assertEqual(account["email"], "organization")
        self.assertEqual(account["status"], "ok")
        self.assertEqual(account["groups"][0]["name"], "Ultra")
        bucket = account["groups"][0]["buckets"][0]
        self.assertEqual(bucket["window"], "daily")
        self.assertEqual(bucket["pct"], 50)
        self.assertEqual(bucket["rate"], "-10%/h")
        self.assertEqual(account["morph"]["total"]["requests"], 48)
        self.assertEqual(account["rate_limits"]["kimi"]["input"]["remaining"], 23815)
        self.assertEqual(account["rate_limits"]["kimi"]["output"]["limit"], 6162)
        self.assertEqual(data["upcoming_resets"][0]["window"], "daily")

    def test_pending_null_remaining_rate_numeric_and_uncapped_resets(self):
        now = dt.datetime.now(UTC)
        now_ts = int(now.timestamp())
        accounts = {
            "newbie@gmail.com": {"email": "newbie@gmail.com", "last_seen": 0, "buckets": {}, "history": {}},
            "corrupt@gmail.com": {
                "email": "corrupt@gmail.com",
                "last_seen": now_ts,
                "buckets": {
                    "gemini-weekly": {"window": "weekly", "remaining": None, "reset": None, "disabled": False}
                },
                "history": {},
            },
        }
        for i in range(15):
            rt = (now + dt.timedelta(days=1, hours=i)).strftime("%Y-%m-%dT%H:%M:%SZ")
            accounts["u%02d@gmail.com" % i] = {
                "email": "u%02d@gmail.com" % i,
                "last_seen": now_ts,
                "buckets": {
                    "gemini-weekly": {"window": "weekly", "remaining": 0.5, "reset": rt, "disabled": False}
                },
                "history": {},
            }
        bot.save_state(bot.STATE_FILE, {"version": 2, "accounts": accounts})
        code, _, body = self.req("/api/usage")
        self.assertEqual(code, 200)
        data = json.loads(body)
        self.assertEqual(data["tz_iana"], "Asia/Seoul")
        self.assertEqual(data["tz_offset_min"], 540)
        # Poll cadence is exposed so the dashboard can show when the next sync lands
        self.assertEqual(data["poll_interval_min"], 30)
        self.assertGreater(data["next_poll_ts"], data["generated_at"])
        self.assertEqual(data["next_poll_ts"] % (30 * 60), 0)
        # All 15 upcoming resets returned (no [:12] truncation)
        self.assertEqual(len(data["upcoming_resets"]), 15)
        by_email = {a["email"]: a for a in data["accounts"]}
        self.assertEqual(by_email["newbie@gmail.com"]["status"], "pending")
        self.assertEqual(by_email["corrupt@gmail.com"]["groups"][0]["buckets"][0]["pct"], 0)

    def test_state_svg_renders_current_snapshot(self):
        code, headers, body = self.req("/state.svg")
        self.assertEqual(code, 200)
        self.assertIn("image/svg+xml", headers.get("Content-Type", ""))
        self.assertTrue(body.lstrip().startswith("<svg"))
        self.assertIn("Morph Ultra", body)
        self.assertIn("M16.5586 10.5", body)  # official filled brand mark, not the old loop
        self.assertIn("</svg>", body)

    def test_state_svg_light_theme_and_escaping(self):
        code, _, body = self.req("/state.svg?theme=light")
        self.assertEqual(code, 200)
        self.assertIn("#fafafa", body)
        # Account text must be escaped, never injected raw
        self.assertNotIn("<script", body.lower())

    def test_head_requests_and_single_cache_control_on_state_svg(self):
        code_h, hdrs_h, body_h = self.req("/healthz", method="HEAD")
        self.assertEqual(code_h, 200)
        self.assertEqual(body_h, "")
        self.assertGreater(int(hdrs_h.get("Content-Length", "0")), 0)

        code_root, _, body_root = self.req("/", method="HEAD")
        self.assertEqual(code_root, 200)
        self.assertEqual(body_root, "")

        req = urllib.request.Request("http://127.0.0.1:%d/state.svg" % self.port, method="GET")
        with urllib.request.urlopen(req, timeout=5) as resp:
            cc_headers = resp.headers.get_all("Cache-Control")
            self.assertEqual(cc_headers, ["no-cache"])

        svg_single = web.build_state_svg({
            "generated_at": 1796388839,
            "tz": "UTC",
            "tz_iana": "UTC",
            "accounts": [{"email": "organization", "status": "exhausted", "groups": []}],
        })
        self.assertIn("1 account ·", svg_single)
        self.assertNotIn("1 accounts", svg_single)

        # Fixed tz_offset_min fallback when tz_iana is None (UTC+9)
        ts = int(dt.datetime(2026, 12, 4, 0, 0, tzinfo=UTC).timestamp())
        reset_ts = int(dt.datetime(2026, 12, 4, 3, 30, tzinfo=UTC).timestamp())
        svg_fixed = web.build_state_svg({
            "generated_at": ts,
            "tz": "UTC+9",
            "tz_iana": None,
            "tz_offset_min": 540,
            "accounts": [{
                "email": "organization",
                "status": "ok",
                "groups": [{
                    "name": "Ultra",
                    "buckets": [{"window": "daily", "pct": 80, "disabled": False, "reset_ts": reset_ts}],
                }],
            }],
        })
        self.assertIn("1 account · 2026-12-04 09:00 (UTC+9)", svg_fixed)
        self.assertIn("Fri 12:30", svg_fixed)

    def test_prometheus_metrics_and_health_readiness_endpoints(self):
        now = dt.datetime.now(UTC)
        now_ts = int(now.timestamp())
        reset_iso = (now + dt.timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ")
        bot.save_state(bot.STATE_FILE, {
            "version": 2,
            "accounts": {
                "organization": {
                    "email": "organization",
                    "last_seen": now_ts - 30,
                    "buckets": {
                        "ultra-daily": {"window": "daily", "remaining": 0.4, "reset": reset_iso, "disabled": False},
                    },
                    "morph": {
                        "ultraDailyAllowance": {"date": "2026-12-04", "limit": 70, "spent": 42, "resetsAt": reset_iso},
                        "total": {"spend": 0, "requests": 123, "inputTokens": 50000, "cachedInputTokens": 40000, "outputTokens": 2000},
                    },
                    "rate_limits": {
                        "kimi": {
                            "key": "kimi", "model": "Kimi K3.1 Pro", "api_id": "kimi-k3-1-pro",
                            "sampled_at": now_ts - 10, "status": "daily_limit", "error": "daily limit",
                            "input": {"limit": 400000, "remaining": 350000, "burst": {"limit": 1200000, "remaining": 900000}},
                            "output": {"limit": 70000, "remaining": 68000, "burst": {"limit": 210000, "remaining": 210000}},
                            "account": {"requests": {"limit": 1000, "remaining": 999}},
                        },
                    },
                }
            },
        })
        code_h, _, body_h = self.req("/healthz")
        self.assertEqual(code_h, 200)
        self.assertFalse(json.loads(body_h)["stale"])
        self.assertEqual(self.req("/readyz")[0], 200)

        code_m, hdrs_m, body_m = self.req("/metrics")
        self.assertEqual(code_m, 200)
        self.assertIn("text/plain", hdrs_m.get("Content-Type", ""))
        self.assertIn("morph_up 1", body_m)
        self.assertIn('morph_daily_allowance_limit_usd{account="organization"} 70.0000', body_m)
        self.assertIn('morph_daily_allowance_remaining_usd{account="organization"} 28.0000', body_m)
        self.assertIn('morph_mtd_requests_total{account="organization"} 123', body_m)
        self.assertIn('morph_mtd_tokens_total{account="organization",kind="cached_input"} 40000', body_m)
        self.assertIn('morph_ratelimit_probe_status{account="organization",model="Kimi K3.1 Pro",api_id="kimi-k3-1-pro",status="daily_limit"} 1', body_m)
        self.assertIn('morph_ratelimit_burst_remaining_tokens{account="organization",model="Kimi K3.1 Pro",direction="input"} 900000', body_m)
        self.assertIn('morph_ratelimit_account_requests_remaining{account="organization",model="Kimi K3.1 Pro"} 999', body_m)
        self.assertNotIn("SECRET_TOKEN", body_m)

        # Stale state triggers 503 on /readyz
        bot.save_state(bot.STATE_FILE, {
            "version": 2,
            "accounts": {
                "organization": {
                    "email": "organization", "last_seen": now_ts - 7200, "fail_streak": 3,
                    "last_error": "HTTP 502", "last_error_at": now_ts - 60, "buckets": {},
                }
            },
        })
        self.assertTrue(json.loads(self.req("/healthz")[2])["stale"])
        self.assertEqual(self.req("/readyz")[0], 503)
        usage = json.loads(self.req("/api/usage")[2])
        self.assertEqual(usage["accounts"][0]["last_error"], "HTTP 502")

        # Pending account (last_seen == 0) must not emit epoch-0 last_seen timestamp
        bot.save_state(bot.STATE_FILE, {
            "version": 2,
            "accounts": {"organization": {"email": "organization", "last_seen": 0, "buckets": {}}},
        })
        self.assertNotIn("morph_account_last_seen_timestamp_seconds", self.req("/metrics")[2])

        with open(bot.ENV_FILE, "a") as f:
            f.write("WEB_BASIC_AUTH=admin:pw\n")
        self.assertEqual(self.req("/metrics")[0], 401)
        self.assertEqual(self.req("/healthz")[0], 200)

    def test_refresh_error_skips_cooldown(self):
        def failing_runner():
            raise OSError("boom")

        code, body = web.trigger_refresh(runner=failing_runner)
        self.assertEqual(code, 500)
        self.assertFalse(body["ok"])
        # Transient OSError must not lock out immediate retry
        code2, body2 = web.trigger_refresh(runner=lambda: 0)
        self.assertEqual(code2, 200)
        self.assertTrue(body2["ok"])


if __name__ == "__main__":
    unittest.main()
