// Pure calculations shared by app.js (browser) and offline tests (node). No DOM access.
(function (root) {
  // Index of the last row with time <= t, or -1.
  function lastIndexAtOrBefore(rows, t) {
    let lo = 0, hi = rows.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid][0] <= t) lo = mid + 1; else hi = mid; }
    return lo - 1;
  }

  // A/B on the union of both time axes. At each time use each series' last value at or before it
  // (carry forward), so e.g. BTC (trades on weekends) over Gold (weekdays) is defined every day.
  // Points before both series have started, or where B is 0, are skipped.
  function ratioRows(a, b) {
    const times = [...new Set([...a.map(r => r[0]), ...b.map(r => r[0])])].sort((x, y) => x - y);
    const out = [];
    let ia = 0, ib = 0;
    for (const t of times) {
      while (ia < a.length && a[ia][0] <= t) ia++;
      while (ib < b.length && b[ib][0] <= t) ib++;
      if (ia === 0 || ib === 0) continue;
      const bv = b[ib - 1][1];
      if (!bv) continue;
      out.push([t, a[ia - 1][1] / bv]);
    }
    return out;
  }

  // Base value for a rebase date: last row at or before baseTime. If the series starts after the base
  // date, use its first row (and report that via baseInfo). Returns null for an empty series.
  function baseInfo(rows, baseTime) {
    if (!rows.length) return null;
    const i = lastIndexAtOrBefore(rows, baseTime);
    if (i < 0) return { time: rows[0][0], value: rows[0][1], afterBase: true };
    return { time: rows[i][0], value: rows[i][1], afterBase: false };
  }

  // % change from the base value: (v / base - 1) * 100.
  function rebaseRows(rows, baseTime) {
    const b = baseInfo(rows, baseTime);
    if (!b || !b.value) return [];
    return rows.map(([t, v]) => [t, (v / b.value - 1) * 100]);
  }

  // Linear-interpolated percentile (p in 0..100) of a list of finite numbers. null if empty.
  function percentile(values, p) {
    const v = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!v.length) return null;
    const pos = (Math.min(Math.max(p, 0), 100) / 100) * (v.length - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return v[lo] + (v[hi] - v[lo]) * (pos - lo);
  }

  // Robust y-range for the funding-spread pane: [loPct, hiPct] percentiles of the values inside the
  // visible window (visible = [[from, to], ...] unix sec), widened to include the given horizontal
  // levels (0, break-even lines) and padded by padFrac of the span. Returns null if no data.
  function robustRange(rowsList, visible, loPct = 1, hiPct = 99, include = [], padFrac = 0.08) {
    const vals = [];
    for (const rows of rowsList) {
      for (const [t, v] of rows) {
        if (visible && (t < visible.from || t > visible.to)) continue;
        if (Number.isFinite(v)) vals.push(v);
      }
    }
    if (!vals.length) return null;
    let lo = percentile(vals, loPct), hi = percentile(vals, hiPct);
    for (const x of include) if (Number.isFinite(x)) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
    const span = hi - lo || Math.max(Math.abs(hi), 1);
    return { minValue: lo - span * padFrac, maxValue: hi + span * padFrac };
  }

  // Break-even daily funding spread: round-trip cost (bp) spread over `days` holding days.
  function breakevenDailyBp(roundtripBp, days) {
    return days > 0 ? roundtripBp / days : null;
  }

  const api = { lastIndexAtOrBefore, ratioRows, baseInfo, rebaseRows, percentile, robustRange, breakevenDailyBp };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Calc = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
