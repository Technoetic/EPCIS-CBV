'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { foldState } = require('../kits/full/epcis/fold.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { review, enforce } = require('../kits/full/epcis/cbv/review.cjs');
const { MeasurementType } = require('../kits/full/epcis/cbv/terms.json');
const { version, measurements } = require('../kits/full/epcis/cbv/unit-table.json');
const { toDocument } = require('../scripts/benchmark-sensor.cjs');
const r7 = require('../kits/full/examples/epcis/r7.json');
const events = r7.epcisBody.eventList;
const root = events[0].inputQuantityList[0].epcClass;
const [first, second] = events[0].outputEPCList;
const parent = events[2].parentID;
const other = 'https://id.gs1.org/00/123456789012345682';
const asOf = '2026-12-16T06:00:00Z';
const uuid = n => 'urn:uuid:1324bc58-04d9-4a70-8e21-' + String(100000000000 + n);
const doc = rows => ({ ...r7, epcisBody: { eventList: rows } });
const recorded = () => events.slice(0, 6).map(e => ({ ...e, recordTime: e.eventTime }));
function local(rows, ...args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v090-'));
  try {
    const input = path.join(dir, 'events.json');
    fs.writeFileSync(input, JSON.stringify(doc(rows)));
    return JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'),
      'trace', '--root', root, '--file', input, '--disclosure', ...args], { encoding: 'utf8' }));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

test('the README example flags missing evidence and reports two routes without double counting', () => {
  const rows = require('../kits/full/examples/epcis/r7-review.json').epcisBody.eventList;
  const r = local(rows, '--as-of-record-time', asOf, '--single-parent', '--envelope');
  assert.equal(r.counts.shipped, 2);
  assert.deepEqual(r.shipments[0].packingEvidence.routes.map(x => x.scannedPaths), [2, 1]);
  assert.equal(r.evidencePolicy.singleParent, true);
  assert.equal(r.evidencePolicy.recordWindow.unknown, 1);
  assert.equal(r.disclosure.advisory.reviewRequired, true);
  assert.equal(r.disclosure.summary.warnings, 2);
  assert.deepEqual(r.disclosure.advisory.warnings.map(x => x.code).sort(),
    ['PACKING_PARENT_CONFLICT', 'UNKNOWN_RECORD_TIME']);
  assert.equal(local(rows, '--single-parent').counts.shipped, 1);
});

test('record cutoff flags missing unpack evidence without inventing a timestamp or changing the recall set', () => {
  const rows = recorded();
  assert.equal(local(rows, '--as-of-record-time', asOf).reviewRequired, false);
  delete rows[3].recordTime;
  const r = local(rows, '--as-of-record-time', asOf, '--lead-time');
  assert.equal(r.reviewRequired, true);
  assert.deepEqual(r.shipped, [first, second]);
  assert.deepEqual(r.disclosure.warnings, [{ code: 'UNKNOWN_RECORD_TIME', impact: 'packing', count: 1 }]);
  assert.deepEqual(r.leadTime.missing, [{ node: null, reason: 'UNKNOWN_RECORD_TIME' }]);
  assert.ok(!JSON.stringify(r).includes(rows[3].eventID));
  assert.deepEqual(trace(history([doc(rows)]), root).shipped, [first]);
  const state = foldState([doc(rows)], { recordTime: asOf });
  assert.ok(!JSON.stringify(state).includes('"bizStep":"unpacking"'));
  assert.equal(trace(structuredClone(state), root).alerts.at(-1).impact, 'scope_unavailable');
  assert.equal(trace(state, root).alerts.at(-1).impact, 'packing');
});

test('known later record is hidden, catches up exactly at cutoff, and an earlier replay resolves missing time', () => {
  const rows = recorded();
  rows[3].recordTime = '2026-12-16T06:00:01Z';
  const before = local(rows, '--as-of-record-time', asOf, '--lead-time');
  assert.equal(before.reviewRequired, false);
  assert.deepEqual(before.disclosure.warnings, []);
  assert.equal(before.counts.shipped, 2);
  assert.deepEqual(before.evidencePolicy.recordWindow, { at: asOf, unknown: 0, later: 1 });
  assert.deepEqual(before.leadTime.missing, [{ node: null, reason: 'NOT_YET_RECORDED' }]);
  assert.ok(!JSON.stringify(before).includes(rows[3].eventID));
  assert.equal(local(rows, '--as-of-record-time', rows[3].recordTime).counts.shipped, 1);
  rows.push({ ...rows[3], recordTime: asOf });
  delete rows[3].recordTime;
  const replay = trace(foldState([doc(rows)], { recordTime: asOf }), root);
  assert.deepEqual(replay.shipped, [first]);
  assert.equal(replay.reviewRequired, false);
});

test('review distinguishes inspection and lineage, skips unrelated, cancelled and out-of-window records', () => {
  const rows = recorded();
  const check = (list, opts = {}) => trace(foldState([doc(list)], { recordTime: asOf, ...opts }), root);
  delete rows[4].recordTime;
  assert.equal(check(rows).counts.nonConformant, 0);
  assert.deepEqual(check(rows).alerts, [{ reason: 'UNKNOWN_RECORD_TIME', count: 1, impact: 'disposition' }]);
  assert.deepEqual(check(rows, { eventTime: rows[3].eventTime }).alerts, []);
  rows[4].epcList = ['https://id.gs1.org/01/09520123456788/21/9999'];
  assert.deepEqual(check(rows).alerts, []);
  const corrected = recorded();
  delete corrected[3].recordTime;
  corrected.push({ ...corrected[3], recordTime: asOf, errorDeclaration: { declarationTime: asOf } });
  assert.ok(!check(corrected).alerts.some(a => a.reason === 'UNKNOWN_RECORD_TIME'));
  delete rows[0].recordTime;
  assert.ok(check(rows).alerts.some(a => a.impact === 'lineage'));
});

test('other lots, unrelated corrections and reuse of an empty pallet do not suppress this lead time', () => {
  const base = recorded();
  const unrelated = { ...events[4], eventID: uuid(51), epcList: [first.replace('1001', '9999')] };
  const correction = { ...unrelated, recordTime: asOf, errorDeclaration: { declarationTime: asOf } };
  const remove = { ...base[3], eventID: uuid(52), childEPCs: [first],
    eventTime: '2026-12-16T14:31:00+09:00', recordTime: '2026-12-16T14:32:00+09:00' };
  const reuse = { ...events[2], eventID: uuid(53), childEPCs: unrelated.epcList, eventTime: '2026-12-16T14:33:00+09:00' };
  const scan = { ...events[5], eventID: uuid(54), eventTime: '2026-12-16T14:34:00+09:00' };
  for (const extra of [[unrelated], [unrelated, correction], [remove, reuse, scan]]) {
    const h = foldState([doc([...base, ...extra])], { recordTime: asOf });
    const r = trace(h, root, undefined, { leadTime: true, disclosure: true });
    assert.deepEqual(r.alerts, []);
    assert.equal(r.leadTime.complete, true);
    assert.equal(r.evidencePolicy.recordWindow.unknown, 0);
    assert.ok(!JSON.stringify(r).includes(unrelated.eventID));
  }
  const missingScan = trace(foldState([doc([...base, scan])], { recordTime: asOf }), root);
  assert.equal(missingScan.alerts[0].impact, 'shipping');
  const clear = { ...events[3], eventID: uuid(55) };
  delete clear.childEPCs;
  assert.equal(trace(foldState([doc([...base, clear])], { recordTime: asOf }), root).alerts[0].impact, 'packing');
});

function pack(extra = {}, n = 10) {
  return { ...events[2], parentID: other, childEPCs: [first], eventID: uuid(n),
    eventTime: '2026-12-16T13:28:00+09:00', ...extra };
}
function packing(adds, scanned, options = {}) {
  const scan = { ...events[5], eventID: uuid(40), epcList: scanned };
  const rows = [...events.slice(0, 5), ...adds, scan];
  return trace(history([doc(rows)]), root, undefined, { singleParent: true, packingEvidence: true, ...options });
}

test('two active parents preserve both paths independent of scan order with one shipped serial', () => {
  const a = packing([pack()], [parent, other]);
  const b = packing([pack()], [other, parent]);
  const scan = a.shipments[0], support = scan.packingEvidence;
  assert.deepEqual(scan.inferred, b.shipments[0].inferred);
  assert.deepEqual(support, b.shipments[0].packingEvidence);
  assert.deepEqual(b.shipments[0].scanned, [other, parent]);
  assert.deepEqual(a.shipped, [first]);
  assert.deepEqual(support.conflicts, [{ child: first, parents: [parent, other].sort() }]);
  assert.deepEqual(support.routes, [{ id: first, scannedPaths: 2 }]);
  assert.deepEqual(support.edges.map(x => x.eventID).sort(), [events[2].eventID, pack().eventID].sort());
  assert.equal(a.reviewRequired, true);
  const result = local([...events.slice(0, 5), pack(), { ...events[5], eventID: uuid(40) }], '--single-parent');
  assert.equal(result.disclosure.warnings[0].code, 'PACKING_PARENT_CONFLICT');
  assert.deepEqual(result.shipments[0].scanned, [parent]);
  assert.equal(result.shipments[0].packingEvidence.routes[0].scannedPaths, 1);
});

test('single-parent review is a local option, includes direct scans and ignores unrelated parents', () => {
  const a = packing([pack(), structuredClone(pack())], [parent], { singleParent: false, packingEvidence: false });
  assert.equal(a.reviewRequired, false);
  assert.equal(a.shipments[0].packingEvidence.edges.length, 2);
  const b = packing([pack()], [first]);
  assert.deepEqual(b.shipments[0].inferred, []);
  assert.equal(b.alerts[0].reason, 'PACKING_PARENT_CONFLICT');
  const unrelated = packing([pack({ childEPCs: [second] })], [parent]);
  assert.deepEqual(unrelated.shipments[0].packingEvidence.conflicts, []);
  assert.equal(unrelated.reviewRequired, false);
});

test('nested packaging, DELETE, clear, OBSERVE and association do not add a competing parent', () => {
  const nested = packing([pack({ childEPCs: [parent] })], [other]);
  assert.equal(nested.reviewRequired, false);
  assert.equal(nested.shipments[0].inferred[0].packingEvents.length, 2);
  assert.equal(nested.shipments[0].packingEvidence.routes[0].scannedPaths, 1);
  const del = { ...events[3], eventID: uuid(20), childEPCs: [first] };
  for (const clear of [false, true]) {
    if (clear) delete del.childEPCs;
    const transfer = packing([del, pack()], [other]);
    assert.equal(transfer.shipments[0].packingEvidence.edges.length, 1);
    assert.deepEqual(transfer.shipments[0].packingEvidence.conflicts, []);
  }
  for (const extra of [{ action: 'OBSERVE' }, { type: 'AssociationEvent' }]) {
    const r = packing([pack(extra)], [parent]);
    assert.deepEqual(r.shipments[0].packingEvidence.conflicts, []);
  }
});

test('cycles terminate, voided or received scans keep their own active graph', () => {
  const links = [pack({ childEPCs: [parent] }), pack({ parentID: parent, childEPCs: [other] }, 11)];
  const r = packing(links, [parent], { singleParent: false });
  assert.ok(r.alerts.some(a => a.reason === 'PACKING_CYCLE'));
  assert.equal(r.shipments[0].packingEvidence.routes[0].scannedPaths, null);
  const remove = { ...events[3], eventTime: '2026-12-16T14:31:00+09:00', eventID: uuid(31), childEPCs: [first] };
  const receipt = { ...events[5], eventID: uuid(32), eventTime: '2026-12-16T14:32:00+09:00',
    bizStep: 'receiving', epcList: [other] };
  const cancel = { ...events[5], eventID: uuid(33), eventTime: '2026-12-16T14:33:00+09:00', bizStep: 'void_shipping' };
  const rows = [...events.slice(0, 5), pack(), events[5], remove, receipt, cancel];
  const result = trace(history([doc(rows)]), root, undefined, { singleParent: true, packingEvidence: true });
  assert.equal(result.voided[0].prior.packingEvidence.conflicts.length, 1);
  assert.deepEqual(result.receipts[0].packingEvidence.conflicts, []);
  assert.equal(result.counts.shipped, 0);
  assert.equal(result.counts.received, 1);
});

function signal(minutes, values, opts = {}) {
  return sensorTraceAnomaly([toDocument(minutes.map((t, i) => ({ t, value: values[i] })))],
    { windowSize: 4, k: 2, scoreAxes: true, classify: true, ...opts });
}

test('time gap comparison is strict and removes every crossing window before scoring', () => {
  for (const gap of [1, 3, 4, 60]) {
    const t = [0, 1, 2, 3, 3 + gap, 4 + gap, 5 + gap, 6 + gap];
    for (const level of [4, 5]) {
      const r = signal(t, [4, 4, 4, 4, level, level, level, level]);
      const s = r.series[0];
      assert.equal(r.insufficient, gap > 3);
      assert.equal(s.axes.scoredWindows, gap > 3 ? 0 : 5);
      assert.equal(r.classification.dataGap, Number(gap > 3));
      if (gap > 3) {
        assert.deepEqual(s.gapAudit, { candidateWindows: 5, excludedCrossGap: 3, retainedWindows: 2, scoredWindows: 0 });
        assert.deepEqual(s.segments.map(x => x.status), ['insufficient', 'insufficient']);
        assert.deepEqual(r.anomalies.map(x => x.reason), ['TIME_GAP']);
        assert.equal(r.scoreAxes.calibrationSamples, 0);
      } else assert.ok(!s.segments);
    }
  }
});

test('window counts preserve global step alignment, even when a single window crosses multiple gaps', () => {
  const t = [0, 1, 2, 60, 61, 120, 121, 122, 123, 124, 125, 126, 127];
  for (const step of [1, 2, 3, 4, 7]) {
    const r = signal(t, t.map(() => 1), { step });
    const s = r.series[0];
    const starts = t.map((_, i) => i).filter(i => i % step === 0 && i + 4 <= t.length);
    const retained = starts.filter(i => t[i + 3] - t[i] === 3);
    assert.equal(s.segments.length, 3);
    assert.equal(s.gapAudit.retainedWindows, retained.length);
    assert.equal(s.gapAudit.excludedCrossGap, starts.length - retained.length);
    assert.equal(s.gapAudit.scoredWindows, retained.length >= 3 ? retained.length : 0);
  }
});

test('segments isolate normalization, distance, neighbors, intervals and axes with DTW and Euclidean', () => {
  const minutes = Array.from({ length: 34 }, (_, i) => i < 16 ? i : i + 60);
  const left = Array.from({ length: 16 }, (_, i) => i === 7 ? 30 : 4);
  const right = Array.from({ length: 18 }, (_, i) => i === 5 ? 4000 : 500);
  for (const distance of ['euclidean', 'dtw']) {
    for (const excludeOverlappingNeighbors of [true, false]) {
      const opts = { distance, excludeOverlappingNeighbors, threshold: 1.1, step: 2, contentKeyOrder: true };
      const a = signal(minutes, left.concat(right), opts);
      const b = signal(minutes, left.concat(right.map(x => x * 100)), opts);
      const expected = signal(minutes.slice(0, 16), left, opts);
      const boundary = a.series[0].segments[0].end;
      const matches = row => row.anomalies.filter(x => x.reason === 'KNN_DISTANCE' && x.interval.start <= boundary);
      assert.ok(matches(a).length);
      assert.deepEqual(matches(a), matches(b));
      assert.deepEqual(matches(a), matches(expected));
      for (const x of a.anomalies.filter(x => x.reason === 'KNN_DISTANCE')) {
        const side = Number(x.interval.start > boundary);
        assert.equal(Number(x.interval.end > boundary), side);
        assert.equal(x.axes.L, side ? 18 : 16);
        for (const id of [...x.evidenceEventIDs, ...x.nearestEventIDs]) assert.equal(Number(+id.slice(-12) > 16), side);
      }
    }
  }
});

test('the advisory envelope preserves short-segment uncertainty and gap audit', () => {
  const r = signal([0, 1, 2, 3, 63, 64, 65, 66], Array(8).fill(4), { envelope: true });
  assert.equal(r.advisory.insufficient, true);
  assert.equal(r.advisory.series[0].gapAudit.excludedCrossGap, 3);
  assert.equal(r.advisory.reviewRequired, true);
  assert.equal(r.advisory.anomalies[0].class, 'data_gap');
});

function measured(type, uom, i = 100) {
  const { persistentDisposition, ...base } = events[4];
  return { ...base, eventID: uuid(i), sensorElementList: [{ sensorReport: [{ type, uom, value: 4 }] }] };
}

test('all 72 CBV terms have explicitly reviewed pairs in both modes, including web URIs', () => {
  assert.deepEqual(Object.keys(measurements).sort(), Object.keys(MeasurementType).sort());
  assert.equal(Object.keys(measurements).length, 72);
  // CBV 2.0 p.58 defines light exposure (lux second), not radiation exposure.
  assert.equal(MeasurementType.Exposure, '노광량');
  assert.deepEqual(measurements.Exposure.codes, ['B64', 'B63']);
  const pairs = Object.entries(measurements).flatMap(([type, row]) => row.codes.map(c => [type, c]));
  assert.equal(pairs.length, 127);
  assert.equal(new Set(pairs.map(([, c]) => c)).size, 112);
  for (const mode of ['compliant', 'compatible']) {
    for (const prefix of ['', 'https://ref.gs1.org/voc/']) {
      const result = review([doc(pairs.map(([type, code], i) => measured(prefix + type, code, i)))], mode);
      assert.deepEqual(result.findings, []);
      assert.deepEqual(result.unitChecks, { version, checked: 127, matched: 127, unverified: 0, conflicts: 0 });
    }
  }
});

test('dimension mismatches are errors across review and enforcement, ambiguous combinations stay unverified', () => {
  for (const mode of ['compliant', 'compatible']) {
    for (const [type, unit] of [['Temperature', 'VLT'], ['Voltage', 'CEL'], ['Voltage', 'KGM'], ['Mass', 'VLT']]) {
      const event = measured(type, unit);
      const r = review([doc([event])], mode);
      assert.equal(r.valid, false);
      assert.equal(r.unitChecks.conflicts, 1);
      assert.deepEqual(r.findings.map(f => f.code), ['UnitMismatch']);
      assert.throws(() => enforce(event, {}, 'event', mode), err => err.code === 'UnitMismatch');
    }
    for (const [type, unit] of [['Temperature', 'ZZZ'], ['Torque', 'JOU'], ['Energy', 'NU'], ['Energy', 'B38'],
      ['Torque', 'B38'], ['Count', 'P1'], ['Radioactivity', 'HTZ'], ['Frequency', 'BQL']]) {
      const event = measured(type, unit);
      const r = review([doc([event])], mode);
      assert.equal(r.valid, true);
      assert.equal(r.unitChecks.unverified, 1);
      assert.deepEqual(r.findings.map(f => f.code), ['UnitNotChecked']);
      assert.doesNotThrow(() => enforce(event, {}, 'event', mode));
    }
  }
});

test('1,296 type/unit decisions account for every row in both profiles without mutating input', () => {
  let checked = 0;
  for (const mode of ['compliant', 'compatible']) {
    for (const code of ['CEL', 'KGM', 'MSK', 'P1', 'MTR', 'SEC', 'PAL', 'VLT', 'ZZZ']) {
      const input = doc(Object.keys(MeasurementType).map((type, i) => measured(type, code, i)));
      const snapshot = structuredClone(input);
      const r = review([input], mode);
      assert.deepEqual(input, snapshot);
      const u = r.unitChecks;
      assert.equal(u.checked, 72);
      assert.equal(u.matched + u.conflicts + u.unverified, u.checked);
      assert.equal(r.errors, u.conflicts);
      assert.equal(r.warnings, u.unverified);
      if (code === 'ZZZ') assert.equal(u.unverified, 72);
      if (code === 'VLT') assert.equal(u.conflicts, 71);
      checked += u.checked;
    }
  }
  assert.equal(checked, 1296);
});
