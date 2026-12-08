// Indicators live in indicators.json. Each source has one fetch function returning {d1, h4?, marks?}
// with rows [unixSeconds, value]. Yahoo/FRED are fetched by the GitHub Action into data/*.json;
// Binance and alternative.me allow CORS, so the browser fetches them live.
const LWC = LightweightCharts;
const COLORS = ['#58a6ff', '#3fb950', '#f2cc60', '#f0883e', '#bc8cff', '#ff7b72', '#39c5cf', '#e3b341', '#a5d6ff', '#7ee787', '#ffa198', '#d2a8ff', '#56d4dd', '#ffab70', '#b1bac4'];
const RANGES = { '1Y': 1, '5Y': 5, '10Y': 10, 'All': null };
const FED_MARKS = 12; // most recent N target-rate changes marked on the Fed series
const OWN_PANE_PX = 120;
const FS_BE_DAYS = [3, 7, 14, 30];
const FS_CLIP_PCT = [1, 99];
const MIN_BAR_SPACING = 0; // px per bar; LWC default 0.5 (and even 0.001) stops zoom-out before the oldest bar (Fed 1954)
const BINANCE_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];

const state = { range: '5Y', interval: 'd1', data: {}, errors: {}, status: {},
  ratios: [],        // [{ a, b }] drawn as A/B in their own pane
  baseTime: null,    // rebase: unix seconds (UTC); null = default (% from leftmost visible bar)
  pickBase: false,   // "Pick on chart" armed
  fsClip: true,      // funding-spread pane: robust (1–99 pct) autoscale
  fsBE: false,       // funding-spread pane: break-even threshold lines
  fsBEDays: 7 };     // holding days for the break-even threshold
let chart, indicators;

// Remember range / interval / enabled indicators in this browser (localStorage; ignored if unavailable).
const PREFS_KEY = 'market-dashboard:prefs:v1';
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; }
}
function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      range: state.range, interval: state.interval,
      on: Object.fromEntries(indicators.map(i => [i.id, !!i.on])),
      ratios: state.ratios, baseTime: state.baseTime,
      fsClip: state.fsClip, fsBE: state.fsBE, fsBEDays: state.fsBEDays,
    }));
  } catch { /* private mode etc. */ }
}
function applyPrefs() {
  const p = loadPrefs();
  if (Object.hasOwn(RANGES, p.range)) state.range = p.range;
  if (p.interval === 'd1' || p.interval === 'h4') state.interval = p.interval;
  if (p.on && typeof p.on === 'object') for (const ind of indicators) if (ind.id in p.on) ind.on = !!p.on[ind.id];
  const ids = new Set(indicators.map(i => i.id));
  if (Array.isArray(p.ratios)) state.ratios = p.ratios.filter(r => r && ids.has(r.a) && ids.has(r.b) && r.a !== r.b);
  if (Number.isFinite(p.baseTime)) state.baseTime = p.baseTime;
  if (typeof p.fsClip === 'boolean') state.fsClip = p.fsClip;
  if (typeof p.fsBE === 'boolean') state.fsBE = p.fsBE;
  if (FS_BE_DAYS.includes(p.fsBEDays)) state.fsBEDays = p.fsBEDays;
}
const json = async (url) => {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${new URL(url, location.href).host}`);
  return r.json();
};

const BINANCE_FIRST_MS = Date.UTC(2017, 6, 1); // before Binance's first BTC/ETH bar (2017-08-17)
const BINANCE_CONCURRENCY = 6;
const STEP_MS = { '1d': 86400e3, '4h': 4 * 3600e3 };

// Binance returns at most 1000 bars per call. Pages are cut into fixed time windows (1000 bars each)
// so they can be requested in parallel instead of walking forward one page at a time.
async function binanceKlines(symbol, interval) {
  const step = 1000 * STEP_MS[interval];
  const starts = [];
  for (let t = BINANCE_FIRST_MS; t < Date.now(); t += step) starts.push(t);
  let lastErr;
  for (const host of BINANCE_HOSTS) {
    try {
      const pages = new Array(starts.length);
      let next = 0;
      const worker = async () => {
        while (next < starts.length) {
          const i = next++;
          pages[i] = await json(`${host}/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${starts[i]}&endTime=${starts[i] + step - 1}&limit=1000`);
        }
      };
      await Promise.all(Array.from({ length: BINANCE_CONCURRENCY }, worker));
      const rows = pages.flat().map(k => [k[0] / 1000, +k[4]]);
      if (!rows.length) throw new Error('empty klines');
      return rows;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

const FETCH = {
  yahoo: (ind) => json(`data/${ind.id}.json`),
  fspread: (ind) => json(`data/${ind.id}.json`),   // cross-venue funding spread, written by fetch_funding.py (Actions)
  fred: (ind) => json(`data/${ind.id}.json`),
  fng: async () => {
    const r = await json('https://api.alternative.me/fng/?limit=0&format=json');
    return { d1: r.data.map(x => [+x.timestamp, +x.value]).reverse() };
  },
  binance: async (ind) => {
    const backfill = ind.backfill ? json(`data/${ind.id}_backfill.json`).catch(() => ({ d1: [] })) : { d1: [] };
    // Daily only here: 4H (~20 pages) is loaded on demand when the 4H view is selected (ensureH4).
    const [bf, d1] = await Promise.all([backfill, binanceKlines(ind.symbol, '1d').catch(e => {
      if (!ind.backfill) throw e;
      ind.fallback = `Binance unreachable (${e.message}); showing Yahoo ${ind.backfill} daily`;
      return null;
    })]);
    if (d1 === null) return { d1: bf.d1, noH4: true };
    const first = d1.length ? d1[0][0] : Infinity;
    return { d1: [...bf.d1.filter(r => r[0] < first), ...d1] };
  },
};

// Rows for the current interval. Yahoo only keeps ~730 days of intraday bars, so in 4H view the 4H series
// starts in 2024. Prepend the daily bars before the first 4H bar, otherwise 5Y/10Y/All on 4H silently start
// in 2024 and the %-from-leftmost-visible-bar base differs from the 1D view.
function seriesRows(d) {
  if (state.interval !== 'h4' || !d.h4?.length) return d.d1;
  const first = d.h4[0][0];
  const older = (d.d1 || []).filter(r => r[0] < first);
  return older.length ? [...older, ...d.h4] : d.h4;
}

// Loads Binance 4H bars for one indicator once; failures are remembered so the UI can say "1D only".
function ensureH4(ind) {
  const d = state.data[ind.id];
  if (ind.source !== 'binance' || !d || d.h4 || d.noH4) return Promise.resolve();
  d.h4Job ||= binanceKlines(ind.symbol, '4h')
    .then(rows => { d.h4 = rows; })
    .catch(e => { d.noH4 = true; d.h4Error = String(e.message || e); })
    .finally(() => { d.h4Job = null; });
  return d.h4Job;
}

const ensureVisibleH4 = () => state.interval !== 'h4' ? Promise.resolve()
  : Promise.all(indicators.filter(i => i.on).map(ensureH4));

async function load(ind) {
  if (state.data[ind.id] || state.errors[ind.id]) return;
  try {
    const d = await FETCH[ind.source](ind);
    if (!d.d1?.length) throw new Error('no data');
    state.data[ind.id] = d;
  } catch (e) {
    const s = state.status[ind.id];
    state.errors[ind.id] = (s && !s.ok) ? s.error : String(e.message || e);
  }
}

const fmtDate = (t) => new Date(t * 1000).toISOString().slice(0, 10);
// Days since the last daily bar before we call it stale. Weekly FRED series and stocks (weekends/holidays) get more slack.
const STALE_DAYS = { binance: 2, fng: 2, yahoo: 4, fred: 5, usdbroad: 14, fspread: 3 };

const PCT_FORMAT = { type: 'custom', formatter: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`, minMove: 0.01 };
const BP_FORMAT = { type: 'custom', formatter: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} bp`, minMove: 0.1 };
const fundingOn = () => indicators.filter(i => i.on && i.scale === 'fspread' && state.data[i.id]);
const RATIO_COLORS = ['#ff9bce', '#ffa657', '#d2a8ff', '#7ee787', '#79c0ff', '#f2cc60'];
const ratioId = (r) => `ratio:${r.a}/${r.b}`;
function ratioColor(r) {
  const i = state.ratios.findIndex(x => x.a === r.a && x.b === r.b);
  return RATIO_COLORS[(i < 0 ? 0 : i) % RATIO_COLORS.length];
}
function ratioPrecision(rows) {
  const last = Math.abs(rows.at(-1)?.[1] ?? 1);
  return last >= 100 ? 2 : last >= 1 ? 3 : last >= 0.01 ? 5 : 8;
}
const fmtRatio = (v) => {
  const a = Math.abs(v);
  return a >= 100 ? v.toFixed(2) : a >= 1 ? v.toFixed(3) : a >= 0.01 ? v.toFixed(5) : v.toPrecision(4);
};
const rowValueAtOrBefore = (rows, t) => { const i = Calc.lastIndexAtOrBefore(rows, t); return i >= 0 ? rows[i][1] : undefined; };

// Ratios whose two indicators are loaded (a ratio can use indicators that are toggled off).
function activeRatios() {
  return state.ratios.filter(r => state.data[r.a] && state.data[r.b]);
}
async function ensureRatioData() {
  const ids = new Set(state.ratios.flatMap(r => [r.a, r.b]));
  const inds = indicators.filter(i => ids.has(i.id));
  await Promise.all(inds.map(load));
  if (state.interval === 'h4') await Promise.all(inds.map(ensureH4));
}

// ---- ratio + base-date toolbar ----
function drawTools() {
  const opts = indicators.filter(i => i.scale !== 'fspread').map(i => `<option value="${i.id}">${esc(i.name)}</option>`).join('');
  const a = document.getElementById('ratioA'), b = document.getElementById('ratioB');
  const prevA = a.value, prevB = b.value;
  a.innerHTML = opts; b.innerHTML = opts;
  a.value = indicators.some(i => i.id === prevA) ? prevA : (indicators.find(i => i.id === 'btc')?.id ?? indicators[0].id);
  b.value = indicators.some(i => i.id === prevB) ? prevB : (indicators.find(i => i.id === 'gold')?.id ?? indicators[1]?.id);
  const list = document.getElementById('ratioList');
  list.innerHTML = '';
  for (const r of state.ratios) {
    const a = indicators.find(i => i.id === r.a), b = indicators.find(i => i.id === r.b);
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.innerHTML = `<span class="dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${ratioColor(r)}"></span>${esc(a.name)}/${esc(b.name)}`;
    const x = document.createElement('button');
    x.textContent = '×'; x.title = 'Remove ratio';
    x.onclick = () => { state.ratios = state.ratios.filter(y => y !== r); savePrefs(); drawTools(); render(); };
    chip.appendChild(x);
    list.appendChild(chip);
  }
  const dateEl = document.getElementById('baseDate');
  dateEl.value = state.baseTime != null ? fmtDate(state.baseTime) : '';
  const pick = document.getElementById('basePick');
  pick.classList.toggle('armed', state.pickBase);
  pick.textContent = state.pickBase ? 'Click a point…' : 'Pick on chart';
  document.getElementById('baseReset').disabled = state.baseTime == null;
  document.getElementById('baseInfo').textContent = state.baseTime != null
    ? `all lines = % change from ${fmtDate(state.baseTime)} (UTC)` : 'default: % from leftmost visible bar';
  drawFsTools();
}

function setBaseTime(t) {
  state.baseTime = t; state.pickBase = false; savePrefs(); drawTools(); render();
}

function wireTools() {
  document.getElementById('ratioAdd').onclick = async () => {
    const a = document.getElementById('ratioA').value, b = document.getElementById('ratioB').value;
    if (!a || !b || a === b) return;
    if (state.ratios.some(r => r.a === a && r.b === b)) return;
    state.ratios.push({ a, b }); savePrefs();
    setLoading('Loading ratio data…');
    try { await ensureRatioData(); } finally { setLoading(null); }
    drawTools(); render();
  };
  document.getElementById('baseDate').onchange = (e) => {
    const v = e.target.value;
    if (!v) return setBaseTime(null);
    setBaseTime(Date.parse(v + 'T00:00:00Z') / 1000);
  };
  document.getElementById('basePick').onclick = () => { state.pickBase = !state.pickBase; drawTools(); };
  document.getElementById('baseReset').onclick = () => setBaseTime(null);
  // ---- funding-spread toolbar (visible only while a funding pair is on) ----
  document.getElementById('fsClip').onclick = () => { state.fsClip = !state.fsClip; savePrefs(); drawTools(); render(); };
  document.getElementById('fsBE').onclick = () => { state.fsBE = !state.fsBE; savePrefs(); drawTools(); render(); };
  document.getElementById('fsBEDays').onchange = (e) => {
    const v = Number(e.target.value);
    if (FS_BE_DAYS.includes(v)) { state.fsBEDays = v; state.fsBE = true; }
    savePrefs(); drawTools(); render();
  };
}

// Break-even lines for enabled funding pairs that have a measured round-trip cost (indicators.json "breakeven").
// level = sign * roundtrip_bp / holding days, where sign is the side of the chart that the carry earns on
// (e.g. WLFI is plotted as Hyperliquid − Binance but the carry is short Binance / long Hyperliquid → sign -1).
function fsBreakevenLevels() {
  return fundingOn().filter(i => i.breakeven && i.breakeven.roundtrip_bp > 0).map(i => ({
    ind: i,
    level: i.breakeven.sign * Calc.breakevenDailyBp(i.breakeven.roundtrip_bp, state.fsBEDays),
  }));
}

function drawFsTools() {
  const tool = document.getElementById('fsTool');
  const on = fundingOn().length > 0;
  tool.hidden = !on;
  document.getElementById('fsClip').classList.toggle('active', state.fsClip);
  document.getElementById('fsBE').classList.toggle('active', state.fsBE);
  document.getElementById('fsBEDays').value = String(state.fsBEDays);
  const lv = fsBreakevenLevels();
  document.getElementById('fsInfo').textContent = !on ? '' :
    (state.fsBE
      ? (lv.length ? 'break-even/day: ' + lv.map(x => `${x.ind.name} ${x.level >= 0 ? '+' : ''}${x.level.toFixed(2)} bp (${x.ind.breakeven.roundtrip_bp} bp round trip ÷ ${state.fsBEDays}d${x.ind.breakeven.note ? '; ' + x.ind.breakeven.note : ''})`).join(' · ')
                   : 'no measured round-trip cost for the enabled pairs')
      : '');
}

let fsPaneIndex = -1;

function render() {
  const keep = chart?.timeScale().getVisibleRange();
  if (chart) chart.remove();
  fsPaneIndex = -1;
  const el = document.getElementById('chart');
  const ratios = activeRatios();
  const own = indicators.filter(i => i.on && i.scale === 'own' && state.data[i.id]).length + ratios.length + (fundingOn().length ? 1.5 : 0);
  const mainPx = Math.max(innerWidth <= 600 ? 300 : 360, innerHeight - 170 - OWN_PANE_PX * Math.min(own, 2));
  el.style.height = `${mainPx + OWN_PANE_PX * own + 30}px`;
  chart = LWC.createChart(el, {
    autoSize: true,
    layout: { background: { color: '#0d1117' }, textColor: '#c9d1d9', panes: { separatorColor: '#30363d' } },
    grid: { vertLines: { color: '#161b22' }, horzLines: { color: '#161b22' } },
    rightPriceScale: { borderColor: '#30363d' },
    // minBarSpacing: LWC's default 0.5px/bar caps how far out you can zoom. The merged time scale holds
    // ~26k (1D) / ~30k (4H) points, so 0.5px stopped "All"/"10Y" at ~2019 and made 1D→4H jump to ~1 year.
    timeScale: { borderColor: '#30363d', timeVisible: state.interval === 'h4', minBarSpacing: MIN_BAR_SPACING },
    crosshair: { mode: LWC.CrosshairMode.Normal },
  });
  chart.panes()[0].setPreserveEmptyPane(true);
  const series = [];
  for (const ind of indicators) {
    const d = state.data[ind.id];
    if (!ind.on || !d || ind.scale === 'fspread') continue;   // funding spreads: own shared pane below
    const raw = seriesRows(d);
    const rebased = state.baseTime != null;
    const rows = rebased ? Calc.rebaseRows(raw, state.baseTime) : raw;
    const pane = ind.scale === 'pct' ? 0 : chart.panes().length;
    const s = chart.addSeries(LWC.LineSeries, {
      color: ind.color, lineWidth: 2, title: ind.name, priceLineVisible: false,
      priceFormat: rebased ? PCT_FORMAT : ind.scale === 'pct' ? undefined : { type: 'price', precision: 2, minMove: 0.01 },
    }, pane);
    // Rebased %-series already hold % values, so plot them on a normal scale (LWC's percentage mode would
    // rebase again to the leftmost visible bar).
    s.priceScale().applyOptions({ mode: ind.scale === 'pct' && !rebased ? LWC.PriceScaleMode.Percentage : LWC.PriceScaleMode.Normal });
    s.setData(rows.map(([time, value]) => ({ time, value })));
    if (d.marks) {
      const times = new Set(rows.map(r => r[0]));
      LWC.createSeriesMarkers(s, d.marks.slice(-FED_MARKS).filter(m => times.has(m[0])).map(([time, ch]) => ({
        time, position: ch > 0 ? 'aboveBar' : 'belowBar', shape: ch > 0 ? 'arrowUp' : 'arrowDown',
        color: ch > 0 ? '#f85149' : '#3fb950', text: `${ch > 0 ? '+' : ''}${Math.round(ch * 100)}bp`,
      })));
    }
    series.push([ind, s, raw]);
  }
  // Funding-spread group: all enabled pairs share ONE pane (bp per Taipei day). Each pair draws its daily
  // spread (thin) and its 30-day rolling mean (thick). Daily-only data, so it is the same in 1D and 4H view.
  const fs = fundingOn();
  if (fs.length) {
    const pane = chart.panes().length;
    fsPaneIndex = pane;
    let zeroDone = false;
    // Clip extremes: autoscale to the 1st–99th percentile of the visible values (all enabled pairs,
    // daily + 30d), keeping 0 and the break-even lines inside. Series data stay true values, so the
    // legend/crosshair still show the real bp; only spikes beyond the range leave the pane.
    const beLevels = state.fsBE ? fsBreakevenLevels() : [];
    const clipProvider = state.fsClip ? (original) => {
      const vis = chart.timeScale().getVisibleRange();
      const rowsList = fs.flatMap(i => [state.data[i.id].d1, state.data[i.id].ma30 || []]);
      const r = Calc.robustRange(rowsList, vis && typeof vis.from === 'number' ? vis : null,
        FS_CLIP_PCT[0], FS_CLIP_PCT[1], [0, ...beLevels.map(x => x.level)]);
      return r ? { priceRange: r } : original();
    } : undefined;
    let firstFs = null;
    for (const ind of fs) {
      const d = state.data[ind.id];
      const daily = chart.addSeries(LWC.LineSeries, {
        color: ind.color + '80', lineWidth: 1, priceLineVisible: false, lastValueVisible: false,
        priceFormat: BP_FORMAT,
        ...(clipProvider ? { autoscaleInfoProvider: clipProvider } : {}),
      }, pane);
      if (!firstFs) firstFs = daily;
      daily.setData(d.d1.map(([time, value]) => ({ time, value })));
      const ma = chart.addSeries(LWC.LineSeries, {
        color: ind.color, lineWidth: 2, title: `${ind.name} 30d`, priceLineVisible: false,
        priceFormat: BP_FORMAT,
        ...(clipProvider ? { autoscaleInfoProvider: clipProvider } : {}),
      }, pane);
      ma.setData((d.ma30 || []).map(([time, value]) => ({ time, value })));
      if (!zeroDone) {
        ma.createPriceLine?.({ price: 0, color: '#8b949e', lineWidth: 1, lineStyle: LWC.LineStyle.Dashed, axisLabelVisible: false });
        zeroDone = true;
      }
      series.push([{ ...ind, scale: 'fspread', part: 'daily' }, daily, d.d1]);
      series.push([{ ...ind, id: ind.id + ':ma30', name: `${ind.name} 30d avg`, scale: 'fspread', part: 'ma30' }, ma, d.ma30 || []]);
    }
    for (const x of beLevels) {
      firstFs?.createPriceLine?.({
        price: x.level, color: x.ind.color, lineWidth: 1, lineStyle: LWC.LineStyle.Dotted,
        // no axis label / title on the right edge: five break-even levels sit close together and their
        // labels overlapped. The values are listed in the legend ("BE 7d: …") and the toolbar instead.
        axisLabelVisible: false, title: '',
      });
    }
  }
  for (const r of ratios) {
    const a = indicators.find(i => i.id === r.a), b = indicators.find(i => i.id === r.b);
    const raw = Calc.ratioRows(seriesRows(state.data[a.id]), seriesRows(state.data[b.id]));
    if (!raw.length) continue;
    const rebased = state.baseTime != null;
    const rows = rebased ? Calc.rebaseRows(raw, state.baseTime) : raw;
    const color = ratioColor(r);
    const prec = ratioPrecision(raw);
    const rs = chart.addSeries(LWC.LineSeries, {
      color, lineWidth: 2, title: `${a.name}/${b.name}`, priceLineVisible: false,
      priceFormat: rebased ? PCT_FORMAT : { type: 'price', precision: prec, minMove: 10 ** -prec },
    }, chart.panes().length);
    rs.setData(rows.map(([time, value]) => ({ time, value })));
    series.push([{ id: ratioId(r), name: `${a.name}/${b.name}`, color, scale: 'ratio', ratio: r, rebased }, rs, raw]);
  }
  if (state.baseTime != null) {
    const anchor = series.find(([ind]) => ind.scale === 'pct')?.[1];  // 0% line on the main pane
    anchor?.createPriceLine?.({ price: 0, color: '#8b949e', lineWidth: 1, lineStyle: LWC.LineStyle.Dashed,
      axisLabelVisible: false, title: '' });
  }
  // main pane empty (only own-axis / funding-spread panes on): collapse it so those panes get the room
  const mainEmpty = series.length > 0 && !series.some(([ind, s]) => s.getPane?.().paneIndex?.() === 0);
  // the shared funding-spread pane gets 1.5x an own-axis pane: it carries several lines and a wide bp range
  const panes = chart.panes();
  const fundingPane = fsPaneIndex;
  panes.forEach((p, i) => p.setStretchFactor(i === 0 ? (mainEmpty ? 0 : mainPx) : (i === fundingPane ? OWN_PANE_PX * 1.5 : OWN_PANE_PX)));
  try {   // lightweight-charts throws "Value is null" when the chart has no data at all (every toggle off)
    if (state.intervalSwitched && keep) restoreVisibleRange(keep);
    else if (keep && !state.rangeChanged) chart.timeScale().setVisibleRange(keep);
    else applyRange();
  } catch (e) { /* nothing to show */ }
  state.rangeChanged = false;
  state.intervalSwitched = false;

  const legend = document.getElementById('legend');
  let lastCrosshair = null;
  const showLegend = (param) => {
    lastCrosshair = param?.time != null ? param : null;
    // TradingView-style compare legend: % change from the leftmost visible bar (same base as the % axis),
    // plus the raw value. Own-axis indicators show the raw value only.
    const range = chart.timeScale().getVisibleRange();
    const hoverT = typeof param?.time === 'number' ? param.time : null;
    const parts = series.map(([ind, s, raw]) => {
      const data = s.data();
      // Crosshair on a time where this series has no bar (weekend / closed session in 4H): use its last bar at or before it.
      // No crosshair: show the last bar inside the visible window (= where the right-edge axis label sits),
      // not bars past the right edge (4H crypto keeps printing after the last stock bar).
      const v = param?.seriesData?.get(s)?.value ?? (hoverT != null ? valueAtOrBefore(data, hoverT) : undefined)
        ?? (range ? valueAtOrBefore(data, range.to) : undefined) ?? data.at(-1)?.value;
      let txt = v == null ? '–' : fmtNum(v);
      if ((ind.scale === 'pct' || state.baseTime != null) && ind.scale !== 'fspread' && v != null && range) {  // funding spread stays in bp
        if (state.baseTime != null) {  // plotted values are already % from the chosen base date
          const rawV = hoverT != null ? rowValueAtOrBefore(raw, hoverT) : (range ? rowValueAtOrBefore(raw, range.to) : raw.at(-1)?.[1]);
          txt = `${v >= 0 ? '+' : ''}${v.toFixed(2)}%${rawV != null ? ` <span class="raw">${fmtNum(rawV)}</span>` : ''}`;
        } else {
          const base = valueAtOrAfter(data, range.from);
          if (base) {
            const pct = (v / base - 1) * 100;
            txt = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% <span class="raw">${fmtNum(v)}</span>`;
          }
        }
      } else if (ind.scale === 'ratio' && v != null) {
        txt = fmtRatio(v);
      } else if (ind.scale === 'fspread' && v != null) {
        txt = `${v >= 0 ? '+' : ''}${v.toFixed(2)} bp`;
      }
      return `<span style="color:${ind.color}">${esc(ind.name)}</span> ${txt}`;
    });
    const lastVisible = (data) => {
      if (!range) return data.at(-1)?.time;
      let lo = 0, hi = data.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (data[mid].time <= range.to) lo = mid + 1; else hi = mid; }
      return lo ? data[lo - 1].time : data[0]?.time;
    };
    const t = hoverT ?? Math.max(...series.map(([, s]) => lastVisible(s.data()) ?? -Infinity));
    const baseTxt = state.baseTime != null ? `<span class="when">base ${fmtDate(state.baseTime)}</span> ` : '';
    let beTxt = '';
    if (state.fsBE && fundingOn().length) {
      const lv = fsBreakevenLevels();
      if (lv.length) {
        beTxt = `<div class="be-legend"><span class="when">BE ${state.fsBEDays}d (dotted):</span> ` + lv.map(x =>
          `<span style="color:${x.ind.color}">${esc(x.ind.name)} ${x.level >= 0 ? '+' : ''}${x.level.toFixed(2)} bp</span>`).join(' &nbsp; ') + '</div>';
      }
    }
    legend.innerHTML = baseTxt + (Number.isFinite(t) ? `<span class="when">${fmtTime(t)}${hoverT == null ? ' (latest)' : ''}</span> ` : '') + parts.join(' &nbsp; ') + beTxt;
  };
  chart.subscribeCrosshairMove(showLegend);
  chart.subscribeClick((param) => {
    if (!state.pickBase || typeof param?.time !== 'number') return;
    setBaseTime(param.time);
  });
  chart.timeScale().subscribeVisibleTimeRangeChange(() => { showLegend(lastCrosshair); drawRangeButtons(); });
  showLegend();
}

const fmtNum = (v) => (+v).toLocaleString(undefined, { maximumFractionDigits: 2 });
const esc = (x) => String(x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtTime = (t) => {
  const iso = new Date(t * 1000).toISOString();
  return state.interval === 'h4' ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : iso.slice(0, 10);
};

function valueAtOrBefore(data, t) {
  let lo = 0, hi = data.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (data[mid].time <= t) lo = mid + 1; else hi = mid; }
  return lo ? data[lo - 1].value : undefined;
}

// First point with time >= from (the leftmost visible bar); if the window starts after the last bar, the last bar.
function valueAtOrAfter(data, from) {
  let lo = 0, hi = data.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (data[mid].time < from) lo = mid + 1; else hi = mid; }
  const p = data[lo] ?? data.at(-1);
  return p && p.value !== 0 ? p.value : null;
}

// Restore a time window after the chart was rebuilt with a different bar interval. setVisibleRange can be
// clamped by minBarSpacing; if the result does not match, fall back to logical indices of the same times.
function setLoading(text) {
  const el = document.getElementById('loading');
  el.hidden = !text;
  el.textContent = text || '';
}

function restoreVisibleRange(keep) {
  const ts = chart.timeScale();
  ts.setVisibleRange(keep);
  const got = ts.getVisibleRange();
  const tol = state.interval === 'h4' ? 4 * 3600 : 86400;
  if (got && Math.abs(got.from - keep.from) <= tol && Math.abs(got.to - keep.to) <= tol) return;
  const from = ts.timeToIndex?.(Math.round(keep.from), true);
  const to = ts.timeToIndex?.(Math.round(keep.to), true);
  if (from != null && to != null && to > from) ts.setVisibleLogicalRange({ from, to });
}

function applyRange() {
  const years = RANGES[state.range];
  if (!years) {  // All = logical indices 0..last. When the range changes a lot in one step (e.g. 5Y → All),
    // LWC can clamp the result short of index 0, so re-apply until the left edge reaches 0 (max 4 tries).
    const ts = chart.timeScale();
    const settle = (tries) => {
      if (state.range !== 'All') return;
      const lr = ts.getVisibleLogicalRange();
      if (lr && lr.from > 0 && tries < 4) {
        ts.setVisibleLogicalRange({ from: 0, to: lr.to });
        setTimeout(() => settle(tries + 1), 80);
      } else drawRangeButtons();
    };
    ts.fitContent();
    setTimeout(() => settle(0), 80);
    return;
  }
  const to = Date.now() / 1000;
  chart.timeScale().setVisibleRange({ from: to - years * 365.25 * 86400, to });
}

// Highlight the range button only while the visible window still matches it; after manual zoom/pan none is active.
function rangeMatchesVisible() {
  if (!chart) return state.range;
  const vr = chart.timeScale().getVisibleRange();
  if (!vr) return state.range;
  const day = 86400;
  const years = RANGES[state.range];
  if (!years) {  // All: leftmost visible bar is at (or before) the first bar of any visible series
    const first = Math.min(...indicators.filter(i => i.on && state.data[i.id]).map(i => {
      const d = state.data[i.id];
      const rows = seriesRows(d);
      return rows[0][0];
    }));
    const lr = chart.timeScale().getVisibleLogicalRange();
    return (lr && lr.from <= 0.5) || vr.from <= first + 7 * day ? 'All' : null;
  }
  const span = (vr.to - vr.from) / (365.25 * day);
  return Math.abs(span - years) <= 0.08 * years ? state.range : null;
}
function drawRangeButtons() {
  const shown = rangeMatchesVisible();
  buttons('ranges', Object.keys(RANGES).map(k => [k, k]), () => shown, (v) => {
    state.range = v; savePrefs(); applyRange(); drawRangeButtons();
  });
}

function buttons(id, options, current, onPick) {
  const box = document.getElementById(id);
  box.innerHTML = '';
  for (const [value, label] of options) {
    const b = document.createElement('button');
    b.textContent = label;
    b.className = value === current() ? 'active' : '';
    b.onclick = () => { onPick(value); buttons(id, options, current, onPick); };
    box.appendChild(b);
  }
}

function drawToggles() {
  const box = document.getElementById('toggles');
  box.innerHTML = '';
  const cats = [...new Set(indicators.map(i => i.category))];
  for (const cat of cats) {
    const g = document.createElement('div');
    g.className = 'cat';
    g.innerHTML = `<span>${cat}</span>`;
    for (const ind of indicators.filter(i => i.category === cat)) {
      const b = document.createElement('button');
      const err = state.errors[ind.id];
      const d = state.data[ind.id];
      const note = err ? 'unavailable' : ind.scale === 'fspread' ? 'bp/day' : (state.interval === 'h4' && d && !d.h4?.length && (ind.source !== 'binance' || d.noH4)) ? '1D only' : (ind.scale === 'own' ? 'own axis' : '');
      b.className = 'tog' + (ind.on ? ' active' : '') + (err ? ' bad' : '');
      b.title = err ? `Unavailable: ${err}` : `${ind.source}:${ind.symbol || ind.id}`;
      b.innerHTML = `<span class="dot" style="background:${ind.color}"></span>${ind.name}${note ? `<span class="note">${note}</span>` : ''}`;
      b.onclick = async () => {
        ind.on = !ind.on;
        if (ind.on) { b.textContent = ind.name + ' …'; await load(ind); await ensureVisibleH4(); }
        savePrefs();
        drawToggles(); render(); drawStatus();
      };
      g.appendChild(b);
    }
    box.appendChild(g);
  }
}

function drawStatus() {
  const s = state.status;
  const rows = indicators.map(ind => {
    const d = state.data[ind.id], err = state.errors[ind.id];
    const last = d ? fmtDate(d.d1.at(-1)[0]) : '';
    const first = d ? fmtDate(d.d1[0][0]) : '';
    const h4 = ind.source === 'fspread' ? 'daily only' : d?.h4?.length ? `${fmtDate(d.h4[0][0])} → ${fmtDate(d.h4.at(-1)[0])}` : (d ? 'no' : '');
    const where = ['binance', 'fng'].includes(ind.source) ? 'live (browser)' : 'Actions → data/';
    let st = err ? `<span class="bad">unavailable: ${esc(err)}</span>` : ind.fallback ? `<span class="bad">${esc(ind.fallback)}</span>` : d ? 'ok' : 'not loaded (toggle on to fetch)';
    if (d?.h4Error) st += ` <span class="bad">4H: ${esc(d.h4Error)}</span>`;
    const age = d ? (Date.now() / 1000 - d.d1.at(-1)[0]) / 86400 : null;
    const limit = STALE_DAYS[ind.id] ?? STALE_DAYS[ind.source] ?? 4;
    const ageTxt = age == null ? '' : `<span class="${age > limit ? 'bad' : ''}">${age.toFixed(1)}d${age > limit ? ' stale' : ''}</span>`;
    return `<tr><td>${esc(ind.name)}</td><td>${esc(ind.source)} ${esc(ind.symbol)}</td><td>${where}</td><td>${first} → ${last}</td><td>${ageTxt}</td><td>4H: ${h4}</td><td>${st}</td></tr>`;
  }).join('');
  const fetched = s._fetched_at ? Date.parse(s._fetched_at.replace('Z', ':00Z')) : NaN;
  const fetchedAge = Number.isFinite(fetched) ? (Date.now() - fetched) / 3600e3 : null;
  const fetchedTxt = fetchedAge == null ? '' : ` <span class="${fetchedAge > 12 ? 'bad' : ''}">(${fetchedAge.toFixed(1)}h ago${fetchedAge > 12 ? ', scheduled every 4h' : ''})</span>`;
  document.getElementById('statusBody').innerHTML =
    `Actions data fetched ${s._fetched_at || '?'} UTC${fetchedTxt} · FRED via ${s._fred_mode || '?'}<table><tr><th>Indicator</th><th>Source</th><th>Fetched by</th><th>Daily</th><th>Last bar age</th><th>4H</th><th>Status</th></tr>${rows}</table>`;
}

(async function main() {
  [indicators, state.status] = await Promise.all([json('indicators.json'), json('data/status.json').catch(() => ({}))]);
  indicators.forEach((ind, i) => { ind.color ||= COLORS[i % COLORS.length]; });
  applyPrefs();
  drawRangeButtons();
  buttons('intervals', [['d1', '1D'], ['h4', '4H']], () => state.interval, async (v) => {
    if (v === state.interval) return;
    state.interval = v; savePrefs();
    const needsLoad = v === 'h4' && indicators.some(i => i.on && i.source === 'binance' && state.data[i.id] && !state.data[i.id].h4 && !state.data[i.id].noH4);
    if (needsLoad) setLoading('Loading 4H data…');
    try { await ensureVisibleH4(); await ensureRatioData(); } finally { setLoading(null); }
    state.intervalSwitched = true;
    drawToggles(); render(); drawStatus();
  });
  drawToggles();
  wireTools(); drawTools();
  await Promise.all(indicators.filter(i => i.on).map(load));
  await ensureVisibleH4();
  await ensureRatioData();
  drawToggles(); drawTools(); state.rangeChanged = true; render(); drawStatus();
})();
