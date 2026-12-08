# market-dashboard

Market comparison dashboard: overlay stocks, gold, crypto and macro indicators on one chart.
Static site on GitHub Pages, charts by [lightweight-charts](https://github.com/tradingview/lightweight-charts) 5.3.0 (pinned, unpkg).

**Live:** https://marumarunoai.github.io/market-dashboard/

## How it works

- `indicators.json` is the one indicator list. Each entry: `id, name, source, symbol, category, scale` (`pct` = shared % axis rebased to the leftmost visible bar; `own` = its own pane and price axis), optional `on` (shown by default), `backfill` (Yahoo symbol used before a live source's history starts), `marks` (FRED series whose changes are marked, used for Fed hikes/cuts).
- Server-side sources (Yahoo, FRED) have no browser CORS, so `fetch.py` runs in `.github/workflows/fetch.yml` every 4h and commits `data/<id>.json` plus `data/status.json`. A failed fetch keeps the previous file and records the error, which the UI shows.
- Browser-direct sources (CORS `*`): Binance klines via `data-api.binance.vision` (falls back to `api.binance.com`), alternative.me Fear & Greed.
- Adding an indicator from an existing source = one line in `indicators.json`. A new source = one function in `FETCH` (app.js) or `FETCHERS` (fetch.py).

## Data sources (tested 2026-11-24)

| Source | Works | History | 4H | Browser CORS |
|---|---|---|---|---|
| Yahoo v8 chart (query1/query2) | yes | daily from listing (^GSPC 1970, NVDA 1999, GC=F 2000, ^VIX 1990, DX-Y.NYB 1971) via `period1=0` (`range=max` returns monthly bars) | 60m bars ~730 days, bucketed to 4H | no |
| Stooq CSV | no: TLS connection refused from the build box | – | – | – |
| Binance api.binance.com | HTTP 451 (geo-blocked from US-hosted machines) | – | – | – |
| Binance data-api.binance.vision | yes | BTC/ETH from 2017-08-17, PAXG from 2020-08-28 | yes, native 4h | yes |
| CoinGecko public | 365 days only (full history is paid) | – | – | yes |
| alternative.me F&G (`limit=0`) | yes | 2018-02-01 | no (daily) | yes |
| FRED `fredgraph.csv` (keyless) | yes for all tested series; `DTWEXBGSUSD` and `WILL5000IND` 404 (use `DTWEXBGS`) | full | no | no |

BTC/ETH daily before Binance's first bar come from Yahoo `BTC-USD` (2014-09) / `ETH-USD`.
FRED uses the API when the `FRED_API_KEY` secret exists, otherwise keyless `fredgraph.csv`.

Gold is COMEX front-month futures (GC=F); PAXG is the live 4H alternative.

## Browser behaviour (2026-12-08)
- **Legend (TradingView-style):** shows the crosshair date/time (UTC) and, for %-axis indicators, the % change from the leftmost visible bar (same base as the % axis) plus the raw value. If a series has no bar at the crosshair time (weekend / closed session in 4H), its last earlier bar is shown instead of jumping to the latest value.
- **Faster first load:** Binance pages (1000 bars each) are requested in parallel in fixed time windows, and Binance 4H (~20 pages) is only loaded when the 4H view is selected. Before: ~25 sequential Binance requests on load.
- **Saved view:** range, interval and enabled indicators are remembered in the browser (localStorage `market-dashboard:prefs:v1`).
- **Data status:** new "Last bar age" column flags stale series, and the Actions fetch time shows how many hours ago it ran (red if > 12h; GitHub's 4h schedule often runs late).
- `fetch.py` tries `query1.finance.yahoo.com` if `query2` fails. Offline tests: `python3 -m pytest -q tests`.

## Browser behaviour (round 2, 2026-12-08)
- **1D ↔ 4H keeps the visible window:** lightweight-charts' default `timeScale.minBarSpacing` (0.5 px/bar) capped zoom-out, because the merged time scale has ~26k (1D) / ~30–43k (4H) points. Switching 1D→4H on 5Y jumped to ~1 year, and 10Y/All stopped around 2019. `minBarSpacing: 0` plus, on interval switch, a logical-index fallback that restores the same time window. "All" is applied as logical 0…last and re-applied until the left edge reaches the oldest bar (1954-07-01), on 1D and 4H and at 1400/800/420 px widths.
- **Range buttons reflect the chart:** a preset (1Y/5Y/10Y/All) is highlighted only while the visible window still matches it; after manual zoom/pan no preset is highlighted.
- **Loading hint:** switching to 4H shows "Loading 4H data…" while Binance 4H history is downloaded (first time only).
- **4H legend = right-edge axis label:** with no crosshair, the legend uses each series' last bar inside the visible window instead of bars past the right edge (4H crypto keeps printing after the last stock bar).

## Scheduled fetch (round 2, 2026-12-08)
GitHub scheduled runs were delayed 1–5h even when regular (2026-11-24 → 12-01, ~every 4h), and since 2026-12-02 many were dropped (gaps of 8–28h). Without new secrets, `fetch.yml` now has 3 schedule slots per 4h window (`:17`, `:37`, `:53`, staggered hours). A guard skips a *scheduled* run when `data/` was committed less than 3h ago, so extra slots do not add commits. Push / manual (`workflow_dispatch`) runs always fetch.

Suggestion only (needs a decision, not implemented): an external scheduler (e.g. cron-job.org, or a machine you control) calling `workflow_dispatch` through the GitHub API on time. It needs a fine-grained token with Actions write on this repo, stored at the external service, not in the repo.

## Macro indicators (round 3, 2026-12-08)
- DXY (`DX-Y.NYB`, Yahoo), VIX (`^VIX`, Yahoo) and ETH (Binance `ETHUSDT`, Yahoo `ETH-USD` backfill) already had toggles since v1.
- **New: US10Y** = Yahoo `^TNX` (CBOE 10-year Treasury yield index). Unlike FRED `DGS10` (daily only, usually 1–2 business days behind), Yahoo has intraday bars, so US10Y also has a 4H series. The two track each other closely (last 500 common days: mean abs. diff ≈ 0.008 pp). The FRED series stays as "US10Y (FRED)".
- **4H view keeps long history:** Yahoo only serves ~730 days of 60m bars, so 4H series for stocks, gold, DXY, US10Y and VIX start in 2024. In 4H view the daily bars before the first 4H bar are now prepended, so 5Y/10Y/All on 4H reach as far back as on 1D and the %-from-leftmost-visible-bar base matches.

## Round 4 (2026-12-08)
- **Ratio lines:** the "Ratio" toolbar picks any two indicators and draws A/B in its own pane (e.g. BTC/Gold, NVDA/S&P 500, ETH/BTC). Works on 1D and 4H. A ratio can use indicators that are toggled off (their data is loaded on demand). At each time the ratio uses each series' last value at or before it, so BTC (trades weekends) over Gold (weekdays) is defined every day. Several ratios can be shown at once; each has a chip with × to remove it. Saved in localStorage `market-dashboard:prefs:v1` (`ratios`).
- **Rebase to a chosen date:** enter a date (UTC) or press "Pick on chart" and click a point. All lines (main %-axis lines, own-axis indicators and ratios) are redrawn as % change from that date, with a dashed 0% line on the main pane; the legend starts with `base YYYY-MM-DD`. If a series starts after the base date, its first bar is used. "Reset" returns to the default (% from the leftmost visible bar). Saved (`baseTime`).
- **Mobile (≤ 600px):** indicator toggles are one horizontally scrollable row, and the legend moves into normal flow above the chart, so they never overlap. Touch: one-finger drag pans, pinch zooms (lightweight-charts defaults).
- Offline tests for ratio and rebase: `node --test tests/calc.test.js` (pure functions in `calc.js`).

## Funding spread (2026-12-08)
- **New toggle group "Funding spread"**: one toggle per venue pair — 1000PEPE (Lighter − Binance), WLFI (Hyperliquid − Binance), SOXL (Lighter − Aster), ASTER (Aster − Bybit), LIT (Aster − Bybit). Pairs come from the carry research (rounds 4–5).
- **Definition:** for each Taipei day (UTC+8), sum of settled funding on venue A minus venue B, in bp. A settlement stamped exactly at a Taipei midnight belongs to the day that just ended. Only complete Taipei days are written. Positive = A paid more than B (a short-A / long-B carry earns it).
- **Chart:** all enabled pairs share one pane in bp. Each pair draws its daily spread (thin, translucent) and its 30-day rolling mean (thick). Daily only, so it looks the same in 1D and 4H view. Funding spreads are left out of the Ratio selectors and are not rebased by "Base date" (they stay in bp).
- **Data:** `fetch_funding.py` (public funding-rate APIs of Lighter, Binance, Aster, Hyperliquid, Bybit; no keys) writes `data/fspread_<id>.json` = `{"d1": [[unix_sec at 00:00 Taipei, daily_bp]], "ma30": [...], "pair": {...}}` and merges `fspread_*` entries into `data/status.json`. It runs in the existing "fetch data" workflow after `fetch.py` (`continue-on-error`, so a funding-API outage cannot block the other data). A failed pair keeps its previous file.
- **Blocked APIs on GitHub-hosted runners** (seen in run of 318e090: Binance `fapi` HTTP 451, Bybit `api.bybit.com` HTTP 403):
  - Binance: tries `fapi.binance.com`, then `www.binance.com`, then the public archive `data.binance.vision` (monthly `fundingRate` zips; only finished months are published).
  - Bybit: tries `api.bybit.com`, then `api.bytick.com`, then `api.bybit.nl`.
  - Every venue/symbol's settled events are stored in `data/funding_events/{venue}_{symbol}.json` (committed by the workflow with the other data) and merged with fresh fetches, so a blocked run keeps earlier settlements (e.g. Binance's current month).
  - If one venue's data still stops early, those Taipei days are not written as if that venue paid 0; previously published days are kept (`merge_with_previous`), so the series never gets shorter. `data/status.json` `fspread_*` gets a `note` when a venue's live API failed.
- **Chart layout:** if only funding-spread (or own-axis) panes are on, the empty main % pane collapses; the funding pane is 1.5x an own-axis pane. Turning every toggle off no longer raises a "Value is null" console error.
- Offline tests: `python3 -m unittest discover -s tests` (Taipei-day bucketing, incomplete day excluded, hourly sum, missing-tail handling, merge with previous file, indicators.json ↔ PAIRS).

## Funding spread: clip extremes + break-even lines (2026-12-08)
- **Clip extremes** (toolbar "Funding spread", default ON): the shared funding-spread pane autoscales to the **1st–99th percentile** of the values inside the visible time window (all enabled pairs, daily + 30d avg), always keeping 0 and any break-even lines inside, plus 8% padding. Without it, a few SOXL L−A spikes (±190–284 bp) stretched the 5Y axis to about ±350 bp and flattened every line near zero. Series data are not changed, so the legend/crosshair still show the true bp of a clipped spike (checked: SOXL 2026-07-05 shows +283.51 bp). Turn it off to get the full min–max scale. Logic: `Calc.robustRange` / `Calc.percentile` in `calc.js`.
- **Break-even** (default OFF) + **hold N days** (3/7/14/30, default 7): draws a dotted horizontal line per enabled pair at `sign × round-trip cost ÷ N` = the average daily funding spread needed to recover one round trip (open + close, both legs) in N days.
  - Source: round 6 slippage scan, `/workspace/arb-diagnosis/carry/execution/breakeven.csv` (in the arb-diagnosis workspace), taker, **$1K per leg**: 1000PEPE round trip **16.09 bp** (fees 10 bp + measured order-book slippage), WLFI **40.63 bp** (fees 19 bp + slippage; Binance WLFI spread ≈ 14 bp).
  - 7-day levels: 1000PEPE **+2.30 bp/day**, WLFI **−5.80 bp/day**. The sign is the side of the chart where that carry earns: 1000PEPE is plotted Lighter − Binance and the carry is short Lighter / long Binance (positive side); WLFI is plotted Hyperliquid − Binance but the carry is short Binance / long Hyperliquid (negative side).
  - Only 1000PEPE and WLFI have measured costs, so only they get lines (fields `breakeven` in `indicators.json`); SOXL, ASTER and LIT draw none.
  - Assumptions: slippage from 8 public order-book snapshots (Taipei 06:54–07:05, median), taker fees from `cost_config.json`, no transfer/withdrawal costs, no basis PnL, cost spread evenly over N days. Larger legs cost more (1000PEPE $10K 23.6 bp, WLFI $10K 61.0 bp).
- Settings (clip, break-even, N) are remembered in this browser (localStorage) with the other preferences.

## Funding spread break-even: SOXL / ASTER / LIT added (2026-12-08)
- **Method:** same as the round 6 `slippage_scan.py` (public order books, read-only, taker): entry = walk the short leg's bids + long leg's asks vs each mid, exit = opposite sides, round trip = entry + exit + taker fees on all 4 fills. 8 snapshots, Taipei **2026-12-08 09:02–09:12**, median. Script: `carry/execution/slippage_extra/scan_extra.py`, break-even: `breakeven_extra.py` (in the arb-diagnosis workspace).
- **Bybit:** the official public host `api.bybit.com` answered 200 from the box, so ASTER and LIT have Bybit books (no alternate host used).
- **SOXL caveat:** all samples were taken while the **US cash equity market was closed** (Tue 09:0x Taipei = Mon 20:0x New York). Lighter/Aster stock-perp books can be thinner or wider off-hours, so the SOXL cost may not represent US trading hours.

| pair (carry direction) | round trip $1K/leg | round trip $10K/leg | 7-day break-even, $1K (bp/day) | fees in round trip |
|---|---|---|---|---|
| 1000PEPE (short Lighter / long Binance) | 16.09 bp | 23.63 bp | +2.30 | 10 bp |
| WLFI (short Binance / long Hyperliquid) | 40.63 bp | 60.97 bp | −5.80 | 19 bp |
| SOXL (short Lighter / long Aster), US closed | 18.56 bp | 20.95 bp | +2.65 | 5 bp |
| ASTER (short Aster / long Bybit) | 26.10 bp | 54.00 bp | +3.73 | 16 bp |
| LIT (short Aster / long Bybit) | 30.23 bp | 58.97 bp | +4.32 | 16 bp |

- Fees: Lighter 0, Aster 2.5, Binance 5, Bybit 5.5 bp taker per fill (`cost_config.json`).
- Dashboard lines use the **$1K/leg** cost. The dotted lines have no right-axis label (five labels overlapped); their values are listed in the legend line "BE Nd (dotted)" and in the toolbar. Sign = side of the chart where the carry earns: SOXL L−A, ASTER A−Y and LIT A−Y are all short first / long second → positive.
- Holding days needed at recent funding (30d / 90d avg): SOXL 3.1 / 4.6, ASTER 2.6 / 5.4, LIT 8.9 / 8.5 ($1K per leg).
