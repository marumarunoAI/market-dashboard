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

  const api = { lastIndexAtOrBefore, ratioRows, baseInfo, rebaseRows };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Calc = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
