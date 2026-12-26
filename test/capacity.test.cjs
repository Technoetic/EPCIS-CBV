'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULTS, estimateCapacity } = require('../lib/capacity.cjs');
const { formatCapacity, run } = require('../scripts/epcis.cjs');

// The command inside this process: starting node takes seconds on a busy machine.
function cli(...args) {
  const { log, error } = console;
  const before = process.exitCode;
  const out = { status: 0, stdout: '', stderr: '' };
  process.exitCode = 0;
  console.log = (s) => { out.stdout += `${s}\n`; };
  console.error = (s) => { out.stderr += `${s}\n`; };
  try {
    run(args);
    out.status = process.exitCode;
  } finally {
    Object.assign(console, { log, error });
    process.exitCode = before;
  }
  return out;
}

const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 0.006, `${label}: ${actual}, by hand ${expected}`);

test('the estimate equals a calculation written down by hand', () => {
  // 10 lines, 1 unit a second, 24 hours. Bytes per unit: heap x (1 + index factor) x rows.
  const units = 10 * 3600 * 24;
  const kept = 260 * 1.37 + 5 * 150 * 2.65 + 12 * 95 * 1.8; // units, genealogy, receipts: never detached
  const detached = 8 * 205 * 2.05 + 4 * 225 * 1.73; // operations, measurements: monthly partitions
  const year = units * 300 * (kept + detached);
  const cap = estimateCapacity();
  assert.equal(cap.assumptions.unitsPerDay, units);
  near(cap.daily.totalGb, units * (kept + detached) / 1e9, 'GB a day');
  near(cap.yearly.totalTib, year / 2 ** 40, 'TiB a year');
  near(cap.yearly.unpartitionedTib, units * 300 * kept / 2 ** 40, 'TiB a year without partitions');
  near(cap.hotTier.trueHeadroomPct, (1 - 2 * year / 7.68e12) * 100, 'headroom');
  near(cap.hotTier.year15HotWithUnpartitionedTib, units * 300 * (2 * detached + 15 * kept) / 2 ** 40, 'disk in year 15');
  near(cap.hotTier.yearsUntilHotVolumeFull, (7.68e12 - 2 * units * 300 * detached) / (units * 300 * kept), 'year the disk is full');
  near(cap.retention.coldHeapOnlyCompressedTib, units * 300 * 15 * (8 * 205 + 4 * 225) / 4.5 / 2 ** 40, 'cold archive');
});

test('the default row sizes are the measured ones, rounded up', () => {
  // PGlite (PostgreSQL 17.5), Full kit, 100,000 rows per table: heap and index bytes per row.
  for (const [row, factor, heap, index] of [
    ['unitRowBytes', 'unitIdxMult', 256.3, 94.3],
    ['genRowBytes', 'genIdxMult', 149.3, 244.7],
    ['receiptRowBytes', 'receiptIdxMult', 93.5, 75.0],
    ['opRowBytes', 'opIdxMult', 200.7, 210.7],
    ['testRowBytes', 'testIdxMult', 222.2, 161.1],
  ]) {
    const model = DEFAULTS[row] * (1 + DEFAULTS[factor]);
    assert.ok(model >= heap + index && model < (heap + index) * 1.05, `${row}: ${model} for ${heap + index}`);
  }
});

test('the result is a range, says that it rests on assumptions, and warns by its worse end', () => {
  const cap = estimateCapacity();
  const { range } = cap.hotTier;
  assert.ok(range.headroomPct[0] < range.headroomPct[1]);
  assert.equal(range.headroomPct[1], cap.hotTier.trueHeadroomPct);
  near(range.windowTotalTib[1] / range.windowTotalTib[0], 1.5, 'growth factor');
  assert.match(cap.hotTier.warning, /around year/);
  const text = formatCapacity(cap);
  assert.match(text, /Row sizes are assumptions/);
  assert.match(text, /PGlite \(PostgreSQL 17\.5\)/);
  assert.match(text, /audit ledger/);
  assert.equal(estimateCapacity({ diskDecimalTb: 1000 }).hotTier.warning, null);
  // Enough by the measured size, not enough with bloat: that is worth a warning.
  const tight = estimateCapacity({ retentionYears: 4 });
  assert.ok(tight.hotTier.yearsUntilHotVolumeFull > 4 && tight.hotTier.warning, JSON.stringify(tight.hotTier));
});

test('numbers that make no sense are refused, and the edges are accepted', () => {
  for (const [key, bad] of Object.entries({
    lines: [0, -1, 1.5, NaN, Infinity, '10', null], ratePerLineSec: [0, -1, NaN], hoursPerDay: [0, 25, 48], daysPerYear: [0, 367, 1.5],
    opsPerUnit: [-1, 0.5, NaN], partsPerUnit: [-5], testsPerUnit: [-1], hotYears: [0, -1], retentionYears: [0, 101], diskDecimalTb: [0, -7.68],
    telemetryDevices: [-1, 2.5, NaN], coldCompressionRatio: [0], unitRowBytes: [0, -180], growthFactor: [0.5],
  })) {
    for (const value of bad) {
      assert.throws(() => estimateCapacity({ [key]: value }), (e) => e.code === 'InvalidInput' && e.message.includes(key), `${key} = ${value}`);
    }
  }
  assert.throws(() => estimateCapacity({ line: 3 }), /Unknown capacity parameter line/);
  const edge = estimateCapacity({ hoursPerDay: 24, daysPerYear: 366, partsPerUnit: 0, testsPerUnit: 0, telemetryDevices: 0, lines: 1, ratePerLineSec: 0.01 });
  assert.ok(Object.values(edge.daily).every(Number.isFinite));
});

test('the command names the option that is wrong and ends with 1', () => {
  for (const [option, value] of [['--ops', 'x'], ['--parts', '-5'], ['--hours', '48'], ['--telemetry-devices', 'abc']]) {
    const r = cli('capacity', option, value);
    assert.equal(r.status, 1, option);
    assert.ok(r.stderr.includes(option) && r.stdout === '', r.stderr);
  }
});
