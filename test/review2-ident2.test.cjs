'use strict';

// Second review of v0.15.0: names of things. Each test has a wrong side, which
// must be seen, and a quiet side, which must stay as it is. The hash values
// come from the public reference implementation (epcis-event-hash-generator,
// commit 1ec22c7), the application identifiers from the GS1 Barcode Syntax
// Dictionary that scripts/verify-standards.py pins.
const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, keyOf, flaw } = require('../kits/full/epcis/identity.cjs');
const { inspectIdentifier, readLink, translate, PRIMARY } = require('../kits/full/epcis/digitallink.cjs');
const { eventHash } = require('../kits/full/epcis/hash.cjs');
const { validateDocument } = require('../kits/full/epcis/validate.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { blastRadius } = require('../kits/full/epcis/blast.cjs');

const HOME = 'https://id.gs1.org', SHOP = 'https://example.com', GTIN = '09521234567899', GLN = '9521234567899';
const ITEM = '/01/' + GTIN, UNIT = HOME + ITEM + '/21/A1', BOX = HOME + '/00/095212345678901235', LOT = HOME + '/01/09520000000011/10/R7';
const EXT = { ext: 'https://ns.example.com/epcis/' };
const refusal = fn => { try { fn(); } catch (e) { return e; } return null; };
let count = 0;
const event = (type, day, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-0' + day + 'T00:00:00Z', eventTimeZoneOffset: '+00:00', ...more });
const scan = (day, bizStep, epcList) => event('ObjectEvent', day, { action: 'OBSERVE', bizStep, epcList });
const pack = (day, parentID, childEPCs) => event('AggregationEvent', day, { action: 'ADD', bizStep: 'packing', parentID, childEPCs });
const doc = (...events) => ({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', EXT], type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: events } });
const plain = more => ({ type: 'ObjectEvent', eventTime: '2026-12-01T00:00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE', epcList: [UNIT], ...more });
const idOf = value => eventHash(plain({ epcList: [value] })).eventID;
const reasons = list => list.map(x => x.reason);

test('a number behind the key that is no application identifier names something else', () => {
  for (const [key, k] of [[ITEM, '2026'], [ITEM, '0001'], [ITEM, '99'], [ITEM, '30'], [ITEM, '250'], ['/8003/0' + GLN, '12'], ['/414/' + GLN, '90']]) {
    const [one, two] = [1, 2].map(n => SHOP + key + '/' + k + '/' + n);
    assert.deepEqual([keyOf(one), keyOf(two)], [one, two], one);
    const stop = refusal(() => idOf(one));
    assert.equal(stop?.code, 'Unsupported', one);
    assert.match(stop.reason, new RegExp('but: ' + k + ' .*Correct the identifier'));
    const out = trace(history([doc(scan(1, 'commissioning', [one, two]), scan(3, 'shipping', [one]))]), two);
    assert.deepEqual([out.root, out.shipped, reasons(out.alerts)], [two, [], ['UNRESOLVED_EPC_SCHEME']], one);
  }
  // A serial below such a number is not the serial of the item.
  assert.notEqual(keyOf(SHOP + ITEM + '/2026/12/21/1'), keyOf(SHOP + ITEM + '/2026/13/21/1'));
  for (const [tail, key] of [['/17/271231', ''], ['/3103/000195', ''], ['/10/L1/17/271231', '/10/L1'], ['/21/A1/99/x', '/21/A1'], ['/250/S/21/A1', '/21/A1'],
    ['/22/2A/10/L1/21/A1', '/21/A1'], ['/21/A1?2026=1', '/21/A1']]) {
    assert.equal(keyOf(SHOP + ITEM + tail), HOME + ITEM + key, tail);
    assert.equal(idOf(SHOP + ITEM + tail), idOf(HOME + ITEM + key), tail);
  }
});

test('the numbers that may stand behind a key are those of the dictionary', () => {
  // Behind an SSCC, which names one thing. Without the keys and their qualifiers.
  const ranges = '02 03 11-13 15-17 20 240-243 250 251 30 37 390n 391n 392n 393n 3940-3943 3950-3955 400 403 410-413 415 416 420-427 4300-4326 4330-4333 ' +
    '7001-7011 7020-7023 703n 7041 710-717 723n 7240-7242 725n 8001 8002 8005 8007-8009 8012-8014 8020 8026 8030 8040-8043 8110-8112 8200 90-99 ' +
    ('310 311 312 313 314 315 316 320 321 322 323 324 325 326 327 328 329 330 331 332 333 334 335 336 337 340 341 342 343 344 345 346 347 348 349 ' +
    '350 351 352 353 354 355 356 357 360 361 362 363 364 365 366 367 368 369').replace(/3\d\d/g, x => x + '0-' + x + '5');
  const wanted = ranges.split(' ').flatMap(x => {
    const [from, to = from] = x.includes('n') ? [x.replace('n', '0'), x.replace('n', '9')] : x.split('-');
    return Array.from({ length: to - from + 1 }, (_, i) => String(Number(from) + i).padStart(from.length, '0'));
  }).sort();
  const all = [2, 3, 4].flatMap(n => Array.from({ length: 10 ** n }, (_, i) => String(i).padStart(n, '0')));
  assert.deepEqual(all.filter(k => !PRIMARY.includes(k) && !readLink(BOX + '/' + k + '/271231').problem).sort(), wanted);
});

test('a serial, lot or extension that is spelled like a short name stays what it is', () => {
  // The IDs of the reference implementation for /21/lot and /21/10.
  const e = v => eventHash({ type: 'ObjectEvent', action: 'ADD', bizStep: 'commissioning', eventTime: '2026-01-02T00:00:00Z', eventTimeZoneOffset: '+00:00',
    epcList: [HOME + ITEM + '/21/' + v], readPoint: { id: HOME + '/414/' + GLN } }).eventID.slice(14, 22);
  assert.deepEqual([e('lot'), e('10')], ['f84c0784', '80a22466']);
  for (const name of ['gtin', 'itip', 'cpid', 'gln', 'party', 'gsrnp', 'gsrn', 'gcn', 'sscc', 'gdti', 'ginc', 'gsin', 'grai', 'giai', 'cpv', 'lot', 'ser']) {
    for (const [tail, urn] of [[ITEM + '/21/', 'urn:epc:id:sgtin:9521234.056789.'], [ITEM + '/10/', 'urn:epc:class:lgtin:9521234.056789.'],
      [ITEM + '/235/', 'urn:epc:id:upui:9521234.056789.'], ['/414/' + GLN + '/254/', 'urn:epc:id:sgln:9521234.56789.']]) {
      assert.equal(idOf(HOME + tail + name), idOf(urn + name), tail + name);
      assert.equal(keyOf(SHOP + tail + name), HOME + tail + name);
    }
    assert.equal(keyOf(SHOP + ITEM + '/10/' + name + '/21/' + name), HOME + ITEM + '/21/' + name);
  }
  // At the place of an application identifier a short name is one, for the
  // hash, for the reports and for dl alike.
  for (const [short, key] of [['/gtin/' + GTIN + '/lot/ser/ser/lot', ITEM + '/21/lot'], ['/gtin/' + GTIN + '/ser/A1', ITEM + '/21/A1'], ['/gtin/' + GTIN + '/lot/L1', ITEM + '/10/L1'],
    ['/party/' + GLN, '/417/' + GLN], ['/gln/' + GLN + '/254/D1', '/414/' + GLN + '/254/D1'], ['/sscc/095212345678901235', '/00/095212345678901235'], ['/party/acme' + ITEM, ITEM]]) {
    assert.deepEqual([keyOf(SHOP + short), translate(SHOP + short, { to: 'dl' }).digitalLink], [HOME + key, HOME + key], short);
    if (!short.includes('acme')) assert.equal(idOf(SHOP + short), idOf(HOME + key), short);
  }
  assert.equal(keyOf(SHOP + '/party/acme'), SHOP + '/party/acme');
});

test('goods packed under an address that nobody can read are asked about, company addresses are not', () => {
  const run = (name, more = []) => {
    const d = doc(event('TransformationEvent', 1, { inputQuantityList: [{ epcClass: LOT, quantity: 1 }], outputEPCList: [UNIT] }), pack(2, BOX, [name]), scan(3, 'shipping', [BOX, ...more]));
    const t = trace(history([d]), LOT), b = blastRadius([d], { root: LOT });
    return [t.shipped.length, reasons(t.alerts), reasons(t.notices), [...b.alerts, ...b.notices].map(x => x.reason)];
  };
  const unread = 'UNRESOLVED_EPC_SCHEME', dark = 'UNREADABLE_IDENTIFIER';
  for (const tail of ['/01/09521234567890/21/A1', ITEM + '/21/A1/info', ITEM + '/2026/1', ITEM + '/21/..', '/gtin/09521234567890/ser/A1', '/01/09521234567890', '/00/095212345678901234', '/414/' + GLN + '/dock/1']) {
    assert.deepEqual(run(SHOP + tail), [0, [unread], ['NOT_SEEN_LEAVING'], [dark]], tail);
    assert.equal(flaw(SHOP + tail).sure, false);
    // Where the goods are seen leaving, nothing is missing.
    assert.deepEqual(run(SHOP + tail, [UNIT]), [1, [], [unread], [dark]], tail);
  }
  for (const tail of [ITEM + '/21/A1', '/gtin/' + GTIN + '/ser/A1', '/shop/7' + ITEM + '/10/L/21/A1?17=271231']) assert.deepEqual(run(SHOP + tail), [1, [], [], []], tail);
  for (const tail of ['/room/401/A1', '/401/21/7', '/orders/2026/12/000017', '/orders/202612260001', '/8004/pump-1', '/8010/line3', '/lot/A7/unit/3', '/01/12/2026', '/01/20261226',
    '/line/01/202612260001/op/30', '/process/01/20261226153000', '/party/acme/7', '/party/1234567890/unit/3', '/item/123456789012345', '/00/1', '/00/202612260001/7', '/414/gate-3',
    '/gtin-list/7', '/machine/8004/202612260001/op/10', '/p?ref=/01/09521234567890/21/x', '/a/../b', '/', '']) {
    assert.deepEqual(run(SHOP + tail), [0, [], ['NOT_SEEN_LEAVING'], []], tail);
    assert.equal(flaw(SHOP + tail), null, tail);
  }
  assert.deepEqual(run('urn:uuid:3f2504e0-4f89-41d3-9a0c-0305e82c3301')[1], []);
});

test('goods named by a company throughout raise no alert, a slip in a number does', () => {
  const RAW = SHOP + '/lots/R-7', reasonsOf = r => reasons(r.alerts);
  const run = (names, left, root = RAW) => {
    const d = doc(event('TransformationEvent', 1, { inputQuantityList: [{ epcClass: RAW, quantity: 1 }], outputEPCList: names }), pack(2, BOX, left), scan(3, 'shipping', [BOX]));
    const t = trace(history([d]), root), b = blastRadius([d], { root });
    return [t.shipped.length, reasonsOf(t), reasonsOf(b)];
  };
  const unread = 'UNRESOLVED_EPC_SCHEME', dark = 'UNREADABLE_IDENTIFIER';
  // Names of the company behind a valid key: complete when each one left.
  for (const tail of [ITEM + '/units/', '/01/9521234567899/units/', ITEM + '/2026/', '/gln/' + GLN + '/dock/', '/giai/9521234ABC/part/']) {
    const [one, two] = [1, 2].map(n => SHOP + tail + n);
    assert.deepEqual(run([one, two], [one, two]), [2, [], []], tail);
    assert.deepEqual(run([one, two], [one, two], one), [1, [], []], tail);
    assert.deepEqual(run([one, two], [one]), [1, [unread], []], tail);
    assert.deepEqual(run([one, two], [one], two), [0, [unread], []], tail);
  }
  // The unit left under its plain name, and nobody can see that it is the same.
  assert.deepEqual(run([SHOP + ITEM + '/21/A1/passport'], [UNIT]), [0, [unread], []]);
  // A number that breaks its own rule is a slip, also when it was shipped.
  for (const tail of ['/01/9521234567890', '/01/19521234567890', '/01/09521234567890/21/A1', ITEM + '/21/' + '9'.repeat(21), ITEM + '/30/5']) assert.deepEqual(run([SHOP + tail], [SHOP + tail]), [1, [unread], [dark]], tail);
  // Units of a numbered machine or station, numbered by date and time.
  for (const tail of ['/machine/402/202612260001', '/station/253/2026122600017', '/room/414/20261226153000', '/cell/417/261226000123', '/line/8017/202612260001', '/line/01/2026122600013',
    '/line/01/1766707200001', '/00/2026122615300000']) {
    assert.deepEqual(run([SHOP + tail], [SHOP + tail]), [1, [], []], tail);
    assert.deepEqual(run([SHOP + tail], [SHOP + '/other/1']), [0, [], []], tail);
  }
});

test('an unread name of another item is no reason to ask, in every spelling of the item', () => {
  const other = '09520000000028';
  for (const [tail, asked] of [['/01/' + other, false], ['/01/' + other.slice(1), false], ['/gtin/' + other, false], [ITEM, true], ['/gtin/' + GTIN, true]]) {
    const name = SHOP + tail + '/unit/7';
    const d = doc(event('TransformationEvent', 1, { inputQuantityList: [{ epcClass: LOT, quantity: 1 }], outputEPCList: [UNIT] }), pack(2, BOX, [name]), scan(3, 'shipping', [BOX]));
    assert.deepEqual(reasons(trace(history([d]), LOT).alerts), asked ? ['UNRESOLVED_EPC_SCHEME'] : [], tail);
  }
});

test('a field or term that this version does not read is named, with what to write', () => {
  const both = more => [refusal(() => eventHash(plain(more), EXT)), refusal(() => validateDocument(doc(event('ObjectEvent', 1, plain(more)))))];
  for (const [more, at, write] of [[{ action: 'ADD', ilmd: { 'cbvmda:lotNumber': 'L77' } }, '.ilmd.cbvmda:lotNumber', 'ext:lotNumber'],
    [{ action: 'ADD', ilmd: { 'gs1:hasBatchLotNumber': 'L77' } }, '.ilmd.gs1:hasBatchLotNumber', 'ext:hasBatchLotNumber'], [{ 'gs1:x': 1 }, '.gs1:x', 'ext:x']]) {
    for (const e of both(more)) assert.deepEqual([e.code, e.path.endsWith(at), e.reason.endsWith('write ' + write)], ['Unsupported', true, true], at);
  }
  for (const [more, at, word] of [[{ bizStep: 'urn:epcglobal:cbv:bizstep:commissioning' }, '.bizStep', 'Write commissioning,'], [{ disposition: 'urn:epcglobal:cbv:disp:active' }, '.disposition', 'Write active,']]) {
    for (const e of both(more)) assert.deepEqual([e.code, e.path.endsWith(at), e.reason.includes(word)], ['InvalidInput', true, true], at);
  }
  // The rest is wrong, as before, or accepted, as before.
  for (const more of [{ 'nope:x': 1 }, { action: 'ADD', ilmd: { lotNumber: 'L' } }, { quantityList: [{ epcClass: LOT, 'gs1:x': 1 }] }, { bizStep: 'urn:epcglobal:cbv:disp:active' }]) {
    for (const e of both(more)) assert.equal(e.code, 'InvalidInput', JSON.stringify(more));
  }
  for (const more of [{ action: 'ADD', ilmd: { 'ext:lotNumber': 'L77' } }, { bizStep: 'commissioning' }, { bizStep: 'https://ref.gs1.org/cbv/BizStep-commissioning' }]) assert.deepEqual(both(more), [null, null]);
});

test('a value of one or two full stops is refused in both directions with the true reason', () => {
  for (const v of ['.', '..']) {
    for (const [urn, tail] of [['urn:epc:id:sgtin:9521234.056789.', ITEM + '/21/'], ['urn:epc:class:lgtin:9521234.056789.', ITEM + '/10/'], ['urn:epc:id:sgln:9521234.56789.', '/414/' + GLN + '/254/']]) {
      for (const value of [urn + v, HOME + tail + v, SHOP + tail + v, SHOP + tail + v.replaceAll('.', '%2E')]) {
        const seen = inspectIdentifier(value, { gcpLength: 7 });
        assert.deepEqual([seen.ok, /only "\." or "\.\."/.test(seen.reason), keyOf(value)], [false, true, value]);
      }
      assert.match(refusal(() => idOf(urn + v)).reason, /only "\." or "\.\."/);
    }
  }
  for (const v of ['...', '.x', 'x.', 'A.1..B']) {
    const { digitalLink, ok } = inspectIdentifier('urn:epc:id:sgtin:9521234.056789.' + v);
    assert.deepEqual([ok, digitalLink, describe(digitalLink).key], [true, HOME + ITEM + '/21/' + v, digitalLink]);
  }
  assert.equal(keyOf('urn:epc:id:grai:9521234.56789..'), HOME + '/8003/0' + GLN + '.');
});
