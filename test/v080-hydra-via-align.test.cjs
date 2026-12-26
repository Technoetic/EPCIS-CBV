'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { foldState } = require('../kits/full/epcis/fold.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace, lineageLeadTime } = require('../kits/full/epcis/trace.cjs');
const dte = require('../kits/full/epcis/dte.cjs');
const contracts = require('../kits/full/epcis/contracts.cjs');
const { readJSON } = require('../kits/full/epcis/input.cjs');
const bench = require('../scripts/benchmark-sensor.cjs');

const rootDir = path.resolve(__dirname, '..');
const cli = path.join(rootDir, 'scripts/epcis.cjs');
const example = name => readJSON(path.join(rootDir, 'kits/full/examples/epcis', name + '.json'));
const r7 = example('r7');
const fix = example('r7-correction');
const cold = example('cold-chain');
const make = r7.epcisBody.eventList[0];
const sensorEvent = cold.epcisBody.eventList[0];
const LOT = s => 'https://id.gs1.org/01/09520123456795/10/' + s;
const ROOT = LOT('ROOT');
// A fixed secret, so that a run can be repeated. Real ones come from: dte secret
const SECRET = createHash('sha256').update('secret of this test file').digest('hex');

function run(args, cwd = rootDir) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000,
  });
  assert.ifError(r.error);
  return { status: r.status, out: r.stdout, error: r.stderr };
}
function json(r) { return JSON.parse(r.out); }
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v080-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}
function shuffleArray(array, seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const out = [...array];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
function docWithEvents(events) {
  return { ...r7, epcisBody: { eventList: events } };
}

function transformation(id, time, inputs, outputs = [], { transformationID } = {}) {
  return {
    type: 'TransformationEvent',
    eventID: 'urn:example:' + id,
    eventTime: time,
    eventTimeZoneOffset: '+00:00',
    transformationID: transformationID || 'urn:example:t-' + id,
    inputEPCList: inputs,
    outputEPCList: outputs,
  };
}

const NORMAL = [2.4, 2.6, 2.5, 2.7, 2.8, 2.6, 2.5, 2.7, 2.9, 2.6, 2.4, 2.5,
  2.6, 2.5, 2.7, 2.8, 2.6, 2.5, 2.7, 2.6, 2.4, 2.5, 2.7, 2.6];
const sensorStart = Date.UTC(2026, 11, 16, 0, 0, 0);
function sensorSeries(values, device = 'https://id.gs1.org/8004/4012345SENSOR991', suffix = 1000) {
  return values.map((value, i) => {
    const iso = new Date(sensorStart + i * 10 * 60 * 1000).toISOString().replace('.000Z', 'Z');
    const ev = structuredClone(sensorEvent);
    ev.eventID = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab70' + String(suffix + i).padStart(4, '0');
    ev.eventTime = iso;
    ev.eventTimeZoneOffset = '+00:00';
    ev.sensorElementList[0].sensorMetadata = { deviceID: device, time: iso };
    ev.sensorElementList[0].sensorReport = [{ type: 'Temperature', value, uom: 'CEL' }];
    return ev;
  });
}
function sensorDoc(values, options = {}) {
  return { ...cold, epcisBody: { eventList: sensorSeries(values, options.device, options.suffix) } };
}
function anomalyValues() {
  return NORMAL.map((v, i) => i >= 12 && i <= 14 ? v + 40 : v);
}

// ---------------------------------------------------------------------------
// 1-1-a lineageLeadTime (critical path: parallel max, serial sum, fail-closed)
// ---------------------------------------------------------------------------

test('lineageLeadTime uses max for parallel branches and the sum for serial steps', () => {
  const parallel = docWithEvents([
    transformation('a1', '2026-01-01T00:00:00Z', [ROOT], [LOT('A1')]),
    transformation('b1', '2026-01-01T00:00:00Z', [ROOT], [LOT('B1')]),
    transformation('a2', '2026-01-01T00:10:00Z', [LOT('A1')], [LOT('A2')]),
    transformation('b2', '2026-01-01T00:40:00Z', [LOT('B1')], [LOT('B2')]),
  ]);
  const result = lineageLeadTime([parallel], ROOT);
  assert.equal(result.schema, 'epcis/lineage-lead-time/1.0');
  assert.equal(result.complete, true);
  assert.equal(result.leadTimeMinutes, 40); // max(10, 40), not 50
  assert.equal(result.parallel.branches, 2);
  assert.ok(result.criticalPath.some(step => step.node === 'process:urn:example:t-b2' && step.minutes === 40));
  assert.deepEqual(result.missing, []);

  const serial = docWithEvents([
    transformation('s1', '2026-01-01T00:00:00Z', [ROOT], [LOT('X')]),
    transformation('s2', '2026-01-01T00:30:00Z', [LOT('X')], [LOT('Y')]),
  ]);
  assert.equal(lineageLeadTime([serial], ROOT).leadTimeMinutes, 30);
  // A transformation group with two events spans its first-to-last eventTime.
  const grouped = docWithEvents([
    transformation('g1', '2026-01-01T00:00:00Z', [ROOT], [], { transformationID: 'urn:example:tg' }),
    transformation('g2', '2026-01-01T00:05:00Z', [ROOT], [LOT('Z')], { transformationID: 'urn:example:tg' }),
  ]);
  const g = lineageLeadTime([grouped], ROOT);
  assert.equal(g.leadTimeMinutes, 5);
  assert.equal(g.criticalPath[0].durationMinutes, 5);
});

test('lineageLeadTime fails closed when a fold hides a relevant event or corrections are unresolved', () => {
  const events = [
    transformation('a1', '2026-01-01T00:00:00Z', [ROOT], [LOT('A1')]),
    transformation('a2', '2026-01-01T00:10:00Z', [LOT('A1')], [LOT('A2')]),
    transformation('b1', '2026-01-01T00:20:00Z', [LOT('B0')], [LOT('B1')]),
  ].map((e, i) => ({ ...e, recordTime: i === 1 ? '2026-01-01T05:00:00Z' : '2026-01-01T00:00:00Z' }));
  const folded = foldState([docWithEvents(events)], { recordTime: '2026-01-01T02:00:00Z' });
  assert.ok(folded.bitemporal.ignored.some(x => x.reason === 'NOT_YET_RECORDED'));
  const result = lineageLeadTime(folded, ROOT);
  assert.equal(result.complete, false);
  assert.equal(result.leadTimeMinutes, null);
  assert.deepEqual(result.criticalPath, []);
  assert.ok(result.missing.some(m => m.reason === 'NOT_YET_RECORDED' && m.node === 'urn:example:a2'));
  // The reason matches the fold's own missing classification.
  const foldReasons = new Set(folded.bitemporal.ignored.map(x => x.reason));
  assert.ok(result.missing.every(m => m.reason === 'UNRESOLVED_CORRECTION' || foldReasons.has(m.reason)));

  const atCut = lineageLeadTime([docWithEvents([
    transformation('c1', '2026-01-01T00:00:00Z', [ROOT], [LOT('C1')]),
    transformation('c2', '2026-02-01T00:00:00Z', [LOT('C1')], [LOT('C2')]),
  ])], ROOT, { at: '2026-01-15T00:00:00Z' });
  assert.equal(atCut.complete, true);
  assert.equal(atCut.leadTimeMinutes, 0);
});

test('trace --lead-time opts in to leadTime while the default trace output has no such key', t => {
  const dir = tempDir(t);
  const doc = docWithEvents([
    transformation('p1', '2026-01-01T00:00:00Z', [ROOT], [LOT('P1')]),
    transformation('p2', '2026-01-01T00:25:00Z', [LOT('P1')], [LOT('P2')]),
  ]);
  const file = writeJson(dir, 'lead.json', doc);
  const plain = json(run(['trace', '--file', file, '--root', ROOT], dir));
  assert.equal(Object.hasOwn(plain, 'leadTime'), false);
  const withLead = json(run(['trace', '--file', file, '--root', ROOT, '--lead-time'], dir));
  assert.equal(withLead.leadTime.complete, true);
  assert.equal(withLead.leadTime.leadTimeMinutes, 25);
  const contract = json(run(['contracts', 'lineageLeadTime', '--file', file, '--root', ROOT], dir));
  assert.deepEqual(contract, withLead.leadTime);
  assert.deepEqual(trace(history([doc]), ROOT), plain);
  assert.equal(trace(history([doc]), ROOT, undefined, { leadTime: true }).leadTime.leadTimeMinutes, 25);
});

// ---------------------------------------------------------------------------
// 1-1-b/c classify, hygiene, errorAsZero vs scoreable
// ---------------------------------------------------------------------------

test('classify labels data gaps and deviations without changing reasons or scores', () => {
  const doc = sensorDoc(anomalyValues());
  const plain = contracts.sensorTraceAnomaly([doc]);
  assert.ok(plain.anomalies.every(a => !Object.hasOwn(a, 'class')));
  assert.equal(Object.hasOwn(plain, 'classification'), false);
  const classified = contracts.sensorTraceAnomaly([doc], { classify: true });
  assert.deepEqual(classified.anomalies.map(a => [a.reason, a.score, a.interval]), plain.anomalies.map(a => [a.reason, a.score, a.interval]));
  const knn = classified.anomalies.filter(a => a.reason === 'KNN_DISTANCE');
  assert.ok(knn.length > 0);
  assert.ok(knn.every(a => a.class === 'deviation'));
  assert.ok(classified.anomalies.filter(a => a.reason === 'TIME_GAP' || a.reason === 'UNIT_GAP')
    .every(a => a.class === 'data_gap'));

  const gap = sensorDoc(NORMAL.slice(0, 12), { suffix: 2000 });
  for (let i = 7; i < gap.epcisBody.eventList.length; i++) {
    const ev = gap.epcisBody.eventList[i];
    ev.eventTime = new Date(sensorStart + (i * 10 + 60) * 60000).toISOString().replace('.000Z', 'Z');
    ev.sensorElementList[0].sensorMetadata.time = ev.eventTime;
  }
  const gapClassified = contracts.sensorTraceAnomaly([gap], { classify: true });
  assert.ok(gapClassified.anomalies.some(a => a.reason === 'TIME_GAP' && a.class === 'data_gap'));

  const units = sensorDoc([2.4, 2.5], { suffix: 3000 });
  units.epcisBody.eventList[1].sensorElementList[0].sensorReport[0].uom = 'FAH';
  const unitClassified = contracts.sensorTraceAnomaly([units], { classify: true });
  assert.ok(unitClassified.anomalies.some(a => a.reason === 'UNIT_GAP' && a.class === 'data_gap'));

  const short = contracts.sensorTraceAnomaly([sensorDoc(NORMAL.slice(0, 3), { suffix: 4000 })], { classify: true });
  assert.equal(short.series[0].status, 'insufficient');
  assert.equal(short.series[0].class, 'data_gap');
  assert.equal(short.classification.series.dataGap, 1);
});

test('evaluate reports hygiene and errorAsZero vs scoreable denominators from byShipment', () => {
  const fixtures = [
    { id: 'scored', kind: 'spike', points: [0, 10, 20, 30].map(t => ({ t, value: 0 })),
      labels: [{ start: 10, end: 10 }, { start: 30, end: 30 }] },
    { id: 'unscored', kind: 'missing', points: [0, 10, 20].map(t => ({ t, value: 0 })), labels: [{ start: 10, end: 20 }] },
    { id: 'normal', kind: 'normal', points: [0, 10, 20, 30].map(t => ({ t, value: 0 })), labels: [] },
  ];
  const run = p => (p.length >= 4
    ? { scored: true, timeGaps: p.length === 4 ? 1 : 0, alerts: [{ start: 10, end: 10 }, { start: 20, end: 20 }] }
    : { scored: false, timeGaps: 0, unscoredReason: 'insufficient', alerts: [] });
  const m = bench.evaluate(fixtures, run, 0, true);
  // errorAsZero keeps the unscored shipment and its label in the denominator.
  assert.deepEqual(m.errorAsZero, { intervalRecall: 0.3333, alertOverlapPrecision: 0.25,
    falseAlertsPerShipment: 1, denominatorLabels: 3, denominatorShipments: 3 });
  assert.equal(m.scoreable.denominatorShipments, 2);
  assert.equal(m.scoreable.denominatorLabels, 2);
  assert.equal(m.scoreable.intervalRecall, 0.5);
  assert.equal(m.scoreable.alertOverlapPrecision, 0.25);
  assert.equal(m.scoreable.falseAlertsPerShipment, 1.5);
  assert.equal(m.hygiene.missingData.unscoredShipments, 1);
  assert.equal(m.hygiene.missingData.insufficientShipments, 1);
  assert.equal(m.hygiene.missingData.timeGapWarnings, 2);
  assert.deepEqual(m.hygiene.deviation, { labels: 3, caught: 1, missed: 2 });
  assert.deepEqual(m.hygiene.nonTarget, { shipments: 1, falseAlerts: 2 });
  const byId = Object.fromEntries(m.byShipment.map(s => [s.id, s]));
  assert.equal(byId.unscored.class, 'data_gap');
  assert.equal(byId.unscored.unscoredReason, 'insufficient');
  assert.equal(byId.scored.class, 'deviation');
  assert.equal(byId.normal.class, 'none');
  // Totals can be reconstructed from byShipment.
  assert.equal(m.byShipment.reduce((n, s) => n + s.caught, 0), m.caught);
  assert.equal(m.byShipment.reduce((n, s) => n + s.labelCount, 0), m.labelCount);
  assert.equal(m.byShipment.filter(s => s.scored).length, m.scoreable.denominatorShipments);
});

test('benchmark keeps holdout metrics and accounts for calibration windows removed at time gaps', () => {
  const b = bench.benchmark();
  assert.equal(b.schema, 'epcis/sensor-benchmark/1.0');
  assert.equal(Object.hasOwn(b, 'leakageAudit'), false); // only with external input
  const d = b.methods['knn-current-default'];
  assert.equal(d.threshold, 2.5);
  assert.equal(d.syntheticHoldout.scoredShipments, 12);
  assert.equal(d.syntheticHoldout.labelCount, 4);
  assert.equal(d.syntheticHoldout.caught, 4);
  assert.equal(d.syntheticHoldout.intervalRecall, 1);
  assert.equal(d.syntheticHoldout.falseAlertsPerShipment, 0.3333);
  assert.equal(d.syntheticHoldout.alertOverlapPrecision, 0.6);
  assert.equal(d.syntheticHoldout.hygiene.missingData.timeGapWarnings, 2);
  assert.equal(d.syntheticHoldout.hygiene.nonTarget.shipments, 8);
  assert.deepEqual(d.syntheticHoldout.errorAsZero, d.syntheticHoldout.scoreable);
  assert.equal(b.methods['knn-current-tuned'].threshold, 2);
  assert.equal(b.methods['knn-no-overlap'].threshold, 2);
  assert.equal(b.methods['knn-no-overlap'].syntheticHoldout.alertCount, 8);
  assert.equal(b.methods['rolling-median-mad'].threshold, 5);
  assert.equal(b.methods['rolling-median-mad'].syntheticHoldout.alertOverlapPrecision, 0.3333);
  // Report-only two-axis comparison uses the same threshold and alerts.
  assert.equal(b.methods['knn-score-z'].threshold, 2.5);
  assert.equal(b.methods['knn-score-z'].syntheticHoldout.caught, d.syntheticHoldout.caught);
  assert.equal(b.methods['knn-score-z'].syntheticHoldout.alertOverlapPrecision, d.syntheticHoldout.alertOverlapPrecision);
  assert.equal(b.scoreAxes.uncalibrated, true);
  assert.equal(b.scoreAxes.calibrated, false);
  assert.equal(b.scoreAxes.calibrationSamples, 195);
  assert.equal(b.scoreAxes.excludedCrossGap, 3);
  assert.equal(b.scoreAxes.calibrationSamples + b.scoreAxes.excludedCrossGap, 198);
  assert.equal(b.scoreAxes.lengthBuckets, 2);
  assert.equal(b.scoreAxes.disagreementCases, 0);
});

// ---------------------------------------------------------------------------
// 1-2 leakage audit and clean metrics
// ---------------------------------------------------------------------------

test('leakageAudit flags copied or overlapping fixtures, keeps denominators and scores them zero', () => {
  const holdoutCopy = JSON.parse(JSON.stringify(bench.synthetic('excursion', 62)));
  holdoutCopy.id = 'external-copy';
  const independent = bench.synthetic('spike', 73);
  independent.id = 'external-independent';
  const copied = bench.benchmark([holdoutCopy, independent]);
  const audit = copied.leakageAudit;
  assert.equal(audit.schema, 'epcis/sensor-leakage-audit/1.0');
  assert.equal(audit.externalFixtures, 2);
  assert.equal(audit.flaggedFixtures, 1);
  assert.equal(audit.flaggedRate, 0.5);
  assert.equal(audit.byFlag.EXACT_DUPLICATE_SYNTHETIC, 1);
  assert.deepEqual(audit.matches, [{ fixture: 'external-copy', flag: 'EXACT_DUPLICATE_SYNTHETIC', against: 'excursion-62' }]);
  // Flagged fixture stays in the denominator and is scored zero in clean metrics.
  assert.equal(audit.clean.denominatorFixtures, 2);
  assert.equal(audit.clean.denominatorLabels, 2);
  const raw = copied.methods['knn-current-default'].externalHoldout;
  assert.equal(raw.labelCount, 2);
  assert.ok(audit.clean.intervalRecall < raw.intervalRecall);
  assert.equal(copied.methods['knn-current-default'].externalHoldout.intervalRecall, raw.intervalRecall); // raw untouched

  // Independent fixture only: no flags, clean equals raw.
  const cleanRun = bench.benchmark([independent]);
  const cleanAudit = cleanRun.leakageAudit;
  assert.equal(cleanAudit.flaggedRate, 0);
  assert.deepEqual(cleanAudit.matches, []);
  const cleanRaw = cleanRun.methods['knn-current-default'].externalHoldout;
  assert.equal(cleanAudit.clean.intervalRecall, cleanRaw.intervalRecall);
  assert.equal(cleanAudit.clean.alertOverlapPrecision, cleanRaw.alertOverlapPrecision);
  assert.equal(cleanAudit.clean.falseAlertsPerShipment, cleanRaw.falseAlertsPerShipment);
  assert.equal(JSON.stringify(bench.benchmark([independent])), JSON.stringify(cleanRun));
});

test('leakageAudit detects 8-point window overlap against synthetic and between external fixtures', () => {
  const source = bench.synthetic('spike', 73).points;
  const head = source.slice(0, 12);
  const tail = (offset) => Array.from({ length: 12 }, (_, i) => ({ t: head.at(-1).t + (i + 1) * 10, value: 4.2 + offset + i * 0.05 }));
  const first = { id: 'ext-a', points: [...head, ...tail(0)], labels: [] };
  const second = { id: 'ext-b', points: [...head, ...tail(1)], labels: [] };
  const audit = bench.benchmark([first, second]).leakageAudit;
  assert.equal(audit.byFlag.SHARED_WINDOW_BETWEEN_FIXTURES, 1);
  assert.ok(audit.matches.some(m => m.fixture === 'ext-b' && m.flag === 'SHARED_WINDOW_BETWEEN_FIXTURES' && m.against === 'ext-a'));
  assert.equal(audit.flaggedFixtures, 1);

  // A partial copy of a synthetic holdout fixture is flagged as prefix overlap.
  const holdout = bench.synthetic('spike', 31).points;
  const partial = { id: 'ext-partial',
    points: [...holdout.slice(0, 10), ...Array.from({ length: 6 }, (_, i) => ({ t: holdout[9].t + (i + 1) * 10, value: 9.9 - i * 0.2 }))],
    labels: [] };
  const partialAudit = bench.benchmark([partial]).leakageAudit;
  assert.ok(partialAudit.matches.some(m => m.fixture === 'ext-partial' && m.flag === 'PREFIX_OVERLAP_SYNTHETIC' && m.against === 'spike-31'));

  // Duplicate between external fixtures is flagged on the later one.
  const dup = { id: 'ext-dup', points: bench.synthetic('spike', 73).points.map(p => ({ ...p })), labels: [] };
  const dupAudit = bench.benchmark([bench.synthetic('spike', 73), dup].map((f, i) => ({ ...f, id: i ? 'ext-dup' : 'ext-origin' }))).leakageAudit;
  assert.ok(dupAudit.matches.some(m => m.fixture === 'ext-dup' && m.flag === 'DUPLICATE_EXTERNAL' && m.against === 'ext-origin'));
});

test('benchmark JSON is byte-identical across runs with the same external input', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'labeled.json');
  fs.writeFileSync(file, JSON.stringify([Object.assign(bench.synthetic('spike', 73), { id: 'external-a' })]));
  const benchCli = path.join(rootDir, 'scripts/benchmark-sensor.cjs');
  const call = () => spawnSync(process.execPath, [benchCli, '--input', file], { cwd: dir, encoding: 'utf8', timeout: 30000 });
  const first = call(), second = call();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, second.stdout);
  const parsed = JSON.parse(first.stdout);
  assert.equal(parsed.leakageAudit.externalFixtures, 1);
  assert.ok(parsed.truncationMonotonicity.counts.checks > 0);
});

// ---------------------------------------------------------------------------
// 1-3 source/advisory/summary envelope and budgetMilestones
// ---------------------------------------------------------------------------

test('source/advisory/summary envelope isolates original references from derived data', () => {
  const doc = sensorDoc(anomalyValues());
  const env = contracts.sensorTraceAnomaly([doc], { envelope: 'source-advisory' });
  assert.equal(env.schema, 'epcis/sensor-trace-anomaly/2.0-source-advisory');
  assert.deepEqual(Object.keys(env).sort(), ['advisory', 'disclosure', 'schema', 'source', 'summary']);
  assert.equal(env.source.count, doc.epcisBody.eventList.length);
  assert.deepEqual(env.source.eventRefs, doc.epcisBody.eventList.map(e => ({ eventID: e.eventID, eventTime: e.eventTime })));
  assert.equal(env.advisory.kind, 'statistical-signal');
  assert.equal(env.advisory.reviewRequired, true);
  assert.ok(env.advisory.anomalies.length > 0);
  assert.equal(Object.hasOwn(env, 'anomalies'), false);
  assert.equal(Object.hasOwn(env, 'series'), false);
  assert.equal(env.summary.events, doc.epcisBody.eventList.length);
  assert.match(env.summary.digest, /^sha256:[0-9a-f]{64}$/);
  // Off by default: no envelope.
  const plain = contracts.sensorTraceAnomaly([doc]);
  assert.equal(plain.schema, 'epcis/sensor-trace-anomaly/1.0');
  assert.equal(Object.hasOwn(plain, 'advisory'), false);

  const coDoc = docWithEvents([
    transformation('e1', '2026-12-16T09:00:00+00:00', [LOT('A'), LOT('B')]),
    transformation('e2', '2026-12-16T09:10:00+00:00', [LOT('A')]),
  ]);
  const co = contracts.lotCooccurrence([coDoc], { envelope: 'source-advisory' });
  assert.equal(co.schema, 'epcis/lot-cooccurrence/2.0-source-advisory');
  assert.deepEqual(Object.keys(co).sort(), ['advisory', 'disclosure', 'schema', 'source', 'summary']);
  assert.equal(Object.hasOwn(co, 'pairs'), false);
  assert.equal(co.advisory.kind, 'statistical-signal');
  assert.equal(co.source.count, 2);

  const chain = contracts.identifierRetirementChain({ term: { group: 'BizStep', value: 'shipping' } }, { envelope: 'source-advisory' });
  assert.equal(chain.schema, 'epcis/identifier-retirement-chain/2.0-source-advisory');
  assert.deepEqual(Object.keys(chain).sort(), ['advisory', 'schema', 'source', 'summary']);
  assert.equal(chain.advisory.kind, 'candidate-proposal');
  assert.equal(chain.advisory.status, 'mapped');
  assert.equal(Object.hasOwn(chain, 'steps'), false);

  const q = contracts.queryWindowDisclosure({ limits: { eventCountLimit: 2 }, matchedCount: 8, returnedCount: 2, truncated: true });
  const qEnv = contracts.queryWindowDisclosure({ limits: { eventCountLimit: 2 }, matchedCount: 8, returnedCount: 2, truncated: true, envelope: 'source-advisory' });
  assert.equal(qEnv.schema, 'epcis/query-window-disclosure/2.0-source-advisory');
  assert.deepEqual(Object.keys(qEnv).sort(), ['advisory', 'schema', 'source', 'summary']);
  assert.equal(qEnv.advisory.truncated, q.truncated);
  assert.equal(Object.hasOwn(qEnv, 'truncated'), false);
});

test('DTE verify and mask envelopes keep original references and still detect EVENT_MODIFIED', () => {
  const credential = dte.wrapDte([r7], {
    id: 'https://example.org/credentials/dte-env', issuer: 'did:web:example.org', issuerName: 'Example',
  });
  const tampered = structuredClone(credential);
  tampered.credentialSubject[0].bizStep = 'packing';
  const env = dte.verifyDte(tampered, { documents: [r7], envelope: 'source-advisory' });
  assert.equal(env.schema, 'epcis/dte-verify/3.0-source-advisory');
  assert.deepEqual(Object.keys(env).sort(), ['advisory', 'schema', 'source', 'summary']);
  assert.ok(env.advisory.errors.some(e => e.code === 'EVENT_MODIFIED'));
  assert.equal(env.advisory.valid, false);
  assert.equal(env.summary.valid, false);
  assert.equal(env.source.count, r7.epcisBody.eventList.length);
  assert.equal(env.source.eventRefs[0].eventID, tampered.credentialSubject[0].eventID);

  const masked = dte.maskEvents([r7], { envelope: 'source-advisory', secret: SECRET });
  assert.equal(masked.schema, 'epcis/dte-mask/3.0-source-advisory');
  assert.deepEqual(Object.keys(masked).sort(), ['advisory', 'schema', 'source', 'summary']);
  assert.equal(Object.hasOwn(masked, 'events'), false);
  assert.equal(Object.hasOwn(masked.advisory, 'summary'), false);
  assert.equal(masked.advisory.events.length, r7.epcisBody.eventList.length);
  const proof = dte.verifyConnectivity(masked, dte.collectIdentifiers(r7), { secret: SECRET });
  assert.equal(proof.linked, true);
});

test('budgetMilestones reports 50/75/90/95 thresholds without changing results or limits', () => {
  const base = { limits: { eventCountLimit: 1000 }, matchedCount: 1200, returnedCount: 812, truncated: true };
  const plain = contracts.queryWindowDisclosure(base);
  const withBudget = contracts.queryWindowDisclosure({ ...base, budgetMilestones: true });
  assert.deepEqual({ ...withBudget, budget: undefined, warnings: undefined }, { ...plain, budget: undefined, warnings: undefined });
  assert.deepEqual(withBudget.budget, { limit: 1000, used: 812, ratio: 0.812, crossed: [50, 75], next: 90 });
  assert.equal(withBudget.warnings.some(w => w.code === 'BUDGET_MILESTONE_75'), true);
  assert.equal(withBudget.returnedCount, plain.returnedCount);
  assert.equal(withBudget.truncated, plain.truncated);

  // Boundary values are inclusive.
  assert.deepEqual(contracts.queryWindowDisclosure({ budgetMilestones: true, budget: { limit: 10, used: 5 } }).budget.crossed, [50]);
  assert.deepEqual(contracts.queryWindowDisclosure({ budgetMilestones: true, budget: { limit: 10, used: 7.5 } }).budget.crossed, [50, 75]);
  assert.deepEqual(contracts.queryWindowDisclosure({ budgetMilestones: true, budget: { limit: 100, used: 90 } }).budget.crossed, [50, 75, 90]);
  assert.deepEqual(contracts.queryWindowDisclosure({ budgetMilestones: true, budget: { limit: 100, used: 95 } }).budget, {
    limit: 100, used: 95, ratio: 0.95, crossed: [50, 75, 90, 95], next: null,
  });
  assert.equal(Object.hasOwn(contracts.queryWindowDisclosure({ ...base, budgetMilestones: true, returnedCount: 10, matchedCount: 10, truncated: false, limits: { eventCountLimit: 10 } }).warnings.find(w => w.code === 'LIMIT_APPLIED') || {}, 'code'), false);

  const credentialPlain = dte.wrapDte([r7], { id: 'https://example.org/c/b1', issuer: 'did:web:example.org', issuerName: 'X' });
  const credentialBudget = dte.wrapDte([r7], { id: 'https://example.org/c/b1', issuer: 'did:web:example.org', issuerName: 'X', budgetMilestones: true });
  assert.equal(Object.hasOwn(credentialPlain, 'budget'), false);
  assert.deepEqual(credentialBudget.budget, { limit: 1000, used: 8, ratio: 0.008, crossed: [], next: 50 });
  const verified = dte.verifyDte(credentialPlain, { budgetMilestones: true });
  assert.deepEqual(verified.budget, credentialBudget.budget);
  assert.equal(dte.verifyDte(credentialPlain).valid, true);
});

// ---------------------------------------------------------------------------
// 2-1 scoreAxes (score + z, disagreement, bands)
// ---------------------------------------------------------------------------

test('scoreAxes is opt-in, fail-closed without local calibration, and leaves scores/alerts unchanged', () => {
  const doc = sensorDoc(anomalyValues());
  const plain = contracts.sensorTraceAnomaly([doc]);
  assert.equal(Object.hasOwn(plain, 'scoreAxes'), false);
  assert.ok(plain.anomalies.every(a => !Object.hasOwn(a, 'axes')));
  assert.ok(plain.series.every(s => !Object.hasOwn(s, 'axes')));

  const axes = contracts.sensorTraceAnomaly([doc], { scoreAxes: true });
  assert.deepEqual(axes.anomalies.map(a => [a.reason, a.score, a.kthDistance, a.interval]),
    plain.anomalies.map(a => [a.reason, a.score, a.kthDistance, a.interval]));
  assert.equal(axes.parameters.scoreAxes.enabled, true);
  assert.equal(axes.parameters.scoreAxes.calibrated, false);
  // One series length -> fewer than two length buckets -> z stays null.
  assert.equal(axes.scoreAxes.calibrated, false);
  assert.equal(axes.scoreAxes.compared, 0);
  const knn = axes.anomalies.filter(a => a.reason === 'KNN_DISTANCE');
  assert.ok(knn.length > 0);
  for (const a of knn) {
    assert.equal(a.axes.z, null);
    assert.equal(a.axes.m, null);
    assert.equal(a.axes.band, 'unknown');
    assert.equal(a.axes.L, 24);
    assert.equal(a.axes.S, a.kthDistance);
  }
  assert.equal(Object.hasOwn(knn[0].axes, 'rankScore'), false);
});

test('scoreAxes computes z from interpolated local m(L), bands inclusively and flags rank disagreement', () => {
  const calibration = [];
  for (let i = 0; i < 10; i++) calibration.push({ L: 24, kthDistance: 0.07 + i * 0.0001 });
  for (let i = 0; i < 10; i++) calibration.push({ L: 12, kthDistance: 3.7 + i * 0.001 });
  assert.ok(calibration.length >= 20);

  const a = NORMAL.slice();
  a[12] += 3;
  const b = NORMAL.slice(0, 12);
  b[6] += 30;
  const doc = { ...cold, epcisBody: { eventList: [
    ...sensorSeries(a, 'https://id.gs1.org/8004/4012345SENSOR991', 1000),
    ...sensorSeries(b, 'https://id.gs1.org/8004/4012345SENSOR992', 2000),
  ] } };
  const result = contracts.sensorTraceAnomaly([doc], { scoreAxes: true, calibration });
  assert.equal(result.scoreAxes.calibrated, true);
  assert.equal(result.scoreAxes.lengthBuckets, 2);
  assert.equal(result.scoreAxes.disagreement, true);
  assert.notEqual(result.scoreAxes.top1Score, result.scoreAxes.top1Z);
  assert.ok(result.scoreAxes.compared > 0);
  for (const item of result.anomalies.filter(x => x.reason === 'KNN_DISTANCE')) {
    // Hand-check z = (S - m(L)) / (0.5 * m(L)) against reported m and S.
    const expected = (item.axes.S - item.axes.m) / (0.5 * item.axes.m);
    assert.ok(Math.abs(item.axes.z - expected) < 1e-3, 'z should match (S - m(L)) / (0.5 * m(L))');
    assert.equal(item.axes.band, 'uncalibrated');
    assert.ok(Number.isSafeInteger(item.axes.rankScore));
    assert.ok(Number.isSafeInteger(item.axes.rankZ));
  }
  const topScoreItem = result.anomalies.find(x => x.axes && x.axes.rankScore === 1);
  const topZItem = result.anomalies.find(x => x.axes && x.axes.rankZ === 1);
  assert.notEqual(topScoreItem.key.deviceID, topZItem.key.deviceID);

  // Band boundaries are inclusive: sum == high is high, sum == medium is medium.
  const probe = result.anomalies.find(x => x.reason === 'KNN_DISTANCE' && x.axes.z !== null);
  const sum = probe.score + probe.axes.z;
  const asHigh = contracts.sensorTraceAnomaly([doc], { scoreAxes: true, calibration,
    scoreBands: { high: sum, medium: sum - 1 } });
  assert.equal(asHigh.anomalies.find(x => x.reason === 'KNN_DISTANCE' && x.key.deviceID === probe.key.deviceID && x.interval.start === probe.interval.start).axes.band, 'high');
  const asMedium = contracts.sensorTraceAnomaly([doc], { scoreAxes: true, calibration,
    scoreBands: { high: sum + 0.001, medium: sum } });
  assert.equal(asMedium.anomalies.find(x => x.reason === 'KNN_DISTANCE' && x.key.deviceID === probe.key.deviceID && x.interval.start === probe.interval.start).axes.band, 'medium');
  const asLow = contracts.sensorTraceAnomaly([doc], { scoreAxes: true, calibration,
    scoreBands: { high: 100000, medium: 10000 } });
  assert.equal(asLow.anomalies.find(x => x.reason === 'KNN_DISTANCE' && x.key.deviceID === probe.key.deviceID && x.interval.start === probe.interval.start).axes.band, 'low');
  // No bands supplied -> uncalibrated band, but z is computed.
  assert.throws(() => contracts.sensorTraceAnomaly([doc], { scoreAxes: true, scoreBands: { high: 1, medium: 2 } }), /scoreBands/);
});

// ---------------------------------------------------------------------------
// 2-2 lotCooccurrence adjust (2-hop via common resource C)
// ---------------------------------------------------------------------------

function lotCoDoc(events) {
  return docWithEvents(events.map(e => ({ ...e, readPoint: { id: make.readPoint.id } })));
}

test('lotCooccurrence adjust is opt-in and preserves pairs and anomalies exactly', () => {
  const doc = lotCoDoc([
    transformation('t-001', '2026-12-16T09:00:00+09:00', [LOT('A'), LOT('C')]),
    transformation('t-002', '2026-12-16T09:10:00+09:00', [LOT('C'), LOT('B')]),
    transformation('t-003', '2026-12-16T09:20:00+09:00', [LOT('A'), LOT('C')]),
    transformation('t-004', '2026-12-16T09:30:00+09:00', [LOT('C'), LOT('B')]),
  ]);
  const off = contracts.lotCooccurrence([doc], { resources: ['material'] });
  const offFalse = contracts.lotCooccurrence([doc], { resources: ['material'], adjust: false });
  const offDisabled = contracts.lotCooccurrence([doc], { resources: ['material'], adjust: { enabled: false } });
  assert.deepEqual(off, offFalse);
  assert.deepEqual(off, offDisabled);
  assert.equal(Object.hasOwn(off, 'viaProposals'), false);
  assert.equal(Object.hasOwn(off, 'adjust'), false);

  const on = contracts.lotCooccurrence([doc], { resources: ['material'], adjust: true });
  assert.deepEqual(on.pairs, off.pairs);
  assert.deepEqual(on.anomalies, off.anomalies);
  assert.equal(on.reviewRequired, true);
  assert.match(on.transitiveCaveat, /인과·오염의 증거가 아니다/);
  assert.equal(on.adjust.linkStrength, 'jaccard');
  // A and B never share a context; they are linked only through C (A -> C -> B).
  const ab = on.viaProposals.find(p =>
    [p.a.id, p.b.id].sort().join() === [LOT('A'), LOT('B')].sort().join());
  assert.ok(ab, 'expected a 2-hop proposal for A-B');
  assert.equal(ab.base.support, 0);
  assert.equal(ab.via.length, 1);
  assert.equal(ab.via[0].c.id, LOT('C'));
  // Jaccard(A,C) = 2/4 = 0.5 and Jaccard(B,C) = 2/4 = 0.5 -> weak link min = 0.5.
  assert.equal(ab.via[0].weakLink, 0.5);
  assert.equal(ab.adjusted, 0.2); // voteShare 1 -> 0.2 * 1 + 0.8 * 0
  assert.equal(ab.guard, null);
  assert.equal(on.adjust.applied, 1);
  assert.equal(on.adjust.guardBlocked, 0);
  assert.equal(on.adjust.candidates, 1);

  // Single pair with no common third resource -> no candidates.
  const noVia = lotCoDoc([transformation('n-001', '2026-12-16T09:00:00+09:00', [LOT('A'), LOT('B')])]);
  const none = contracts.lotCooccurrence([noVia], { resources: ['material'], adjust: true });
  assert.deepEqual(none.viaProposals, []);
  assert.equal(none.adjust.applied, false);
  assert.equal(none.adjust.candidates, 0);
});

test('lotCooccurrence adjust guards rank/score drops and is deterministic', () => {
  const doc = lotCoDoc([
    transformation('t-001', '2026-12-16T09:00:00+09:00', [LOT('A'), LOT('B'), LOT('C')]),
    transformation('t-002', '2026-12-16T09:10:00+09:00', [LOT('A'), LOT('B')]),
    transformation('t-003', '2026-12-16T09:20:00+09:00', [LOT('B'), LOT('C')]),
    transformation('t-004', '2026-12-16T09:30:00+09:00', [LOT('A'), LOT('C')]),
  ]);
  const cfg = { enabled: true, maxRankDrop: 1, maxScoreDropRatio: 0.1, voteWeight: 0.2 };
  const on = contracts.lotCooccurrence([doc], { resources: ['material'], adjust: cfg });
  assert.ok(on.viaProposals.length >= 1);
  let guarded = 0;
  for (const p of on.viaProposals) {
    if (p.guard) {
      guarded++;
      assert.ok(['RANK_DROP', 'SCORE_DROP'].includes(p.guard.type));
      assert.equal(p.adjusted, p.base.support); // guard reverts to the base value
    } else {
      assert.ok(p.adjusted >= p.base.support - cfg.maxScoreDropRatio * Math.max(...on.viaProposals.map(x => x.base.support)));
      assert.ok(p.via.length <= on.adjust.maxWays);
      assert.ok(p.via.every((v, i, arr) => i === 0 || arr[i - 1].weakLink >= v.weakLink));
    }
  }
  assert.equal(on.adjust.guardBlocked, guarded);
  assert.deepEqual(contracts.lotCooccurrence([doc], { resources: ['material'], adjust: cfg }), on);

  // A tiny s dropping floor blocks every adjustment that lowers a score.
  const strict = contracts.lotCooccurrence([doc], { resources: ['material'],
    adjust: { enabled: true, maxRankDrop: 1, maxScoreDropRatio: 0, voteWeight: 0.9 } });
  assert.ok(strict.adjust.guardBlocked > 0);
  assert.ok(strict.viaProposals.filter(p => p.guard).every(p => p.adjusted === p.base.support));
  assert.throws(() => contracts.lotCooccurrence([doc], { adjust: { enabled: true, maxWays: 0 } }), /maxWays/);
});

// ---------------------------------------------------------------------------
// 2-3 contentKeyOrder and shuffle / rename invariance
// ---------------------------------------------------------------------------

test('foldState contentKeyOrder makes stateDigest and order invariant to eventID renaming', () => {
  const rename = doc => docWithEvents(doc.epcisBody.eventList.map((e, i) => ({
    ...e, eventID: 'urn:uuid:aaaaaaaa-aaaa-4aaa-8aaa-' + String(i + 1).padStart(12, '0'),
  })));
  const on = foldState([r7], { contentKeyOrder: true });
  const renamedOn = foldState([rename(r7)], { contentKeyOrder: true });
  assert.equal(on.bitemporal.stateDigest, renamedOn.bitemporal.stateDigest);
  assert.equal(on.bitemporal.contentKeyOrder, true);
  const off = foldState([r7]);
  const renamedOff = foldState([rename(r7)]);
  assert.notEqual(off.bitemporal.stateDigest, renamedOff.bitemporal.stateDigest);
  assert.equal(Object.hasOwn(off.bitemporal, 'contentKeyOrder'), false);
  assert.deepEqual(on.effective.map(e => ({ ...e, eventID: undefined })), renamedOn.effective.map(e => ({ ...e, eventID: undefined })));
  // Identifier list still reflects the actual eventIDs.
  assert.deepEqual(renamedOn.bitemporal.effectiveEventIDs, renamedOn.effective.map(e => e.eventID));

  const base = JSON.stringify(on);
  for (let i = 1; i <= 20; i++) {
    const shuffled = docWithEvents(shuffleArray(r7.epcisBody.eventList, i * 97));
    assert.equal(JSON.stringify(foldState([shuffled], { contentKeyOrder: true })), base, 'shuffle ' + i);
  }
  // A content change still changes the digest.
  const changed = structuredClone(r7);
  changed.epcisBody.eventList[0].bizStep = 'receiving';
  assert.notEqual(foldState([changed], { contentKeyOrder: true }).bitemporal.stateDigest, on.bitemporal.stateDigest);
});

test('trace, lotCooccurrence and sensorTraceAnomaly are shuffle-invariant and content-key ordered', () => {
  // trace: two same-time transformations; renaming flips eventID order but not content-key order.
  const events = [
    transformation('t-1', '2026-01-01T00:00:00Z', [ROOT], [LOT('AAA')]),
    transformation('t-2', '2026-01-01T00:00:00Z', [ROOT], [LOT('BBB')]),
    transformation('t-3', '2026-01-01T01:00:00Z', [LOT('AAA')], [LOT('BBB')]),
  ];
  const doc = docWithEvents(events);
  const contentTrace = trace(history([doc]), ROOT, undefined, { contentKeyOrder: true });
  const plainTrace = trace(history([doc]), ROOT);
  assert.ok(contentTrace.transformations.length >= 2);
  // The content key orders the two same-time transformations independently of eventID.
  assert.equal(contentTrace.transformations[0].events[0], 'urn:example:t-2');
  assert.equal(plainTrace.transformations[0].events[0], 'urn:example:t-1');
  for (let i = 1; i <= 20; i++) {
    const shuffledEvents = docWithEvents(shuffleArray(events, i * 31));
    assert.deepEqual(trace(history([shuffledEvents]), ROOT, undefined, { contentKeyOrder: true }), contentTrace, 'trace shuffle ' + i);
  }
  // Rename with reversed ID ordering: with contentKeyOrder the mapped-back trace is unchanged.
  const renamed = docWithEvents(events.map((e, i) => ({ ...e, eventID: 'urn:example:z-' + (events.length - i) })));
  const renamedOn = trace(history([renamed]), ROOT, undefined, { contentKeyOrder: true });
  const mapBack = value => JSON.parse(JSON.stringify(value).replace(/urn:example:z-(\d)/g,
    (_, n) => events[events.length - Number(n)].eventID));
  assert.deepEqual(mapBack(renamedOn), contentTrace);
  // Without contentKeyOrder renaming flips the same-time order.
  const renamedOff = trace(history([renamed]), ROOT);
  assert.notEqual(JSON.stringify(mapBack(renamedOff)), JSON.stringify(plainTrace));

  // lotCooccurrence shuffle invariance.
  const coDoc = lotCoDoc([
    transformation('c-1', '2026-12-16T09:00:00+09:00', [LOT('A'), LOT('B')]),
    transformation('c-2', '2026-12-16T09:10:00+09:00', [LOT('A'), LOT('C')]),
    transformation('c-3', '2026-12-16T09:20:00+09:00', [LOT('B')]),
  ]);
  const co = contracts.lotCooccurrence([coDoc], { contentKeyOrder: true });
  for (let i = 1; i <= 20; i++) {
    const s = docWithEvents(shuffleArray(coDoc.epcisBody.eventList, i * 13));
    assert.deepEqual(contracts.lotCooccurrence([s], { contentKeyOrder: true }), co, 'cooccurrence shuffle ' + i);
  }

  // sensorTraceAnomaly: deviceID-only difference at identical interval; order independent of input.
  const deviceA = sensorSeries(anomalyValues(), 'https://id.gs1.org/8004/4012345SENSOR992', 1000);
  deviceA.forEach(e => { e.eventTime = new Date(sensorStart + deviceA.indexOf(e) * 600000).toISOString().replace('.000Z', 'Z'); });
  const deviceB = sensorSeries(anomalyValues(), 'https://id.gs1.org/8004/4012345SENSOR991', 2000);
  const combined = [...deviceA, ...deviceB];
  const docAB = { ...cold, epcisBody: { eventList: combined } };
  const result = contracts.sensorTraceAnomaly([docAB], { contentKeyOrder: true });
  const knn = result.anomalies.filter(a => a.reason === 'KNN_DISTANCE');
  assert.equal(knn.length, 2);
  // Device 991 sorts before 992 regardless of input order.
  assert.equal(knn[0].key.deviceID.endsWith('991'), true);
  assert.equal(knn[1].key.deviceID.endsWith('992'), true);
  for (let i = 1; i <= 20; i++) {
    const shuffledDoc = { ...cold, epcisBody: { eventList: shuffleArray(combined, i * 17) } };
    const r = contracts.sensorTraceAnomaly([shuffledDoc], { contentKeyOrder: true });
    assert.deepEqual(r, result, 'sensor shuffle ' + i);
  }
  // Renaming eventIDs keeps order, scores, intervals and reasons.
  const renamedSensor = { ...cold, epcisBody: { eventList: combined.map((e, i) => ({ ...e, eventID: 'urn:uuid:bbbbbbbb-bbbb-4bbb-8bbb-' + String(i + 1).padStart(12, '0') })) } };
  const renamedResult = contracts.sensorTraceAnomaly([renamedSensor], { contentKeyOrder: true });
  const stripIds = r => JSON.stringify(r, (k, v) => ['eventID', 'eventIDs', 'evidenceEventIDs', 'nearestEventIDs'].includes(k) ? undefined : v);
  assert.equal(stripIds(renamedResult), stripIds(result));

  // Shuffling the eventList of toDocument() does not change the default result either.
  const points = anomalyValues().map((value, i) => ({ t: i * 10, value }));
  const document = bench.toDocument(points);
  const normal = contracts.sensorTraceAnomaly([document], { contentKeyOrder: true });
  const shuffledDoc = { ...document, epcisBody: { eventList: shuffleArray(document.epcisBody.eventList, 5) } };
  assert.deepEqual(contracts.sensorTraceAnomaly([shuffledDoc], { contentKeyOrder: true }), normal);
});

// ---------------------------------------------------------------------------
// 2-4 truncation monotonicity block and fixed invariants
// ---------------------------------------------------------------------------

test('truncationMonotonicity is deterministic and records observation counts', () => {
  const a = bench.benchmark();
  const b = bench.benchmark();
  assert.deepEqual(a.truncationMonotonicity, b.truncationMonotonicity);
  const t = a.truncationMonotonicity;
  assert.equal(t.schema, 'epcis/sensor-truncation-monotonicity/1.0');
  assert.ok(t.counts.checks > 0);
  assert.ok(t.counts.nonMonotone >= 0);
  assert.ok(t.counts.byParameter.prefixLength);
  assert.ok(Array.isArray(t.nonMonotoneCases));
  for (const item of t.nonMonotoneCases) {
    assert.ok(item.fixture && item.parameter && Number.isInteger(item.before) && Number.isInteger(item.after));
  }
});

test('fixed invariants hold: minCount, query counts, minPoints monotonicity and non-overlap abstention', () => {
  // lotCooccurrence: changing minCount leaves anomalies deep-equal and only narrows pairs.
  const doc = lotCoDoc([
    transformation('i-1', '2026-12-16T09:00:00+09:00', [LOT('A'), LOT('B')]),
    transformation('i-2', '2026-12-16T09:10:00+09:00', [LOT('A'), LOT('B')]),
    transformation('i-3', '2026-12-16T09:20:00+09:00', [LOT('A')]),
  ]);
  const one = contracts.lotCooccurrence([doc], { minCount: 1 });
  const two = contracts.lotCooccurrence([doc], { minCount: 2 });
  const three = contracts.lotCooccurrence([doc], { minCount: 3 });
  assert.deepEqual(one.anomalies, two.anomalies);
  assert.deepEqual(one.anomalies, three.anomalies);
  assert.ok(two.pairs.every(p => one.pairs.some(q => q.a.id === p.a.id && q.b.id === p.b.id)));
  assert.ok(three.pairs.every(p => two.pairs.some(q => q.a.id === p.a.id && q.b.id === p.b.id)));
  assert.ok(one.pairs.length >= two.pairs.length);

  // queryWindowDisclosure invariants and prefix preservation when the limit grows.
  const events = r7.epcisBody.eventList;
  const { compile } = require('../kits/full/epcis/query.cjs');
  const where3 = { orderBy: 'eventTime', orderDirection: 'ASC', eventCountLimit: 3 };
  const where5 = { orderBy: 'eventTime', orderDirection: 'ASC', eventCountLimit: 5 };
  const r3 = compile(where3)(events), r5 = compile(where5)(events);
  assert.equal(r3.length, 3);
  assert.deepEqual(r5.slice(0, 3), r3);
  const d3 = { limits: { eventCountLimit: 3 }, matchedCount: events.length, returnedCount: r3.length, truncated: true };
  const disclosure = contracts.queryWindowForQuery(where3, { matchedCount: events.length, returnedCount: r3.length, truncated: true, omittedCount: events.length - r3.length });
  assert.ok(disclosure.returnedCount <= disclosure.matchedCount);
  assert.equal(disclosure.omittedCount, disclosure.matchedCount - disclosure.returnedCount);
  assert.equal(disclosure.limits.eventCountLimit, 3);

  // sensorTraceAnomaly: increasing minPoints only moves ok -> insufficient, never back.
  const sensor = sensorDoc(anomalyValues());
  let sawOk = false, sawInsufficient = false;
  for (const minPoints of [6, 8, 10, 14, 18, 22, 26, 30]) {
    const r = contracts.sensorTraceAnomaly([sensor], { minPoints });
    if (r.insufficient) {
      sawInsufficient = true;
      assert.equal(r.series[0].status, 'insufficient');
    } else {
      assert.equal(sawInsufficient, false, 'insufficient must not return to ok as minPoints grows');
      sawOk = true;
      assert.equal(r.series[0].status, 'ok');
    }
  }
  assert.equal(sawOk && sawInsufficient, true);

  // excludeOverlappingNeighbors: true abstains on a short series.
  const short = bench.synthetic('spike', 31).points.slice(0, 6);
  const overlap = contracts.sensorTraceAnomaly([bench.toDocument(short)], { excludeOverlappingNeighbors: true });
  assert.equal(overlap.insufficient, true);
  assert.equal(overlap.anomalies.filter(a => a.reason === 'KNN_DISTANCE').length, 0);
});

// ---------------------------------------------------------------------------
// CLI flags for the new opt-in features
// ---------------------------------------------------------------------------

test('CLI exposes the v0.8.0 opt-in flags and default output stays unchanged', t => {
  const dir = tempDir(t);
  const r7File = path.join(rootDir, 'kits/full/examples/epcis/r7.json');
  const co = json(run(['contracts', 'lotCooccurrence', '--file', r7File], dir));
  assert.equal(Object.hasOwn(co, 'viaProposals'), false);
  const coAdjust = json(run(['contracts', 'lotCooccurrence', '--file', r7File, '--adjust'], dir));
  assert.equal(Object.hasOwn(coAdjust, 'viaProposals'), true);
  assert.equal(coAdjust.adjust.enabled, true);
  assert.deepEqual(coAdjust.pairs, co.pairs);

  const sensorFile = writeJson(dir, 'sensor.json', sensorDoc(anomalyValues()));
  const plainSensor = json(run(['contracts', 'sensorTraceAnomaly', '--file', sensorFile], dir));
  assert.equal(Object.hasOwn(plainSensor, 'scoreAxes'), false);
  assert.ok(plainSensor.anomalies.every(a => !Object.hasOwn(a, 'class')));
  const optSensor = json(run(['contracts', 'sensorTraceAnomaly', '--file', sensorFile,
    '--classify', '--score-axes', '--score-band-high', '500', '--score-band-medium', '100'], dir));
  assert.equal(optSensor.classification.deviation >= 1, true);
  assert.equal(optSensor.parameters.scoreAxes.enabled, true);
  assert.ok(optSensor.anomalies.filter(a => a.reason === 'KNN_DISTANCE').every(a => a.axes && a.axes.band === 'unknown'));
  const envSensor = json(run(['contracts', 'sensorTraceAnomaly', '--file', sensorFile, '--envelope'], dir));
  assert.equal(envSensor.schema, 'epcis/sensor-trace-anomaly/2.0-source-advisory');

  const q = json(run(['contracts', 'queryWindowDisclosure', '--file', r7File, '--envelope', '--budget-milestones'], dir));
  assert.equal(q.disclosure.schema, 'epcis/query-window-disclosure/2.0-source-advisory');

  const wrapped = json(run(['dte', 'wrap', '--file', r7File, '--id', 'https://example.org/c/cli8',
    '--issuer', 'did:web:example.org', '--issuer-name', 'Example', '--budget-milestones'], dir));
  assert.equal(wrapped.budget.limit, 1000);
  const credFile = writeJson(dir, 'cred.json', wrapped);
  const verified = json(run(['dte', 'verify', '--file', credFile, '--source', r7File, '--envelope', '--budget-milestones'], dir));
  assert.equal(verified.schema, 'epcis/dte-verify/3.0-source-advisory');
  assert.equal(verified.advisory.valid, true);
  const secretFile = path.join(dir, 'mask.secret');
  fs.writeFileSync(secretFile, SECRET);
  const masked = json(run(['dte', 'mask', '--file', r7File, '--envelope', '--secret-file', secretFile], dir));
  assert.equal(masked.schema, 'epcis/dte-mask/3.0-source-advisory');
  const folded = json(run(['fold', '--file', r7File, '--content-key-order'], dir));
  assert.equal(folded.stateDigest.startsWith('sha256:'), true);

  // CLI default contracts output remains byte-identical to the v0.7.0 keys.
  assert.equal(plainSensor.schema, 'epcis/sensor-trace-anomaly/1.0');
  assert.equal(Object.hasOwn(plainSensor, 'classification'), false);
});
