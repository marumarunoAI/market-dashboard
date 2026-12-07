#!/usr/bin/env python3
"""Fetch PUBLIC settled funding rates and write cross-venue funding-spread series into data/.

Pairs (from the carry research, rounds 4-5):
  1000PEPE  Lighter vs Binance      ASTER  Aster vs Bybit
  WLFI      Hyperliquid vs Binance  LIT    Aster vs Bybit
  SOXL      Lighter vs Aster

Output per pair: data/fspread_<id>.json
  {"d1":   [[unix_sec, daily_spread_bp], ...],    # one point per Taipei day (UTC+8), at 00:00 Taipei
   "ma30": [[unix_sec, 30-day rolling mean of daily_spread_bp], ...]}
  daily_spread_bp = (sum of settled funding on venue A that Taipei day - venue B) x 10,000.
  A settlement stamped exactly at a Taipei midnight belongs to the day that just ended.
Only COMPLETE Taipei days are written. Public endpoints only; no keys.
data/status.json gets one "fspread_<id>" entry per pair (merged, the main fetch.py status is kept).
A failed fetch keeps the previous file.
"""
import json, os, sys, time, urllib.parse, urllib.request
from datetime import datetime, timezone, timedelta

UA = {"User-Agent": "Mozilla/5.0 (market-dashboard funding spread)"}
TPE = timezone(timedelta(hours=8))
TPE_OFFSET = 8 * 3600
LOOKBACK_DAYS = 400
LIGHTER = "https://mainnet.zklighter.elliot.ai/api/v1"

PAIRS = [
    {"id": "1000pepe", "symbol": "1000PEPE", "a": "L", "b": "B"},
    {"id": "wlfi",     "symbol": "WLFI",     "a": "H", "b": "B"},
    {"id": "soxl",     "symbol": "SOXL",     "a": "L", "b": "A"},
    {"id": "aster",    "symbol": "ASTER",    "a": "A", "b": "Y"},
    {"id": "lit",      "symbol": "LIT",      "a": "A", "b": "Y"},
]
VENUE_NAME = {"L": "Lighter", "A": "Aster", "H": "Hyperliquid", "B": "Binance", "Y": "Bybit"}


def get(url, post=None, tries=4):
    last = None
    for i in range(tries):
        try:
            if post is not None:
                req = urllib.request.Request(url, data=json.dumps(post).encode(), headers={**UA, "Content-Type": "application/json"})
            else:
                req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=40) as r:
                return json.loads(r.read().decode())
        except Exception as e:
            last = e
            time.sleep(2 * (i + 1))
    raise RuntimeError(f"{url}: {last}")


_lighter_ids = None
def lighter_market_id(sym):
    global _lighter_ids
    if _lighter_ids is None:
        d = get(f"{LIGHTER}/orderBookDetails")
        _lighter_ids = {x["symbol"]: x["market_id"] for x in d.get("order_book_details", [])}
    return _lighter_ids[sym]


def lighter_funding(sym, start, end):
    mid = lighter_market_id(sym)
    out, t = [], start
    while t < end:
        e = min(t + 700 * 3600, end)
        if e - t < 3 * 3600:
            t = e - 3 * 3600   # Lighter rejects very short ranges
        d = get(f"{LIGHTER}/fundings?market_id={mid}&resolution=1h&start_timestamp={t}&end_timestamp={e}&count_back=800")
        for x in d.get("fundings", []):
            sg = 1 if x["direction"] == "long" else -1
            out.append((int(x["timestamp"]), sg * float(x["rate"]) / 100))
        t = e
    return out


def binance_like_funding(base, sym, start, end):
    out, t = [], start * 1000
    while True:
        d = get(f"{base}/fundingRate?symbol={sym}USDT&startTime={t}&endTime={end * 1000}&limit=1000")
        if not d:
            break
        out += [(int(x["fundingTime"]) // 1000, float(x["fundingRate"])) for x in d]
        nxt = d[-1]["fundingTime"] + 1
        if nxt <= t or len(d) < 1000:
            break
        t = nxt
    return out


def hl_funding(sym, start, end):
    out, t = [], start * 1000
    while True:
        d = get("https://api.hyperliquid.xyz/info", post={"type": "fundingHistory", "coin": sym, "startTime": t, "endTime": end * 1000})
        if not d:
            break
        out += [(int(x["time"]) // 1000, float(x["fundingRate"])) for x in d]
        nxt = d[-1]["time"] + 1
        if nxt <= t or len(d) < 500:
            break
        t = nxt
    return out


def bybit_funding(sym, start, end):
    out, e = [], end * 1000
    while e > start * 1000:
        d = get(f"https://api.bybit.com/v5/market/funding/history?category=linear&symbol={sym}USDT&startTime={start * 1000}&endTime={e}&limit=200")
        lst = (d or {}).get("result", {}).get("list", [])
        if not lst:
            break
        out += [(int(x["fundingRateTimestamp"]) // 1000, float(x["fundingRate"])) for x in lst]
        oldest = min(int(x["fundingRateTimestamp"]) for x in lst)
        if oldest >= e or len(lst) < 200:
            break
        e = oldest - 1
    return out


def venue_funding(v, sym, start, end):
    if v == "L": rows = lighter_funding(sym, start, end)
    elif v == "B": rows = binance_like_funding("https://fapi.binance.com/fapi/v1", sym, start, end)
    elif v == "A": rows = binance_like_funding("https://fapi.asterdex.com/fapi/v1", sym, start, end)
    elif v == "H": rows = hl_funding(sym, start, end)
    elif v == "Y": rows = bybit_funding(sym, start, end)
    else: raise ValueError(v)
    return sorted({t: r for t, r in rows if start <= t <= end}.items())


def taipei_day_index(ts):
    """Taipei-day index of the funding interval being paid (a settlement stamped at a Taipei midnight
    belongs to the day that just ended)."""
    return int((ts - 30 + TPE_OFFSET) // 86400)


def taipei_day_start_utc(day_index):
    """unix seconds of 00:00 Taipei at the start of Taipei day `day_index`."""
    return day_index * 86400 - TPE_OFFSET


def daily_by_taipei(events):
    d = {}
    for t, r in events:
        k = taipei_day_index(t)
        d[k] = d.get(k, 0.0) + r
    return d


def last_complete_taipei_day(now):
    """index of the latest Taipei day that has fully ended"""
    return int((now + TPE_OFFSET) // 86400) - 1


def build_series(ev_a, ev_b, now, ma_window=30):
    da, db = daily_by_taipei(ev_a), daily_by_taipei(ev_b)
    last = last_complete_taipei_day(now)
    # start only where both venues have data
    common_first = max(min(da.keys()), min(db.keys())) if da and db else last
    days = list(range(common_first, last + 1))
    # a venue can be missing whole days at the start; keep only days where both have at least one settlement
    while days and (days[0] not in da or days[0] not in db):
        days.pop(0)
    d1 = [[taipei_day_start_utc(k), round((da.get(k, 0.0) - db.get(k, 0.0)) * 1e4, 3)] for k in days]
    ma = []
    for i in range(len(d1)):
        if i + 1 >= ma_window:
            ma.append([d1[i][0], round(sum(x[1] for x in d1[i + 1 - ma_window:i + 1]) / ma_window, 3)])
    return {"d1": d1, "ma30": ma}


def main():
    now = int(time.time())
    start = now - LOOKBACK_DAYS * 86400
    status = {}
    if os.path.exists("data/status.json"):
        try:
            status = json.load(open("data/status.json"))
        except Exception:
            status = {}
    cache = {}
    ok_any = False
    for p in PAIRS:
        name = f"fspread_{p['id']}"
        try:
            ev = {}
            for v in (p["a"], p["b"]):
                key = (v, p["symbol"])
                if key not in cache:
                    cache[key] = venue_funding(v, p["symbol"], start, now)
                ev[v] = cache[key]
                if not ev[v]:
                    raise ValueError(f"no funding rows for {VENUE_NAME[v]} {p['symbol']}")
            data = build_series(ev[p["a"]], ev[p["b"]], now)
            if not data["d1"]:
                raise ValueError("no complete days")
            data["pair"] = {"symbol": p["symbol"], "a": VENUE_NAME[p["a"]], "b": VENUE_NAME[p["b"]],
                            "definition": f"daily settled funding {VENUE_NAME[p['a']]} - {VENUE_NAME[p['b']]}, bp per Taipei day"}
            json.dump(data, open(f"data/{name}.json", "w"), separators=(",", ":"))
            last = datetime.fromtimestamp(data["d1"][-1][0], TPE).strftime("%Y-%m-%d")
            status[name] = {"ok": True, "last": last}
            ok_any = True
            print(f"ok   {name:18} {len(data['d1']):5} days  last Taipei day {last}  last {data['d1'][-1][1]:+.2f} bp")
        except Exception as e:
            status[name] = {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}
            print(f"FAIL {name:18} {e}")
    status["_funding_fetched_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    json.dump(status, open("data/status.json", "w"), indent=1)
    if not ok_any:
        sys.exit("every funding-spread fetch failed")


if __name__ == "__main__":
    main()
