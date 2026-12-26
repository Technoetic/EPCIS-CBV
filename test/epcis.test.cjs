'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { compile, parameters, queryDocument } = require('../kits/full/epcis/query.cjs');
const { validateDocument } = require('../kits/full/epcis/validate.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { parseJSON, readJSON } = require('../kits/full/epcis/input.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { eventHash, identity } = require('../kits/full/epcis/hash.cjs');
const { CANONICAL, PINNED, TYPES, TERMS, instant, term } = require('../kits/full/epcis/profile.cjs');
const { parseDatabase, database } = require('../kits/full/epcis/postgres.cjs');
const { example } = require('../kits/full/epcis/cli.cjs');

const root = path.resolve(__dirname, '..');
const file = name => path.join(root, 'kits/full/examples/epcis', name + '.json');
const sample = name => readJSON(file(name));
const r7 = sample('r7'), fix = sample('r7-correction'), links = sample('links'), sensor = sample('cold-chain');
const rows = d => d.epcisBody.eventList;
const [make, , pack, remove, inspect, ship, receive, open] = rows(r7);
const [a, b] = make.outputEPCList;
const lot = make.inputQuantityList[0].epcClass;
const p = pack.parentID;
const doc = (...events) => ({ ...r7, epcisBody: { eventList: events } });
const ref = i => 'urn:example:case-' + i;
const events = (array, key = lot, at) => trace(history([doc(...array)]), key, at);
const checkEvent = e => () => validateDocument(doc(e));
const count = (q, data = rows(r7)) => compile(q)(data).length;
const run = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/epcis.cjs'), ...args],
  { encoding: 'utf8', shell: false, windowsHide: true, cwd: __dirname });

test('all five event types, versioned and canonical contexts, scalar extensions and sensor metadata', () => {
  const seen = history([r7, sensor, links]);
  assert.deepEqual([...new Set(seen.raw.map(e => e.type))].sort(), [...TYPES].sort());
  assert.deepEqual(seen.context, sensor['@context']);
  for (const url of [CANONICAL, PINNED]) {
    for (const context of [url, [url]]) assert.equal(validateDocument({ ...r7, '@context': context }).length, 8);
  }
  assert.equal(validateDocument(sensor)[0].sensorElementList[0].sensorReport[0].meanValue, 3.8);
  for (const context of [[], [PINNED, 'https://example.org/context'], [PINNED, { action: 'https://example.org/' }],
    [PINNED, { ext: 'file:///local/' }], 'https://example.org/unsafe']) {
    assert.throws(() => validateDocument({ ...r7, '@context': context }));
  }
  assert.throws(() => validateDocument({ ...sensor, '@context': PINNED }), /undeclared/);
  assert.throws(() => history([sensor, { ...sensor, '@context': [PINNED, { ext: 'https://example.org/other/' }] }]), /conflicting/);
  assert.throws(checkEvent({ ...ship, '@context': PINNED }));
});

test('GS1 modulo 10 supplements schema validation for SSCC, GTIN and GLN', () => {
  for (const id of [p, a, lot, ship.readPoint.id]) {
    assert.doesNotThrow(checkEvent({ ...ship, epcList: [id] }));
    assert.throws(checkEvent({ ...ship, epcList: [id.replace(/(\/(?:00|01|414)\/\d+)\d(?=\/|$)/,
      (_, prefix) => prefix + '3')] }), /check digit/);
  }
  assert.throws(checkEvent({ ...ship, epcList: [p.slice(0, -1) + '8'] }), /check digit/);
  assert.throws(checkEvent({ ...ship, epcList: ['https://id.gs1.org/00/1'] }), /length/);
  assert.throws(checkEvent({ ...ship, epcList: [a, a] }), /duplicate/);
  assert.throws(checkEvent({ ...ship, eventID: 'local-key' }), /URI/);
});

test('event, declaration and record clocks respect explicit zones and microseconds', () => {
  assert.equal(instant('2026-12-16T14:30:00+09:00'), instant('2026-12-16T05:30:00Z'));
  assert.equal(instant('1969-12-31T23:59:59.999999Z'), -1n);
  for (const t of ['2026-02-29T00:00:00Z', '2026-12-16T13:00:00', '2026-12-16T23:59:00+14:01',
    '2026-12-16T12:00:00.0000001Z', '2026-12-16T25:00:00Z']) assert.throws(() => instant(t));
  assert.throws(checkEvent({ ...pack, eventTimeZoneOffset: 'Z' }), /offset/i);
  assert.throws(checkEvent({ ...ship, errorDeclaration: { declarationTime: make.eventTime } }), /precedes/);
  assert.throws(checkEvent({ ...ship, recordTime: null }));
});

test('non-empty lists, physical sensor exception and distinct parent semantics', () => {
  assert.throws(checkEvent({ ...ship, action: undefined }), /action/);
  assert.throws(checkEvent({ ...ship, epcList: [] }));
  const site = { ...ship, epcList: [], sensorElementList: rows(sensor)[0].sensorElementList };
  assert.doesNotThrow(checkEvent(site));
  assert.throws(checkEvent({ ...site, readPoint: null }));
  const { parentID, ...observation } = { ...pack, action: 'OBSERVE' };
  assert.doesNotThrow(checkEvent(observation));
  assert.throws(checkEvent({ ...observation, type: 'AssociationEvent' }), /parent/);
  assert.throws(checkEvent({ ...pack, childEPCs: [] }), /children/);
  assert.throws(checkEvent({ ...pack, childEPCs: [parentID] }), /itself/);
  assert.throws(checkEvent({ ...rows(links)[1], bizTransactionList: [] }));
  assert.throws(checkEvent({ ...rows(links)[3], parentID }));
  assert.throws(checkEvent({ ...make, action: 'ADD' }));
});

test('quantities distinguish count, measure and unspecified amount', () => {
  for (const data of [{}, { quantity: 1 }, { quantity: 0.5, uom: 'KGM' }]) {
    assert.doesNotThrow(checkEvent({ ...make, inputQuantityList: [{ epcClass: lot, ...data }] }));
  }
  for (const data of [{ quantity: 0 }, { quantity: 0.5 }, { quantity: -1 }, { uom: 'KGM' },
    { quantity: 1, uom: 'kg' }, { quantity: '1' }]) {
    assert.throws(checkEvent({ ...make, inputQuantityList: [{ epcClass: lot, ...data }] }));
  }
  assert.throws(checkEvent({ ...make, outputEPCList: [] }), /input and output/);
});

test('compact and web CBV values, vocabulary errors and persistent set/unset', () => {
  assert.deepEqual(Object.values(TERMS).map(a => a.length), [41, 33, 13, 3, 2, 72, 2, 14]);
  assert.equal(term('BizStep', 'https://ref.gs1.org/cbv/BizStep-shipping'), 'shipping');
  for (const bizStep of ['manufacturing', 'https://ref.gs1.org/cbv/BizStep-manufacturing']) {
    assert.throws(checkEvent({ ...make, bizStep }));
  }
  const clear = { ...inspect, eventID: ref(9), eventTime: receive.eventTime, persistentDisposition: { unset: ['non_conformant'] } };
  assert.equal(events([...rows(r7), clear]).flags.length, 0);
  assert.throws(checkEvent({ ...clear, persistentDisposition: { set: ['active'], unset: ['active'] } }));
});

test('M1/M2 unordered and late history, with explicit evidence for each inference', () => {
  const initial = events(rows(r7));
  const reversed = events([...rows(r7)].reverse());
  assert.deepEqual(reversed, initial);
  assert.deepEqual(initial.produced, [a, b]);
  assert.deepEqual(initial.shipped, [a]);
  assert.deepEqual(initial.received, [a]);
  assert.deepEqual(initial.shipments[0].direct, []);
  assert.deepEqual(initial.shipments[0].inferred, [{ id: a, container: p, packingEvents: [pack.eventID] }]);
  assert.deepEqual(initial.flags[0], { id: b, set: ['non_conformant'], events: [inspect.eventID] });
  assert.deepEqual(initial.packaging, [{ parent: p, members: [] }]);
  assert.equal(initial.transformations[0].balance, null);
  assert.deepEqual(example().lateDelete, { before: [a, b], after: [a] });
  assert.deepEqual(events(rows(r7), lot, pack.eventTime).packaging[0].members, [a, b]);
  assert.deepEqual(events(rows(r7), lot, remove.eventTime).packaging[0].members, [a]);
  assert.equal(events(rows(r7), lot, remove.eventTime).shipments.length, 0);
  assert.equal(events(rows(r7), ref(0)).observed, false);
});

test('M3/M6 only a wholly empty DELETE clears all children, removal wins at shipment time', () => {
  const { childEPCs, ...all } = remove;
  for (const e of [all, { ...all, childEPCs: [], childQuantityList: [] }]) {
    const out = events([make, pack, e, ship]);
    assert.deepEqual(out.shipped, []);
    // Unpacking everything is ordinary work, so it is only stated. A logistic
    // unit that is shipped after it was emptied holds something nobody recorded.
    assert.equal(out.notices[0].reason, 'DELETE_ALL');
    assert.deepEqual(out.alerts.map(a => a.reason), ['NO_KNOWN_CONTENTS']);
  }
  assert.deepEqual(events([make, pack, { ...all, childQuantityList: [{ epcClass: lot }] }, ship]).shipped, [a, b]);
  assert.deepEqual(events([make, pack, { ...remove, action: 'OBSERVE' }, ship]).shipped, [a, b]);
  assert.deepEqual(events([make, pack, ship, { ...remove, eventTime: ship.eventTime }]).shipped, [a]);
  assert.deepEqual(events([make, pack, ship, { ...remove, eventTime: '2026-12-16T05:30:00.000001Z' }]).shipped, [a, b]);
  assert.equal(events([make, ...rows(links), ship]).shipments.length, 0);
  assert.deepEqual(events(rows(links), p).transactions[0].members, []);
  assert.deepEqual(events(rows(links), rows(links)[0].parentID).associations[0].members, []);
});

test('M4 quantity-only balances are decimal and unit-specific', () => {
  const q = (id, quantity, uom = 'KGM') => ({ epcClass: id, quantity, uom });
  const process = { ...make, outputEPCList: [], outputQuantityList: [q(ref(1), 1.8), q(ref(2), 0.2)] };
  const balance = e => events([e]).transformations[0].balance;
  assert.equal(balance(process).equal, true);
  assert.equal(balance({ ...process, outputQuantityList: [q(ref(1), 1.8)] }).equal, false);
  assert.equal(balance({ ...process, outputQuantityList: [q(ref(1), 2000, 'GRM')] }), null);
  assert.equal(balance({ ...process, inputQuantityList: [q(lot, 0.3)], outputQuantityList: [q(ref(1), 0.1), q(ref(2), 0.2)] }).equal, true);
});

test('M5 multiple transformation parts, rework loops and reconverging paths do not double count', () => {
  const batch = ref(12);
  const input = { ...make, transformationID: batch, outputEPCList: [] };
  const output = { ...make, eventID: ref(1), transformationID: batch, inputQuantityList: [] };
  const extra = { ...input, eventID: ref(2), inputQuantityList: [{ epcClass: ref(11) }] };
  const again = { ...make, eventID: ref(3), inputQuantityList: [], inputEPCList: [b], outputEPCList: [a] };
  const loop = { ...again, eventID: ref(4), inputEPCList: [a], outputEPCList: [b] };
  const data = [input, output, extra, again, loop, pack, remove, ship];
  assert.deepEqual(events(data).produced, [a, b]);
  assert.deepEqual(events(data).shipped, [a]);
  assert.deepEqual(events(data, a).contributingInputs, [b, lot, ref(11)].sort());
  assert.deepEqual(events(data, ref(11)).shipped, [a]);
});

test('M7 a declaration is a distinct assertion, remains queryable and cannot silently replace data', () => {
  const h = history([fix, r7, r7, fix]);
  assert.equal(h.raw.length, 10);
  assert.equal(h.effective.length, 8);
  assert.equal(h.replayed, 10);
  assert.equal(count({ EQ_bizStep: ['shipping'] }, h.raw), 3);
  assert.equal(count({ EQ_eventID: [ship.eventID] }, h.raw), 2);
  assert.equal(count({ EXISTS_errorDeclaration: 0 }, h.raw), 1);
  assert.equal(count({ EQ_correctiveEventID: [rows(fix)[1].eventID] }, h.raw), 1);
  assert.equal(count({ EQ_errorReason: ['incorrect_data'] }, h.raw), 1);
  assert.equal(count({ EQ_bizStep: ['shipping'] }, h.effective), 1);
  assert.equal(trace(h, lot).shipments[0].readPoint, rows(fix)[1].readPoint.id);
  assert.throws(() => history([r7, doc({ ...ship, action: 'ADD' })]), /different content/);
  assert.equal(history([r7, doc({ ...ship, recordTime: receive.eventTime })]).replayed, 1);
  const err = rows(fix)[0].errorDeclaration;
  const cycle = { ...rows(fix)[1], errorDeclaration: { ...err, correctiveEventIDs: [ship.eventID] } };
  assert.throws(() => history([r7, fix, doc(cycle)]), /cycle/);
  assert.throws(() => trace(history([r7, doc(rows(fix)[0])]), lot), /missing corrective/);
  assert.deepEqual(history([fix]).absentOriginals, [ship.eventID]);
});

test('exact match by role, half-open time windows, named filters and response envelope', () => {
  const simple = sample('r7-query');
  assert.equal(count(simple), 1);
  assert.equal(count({ MATCH_epcClass: [lot] }), 0);
  assert.equal(count({ MATCH_anyEPCClass: [lot] }), 1);
  assert.equal(count({ MATCH_inputEPCClass: [lot] }), 1);
  assert.equal(count({ MATCH_anyEPC: [p] }), 6);
  assert.equal(count({ MATCH_parentID: [p] }), 3);
  assert.equal(count({ MATCH_epc: [p] }), 3);
  assert.equal(count({ MATCH_outputEPC: [a, b] }), 1);
  assert.equal(count({ MATCH_epc: [a], EQ_action: ['ADD', 'OBSERVE'] }), 1);
  assert.equal(count({ EQ_persistentDisposition_set: ['non_conformant'] }), 1);
  assert.equal(count({ EQ_bizTransaction_prodorder: [make.bizTransactionList[0].bizTransaction] }), 1);
  assert.equal(count({ EQ_source_owning_party: [rows(sensor)[0].sourceList[0].source] }, rows(sensor)), 1);
  const query = parameters(new URLSearchParams({ GE_eventTime: ship.eventTime, LT_eventTime: receive.eventTime }));
  const result = queryDocument([PINNED], compile(query)(rows(r7)));
  assert.deepEqual(validateDocument(result, true), [ship]);
  assert.equal(count({ GE_recordTime: ship.eventTime }), 0);
  assert.equal(count({ LT_recordTime: receive.eventTime }, [{ ...ship, recordTime: ship.eventTime }]), 1);
  const q = { orderBy: 'eventTime', eventCountLimit: 1 };
  assert.deepEqual(compile(q)(rows(r7)), [open]);
  assert.deepEqual(compile({ ...q, orderDirection: 'ASC' })(rows(r7)), [make]);
  assert.throws(() => count({ maxEventCount: 7 }), /exceeds/);
  for (const invalid of [{ MATCH_anyEpc: [p] }, { EQ_eventID: [] }, { MATCH_epc: ['urn:epc:idpat:sgtin:123.*.*'] },
    { eventCountLimit: 1 }, { orderDirection: 'ASC' }, { ...q, maxEventCount: 4 }]) assert.throws(() => compile(invalid));
});

test('CBV 2.0 hash vectors across all five types, measured quantities and scalar extensions', () => {
  // Reviewed against 1ec22c7769c67b145c1ba67058f85d846a5714a7 of the independent
  // event hash generator. The fixtures are synthetic. See docs/epcis.md.
  const expected = JSON.parse(fs.readFileSync(path.join(__dirname, 'epcis-hashes.json'), 'utf8'));
  for (const [name, hashes] of Object.entries(expected)) {
    const x = sample(name);
    const ext = Array.isArray(x['@context']) ? x['@context'][1] : {};
    assert.deepEqual(rows(x).map(e => eventHash(e, ext).eventID),
      hashes.map(h => 'ni:///sha-256;' + h + '?ver=CBV2.0'));
  }
  assert.deepEqual(eventHash(ship), { eventID: ship.eventID, bytes: 293, matches: true });
  assert.equal(eventHash({ ...ship, recordTime: inspect.eventTime }).matches, true);
  assert.equal(eventHash({ ...ship, readPoint: receive.readPoint }).matches, false);
  assert.equal(eventHash({ ...pack, childEPCs: [b, a] }).eventID, eventHash(pack).eventID);
  assert.throws(() => eventHash(rows(fix)[0]), /reuse/);
  assert.equal(eventHash({ ...ship, eventTime: '2026-12-16T05:30:00.001001Z' }).eventID,
    eventHash({ ...ship, eventTime: '2026-12-16T05:30:00.001Z' }).eventID);
  assert.equal(identity('urn:epc:id:sgln:4012345.00011.987'), 'https://id.gs1.org/414/4012345000115/254/987');
  assert.equal(identity('urn:epc:id:pgln:0614141.00001'), 'https://id.gs1.org/417/0614141000012');
  assert.equal(identity('urn:epc:id:sgtin:9520123.045678.1001'), a);
  assert.equal(identity('urn:epc:class:lgtin:9520123.045679.R7'), lot);
});

test('lossless input checks reject duplicate keys, malformed UTF-8 and precision loss', () => {
  const parse = text => parseJSON(Buffer.from(text));
  for (const text of ['{"a":1,"\\u0061":2}', '{"one":{"b":1,"b":2}}', '{"large":9007199254740993}',
    '[0.123456789012345678901]', '[1e-999]', '"\\u0000"', '["\\uD800"]', '['.repeat(50) + ']'.repeat(50)]) {
    assert.throws(() => parse(text));
  }
  assert.throws(() => parseJSON(Buffer.from([255])), /UTF-8/);
  assert.deepEqual(parse('{"a":[{"a":1.0},{"a":0.30}],"q":"a\\\"b"}'), { a: [{ a: 1 }, { a: 0.3 }], q: 'a"b' });
});

test('PG adapter requires loopback, explicit scope and plain DSN', () => {
  assert.equal(parseDatabase('postgres://user@[::1]:5432/lab').host, '::1');
  for (const db of ['postgres://a:pass@127.0.0.1:5432/lab', 'postgresql://u@localhost:5432/lab',
    'postgres://user@127.0.0.1:5432/lab?host=x', 'postgres://u@127.0.0.1:5432/host%3Dtest',
    'postgres://user@192.0.2.1:5432/lab']) assert.throws(() => parseDatabase(db));
  assert.throws(() => database({ db: 'postgresql://u@127.0.0.1:5432/lab', plant: '0' }), /smallint/);
});

test('the built-in recall login cannot capture records or start the write-capable HTTP service', async () => {
  const readOnly = database({ db: 'postgresql://qa_recall_ro@127.0.0.1:5432/lab', plant: '10',
    pgBin: path.join(root, 'unused-bin') });
  const error = /qa_recall_ro supports query and trace only/;
  await assert.rejects(readOnly.ready({ write: true }), error);
  await assert.rejects(readOnly.capture(r7), error);
  const { listen } = require('../kits/full/epcis/http.cjs');
  await assert.rejects(listen(readOnly, { token: 'a'.repeat(48) }), error);
});

test('epcis CLI works from a separate directory, returns query envelopes and holds lossy 1.2 exports', () => {
  assert.deepEqual(JSON.parse(run('demo').stdout).recall.shipped, [a]);
  assert.equal(JSON.parse(run('validate', '--file', file('r7')).stdout).effective, 8);
  assert.equal(JSON.parse(run('trace', '--file', file('r7'), '--file', file('r7-correction'), '--root', lot).stdout)
    .shipments[0].eventID, rows(fix)[1].eventID);
  const query = run('query', '--file', file('r7'), '--where', file('r7-query'));
  assert.deepEqual(validateDocument(JSON.parse(query.stdout), true), [make]);
  const hash = run('hash', '--file', file('r7'), '--index', '5');
  assert.equal(JSON.parse(hash.stdout).matches, true);
  const legacy = run('validate', '--target', '1.2', '--file', file('links'));
  assert.equal(legacy.status, 2);
  const report = JSON.parse(legacy.stdout).lossReview;
  assert.equal(report.conversionPerformed, false);
  assert.deepEqual(report.risks[0][0], { index: 0, features: ['AssociationEvent'] });
  assert.equal(run('capture', '--file', file('r7')).status, 1);
  assert.equal(run('query', '--file', file('r7'), '--db', 'postgresql://u@127.0.0.1:5432/lab', '--plant', '10').status, 1);
  assert.equal(run('trace', '--file', file('r7'), '--root', lot, '--invalid').status, 1);
});

test('an incomplete history cannot silently give an all-clear, and unrelated roots expose no relationship lists', () => {
  const missing = events(rows(r7).filter(e => e !== pack));
  assert.equal(missing.reviewRequired, true);
  assert.ok(missing.alerts.some(e => e.reason === 'UNMATCHED_DELETE'));
  assert.ok(missing.alerts.some(e => e.reason === 'NO_KNOWN_CONTENTS'));
  const unknown = events([...rows(r7), ...rows(links)], ref(1234));
  assert.deepEqual([unknown.packaging, unknown.associations, unknown.transactions], [[], [], []]);
  assert.equal(unknown.reviewRequired, true);
  assert.equal(events(rows(r7)).reviewRequired, false);
  const changed = { ...rows(links)[1], epcList: [a], parentID: p };
  const tx = events([make, changed]);
  assert.deepEqual(tx.transactions[0].members, [p, a].sort());
  assert.deepEqual(tx.packaging, []);
});

test('mixed Digital Link and URN evidence is reconciled only for recalls, not exact queries', () => {
  const urn = 'urn:epc:id:sscc:234567.18901234567';
  const mixed = rows(r7).map(e => e === ship ? { ...ship, epcList: [urn] } : e);
  assert.deepEqual(events(mixed).shipped, [a]);
  assert.deepEqual(events(mixed).aliases, [{ from: urn, to: p }]);
  assert.equal(count({ MATCH_anyEPC: [p] }, mixed), 5);
  assert.equal(count({ MATCH_anyEPC: [urn] }, mixed), 1);
  assert.equal(eventHash(mixed[5]).matches, true);
  assert.equal(eventHash({ ...ship, epcList: [p.replace('id.gs1.org', 'id.gs1.org.example')] }).matches, true);
  assert.throws(() => eventHash({ ...ship, epcList: [p.replace('id.gs1.org', 'id.gs1.org:8443')] }));
});

test('void_shipping preserves evidence and only cancels an unambiguous outbound scan', () => {
  const voided = { ...ship, eventTime: receive.eventTime, eventID: ref('void'), bizStep: 'void_shipping' };
  const single = events([make, pack, ship, voided]);
  assert.deepEqual(single.shipped, []);
  assert.equal(single.voided[0].prior.eventID, ship.eventID);
  const multiple = events([make, pack, ship, { ...ship, eventID: ref('second') }, voided]);
  assert.equal(multiple.shipments.length, 2);
  assert.ok(multiple.alerts.some(x => x.reason === 'REVIEW_VOID_SHIPPING'));
});

test('void_shipping checks the full scan history even for unrelated cargo and mixed quantities', () => {
  const after = (e, name, time) => ({ ...e, eventTime: '2026-12-16T' + time + ':00+09:00', eventID: ref(name) });
  const repack = { ...after(pack, 'reuse', '17:20'), childEPCs: [ref('other-product')] };
  const reship = after(ship, 'reship', '17:40');
  const cancel = { ...after(ship, 'void', '18:40'), bizStep: 'void_shipping' };
  const mixed = { ...ship, quantityList: [{ epcClass: ref('other-lot'), quantity: 1 }] };
  for (const data of [
    [...rows(r7), repack, reship, cancel],
    [make, pack, remove, mixed, cancel],
    [make, pack, remove, ship, cancel, after(ship, 'tied', '18:40')],
    [make, pack, remove, ship, { ...cancel, epcList: [p, a] }],
  ]) {
    const result = events(data);
    assert.deepEqual(result.shipped, [a]);
    assert.equal(result.voided.length, 0);
    assert.ok(result.alerts.some(x => x.eventID === cancel.eventID && x.reason === 'REVIEW_VOID_SHIPPING'));
  }
  const other = { ...reship, epcList: [ref('unrelated')] };
  const ignored = events([...rows(r7), other, { ...cancel, epcList: other.epcList }]);
  assert.deepEqual(ignored.shipped, [a]);
  assert.equal(ignored.reviewRequired, false);
});

test('a grouped input logged after an output and a scan keeps potential contributions visible', () => {
  const transformationID = ref('batch');
  const output = { ...make, transformationID, inputQuantityList: [] };
  const input = { ...make, transformationID, eventTime: '2026-12-16T15:00:00+09:00',
    eventID: ref('input'), outputEPCList: [] };
  const result = events([output, pack, remove, ship, input, receive]);
  assert.deepEqual(result.shipped, [a]);
  assert.ok(result.alerts.some(x => x.reason === 'LATE_TRANSFORMATION_INPUT'));
});

test('sensor observation times cannot exceed eventTime or form an empty interval', () => {
  const testTime = mutate => {
    const d = structuredClone(sensor);
    const element = rows(d)[0].sensorElementList[0];
    mutate(element.sensorMetadata, element.sensorReport[0]);
    assert.throws(() => validateDocument(d));
  };
  testTime(meta => { meta.endTime = meta.startTime; });
  testTime(meta => { meta.endTime = '2027-01-01T00:00:00Z'; });
  testTime(meta => { meta.time = '2027-01-01T00:00:00Z'; });
  testTime((_, r) => { r.time = '2027-01-01T00:00:00Z'; });
});

test('offline HTML exercise derives each screen from the replay and refuses to overwrite', () => {
  const { createHash } = require('node:crypto');
  const { scenarios, render } = require('../kits/full/epcis/report.cjs');
  const [normal, delayed, corrected] = scenarios(r7, fix);
  assert.equal(normal[5].counts.shipped, 1);
  assert.equal(normal[7].members, 0);
  assert.equal(delayed[5].counts.shipped, 2);
  assert.equal(delayed[5].issue, true);
  assert.equal(corrected[5].dock, rows(fix)[1].readPoint.id);
  assert.deepEqual([normal[5].alerts, normal[5].notices, normal[5].lots], [[], ['NOT_SEEN_LEAVING 1'], []]);
  // The same pallet, after a lot left by amount and a load was only staged.
  const more = JSON.parse(JSON.stringify(r7)), lot = 'https://id.gs1.org/01/09506000134352/10/F1';
  rows(more)[0].outputQuantityList = [{ epcClass: lot, quantity: 50 }];
  delete rows(more)[5].epcList;
  rows(more)[5].quantityList = [{ epcClass: lot, quantity: 30 }];
  rows(more)[5].bizStep = 'shipping';
  rows(more)[6].bizStep = 'loading';
  const busy = scenarios(more, more)[0];
  assert.deepEqual([busy[5].lots, busy[5].counts.shippedLots], [['F1 30'], 1]);
  assert.deepEqual(busy[6].alerts, ['PREPARED_NOT_SHIPPED 1']);
  const html = render(r7, fix);
  assert.ok(html.indexOf('id="alerts"') < html.indexOf('id="dispatched"') && html.indexOf('id="dispatched"') < html.indexOf('id="notices"'));
  const script = /<script>([\s\S]+)<\/script>/.exec(html)[1];
  assert.ok(html.includes("script-src 'sha256-" + createHash('sha256').update(script).digest('base64') + "'"));
  assert.ok(html.includes("default-src 'none'"));
  assert.doesNotMatch(html, /<(?:script|img|link|iframe)\b[^>]*(?:src|href)=/i);
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg-epcis-html-'));
  const target = path.join(tmp, 'test.html');
  try {
    const badFile = path.join(tmp, 'changed.json');
    fs.writeFileSync(badFile, JSON.stringify(doc({ ...ship, readPoint: receive.readPoint })));
    try {
      const comparison = run('hash', '--file', badFile);
      assert.equal(comparison.status, 2);
      assert.equal(JSON.parse(comparison.stdout)[0].matches, false);
    } finally {
      fs.unlinkSync(badFile);
    }
    assert.equal(run('demo', '--out', target).status, 0);
    assert.equal(fs.readFileSync(target, 'utf8'), html);
    assert.equal(run('demo', '--out', target).status, 1);
    assert.equal(fs.readFileSync(target, 'utf8'), html);
  } finally {
    assert.equal(path.dirname(target), tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
