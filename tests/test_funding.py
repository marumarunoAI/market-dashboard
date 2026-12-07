"""Offline tests for fetch_funding.py (no network)."""
import json
import os
import sys
import unittest
from datetime import datetime, timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fetch_funding as ff  # noqa: E402

TPE = timezone(timedelta(hours=8))


def tpe(y, m, d, hh=0, mm=0):
    return int(datetime(y, m, d, hh, mm, tzinfo=TPE).timestamp())


class TaipeiDay(unittest.TestCase):
    def test_midnight_settlement_belongs_to_previous_day(self):
        # 00:00 Taipei Dec 5 == end of Taipei Dec 4
        self.assertEqual(ff.taipei_day_index(tpe(2026, 12, 5)), ff.taipei_day_index(tpe(2026, 12, 4, 12)))
        self.assertEqual(ff.taipei_day_index(tpe(2026, 12, 5, 0, 1)), ff.taipei_day_index(tpe(2026, 12, 5, 12)))

    def test_utc_midnight_is_taipei_morning(self):
        utc_midnight = int(datetime(2026, 12, 5, tzinfo=timezone.utc).timestamp())  # 08:00 Taipei
        self.assertEqual(ff.taipei_day_index(utc_midnight), ff.taipei_day_index(tpe(2026, 12, 5, 12)))

    def test_day_start(self):
        k = ff.taipei_day_index(tpe(2026, 12, 5, 12))
        self.assertEqual(ff.taipei_day_start_utc(k), tpe(2026, 12, 5))


class Series(unittest.TestCase):
    def test_daily_spread_and_ma30(self):
        # venue A pays 0.01%/day (1 hourly event per day here: 0.0001), B pays 0
        a, b = [], []
        for i in range(40):
            ts = tpe(2026, 10, 1, 9) + i * 86400
            a.append((ts, 0.0001))
            b.append((ts, 0.0))
        now = tpe(2026, 11, 10, 12)   # Taipei Nov 10 noon -> last complete day = Nov 9
        out = ff.build_series(a, b, now)
        self.assertEqual(len(out["d1"]), 40)
        self.assertTrue(all(abs(v - 1.0) < 1e-9 for _, v in out["d1"]))
        self.assertEqual(len(out["ma30"]), 40 - 29)
        self.assertAlmostEqual(out["ma30"][-1][1], 1.0)
        last_day = datetime.fromtimestamp(out["d1"][-1][0], TPE).strftime("%Y-%m-%d")
        self.assertEqual(last_day, "2026-11-09")

    def test_incomplete_today_excluded(self):
        a = [(tpe(2026, 12, 7, 9), 0.0002), (tpe(2026, 12, 8, 3), 0.0005)]   # Dec 8 still running
        b = [(tpe(2026, 12, 7, 9), 0.0001), (tpe(2026, 12, 8, 3), 0.0)]
        out = ff.build_series(a, b, tpe(2026, 12, 8, 7))
        days = [datetime.fromtimestamp(t, TPE).strftime("%m-%d") for t, _ in out["d1"]]
        self.assertEqual(days, ["12-07"])
        self.assertAlmostEqual(out["d1"][0][1], 1.0)

    def test_hourly_events_sum_within_day(self):
        a = [(tpe(2026, 12, 7, h), 0.00001) for h in range(1, 24)] + [(tpe(2026, 12, 8), 0.00001)]  # 24 hourly incl. midnight
        b = [(tpe(2026, 12, 7, 8), 0.0001)]
        out = ff.build_series(a, b, tpe(2026, 12, 8, 7))
        self.assertEqual(len(out["d1"]), 1)
        self.assertAlmostEqual(out["d1"][0][1], 24 * 0.1 - 1.0)


class Config(unittest.TestCase):
    def test_pairs_and_indicators_match(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "indicators.json")) as f:
            inds = json.load(f)
        ids = {i["id"] for i in inds if i["source"] == "fspread"}
        self.assertEqual(ids, {f"fspread_{p['id']}" for p in ff.PAIRS})
        for i in inds:
            if i["source"] == "fspread":
                self.assertEqual(i["scale"], "fspread")
                self.assertEqual(i["category"], "Funding spread")


if __name__ == "__main__":
    unittest.main()
