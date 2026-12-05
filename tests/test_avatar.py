import datetime as dt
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

TOKEN = "123456:SECRET-AVATAR-TOKEN"
NOW = dt.datetime(2026, 12, 6, 0, 0, tzinfo=dt.timezone.utc)
TG = [{"type": "telegram", "token": TOKEN, "chat": "-1"}]


class Capture(BaseHTTPRequestHandler):
    seen = []
    reply = (200, {"ok": True, "result": True})

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        Capture.seen.append((self.path, self.headers["Content-Type"], body))
        status, payload = Capture.reply
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


def groups(*windows):
    return [{"name": "g%d" % i, "buckets": [{"remaining": r, "disabled": d} for r, d in w]}
            for i, w in enumerate(windows)]


class AvatarTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), Capture)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for pct in range(0, 101, 5):
            with open(os.path.join(self.tmp.name, "ring-%03d.jpg" % pct), "wb") as f:
                f.write(b"\xff\xd8JPEG%03d" % pct)
        self._saved = (bot.AVATAR_DIR, bot.API_BASE)
        bot.AVATAR_DIR = self.tmp.name
        bot.API_BASE = "http://127.0.0.1:%d" % self.srv.server_port
        bot._secrets[:] = [TOKEN]
        Capture.seen, Capture.reply = [], (200, {"ok": True, "result": True})

    def tearDown(self):
        bot.AVATAR_DIR, bot.API_BASE = self._saved

    def test_bucket_rounds_down_to_5(self):
        cases = {0: 0, 0.049: 0, 0.05: 5, 0.5671: 55, 0.29: 25, 0.6: 60, 0.999: 95, 1: 100, 1.7: 100, -1: 0}
        for frac, want in cases.items():
            self.assertEqual(bot.avatar_bucket(frac), want, frac)
        self.assertIsNone(bot.avatar_bucket(None))
        self.assertIsNone(bot.avatar_bucket(float("nan")))

    def test_fraction_best_account_tightest_window(self):
        a = {"groups": groups([(0.9, False), (0.3, False)], [(1.0, True), (0.1, False)])}  # best group 0.3
        b = {"groups": groups([(0.0, False), (1.0, True)])}
        self.assertAlmostEqual(bot.avatar_fraction([a, b]), 0.3)
        self.assertEqual(bot.avatar_fraction([b]), 0.0)
        self.assertIsNone(bot.avatar_fraction([{"groups": groups([(1.0, True)])}]))

    def test_upload_is_multipart_static_photo(self):
        state = {}
        self.assertTrue(bot.maybe_update_avatar(TG, state, 0.57, NOW))
        path, ctype, body = Capture.seen[0]
        self.assertEqual(path, "/bot%s/setMyProfilePhoto" % TOKEN)
        self.assertTrue(ctype.startswith("multipart/form-data; boundary="))
        self.assertIn(b'{"type": "static", "photo": "attach://avatar"}', body)
        self.assertIn(b'name="avatar"; filename="ring-055.jpg"', body)
        self.assertIn(b"\xff\xd8JPEG055", body)
        self.assertEqual(state["avatar"], {"last_bucket": 55, "last_upload_ts": int(NOW.timestamp())})

    def test_gates_same_bucket_and_30_minutes(self):
        ts = int(NOW.timestamp())
        state = {"avatar": {"last_bucket": 55, "last_upload_ts": ts - 3600}}
        self.assertFalse(bot.maybe_update_avatar(TG, state, 0.58, NOW))  # same bucket
        state = {"avatar": {"last_bucket": 60, "last_upload_ts": ts - 29 * 60}}
        self.assertFalse(bot.maybe_update_avatar(TG, state, 0.58, NOW))  # too soon
        self.assertEqual(Capture.seen, [])
        self.assertTrue(bot.maybe_update_avatar(TG, state, 0.58, NOW + dt.timedelta(minutes=1)))
        self.assertEqual(state["avatar"]["last_bucket"], 55)

    def test_failure_is_logged_not_raised_and_backs_off(self):
        Capture.reply = (400, {"ok": False, "description": "Bad Request: PHOTO_INVALID"})
        state = {}
        self.assertFalse(bot.maybe_update_avatar(TG, state, 0.2, NOW))
        self.assertNotIn("last_bucket", state["avatar"])
        self.assertIn("PHOTO_INVALID", state["avatar"]["last_error"])
        self.assertNotIn(TOKEN, json.dumps(state))
        self.assertFalse(bot.maybe_update_avatar(TG, state, 0.2, NOW + dt.timedelta(minutes=5)))
        self.assertEqual(len(Capture.seen), 1)  # retry backoff
        bot.AVATAR_DIR = os.path.join(self.tmp.name, "missing")
        self.assertFalse(bot.maybe_update_avatar(TG, {}, 0.2, NOW))  # missing file is swallowed too

    def test_no_telegram_channel_is_noop(self):
        self.assertFalse(bot.maybe_update_avatar([{"type": "slack", "url": "x"}], {}, 0.5, NOW))
        self.assertEqual(Capture.seen, [])


if __name__ == "__main__":
    unittest.main()
