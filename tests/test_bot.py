import copy
import datetime as dt
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import bot  # noqa: E402

SAMPLE = json.load(open(os.path.join(HERE, "sample_usage.json")))
TELEGRAM_TOKEN = "123456:SECRET-TOKEN-VALUE"
MORPH_TOKEN = "sk-TEST-MORPH-SECRET"
UTC = dt.timezone.utc


def utc(*a):
    return dt.datetime(*a, tzinfo=UTC)


def with_allowance(spent=35, limit=70, reset="2026-12-03T00:00:00.000Z"):
    data = copy.deepcopy(SAMPLE)
    data["ultraDailyAllowance"].update({"spent": spent, "limit": limit, "resetsAt": reset})
    return data


def ultra_headers():
    return {
        "x-morph-ultra-uncached-input-limit": "24290",
        "x-morph-ultra-uncached-input-remaining": "23815",
        "x-morph-ultra-uncached-input-burst": "refilling",
        "x-morph-ultra-uncached-input-burst-remaining": "0",
        "x-morph-ultra-uncached-input-burst-reset": "3103",
        "x-morph-ultra-output-limit": "6162",
        "x-morph-ultra-output-remaining": "6162",
        "x-morph-ultra-output-burst": "ready",
        "x-morph-ultra-output-burst-remaining": "18486",
        "x-morph-ultra-output-burst-reset": "0",
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "994",
        "x-ratelimit-reset-requests": "51s",
        "x-ratelimit-limit-tokens": "10000000",
        "x-ratelimit-remaining-tokens": "9151428",
        "x-ratelimit-reset-tokens": "51s",
    }


class Handler(BaseHTTPRequestHandler):
    requests = []
    rate_requests = []
    script = []

    def _reply(self, status, body, headers=None):
        data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        self.send_response(status)
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        Handler.requests.append((self.path, {"authorization": self.headers.get("Authorization")}))
        if Handler.script:
            item = Handler.script.pop(0)
        else:
            item = (200, SAMPLE)
        self._reply(item[0], item[1], item[2] if len(item) > 2 else {})

    def do_POST(self):
        size = int(self.headers["Content-Length"])
        payload = json.loads(self.rfile.read(size))
        if self.path.endswith("/v1/chat/completions"):
            Handler.rate_requests.append((payload, self.headers.get("Authorization")))
            item = Handler.script.pop(0) if Handler.script else (200, {"choices": []}, ultra_headers())
            self._reply(item[0], item[1], item[2] if len(item) > 2 else {})
            return
        Handler.requests.append((self.path, payload))
        item = Handler.script.pop(0) if Handler.script else (200, {"ok": True})
        self._reply(item[0], item[1], item[2] if len(item) > 2 else {})

    def log_message(self, *args):
        pass


class BotTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = "http://127.0.0.1:%d" % cls.srv.server_port
        bot.API_BASE = cls.base
        bot.MORPH_API_BASE = cls.base

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        Handler.requests, Handler.rate_requests, Handler.script = [], [], []
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        bot.STATE_FILE = os.path.join(self.tmp.name, "state.json")
        bot.ENV_FILE = os.path.join(self.tmp.name, "telegram.env")
        with open(bot.ENV_FILE, "w") as f:
            f.write(
                "TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_CHAT_ID=-100123\n"
                "MORPH_API_KEY=%s\nMORPH_ACCOUNT_LABEL=organization\n"
                "BOT_LANG=ko\nTZ=Asia/Seoul\n" % (TELEGRAM_TOKEN, MORPH_TOKEN)
            )
        os.chmod(bot.ENV_FILE, 0o600)
        bot._secrets.clear()
        bot.get_config()
        bot.time.sleep = lambda s: None

    def run_bot(self, data, now, *flags, fetcher=None):
        args = bot.argparse.Namespace(
            test="--test" in flags,
            dry_run="--dry-run" in flags,
            force="--force" in flags,
            check_reminders="--check-reminders" in flags,
            poll_accounts="--poll-accounts" in flags,
        )
        raw = data if isinstance(data, str) else json.dumps(data)
        return bot.run(args, stdin=io.StringIO(raw), now=now, fetcher=fetcher)

    def poll(self, data, now, *flags):
        return self.run_bot(data, now, "--poll-accounts", *flags, fetcher=lambda _account: json.dumps(data))

    def sent(self):
        return [body["text"] for path, body in Handler.requests if path.endswith("sendMessage")]

    def test_poll_updates_avatar_from_daily_allowance(self):
        uploads = []
        orig = bot.set_profile_photo
        self.addCleanup(setattr, bot, "set_profile_photo", orig)
        bot.set_profile_photo = lambda token, path: uploads.append(os.path.basename(path)) or True
        data = copy.deepcopy(SAMPLE)
        data["ultraDailyAllowance"].update({"limit": 100, "spent": 43.3})
        t = dt.datetime(2026, 12, 3, 1, 0, tzinfo=dt.timezone.utc)
        self.assertEqual(self.poll(data, t), 0)
        self.assertEqual(uploads, ["ring-055.jpg"])
        data["ultraDailyAllowance"]["spent"] = 85
        self.assertEqual(self.poll(data, t + dt.timedelta(minutes=10)), 0)  # 30-min gate
        self.assertEqual(uploads, ["ring-055.jpg"])
        self.assertEqual(self.poll(data, t + dt.timedelta(minutes=31)), 0)
        self.assertEqual(uploads, ["ring-055.jpg", "ring-015.jpg"])
        self.assertEqual(bot.load_state(bot.STATE_FILE)["avatar"]["last_bucket"], 15)

    def test_parse_morph_daily_allowance(self):
        groups = bot.parse_report(SAMPLE)
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]["name"], "Ultra")
        bucket = groups[0]["buckets"][0]
        self.assertEqual(bucket["id"], "ultra-daily")
        self.assertEqual(bucket["window"], "daily")
        self.assertEqual(bucket["remaining"], 0.5)
        self.assertEqual(bucket["reset"], utc(2026, 12, 3, 0, 0))

    def test_allowance_rounding_and_boundaries(self):
        cases = [(21, 0.7), (90, 0), (0, 1)]
        for spent, expected in cases:
            with self.subTest(spent=spent):
                bucket = bot.parse_report(with_allowance(spent=spent))[0]["buckets"][0]
                self.assertAlmostEqual(bucket["remaining"], expected)

    def test_rejects_non_ultra_or_invalid_payload(self):
        for bad in ({}, {"ultraDailyAllowance": None}, with_allowance(limit=0), with_allowance(spent=-1),
                    with_allowance(reset="not-a-date")):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    bot.parse_report(bad)

    def test_first_post_is_quiet_then_daily_summary(self):
        t = utc(2026, 12, 2, 0, 0)
        self.assertEqual(self.poll(SAMPLE, t), 0)
        self.assertEqual(len(self.sent()), 1)
        self.assertIn("<b>Morph Ultra</b>", self.sent()[-1])
        self.assertIn("Ultra 일일", self.sent()[-1])
        self.assertIn("<b>50%</b>", self.sent()[-1])
        self.assertEqual(self.poll(SAMPLE, t + dt.timedelta(minutes=30)), 0)
        self.assertEqual(len(self.sent()), 1)
        next_day = copy.deepcopy(SAMPLE)
        next_day["ultraDailyAllowance"]["resetsAt"] = "2026-12-04T00:00:00.000Z"
        self.assertEqual(self.poll(next_day, utc(2026, 12, 3, 0, 1)), 0)
        self.assertEqual(len(self.sent()), 2)

    def test_threshold_crossing_uses_hysteresis(self):
        t = utc(2026, 12, 2, 1, 0)
        self.poll(SAMPLE, t)
        self.assertEqual(len(self.sent()), 1)
        self.poll(with_allowance(spent=56.7), t + dt.timedelta(minutes=30))  # 19% left
        self.assertEqual(len(self.sent()), 2)
        self.assertIn("20%", self.sent()[-1])
        self.poll(with_allowance(spent=57), t + dt.timedelta(minutes=60))
        self.assertEqual(len(self.sent()), 2)
        self.poll(with_allowance(spent=63.7), t + dt.timedelta(minutes=90))  # 9% left
        self.assertEqual(len(self.sent()), 3)
        self.assertIn("10%", self.sent()[-1])

    def test_reset_alert(self):
        t = utc(2026, 12, 2, 1, 0)
        self.poll(SAMPLE, t)
        refilled = with_allowance(spent=0, reset="2026-12-04T00:00:00.000Z")
        self.assertEqual(self.poll(refilled, t + dt.timedelta(hours=23)), 0)
        self.assertEqual(len(self.sent()), 2)
        self.assertIn("리셋", self.sent()[-1])

    def test_reset_reminder_is_deduplicated(self):
        t = utc(2026, 12, 2, 22, 55)
        self.poll(SAMPLE, t)
        self.run_bot("", utc(2026, 12, 2, 23, 10), "--check-reminders")
        self.assertIn("리셋 1시간 전", self.sent()[-1])
        count = len(self.sent())
        self.run_bot("", utc(2026, 12, 2, 23, 20), "--check-reminders")
        self.assertEqual(len(self.sent()), count)

    def test_burn_rate_from_shared_daily_allowance(self):
        t = utc(2026, 12, 2, 0, 0)
        self.poll(with_allowance(spent=35), t)
        later = t + dt.timedelta(minutes=30)
        self.poll(with_allowance(spent=38.5), later)
        state = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]
        groups = bot.parse_report(with_allowance(spent=38.5))
        self.assertEqual(bot.compute_rates(groups, state, later), {"ultra-daily": "-10%/h"})
        self.assertEqual(state["buckets"]["ultra-daily"]["remaining"], 0.45)

    def test_dry_run_never_posts_or_writes_state(self):
        buf = io.StringIO()
        old = sys.stdout
        try:
            sys.stdout = buf
            rc = self.poll(SAMPLE, utc(2026, 12, 2, 0, 0), "--dry-run")
        finally:
            sys.stdout = old
        self.assertEqual(rc, 0)
        self.assertIn("Morph Ultra", buf.getvalue())
        self.assertEqual(self.sent(), [])
        self.assertFalse(os.path.exists(bot.STATE_FILE))

    def test_auth_error_alerts_once_without_leaking_keys(self):
        raw = "Morph usage failed (HTTP 401) Unauthorized " + MORPH_TOKEN
        for _ in range(2):
            rc = self.poll(raw, utc(2026, 12, 2, 0, 0))
            self.assertEqual(rc, 2)
        self.assertEqual(len(self.sent()), 1)
        self.assertIn("조회 실패", self.sent()[0])
        for _, body in Handler.requests:
            self.assertNotIn(MORPH_TOKEN, json.dumps(body))
            self.assertNotIn(TELEGRAM_TOKEN, json.dumps(body))

    def test_sanitize_whitelists_dashboard_fields(self):
        data = copy.deepcopy(SAMPLE)
        data["apiKey"] = MORPH_TOKEN
        data["total"]["unexpected"] = "discard"
        clean = bot.sanitize_morph_usage(data)
        encoded = json.dumps(clean)
        self.assertNotIn("apiKey", encoded)
        self.assertNotIn("unexpected", encoded)
        self.assertEqual(clean["total"]["requests"], 48)
        self.assertEqual(clean["days"][0]["models"][0]["model"], "DeepSeek V4.1 Flash")

    def test_poll_persists_sanitized_metrics(self):
        data = copy.deepcopy(SAMPLE)
        data["apiKey"] = MORPH_TOKEN
        self.assertEqual(self.poll(data, utc(2026, 12, 2, 0, 0)), 0)
        state = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]
        self.assertEqual(state["morph"]["total"]["requests"], 48)
        self.assertNotIn("apiKey", state["morph"])

    def test_fetch_uses_official_endpoint_and_bearer_auth(self):
        raw = bot.fetch_account_usage()
        self.assertEqual(json.loads(raw)["account"], "organization")
        path, meta = Handler.requests[-1]
        self.assertEqual(path, "/api/v1/account/usage")
        self.assertEqual(meta["authorization"], "Bearer " + MORPH_TOKEN)

    def test_fetch_http_error_contains_status_not_auth_header(self):
        Handler.script = [(401, {"error": "Unauthorized"})]
        raw = bot.fetch_account_usage()
        self.assertIn("HTTP 401", raw)
        self.assertNotIn(MORPH_TOKEN, raw)

    def test_english_labels(self):
        with open(bot.ENV_FILE, "a") as f:
            f.write("BOT_LANG=en\n")
        bot.get_config()
        self.assertEqual(bot.window_label("daily"), "Daily")
        self.poll(SAMPLE, utc(2026, 12, 2, 1, 0))
        self.assertIn("Ultra Daily", self.sent()[-1])

    def test_parse_official_rate_limit_headers(self):
        sample = bot.parse_rate_headers(bot.RATE_LIMIT_MODELS[0], headers=ultra_headers())
        self.assertEqual(sample["status"], "ok")
        self.assertEqual(sample["input"]["limit"], 24290)
        self.assertEqual(sample["input"]["remaining"], 23815)
        self.assertEqual(sample["input"]["burst"]["state"], "refilling")
        self.assertEqual(sample["input"]["burst"]["reset_secs"], 3103)
        self.assertEqual(sample["output"]["remaining"], 6162)
        self.assertEqual(sample["account"]["requests"]["reset_secs"], 51)

    def test_rate_probe_caps_output_and_discards_generated_content(self):
        Handler.script = [(200, {"choices": [{"message": {"content": "not retained"}}]}, ultra_headers())]
        sample = bot.fetch_rate_limit_sample(bot.RATE_LIMIT_MODELS[0])
        body, authorization = Handler.rate_requests[-1]
        self.assertEqual(body["max_tokens"], 1)
        self.assertEqual(body["model"], "kimi-latest")
        self.assertEqual(authorization, "Bearer " + MORPH_TOKEN)
        self.assertEqual(sample["status"], "ok")
        self.assertNotIn("not retained", json.dumps(sample))

    def test_actual_zero_remaining_is_rate_limit_not_capacity(self):
        headers = ultra_headers()
        headers["x-morph-ultra-uncached-input-remaining"] = "0"
        headers["Retry-After"] = "10"
        sample = bot.parse_rate_headers(bot.RATE_LIMIT_MODELS[0], status=429, headers=headers,
                                        error="Uncached input token limit reached")
        self.assertEqual(sample["status"], "limited")
        self.assertEqual(sample["retry_after_secs"], 10)
        self.assertEqual(sample["input"]["remaining"], 0)

    def test_rate_probe_capacity_429_has_no_fabricated_remaining(self):
        standard = {k: v for k, v in ultra_headers().items() if k.startswith("x-ratelimit-")}
        Handler.script = [(429, {"error": {"message": "Service temporarily overloaded", "code": "service_overloaded"}}, standard)]
        sample = bot.fetch_rate_limit_sample(bot.RATE_LIMIT_MODELS[1])
        self.assertEqual(sample["status"], "capacity")
        self.assertIsNone(sample["input"]["remaining"])
        self.assertIsNone(sample["output"]["remaining"])
        self.assertEqual(sample["account"]["requests"]["remaining"], 994)

    def test_rate_probe_daily_limit_429_is_not_upstream_capacity(self):
        standard = {k: v for k, v in ultra_headers().items() if k.startswith("x-ratelimit-")}
        standard["Retry-After"] = "39977"
        msg = (
            "You've reached your Ultra daily usage limit. It resets at 00:00 UTC. "
            "Turn on overage to keep going past it at API rates: "
            "https://www.morphllm.com/dashboard/billing#ultra-daily-limit"
        )
        Handler.script = [(429, {"error": {"message": msg}}, standard)]
        sample = bot.fetch_rate_limit_sample(bot.RATE_LIMIT_MODELS[0])
        self.assertEqual(sample["status"], "daily_limit")
        self.assertEqual(sample["retry_after_secs"], 39977)
        self.assertTrue(sample["error"].endswith("#ultra-daily-limit"))
        self.assertIsNone(sample["input"]["remaining"])
        self.assertIsNone(sample["output"]["remaining"])
        self.assertEqual(sample["account"]["requests"]["remaining"], 994)

    def test_probe_labels_match_official_usage_model_names(self):
        """The live card must not rename a model the usage API already names."""
        official = {m["model"] for day in SAMPLE["days"] for m in day["models"]}
        official |= {m["model"] for m in SAMPLE["models"]}
        self.assertTrue(official)
        for spec in bot.RATE_LIMIT_MODELS:
            self.assertIn(spec["name"], official, spec["name"])
            self.assertEqual(spec["name"], bot.parse_rate_headers(spec, headers=ultra_headers())["model"])

    def test_probe_specs_stay_unique_and_routable(self):
        keys = [spec["key"] for spec in bot.RATE_LIMIT_MODELS]
        api_ids = [spec["api_id"] for spec in bot.RATE_LIMIT_MODELS]
        self.assertEqual(len(keys), len(set(keys)))
        self.assertEqual(len(api_ids), len(set(api_ids)))

    def test_probe_rate_limits_runs_without_notification_channel(self):
        with open(bot.ENV_FILE, "w") as f:
            f.write("MORPH_API_KEY=%s\n" % MORPH_TOKEN)
        os.chmod(bot.ENV_FILE, 0o600)
        Handler.script = [
            (200, {"choices": [{"message": {"content": "."}}]}, ultra_headers()),
            (200, {"choices": [{"message": {"content": "."}}]}, ultra_headers()),
        ]
        args = bot.argparse.Namespace(
            test=False, dry_run=False, force=False,
            check_reminders=False, poll_accounts=False, probe_rate_limits=True,
        )
        self.assertEqual(bot.run(args, now=utc(2026, 12, 2, 0, 0)), 0)
        state = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]
        self.assertEqual(set(state["rate_limits"]), {"kimi", "deepseek"})

    def test_probe_persists_only_live_samples_and_preserves_usage(self):
        t = utc(2026, 12, 2, 0, 0)
        self.poll(SAMPLE, t)
        before = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]
        self.assertEqual(
            bot.probe_rate_limits(
                now=t + dt.timedelta(seconds=30),
                fetcher=lambda spec: bot.parse_rate_headers(spec, headers=ultra_headers()),
                metadata_fetcher=lambda spec: {},
            ),
            0,
        )
        after = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]
        self.assertEqual(after["morph"], before["morph"])
        self.assertEqual(after["last_seen"], before["last_seen"])
        self.assertEqual(set(after["rate_limits"]), {"kimi", "deepseek"})
        self.assertEqual(after["rate_limits"]["kimi"]["sampled_at"], int((t + dt.timedelta(seconds=30)).timestamp()))

    def test_probe_reuses_only_burst_capacity_from_previous_sample(self):
        t = utc(2026, 12, 2, 0, 0)
        metadata = {
            "input_limit": 24290, "output_limit": 6162,
            "input_burst_limit": 72870, "output_burst_limit": 18486,
        }
        bot.probe_rate_limits(
            now=t,
            fetcher=lambda spec: bot.parse_rate_headers(spec, headers=ultra_headers()),
            metadata_fetcher=lambda spec: metadata,
        )
        headers = ultra_headers()
        headers["x-morph-ultra-uncached-input-remaining"] = "23814"

        def no_extra_catalog_fetch(_spec):
            raise AssertionError("catalog capacity should be reused")

        bot.probe_rate_limits(
            now=t + dt.timedelta(seconds=30),
            fetcher=lambda spec: bot.parse_rate_headers(spec, headers=headers),
            metadata_fetcher=no_extra_catalog_fetch,
        )
        sample = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]["rate_limits"]["kimi"]
        self.assertEqual(sample["input"]["burst"]["limit"], 72870)
        self.assertEqual(sample["input"]["remaining"], 23814)  # current value, not the old sample

    def test_capacity_metadata_supplies_limits_not_remaining_values(self):
        standard = {k: v for k, v in ultra_headers().items() if k.startswith("x-ratelimit-")}
        metadata = {
            "input_limit": 400000,
            "output_limit": 70000,
            "input_burst_limit": 1200000,
            "output_burst_limit": 210000,
        }
        rc = bot.probe_rate_limits(
            now=utc(2026, 12, 2, 0, 0),
            fetcher=lambda spec: bot.parse_rate_headers(spec, status=429, headers=standard,
                                                        error="Service temporarily overloaded"),
            metadata_fetcher=lambda spec: metadata,
        )
        self.assertEqual(rc, 0)
        state = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]["rate_limits"]
        for sample in state.values():
            self.assertEqual(sample["status"], "capacity")
            self.assertEqual(sample["input"]["limit"], 400000)
            self.assertEqual(sample["output"]["limit"], 70000)
            self.assertEqual(sample["input"]["burst"]["limit"], 1200000)
            self.assertIsNone(sample["input"]["remaining"])
            self.assertIsNone(sample["output"]["remaining"])

    def test_no_morph_key_is_config_error(self):
        with open(bot.ENV_FILE, "w") as f:
            f.write("TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_CHAT_ID=-100123\n" % TELEGRAM_TOKEN)
        os.chmod(bot.ENV_FILE, 0o600)
        previous = os.environ.pop("MORPH_API_KEY", None)
        try:
            bot.get_config()
            rc = self.poll(SAMPLE, utc(2026, 12, 2, 0, 0))
            self.assertEqual(rc, 3)
            self.assertEqual(bot.discover_accounts(), [])
        finally:
            if previous is not None:
                os.environ["MORPH_API_KEY"] = previous

    def test_non_dict_http_errors_do_not_crash_probe_or_notifiers(self):
        import io as _io
        import unittest.mock as _mock
        import urllib.error as _uerr

        spec = bot.RATE_LIMIT_MODELS[0]
        bot._runtime["morph_api_key"] = "sk-test-key"

        def err_str_body(_req, timeout=None):
            raise _uerr.HTTPError("https://api.morphllm.com/v1/chat/completions", 429, "Too Many Requests",
                                  {}, _io.BytesIO(b'{"error": "upstream overloaded"}'))

        with _mock.patch("urllib.request.urlopen", side_effect=err_str_body):
            s1 = bot.fetch_rate_limit_sample(spec)
        self.assertEqual(s1["status"], "capacity")
        self.assertIn("upstream overloaded", s1["error"])

        def err_list_body(_req, timeout=None):
            raise _uerr.HTTPError("https://api.morphllm.com/v1/chat/completions", 502, "Bad Gateway",
                                  {}, _io.BytesIO(b'["bad gateway"]'))

        with _mock.patch("urllib.request.urlopen", side_effect=err_list_body):
            s2 = bot.fetch_rate_limit_sample(spec)
        self.assertEqual(s2["status"], "error")
        self.assertEqual(s2["error"], "HTTP 502")

        def notifier_null_params(_req, timeout=None):
            raise _uerr.HTTPError("http://example/hook", 429, "Too Many Requests", {},
                                  _io.BytesIO(b'{"parameters": null, "description": "slow down"}'))

        with _mock.patch("urllib.request.urlopen", side_effect=notifier_null_params), \
                _mock.patch("time.sleep", return_value=None):
            self.assertFalse(bot._http_post_json("http://example/hook", {"text": "hi"}, "telegram"))

    def test_last_error_persisted_redacted_and_cleared_on_recovery(self):
        t1 = utc(2026, 12, 2, 1, 0)
        self.assertEqual(self.poll(SAMPLE, t1), 0)
        t2 = t1 + dt.timedelta(minutes=30)
        self.assertEqual(self.poll("Morph usage failed (HTTP 401) bad key %s" % MORPH_TOKEN, t2), 2)
        err_acc = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]
        self.assertIn("HTTP 401", err_acc.get("last_error", ""))
        self.assertNotIn(MORPH_TOKEN, err_acc.get("last_error", ""))
        self.assertEqual(err_acc.get("last_error_at"), int(t2.timestamp()))

        t3 = t2 + dt.timedelta(minutes=30)
        self.assertEqual(self.poll(SAMPLE, t3), 0)
        ok_acc = bot.load_state(bot.STATE_FILE)["accounts"]["organization"]
        self.assertNotIn("last_error", ok_acc)
        self.assertNotIn("last_error_at", ok_acc)


if __name__ == "__main__":
    unittest.main()
