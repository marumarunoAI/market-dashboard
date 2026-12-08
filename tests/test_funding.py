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
        b = [(tpe(2026, 12, 7, 8), 0.00005), (tpe(2026, 12, 8), 0.00005)]   # 8h venue, last stamp = end of day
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


class TailCoverage(unittest.TestCase):
    """A venue whose source stopped early must not be counted as paying 0 on the missing days."""

    def _hourly(self, start, hours, rate):
        return [(start + i * 3600, rate) for i in range(hours)]

    def _8h(self, start, n, rate):
        return [(start + i * 8 * 3600, rate) for i in range(n)]

    def test_end_stamped_venue_missing_tail_is_dropped(self):
        # Lighter hourly (start-stamped) through end of Taipei Dec 7; Binance 8h stops Nov 30 16:00 UTC
        a = self._hourly(tpe(2026, 11, 20), 24 * 18, 0.00001)          # start-stamped hours
        b = self._8h(tpe(2026, 11, 20), 3 * 11 + 1, 0.0001)            # through Taipei Dec 1 00:00
        out = ff.build_series(a, b, tpe(2026, 12, 8, 7), start_stamped_a=True)
        days = [datetime.fromtimestamp(t, TPE).strftime("%m-%d") for t, _ in out["d1"]]
        self.assertEqual(days[-1], "11-30")

    def test_lighter_start_stamp_at_23h_counts_as_full_day(self):
        # Lighter last stamp 23:00 Taipei Dec 7 covers 23:00-24:00; Binance 8h last stamp Dec 8 00:00 Taipei
        a = self._hourly(tpe(2026, 12, 1), 24 * 7 - 1, 0.00001)        # ...23:00 Dec 7
        b = self._8h(tpe(2026, 12, 1), 3 * 7 + 1, 0.0001)              # ...Dec 8 00:00 Taipei
        out = ff.build_series(a, b, tpe(2026, 12, 8, 7), start_stamped_a=True)
        days = [datetime.fromtimestamp(t, TPE).strftime("%m-%d") for t, _ in out["d1"]]
        self.assertEqual(days[-1], "12-07")

    def test_merge_keeps_previous_days(self):
        import tempfile
        prev = {"d1": [[tpe(2026, 12, d), 1.0] for d in range(1, 8)]}
        new = {"d1": [[tpe(2026, 12, d), 2.0] for d in range(1, 4)], "pair": {"symbol": "X"}}
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "p.json")
            json.dump(prev, open(path, "w"))
            out = ff.merge_with_previous(new, path)
        self.assertEqual(len(out["d1"]), 7)
        self.assertEqual([v for _, v in out["d1"]], [2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 1.0])
        self.assertEqual(out["pair"], {"symbol": "X"})


if __name__ == "__main__":
    unittest.main()


class Breakeven(unittest.TestCase):
    def test_breakeven_config_only_on_measured_pairs(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "indicators.json")) as f:
            inds = {i["id"]: i for i in json.load(f)}
        self.assertEqual(inds["fspread_1000pepe"]["breakeven"]["roundtrip_bp"], 16.09)
        self.assertEqual(inds["fspread_1000pepe"]["breakeven"]["sign"], 1)    # L − B: short Lighter earns positive
        self.assertEqual(inds["fspread_wlfi"]["breakeven"]["roundtrip_bp"], 40.63)
        self.assertEqual(inds["fspread_wlfi"]["breakeven"]["sign"], -1)       # H − B: short Binance earns negative
        # added 2026-12-08 09:02–09:12 Taipei order-book scan (SOXL during US cash-market close)
        self.assertEqual(inds["fspread_soxl"]["breakeven"]["roundtrip_bp"], 18.56)
        self.assertEqual(inds["fspread_aster"]["breakeven"]["roundtrip_bp"], 26.1)
        self.assertEqual(inds["fspread_lit"]["breakeven"]["roundtrip_bp"], 30.23)
        for k in ("fspread_soxl", "fspread_aster", "fspread_lit"):
            self.assertEqual(inds[k]["breakeven"]["sign"], 1)        # plotted A − B matches short A / long B
