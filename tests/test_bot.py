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


class Handler(BaseHTTPRequestHandler):
    requests = []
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
        Handler.requests.append((self.path, json.loads(self.rfile.read(size))))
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
        Handler.requests, Handler.script = [], []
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


if __name__ == "__main__":
    unittest.main()
