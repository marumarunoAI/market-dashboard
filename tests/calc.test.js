const test = require('node:test');
const assert = require('node:assert/strict');
const { ratioRows, rebaseRows, baseInfo, lastIndexAtOrBefore } = require('../calc.js');

const D = 86400;
const t0 = Date.UTC(2026, 0, 1) / 1000;

test('ratio: same timestamps', () => {
  const a = [[t0, 10], [t0 + D, 20]];
  const b = [[t0, 2], [t0 + D, 5]];
  assert.deepEqual(ratioRows(a, b), [[t0, 5], [t0 + D, 4]]);
});

test('ratio: carries the other series forward across gaps (weekend gold)', () => {
  // A trades every day, B only on day 0 and day 3
  const a = [[t0, 100], [t0 + D, 110], [t0 + 2 * D, 120], [t0 + 3 * D, 130]];
  const b = [[t0, 10], [t0 + 3 * D, 20]];
  assert.deepEqual(ratioRows(a, b), [[t0, 10], [t0 + D, 11], [t0 + 2 * D, 12], [t0 + 3 * D, 6.5]]);
});

test('ratio: skips times before both series have data, and B = 0', () => {
  const a = [[t0, 5], [t0 + D, 6], [t0 + 2 * D, 7]];
  const b = [[t0 + D, 0], [t0 + 2 * D, 2]];
  assert.deepEqual(ratioRows(a, b), [[t0 + 2 * D, 3.5]]);
});

test('ratio: 4H timestamps inside a day', () => {
  const H4 = 4 * 3600;
  const a = [[t0, 1], [t0 + H4, 2], [t0 + 2 * H4, 3]];
  const b = [[t0 + H4, 4]];
  assert.deepEqual(ratioRows(a, b), [[t0 + H4, 0.5], [t0 + 2 * H4, 0.75]]);
});

test('rebase: 0% at the base bar, % change after and before', () => {
  const rows = [[t0, 100], [t0 + D, 110], [t0 + 2 * D, 90]];
  const r = rebaseRows(rows, t0 + D);
  assert.equal(r[1][1], 0);
  assert.ok(Math.abs(r[0][1] - (100 / 110 - 1) * 100) < 1e-12);
  assert.ok(Math.abs(r[2][1] - (90 / 110 - 1) * 100) < 1e-12);
});

test('rebase: base date between bars uses the last bar at or before it', () => {
  const rows = [[t0, 50], [t0 + 3 * D, 75]];
  const b = baseInfo(rows, t0 + D);
  assert.deepEqual(b, { time: t0, value: 50, afterBase: false });
  assert.equal(rebaseRows(rows, t0 + D)[1][1], 50);
});

test('rebase: series starting after the base date uses its first bar', () => {
  const rows = [[t0 + 5 * D, 10], [t0 + 6 * D, 12]];
  assert.deepEqual(baseInfo(rows, t0), { time: t0 + 5 * D, value: 10, afterBase: true });
  const rr = rebaseRows(rows, t0).map(r => r[1]);
  assert.equal(rr[0], 0);
  assert.ok(Math.abs(rr[1] - 20) < 1e-9);
});

test('rebase: empty series', () => {
  assert.equal(baseInfo([], t0), null);
  assert.deepEqual(rebaseRows([], t0), []);
});

test('lastIndexAtOrBefore', () => {
  const rows = [[1, 0], [5, 0], [9, 0]];
  assert.equal(lastIndexAtOrBefore(rows, 0), -1);
  assert.equal(lastIndexAtOrBefore(rows, 5), 1);
  assert.equal(lastIndexAtOrBefore(rows, 100), 2);
});
