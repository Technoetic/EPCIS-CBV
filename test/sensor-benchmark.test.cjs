'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { evaluate, knn, readExternal, replay, synthetic, toDocument } = require('../scripts/benchmark-sensor.cjs');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');

test('non-overlap policy leaves the existing default unchanged and abstains without eligible neighbors', () => {
  const points = synthetic('spike', 31).points.slice(0, 6);
  const doc = toDocument(points);
  assert.deepEqual(sensorTraceAnomaly([doc]), sensorTraceAnomaly([doc], { excludeOverlappingNeighbors: false }));
  assert.equal(knn(points, 2.5, false).scored, true);
  assert.equal(knn(points, 2.5, true).scored, false);
  assert.deepEqual(knn(points, 2.5, true).alerts, []);
});

test('excluded windows do not contribute any of the flagged windows’ points to their neighbor evidence', () => {
  const points = synthetic('spike', 31).points;
  const result = sensorTraceAnomaly([toDocument(points)], { step: 4, threshold: 2, excludeOverlappingNeighbors: true });
  const alerts = result.anomalies.filter(a => a.reason === 'KNN_DISTANCE');
  assert.ok(alerts.length);
  assert.ok(alerts.every(a => a.evidenceEventIDs.every(id => !a.nearestEventIDs.includes(id))));
});

test('interval metrics count false alerts, misses, abstentions and delayed alerts independently', () => {
  const f = { id: 'fixture', kind: 'spike', points: [0, 10, 20, 30].map(t => ({ t, value: 0 })), labels: [
    { start: 10, end: 10 }, { start: 30, end: 30 },
  ] };
  const run = p => ({
    scored: p.length >= 3, timeGaps: 1,
    alerts: p.length >= 3 ? [{ start: 10, end: 10 }, { start: 20, end: 20 }] : [],
  });
  assert.deepEqual(replay(f, run, 0).map(x => [x.delayMinutes, x.detectedByEnd]), [[10, false], [null, false]]);
  const m = evaluate([f, { ...f, id: 'short', points: f.points.slice(0, 1), labels: [] }], run, 0, true);
  assert.equal(m.intervalRecall, .5);
  assert.equal(m.scoredShipments, 1);
  assert.equal(m.falseAlertsPerShipment, .5);
  assert.equal(m.alertOverlapPrecision, .5);
  assert.equal(m.replay.missed, 1);
  assert.equal(m.replay.detectedByEnd, 0);
});

test('CLI is deterministic and holds external fixtures out of threshold selection', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-benchmark-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'labeled.json');
  fs.writeFileSync(file, JSON.stringify([synthetic('spike', 73)]));
  const cli = path.resolve(__dirname, '../scripts/benchmark-sensor.cjs');
  const call = args => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', timeout: 10000 });
  const first = call([]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(call([]).stdout, first.stdout);
  const withExternal = call(['--input', file]);
  assert.equal(withExternal.status, 0, withExternal.stderr);
  const a = JSON.parse(first.stdout), b = JSON.parse(withExternal.stdout);
  assert.equal(a.schema, 'epcis/sensor-benchmark/1.0');
  assert.ok(a.calibrationShipments.every(id => !a.holdoutShipments.includes(id)));
  for (const name of Object.keys(a.methods)) {
    const { externalHoldout, ...unchanged } = b.methods[name];
    assert.deepEqual(unchanged, a.methods[name]);
    assert.equal(externalHoldout.shipments, 1);
  }
  fs.writeFileSync(file, JSON.stringify([{ id: 'bad', points: [{ t: 0, value: 1 }, { t: 0, value: 2 }], labels: [] }]));
  assert.throws(() => readExternal(file), /strictly increasing/);
  const bad = call(['--input', file]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /strictly increasing/);
});
