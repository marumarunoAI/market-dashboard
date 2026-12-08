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
import csv, io, json, os, sys, time, urllib.parse, urllib.request, zipfile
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


BINANCE_ARCHIVE = "https://data.binance.vision/data/futures/um/monthly/fundingRate"


def binance_archive_funding(sym, start, end):
    """Binance public data archive (data.binance.vision): monthly fundingRate zips. Used when the live
    fapi endpoint refuses the runner's IP (GitHub-hosted runners get HTTP 451). Monthly files appear after
    the month ends, so the current month is missing here and is filled from the stored event cache."""
    out = []
    d = datetime.fromtimestamp(start, timezone.utc).replace(day=1)
    stop = datetime.fromtimestamp(end, timezone.utc)
    while d <= stop:
        url = f"{BINANCE_ARCHIVE}/{sym}USDT/{sym}USDT-fundingRate-{d:%Y-%m}.zip"
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=60) as r:
                z = zipfile.ZipFile(io.BytesIO(r.read()))
            for n in z.namelist():
                for row in list(csv.reader(io.TextIOWrapper(z.open(n), encoding="utf-8")))[1:]:
                    out.append((int(row[0]) // 1000, float(row[2])))
        except Exception:
            pass   # month not published (yet)
        d = (d.replace(day=28) + timedelta(days=4)).replace(day=1)
    return out


BINANCE_LIVE_BASES = ["https://fapi.binance.com/fapi/v1",     # HTTP 451 from GitHub-hosted runners
                     "https://www.binance.com/fapi/v1"]      # same public endpoint on the website host


def binance_live_funding(sym, start, end):
    errs = []
    for base in BINANCE_LIVE_BASES:
        try:
            return binance_like_funding(base, sym, start, end)
        except Exception as e:
            errs.append(f"{base}: {e}")
    raise RuntimeError(" | ".join(errs))


def binance_funding(sym, start, end):
    """Live Binance funding (several hosts), plus the public data.binance.vision monthly archive for
    history the live hosts do not return."""
    live, live_err = [], None
    try:
        live = binance_live_funding(sym, start, end)
    except Exception as e:
        live_err = e
        print(f"     binance live API unavailable for {sym} ({e}); using data.binance.vision archive + stored cache")
    arch = [] if live and min(t for t, _ in live) <= start + 86400 else binance_archive_funding(sym, start, end)
    rows = arch + live   # live wins on duplicate timestamps (venue_funding keeps the last inserted)
    if not rows and live_err:
        raise live_err
    return rows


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


BYBIT_HOSTS = ["https://api.bybit.com", "https://api.bytick.com", "https://api.bybit.nl"]   # api.bybit.com returns 403 to GitHub-hosted runners


def bybit_funding(sym, start, end):
    out, e = [], end * 1000
    host_i = 0
    while e > start * 1000:
        d = None
        err = None
        for k in range(len(BYBIT_HOSTS)):
            h = BYBIT_HOSTS[(host_i + k) % len(BYBIT_HOSTS)]
            try:
                d = get(f"{h}/v5/market/funding/history?category=linear&symbol={sym}USDT&startTime={start * 1000}&endTime={e}&limit=200", tries=1)
                host_i = (host_i + k) % len(BYBIT_HOSTS)
                break
            except Exception as ex:
                err = ex
        if d is None:
            raise err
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
    elif v == "B": rows = binance_funding(sym, start, end)
    elif v == "A": rows = binance_like_funding("https://fapi.asterdex.com/fapi/v1", sym, start, end)
    elif v == "H": rows = hl_funding(sym, start, end)
    elif v == "Y": rows = bybit_funding(sym, start, end)
    else: raise ValueError(v)
    m = {}
    for t, r in rows:          # later entries (live) override earlier ones (archive)
        m[t] = r
    return sorted((t, r) for t, r in m.items() if start <= t <= end)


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


def is_tail_missing(ev_self, ev_other, self_start_allow=0):
    """True if venue `self` stopped settling well before `other` did.

    A settlement stamped T pays for the interval ending at T. For a start-stamped venue (Lighter) the
    interval after its last stamp T ends at T + step, so one funding step is granted. If the other
    venue has settlements more than that beyond self's last settlement, self's tail is missing."""
    if not ev_self or not ev_other:
        return False
    ts, to = max(t for t, _ in ev_self), max(t for t, _ in ev_other)
    return to - ts > self_start_allow + funding_step(ev_other) + 60


def funding_step(events):
    """modal gap (sec) between consecutive settlements: 1h Lighter/HL, 4h/8h Binance/Aster/Bybit."""
    ts = sorted(t for t, _ in events)
    gaps = [b - a for a, b in zip(ts, ts[1:]) if b > a]
    if not gaps:
        return 3600
    step = min(gaps)          # modal gap; min() ignores occasional longer gaps (missed settlements)
    return min(max(step, 3600), 8 * 3600)


def venue_covered_until(events, start_stamped=False):
    """End (unix sec) up to which this venue's settled funding is complete.
    End-stamped venues (Binance/Aster/Bybit/HL): a settlement at T pays for the interval ending at T.
    Start-stamped venues (Lighter /fundings stamps the hour it starts): complete through T + step."""
    if not events:
        return 0
    last = round(max(t for t, _ in events) / 60) * 60      # Binance stamps can carry a few ms
    return last + (funding_step(events) if start_stamped else 0)


START_STAMPED_VENUES = {"L"}


def build_series(ev_a, ev_b, now, ma_window=30, start_stamped_a=False, start_stamped_b=False):
    da, db = daily_by_taipei(ev_a), daily_by_taipei(ev_b)
    last = last_complete_taipei_day(now)
    # If one venue's data stops early (e.g. Binance live API blocked on the runner and the archive
    # lacks the current month), do not write those days as if that venue paid 0.
    a_missing = is_tail_missing(ev_a, ev_b, funding_step(ev_a) if start_stamped_a else 0)
    b_missing = is_tail_missing(ev_b, ev_a, funding_step(ev_b) if start_stamped_b else 0)
    if a_missing or b_missing:
        covered = min(venue_covered_until(ev_a, start_stamped_a) if a_missing else float("inf"),
                      venue_covered_until(ev_b, start_stamped_b) if b_missing else float("inf"))
        while last > 0 and taipei_day_start_utc(last + 1) > covered + 60:
            last -= 1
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


CACHE_DIR = "data/funding_events"


def cache_path(v, sym):
    return os.path.join(CACHE_DIR, f"{v}_{sym}.json")


def load_cache(v, sym):
    try:
        with open(cache_path(v, sym)) as f:
            return [(int(t), float(r)) for t, r in json.load(f)["events"]]
    except Exception:
        return []


def save_cache(v, sym, events, start):
    os.makedirs(CACHE_DIR, exist_ok=True)
    keep = [[t, float(f"{r:.10g}")] for t, r in events if t >= start - 5 * 86400]   # 10 significant digits: plenty for bp
    with open(cache_path(v, sym), "w") as f:
        json.dump({"venue": VENUE_NAME[v], "symbol": sym, "events": keep}, f, separators=(",", ":"))


def merged_events(v, sym, start, now):
    """Union of stored events and freshly fetched ones; fresh values win on the same timestamp.
    Lets a run whose live API is blocked keep earlier data (e.g. Binance current month)."""
    stored = load_cache(v, sym)
    fresh, err = [], None
    try:
        fresh = venue_funding(v, sym, start, now)
    except Exception as e:
        err = e
    m = {t: r for t, r in stored}
    for t, r in fresh:
        m[t] = r
    if not m and err:
        raise err
    rows = sorted(m.items())
    save_cache(v, sym, rows, start)
    return rows, (str(err) if err else None)


def merge_with_previous(data, path, ma_window=30):
    """Keep previously published days that this run could not rebuild (a venue's source was blocked),
    so a partially blocked run never shortens the published series. Days rebuilt now win."""
    try:
        with open(path) as f:
            prev = json.load(f)
    except Exception:
        return data
    m = {t: v for t, v in prev.get("d1", [])}
    for t, v in data["d1"]:
        m[t] = v
    d1 = [[t, v] for t, v in sorted(m.items())]
    ma = [[d1[i][0], round(sum(x[1] for x in d1[i + 1 - ma_window:i + 1]) / ma_window, 3)]
          for i in range(ma_window - 1, len(d1))]
    out = dict(data)
    out["d1"], out["ma30"] = d1, ma
    return out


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
                    cache[key] = merged_events(v, p["symbol"], start, now)
                ev[v] = cache[key][0]
            notes = [f"{VENUE_NAME[v]}: {cache[(v, p['symbol'])][1]}" for v in (p["a"], p["b"]) if cache[(v, p["symbol"])][1]]
            for v in (p["a"], p["b"]):
                if not ev[v]:
                    raise ValueError(f"no funding rows for {VENUE_NAME[v]} {p['symbol']}")
            data = build_series(ev[p["a"]], ev[p["b"]], now,
                                start_stamped_a=p["a"] in START_STAMPED_VENUES,
                                start_stamped_b=p["b"] in START_STAMPED_VENUES)
            if not data["d1"]:
                raise ValueError("no complete days")
            data["pair"] = {"symbol": p["symbol"], "a": VENUE_NAME[p["a"]], "b": VENUE_NAME[p["b"]],
                            "definition": f"daily settled funding {VENUE_NAME[p['a']]} - {VENUE_NAME[p['b']]}, bp per Taipei day"}
            data = merge_with_previous(data, f"data/{name}.json")
            json.dump(data, open(f"data/{name}.json", "w"), separators=(",", ":"))
            last = datetime.fromtimestamp(data["d1"][-1][0], TPE).strftime("%Y-%m-%d")
            status[name] = {"ok": True, "last": last}
            if notes:
                status[name]["note"] = "; ".join(notes)[:300]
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
