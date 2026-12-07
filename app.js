// Indicators live in indicators.json. Each source has one fetch function returning {d1, h4?, marks?}
// with rows [unixSeconds, value]. Yahoo/FRED are fetched by the GitHub Action into data/*.json;
// Binance and alternative.me allow CORS, so the browser fetches them live.
const LWC = LightweightCharts;
const COLORS = ['#58a6ff', '#3fb950', '#f2cc60', '#f0883e', '#bc8cff', '#ff7b72', '#39c5cf', '#e3b341', '#a5d6ff', '#7ee787', '#ffa198', '#d2a8ff', '#56d4dd', '#ffab70', '#b1bac4'];
const RANGES = { '1Y': 1, '5Y': 5, '10Y': 10, 'All': null };
const FED_MARKS = 12; // most recent N target-rate changes marked on the Fed series
const OWN_PANE_PX = 120;
const MIN_BAR_SPACING = 0; // px per bar; LWC default 0.5 (and even 0.001) stops zoom-out before the oldest bar (Fed 1954)
const BINANCE_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];

const state = { range: '5Y', interval: 'd1', data: {}, errors: {}, status: {} };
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
    }));
  } catch { /* private mode etc. */ }
}
function applyPrefs() {
  const p = loadPrefs();
  if (Object.hasOwn(RANGES, p.range)) state.range = p.range;
  if (p.interval === 'd1' || p.interval === 'h4') state.interval = p.interval;
  if (p.on && typeof p.on === 'object') for (const ind of indicators) if (ind.id in p.on) ind.on = !!p.on[ind.id];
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
const STALE_DAYS = { binance: 2, fng: 2, yahoo: 4, fred: 5, usdbroad: 14 };

function render() {
  const keep = chart?.timeScale().getVisibleRange();
  if (chart) chart.remove();
  const el = document.getElementById('chart');
  const own = indicators.filter(i => i.on && i.scale === 'own' && state.data[i.id]).length;
  const mainPx = Math.max(360, innerHeight - 170 - OWN_PANE_PX * Math.min(own, 2));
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
    if (!ind.on || !d) continue;
    const rows = seriesRows(d);
    const pane = ind.scale === 'pct' ? 0 : chart.panes().length;
    const s = chart.addSeries(LWC.LineSeries, {
      color: ind.color, lineWidth: 2, title: ind.name, priceLineVisible: false,
      priceFormat: ind.scale === 'pct' ? undefined : { type: 'price', precision: 2, minMove: 0.01 },
    }, pane);
    s.priceScale().applyOptions({ mode: ind.scale === 'pct' ? LWC.PriceScaleMode.Percentage : LWC.PriceScaleMode.Normal });
    s.setData(rows.map(([time, value]) => ({ time, value })));
    if (d.marks) {
      const times = new Set(rows.map(r => r[0]));
      LWC.createSeriesMarkers(s, d.marks.slice(-FED_MARKS).filter(m => times.has(m[0])).map(([time, ch]) => ({
        time, position: ch > 0 ? 'aboveBar' : 'belowBar', shape: ch > 0 ? 'arrowUp' : 'arrowDown',
        color: ch > 0 ? '#f85149' : '#3fb950', text: `${ch > 0 ? '+' : ''}${Math.round(ch * 100)}bp`,
      })));
    }
    series.push([ind, s]);
  }
  chart.panes().forEach((p, i) => p.setStretchFactor(i ? OWN_PANE_PX : mainPx));
  if (state.intervalSwitched && keep) restoreVisibleRange(keep);
  else if (keep && !state.rangeChanged) chart.timeScale().setVisibleRange(keep);
  else applyRange();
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
    const parts = series.map(([ind, s]) => {
      const data = s.data();
      // Crosshair on a time where this series has no bar (weekend / closed session in 4H): use its last bar at or before it.
      // No crosshair: show the last bar inside the visible window (= where the right-edge axis label sits),
      // not bars past the right edge (4H crypto keeps printing after the last stock bar).
      const v = param?.seriesData?.get(s)?.value ?? (hoverT != null ? valueAtOrBefore(data, hoverT) : undefined)
        ?? (range ? valueAtOrBefore(data, range.to) : undefined) ?? data.at(-1)?.value;
      let txt = v == null ? '–' : fmtNum(v);
      if (ind.scale === 'pct' && v != null && range) {
        const base = valueAtOrAfter(data, range.from);
        if (base) {
          const pct = (v / base - 1) * 100;
          txt = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% <span class="raw">${fmtNum(v)}</span>`;
        }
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
    legend.innerHTML = (Number.isFinite(t) ? `<span class="when">${fmtTime(t)}${hoverT == null ? ' (latest)' : ''}</span> ` : '') + parts.join(' &nbsp; ');
  };
  chart.subscribeCrosshairMove(showLegend);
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
      const note = err ? 'unavailable' : (state.interval === 'h4' && d && !d.h4?.length && (ind.source !== 'binance' || d.noH4)) ? '1D only' : (ind.scale === 'own' ? 'own axis' : '');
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
    const h4 = d?.h4?.length ? `${fmtDate(d.h4[0][0])} → ${fmtDate(d.h4.at(-1)[0])}` : (d ? 'no' : '');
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
    try { await ensureVisibleH4(); } finally { setLoading(null); }
    state.intervalSwitched = true;
    drawToggles(); render(); drawStatus();
  });
  drawToggles();
  await Promise.all(indicators.filter(i => i.on).map(load));
  await ensureVisibleH4();
  drawToggles(); state.rangeChanged = true; render(); drawStatus();
})();
