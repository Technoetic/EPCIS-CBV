'use strict';

// Event Hash ID of CBV 2.0 section 8.9.2. test/vectors/README.md says where
// the expected hashes come from: none of them was computed by this repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { eventHash, preHash } = require('../kits/full/epcis/hash.cjs');
const cli = require('../kits/full/epcis/cli.cjs');

const vectors = path.join(__dirname, 'vectors/event-hash');
const read = name => JSON.parse(fs.readFileSync(path.join(vectors, name), 'utf8'));
const hashOf = text => 'ni:///sha-256;' + createHash('sha256').update(text).digest('hex') + '?ver=CBV2.0';
const declared = doc => Object.assign({}, ...[].concat(doc['@context']).filter(x => x && typeof x === 'object'));
const listed = doc => doc.epcisBody.eventList || doc.epcisBody.queryResults?.resultsBody?.eventList || [doc.epcisBody.event];

const ext = { ext: 'https://ns.example.com/epcis/' };
const NS = '{https://ns.example.com/epcis/}';
const ITEM = 'https://id.gs1.org/01/09521234567899/21/1001';
const base = { type: 'ObjectEvent', eventID: 'urn:uuid:3f2504e0-4f89-41d3-9a0c-0305e82c3301', eventTime: '2026-12-01T10:00:00.000+09:00',
  eventTimeZoneOffset: '+09:00', action: 'OBSERVE', epcList: [ITEM], bizStep: 'shipping', readPoint: { id: 'https://id.gs1.org/414/9521234567899' } };
const HEAD = 'eventType=ObjectEventeventTime=2026-12-01T01:00:00.000ZeventTimeZoneOffset=+09:00epcListepc=' + ITEM +
  'action=OBSERVEbizStep=https://ref.gs1.org/cbv/BizStep-shippingreadPointid=https://id.gs1.org/414/9521234567899';
const tail = (patch, prefixes = ext) => {
  const text = preHash({ ...base, ...patch }, prefixes);
  assert.ok(text.startsWith(HEAD), text);
  return text.slice(HEAD.length);
};
const sensors = (...sensorReport) => ({ sensorElementList: [{ sensorReport }] });
const SPEED = 'sensorElementsensorReporttype=https://ref.gs1.org/voc/Speed';
const refused = (patch, at, prefixes = ext) => assert.throws(() => preHash({ ...base, ...patch }, prefixes),
  e => e.code === 'Unsupported' && e.path === at && e.reason.length > 10, at);

test('the published hashes of the reference implementation come out for its own examples', () => {
  let events = 0;
  for (const [name, hashes] of Object.entries(read('expected.json'))) {
    const doc = read('documents/' + name);
    listed(doc).forEach((event, i) => assert.equal(hashOf(preHash(event, declared(doc))), hashes[i], name + ' event ' + i));
    events += hashes.length;
  }
  assert.equal(events, 48);
  const same = listed(read('equal.json')).map(e => preHash(e, declared(read('equal.json'))));
  assert.equal(new Set(same).size, 1);
});

test('generated events have the hash that the reference implementation computed for them', () => {
  const rows = read('generated.json');
  assert.equal(rows.length, 60);
  rows.forEach((x, i) => assert.equal(hashOf(preHash(x.event, x.ext)), x.hash, 'row ' + i));
});

test('extensions in every place and identifiers in every field count', () => {
  const rows = read('findings.json');
  for (const x of rows) {
    assert.equal(preHash(x.event, x.ext), x.preHash, x.name);
    assert.equal(hashOf(x.preHash), x.hash, x.name);
  }
  const of = name => rows.find(x => x.name === name).hash;
  const places = rows.filter(x => /extension$|^no |everywhere/.test(x.name));
  assert.equal(places.length, 8);
  assert.equal(new Set(places.map(x => x.hash)).size, 8);
  // The same extension in a read point and in the event itself is not the same event.
  assert.notEqual(of('event extension'), of('readPoint extension'));
  assert.equal(of('extension value as an SGTIN URN'), of('extension value as a custom Digital Link'));
  assert.equal(of('transformationID as a GDTI URN'), of('transformationID on a custom domain'));
  assert.equal(of('epcList on a custom domain'), of('no extension'));
});

test('the order of fields, list members and white space does not change the hash', () => {
  const reverse = x => Array.isArray(x) ? x.map(reverse).reverse()
    : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, reverse(v)]))
      : typeof x === 'string' ? ' ' + x + '\t' : x;
  for (const x of read('findings.json')) {
    const turned = { ...reverse(x.event), type: x.event.type };
    assert.equal(preHash(turned, x.ext), x.preHash, x.name);
  }
});

test('numbers and times have one spelling', () => {
  for (const [value, text] of [[4.5, '4.5'], ['4.50', '4.5'], ['004', '4'], ['+4', '4'], ['.5', '0.5'], ['5.', '5'], [-0.5, '-0.5'],
    ['-0.50', '-0.5'], [0, '0'], ['0.0', '0'], [1e-7, '0.0000001'], [1.25e-9, '0.00000000125'], [9007199254740991, '9007199254740991'],
    ['12345678901234567890.5', '12345678901234567890.5'], [true, 'true'], ['true', 'true'], ['1.2.3', '1.2.3'], ['4 5', '4 5']]) {
    assert.equal(tail({ 'ext:n': value }), NS + 'n=' + text, JSON.stringify(value));
  }
  for (const value of [2 ** 53, -0, '-0', '1e3', '1_000', '\u0661', '0.12345678901234567890123456789']) refused({ 'ext:n': value }, 'ext:n');
  for (const [value, text] of [['2026-12-01T01:00:00Z', '00.000'], ['2026-12-01T01:00:00.1Z', '00.100'], ['2026-12-01T01:00:00.1234Z', '00.123'],
    ['2026-12-01T01:00:00.1235Z', '00.124'], ['2026-12-01T10:00:00.12349999+09:00', '00.123'], ['2026-12-01T00:59:59.9995Z', '00.000']]) {
    assert.match(preHash({ ...base, eventTime: value }, ext), new RegExp('eventTime=2026-12-01T01:00:' + text.replace('.', '\\.') + 'Z'), value);
  }
  refused({ eventTime: '2026-12-01T01:00:00' }, 'eventTime');
});

test('the text of the standard wins where the reference implementation does something else', () => {
  const epc = value => /epcListepc=(.*?)action=/.exec(preHash({ ...base, epcList: [value] }, ext))[1];
  // Rule 14: every CBV URN becomes a web URI, component included.
  assert.equal(tail(sensors({ type: 'Speed', value: 1, component: 'urn:epcglobal:cbv:comp:x' })),
    SPEED + 'value=1component=https://ref.gs1.org/cbv/Comp-x');
  // Rule 15 is about standard fields. An extension value stays what it is.
  assert.equal(tail({ 'ext:note': 'receiving' }), NS + 'note=receiving');
  // Rule 16 has no exception for a company prefix of 12 digits.
  assert.equal(epc('urn:epc:id:grai:952123456789..1234'), 'https://id.gs1.org/8003/095212345678991234');
  // Rule 17: replace a custom domain, keep only the listed qualifiers.
  assert.equal(epc('HTTPS://EXAMPLE.COM/shop/01/09521234567899/21/A%2F1?17=271231'), 'https://id.gs1.org/01/09521234567899/21/A%2F1');
  assert.equal(epc(ITEM + '/99/x'), ITEM);
});

test('a value that is no GS1 identifier is left alone', () => {
  for (const value of ['https://example.com/orders/1001', 'https://example.com/401/login', 'urn:example:thing:1', 'a note: with colon', 'https://example.org/a b']) {
    assert.equal(tail({ 'ext:v': value }), NS + 'v=' + value);
  }
});

test('left out: the ID, the record time, certification info and comments', () => {
  assert.equal(tail({ eventID: hashOf('x'), recordTime: '2026-12-02T00:00:00Z', certificationInfo: 'https://example.org/c', 'rdfs:comment': 'x' }), '');
});

test('repeated, nested and empty extensions', () => {
  assert.equal(tail({ 'ext:v': ['b', 'a'] }), NS + 'v=a' + NS + 'v=b');
  assert.equal(tail({ 'ext:v': { 'ext:b': 1, 'ext:a': { 'ext:c': 'x' } } }), NS + 'v' + NS + 'a' + NS + 'c=x' + NS + 'b=1');
  assert.equal(tail({ 'ext:v': '' }), NS + 'v');
  assert.equal(tail({ ilmd: { 'ext:lot': 'L1' } }), 'ilmd' + NS + 'lot=L1');
});

test('what has no agreed canonical form is refused, with the field', () => {
  refused({ 'other:v': 1 }, 'other:v');
  refused({ colour: 'red' }, 'colour');
  refused({ 'ext:v': null }, 'ext:v');
  refused({ 'ext:v': [[1]] }, 'ext:v[0]');
  refused({ 'ext:itemList': ['a'] }, 'ext:itemList');
  refused({ readPoint: { ...base.readPoint, 'ext:v': { 'other:w': 1 } } }, 'readPoint.ext:v.other:w');
  refused({ bizStep: 'ext:own-step' }, 'bizStep');
  refused({ bizStep: 'in_transit' }, 'bizStep');
  refused({ epcList: [ITEM, 'https://id.gs1.org/01/09521234567890/21/1'] }, 'epcList[1]');
  refused({ epcList: ['urn:epc:id:sgtin:9521234.05678.1'] }, 'epcList[0]');
  refused({ epcList: [ITEM + '#part'] }, 'epcList[0]');
  refused({ epcList: ['https://id.gs1.org/01/09521234567899/21/%28a%29'] }, 'epcList[0]');
  refused({ sensorElementList: [{ sensorReport: [{ type: 'Speed', 'ext:v': 1 }] }] }, 'sensorElementList[0].sensorReport[0]', { ext: 'urn:example:ns' });
  refused({ 'ext:v': 1 }, '@context.gs1', { ...ext, gs1: 'https://example.org/' });
});

test('eventHash refuses a declaration and judges only IDs it can recompute', () => {
  const own = eventHash(base).eventID;
  assert.equal(own, 'ni:///sha-256;' + createHash('sha256').update(HEAD).digest('hex') + '?ver=CBV2.0');
  assert.equal(eventHash({ ...base, eventID: own }).matches, true);
  assert.equal(eventHash({ ...base, eventID: own.toUpperCase().replace('NI:///SHA', 'ni:///sha') }).matches, true);
  assert.equal(eventHash({ ...base, eventID: own, action: 'ADD' }).matches, false);
  assert.equal(eventHash(base).matches, null);
  assert.throws(() => eventHash({ ...base, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z' } }),
    e => e.code === 'Unsupported' && e.path === 'errorDeclaration');
});

test('the hash command reports every event and keeps its exit codes apart', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-hash-'));
  const file = path.join(folder, 'events.json');
  const printed = [];
  t.mock.method(console, 'log', text => printed.push(text));
  const before = process.exitCode;
  const hash = async (events, ...more) => {
    fs.writeFileSync(file, JSON.stringify({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', ext],
      type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-26T00:00:00Z', epcisBody: { eventList: events } }));
    process.exitCode = 0;
    await cli.run(['hash', '--file', file, ...more]);
    return [process.exitCode, JSON.parse(printed.pop())];
  };
  const good = { ...base, eventID: eventHash(base).eventID };
  const changed = { ...good, action: 'ADD' };
  const odd = { ...base, eventID: 'urn:uuid:3f2504e0-4f89-41d3-9a0c-0305e82c3302', 'ext:itemList': 'x' };
  const declaration = { ...good, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'did_not_occur' } };
  try {
    const [status, rows] = await hash([good, base, odd, declaration]);
    assert.equal(status, 3);
    assert.deepEqual(rows.map(x => [x.index, x.status]), [[0, 'match'], [1, 'no-hash-id'], [2, 'unsupported'], [3, 'declaration']]);
    assert.deepEqual([rows[0].matches, rows[1].matches, rows[2].path], [true, null, 'ext:itemList']);
    const worse = await hash([good, changed, odd]);
    assert.deepEqual([worse[0], worse[1].map(x => x.status)], [2, ['match', 'mismatch', 'unsupported']]);
    assert.equal((await hash([good, base]))[0], 0);
    assert.deepEqual((await hash([good, declaration], '--index', '1')).map(x => x.status || x), [3, 'declaration']);
    const foreign = await hash([{ ...good, eventID: good.eventID.replace('CBV2.0', 'CBV2.1') }]);
    assert.deepEqual([foreign[0], foreign[1][0].status, foreign[1][0].path], [3, 'unsupported', 'eventID']);
  } finally {
    process.exitCode = before;
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
