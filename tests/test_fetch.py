"""Offline tests for fetch.py (network mocked)."""
import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fetch  # noqa: E402


def chart(ts, closes, offset=0):
    return json.dumps({"chart": {"result": [{"meta": {"gmtoffset": offset}, "timestamp": ts,
                                             "indicators": {"quote": [{"close": closes}]}}]}})


class YahooHostFallback(unittest.TestCase):
    def test_falls_back_to_query1(self):
        calls = []

        def fake_get(url):
            calls.append(url)
            if "query2" in url:
                raise OSError("query2 down")
            return chart([1796342400], [7297.07])

        with mock.patch.object(fetch, "get", fake_get):
            _, rows = fetch.yahoo_chart("^GSPC", "interval=1d")
        self.assertEqual(rows, [(1796342400, 7297.07)])
        self.assertEqual(len(calls), 2)
        self.assertIn("query1", calls[1])

    def test_raises_when_both_fail(self):
        with mock.patch.object(fetch, "get", mock.Mock(side_effect=OSError("down"))):
            with self.assertRaises(OSError):
                fetch.yahoo_chart("^GSPC", "interval=1d")


class Buckets(unittest.TestCase):
    def test_4h_bucket_keeps_last_close(self):
        base = 1796342400  # 2026-12-04 00:00 UTC
        with mock.patch.object(fetch, "get", lambda url: chart([base, base + 3600, base + 4 * 3600], [1.0, 2.0, 3.0])):
            self.assertEqual(fetch.yahoo_4h("X"), [(base, 2.0), (base + 4 * 3600, 3.0)])

    def test_daily_uses_exchange_local_date_and_last_row_wins(self):
        # 2026-12-04 14:30 UTC open and a later live bar, New York offset -5h -> both are 12-04 local
        t = 1796394600
        with mock.patch.object(fetch, "get", lambda url: chart([t, t + 3600], [10.0, 11.0], offset=-5 * 3600)):
            self.assertEqual(fetch.yahoo_daily("X"), [(fetch.day("2026-12-04"), 11.0)])


if __name__ == "__main__":
    unittest.main()
