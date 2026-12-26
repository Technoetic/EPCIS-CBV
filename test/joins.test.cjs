'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, keyOf } = require('../kits/full/epcis/identity.cjs');
const { read, step, met, things } = require('../kits/full/epcis/joins.cjs');

const at = h => '2026-12-01T' + String(h).padStart(2, '0') + ':00:00Z';
const G = '09521234543213', S = n => 'https://id.gs1.org/01/' + G + '/21/' + n, L = n => 'https://id.gs1.org/01/' + G + '/10/' + n;
const PALLET = 'https://id.gs1.org/00/095212345678901235';
let n = 0;
const ev = (type, hour, more) => ({ eventID: 'urn:uuid:' + String(++n).padStart(4, '0'), type, eventTime: at(hour), ...more });
const pack = (hour, action, parentID, childEPCs, childQuantityList) => ev('AggregationEvent', hour,
  { action, parentID, ...(childEPCs ? { childEPCs } : {}), ...(childQuantityList ? { childQuantityList } : {}) });

test('every spelling of one GS1 identifier has one key', () => {
  const same = (key, ...values) => { for (const v of values) assert.equal(keyOf(v), key, v); };
  same(S('A1'), S('A1'), 'http://id.gs1.org/01/' + G + '/21/A1', 'urn:epc:id:sgtin:9521234.054321.A1',
    'https://example.com/01/' + G + '/21/A1', 'https://example.com/some/shop/01/' + G + '/22/2A/10/L1/21/A1?17=271231&x=1',
    'https://example.com/01/9521234543213/21/A1');
  same(L('L1'), 'urn:epc:class:lgtin:9521234.054321.L1', 'https://brand.example/01/' + G + '/10/L1?3103=000195');
  same('https://id.gs1.org/01/' + G, 'urn:epc:idpat:sgtin:9521234.054321.*', 'https://brand.example/01/' + G);
  same('https://id.gs1.org/414/9521321000018', 'urn:epc:id:sgln:9521321.00001.0', 'https://id.gs1.org/414/9521321000018/254/0');
  same('https://id.gs1.org/8003/09521234000037X9', 'urn:epc:id:grai:9521234.00003.X9');
  same('https://id.gs1.org/8003/09521234000037', 'urn:epc:idpat:grai:9521234.00003.*');
  same(PALLET, 'urn:epc:id:sscc:9521234.0567890123', 'https://carrier.example/track/00/095212345678901235');
  same(S('a%2Fb%21'), 'urn:epc:id:sgtin:9521234.054321.a%2Fb!', 'https://example.com/01/' + G + '/21/a%2Fb!');
});

test('levels, items, lots and containers are told apart', () => {
  const pick = (v, ...keys) => keys.map(k => describe(v)[k]);
  assert.deepEqual(pick(S('A1'), 'scheme', 'level', 'holds'), ['sgtin', 'instance', 'no']);
  assert.deepEqual(pick('https://x.example/01/' + G + '/10/L1/21/A1', 'key', 'lot', 'item'),
    [S('A1'), L('L1'), 'https://id.gs1.org/01/' + G]);
  assert.deepEqual(pick(L('L1'), 'scheme', 'level', 'lot'), ['lgtin', 'lot', L('L1')]);
  assert.deepEqual(pick('https://id.gs1.org/01/' + G, 'level', 'lot'), ['class', null]);
  assert.deepEqual(pick(PALLET, 'scheme', 'level', 'holds'), ['sscc', 'instance', 'always']);
  assert.deepEqual(pick('urn:epc:id:grai:9521234.00003.X9', 'level', 'holds'), ['instance', 'maybe']);
  assert.deepEqual(pick('urn:epc:idpat:grai:9521234.00003.*', 'level'), ['class']);
  assert.deepEqual(pick('urn:epc:id:sgtin:9521234.154321.7', 'holds'), ['maybe']);
  assert.deepEqual(pick('urn:epc:id:bic:CSQU3054383', 'key', 'level', 'holds', 'problem'),
    ['urn:epc:id:bic:CSQU3054383', 'instance', 'always', null]);
});

test('a private address is left alone, and a broken GS1 identifier says so', () => {
  for (const v of ['https://example.com/obj/00/7', 'https://example.com/01/09521234543214/21/A1', 'urn:uuid:1234', 'https://example.com/01']) {
    assert.deepEqual([describe(v).key, describe(v).gs1, describe(v).problem], [v, false, null], v);
  }
  for (const v of ['https://id.gs1.org/01/09521234543214/21/A1', 'urn:epc:id:sgtin:9521234.5432.A1', 'urn:epc:idpat:sgtin:9521234.*.*',
    'https://id.gs1.org/shop/01/' + G]) {
    assert.equal(describe(v).key, v);
    assert.ok(describe(v).problem, v);
  }
});

test('events with one transformationID are one process, whatever their spelling', () => {
  const id = 'https://id.gs1.org/253/9521321000018X1';
  const r = read([
    ev('TransformationEvent', 1, { transformationID: 'https://example.com/253/9521321000018X1', inputQuantityList: [{ epcClass: 'urn:epc:class:lgtin:9521234.054321.RAW', quantity: 5, uom: 'KGM' }] }),
    ev('TransformationEvent', 3, { transformationID: id, outputEPCList: [S(1), S(2)] }),
    ev('TransformationEvent', 4, { outputEPCList: [S(3)] }),
  ]);
  assert.equal(r.processes.size, 2);
  const p = r.processes.get('process:' + id);
  assert.deepEqual(p.inputs.map(x => [x.key, x.quantity, x.uom, x.serial]), [[L('RAW'), 5, 'KGM', false]]);
  assert.deepEqual(p.outputs.map(x => x.key), [S(1), S(2)]);
  assert.equal(r.aliases.find(a => a.from.startsWith('urn:epc:class')).to, L('RAW'));
});

test('a container used as an input brings what was in it at that time', () => {
  const crate = 'urn:epc:id:grai:9521234.00003.X9', key = keyOf(crate);
  const r = read([
    pack(1, 'ADD', crate, [S(1), S(2)], [{ epcClass: L('B'), quantity: 10 }]),
    pack(2, 'DELETE', crate, [S(2)]),
    pack(3, 'ADD', PALLET, [crate]),
    ev('TransformationEvent', 4, { inputEPCList: [PALLET], outputEPCList: [S(9)] }),
    pack(5, 'ADD', crate, [S(7)]),
  ]);
  const [p] = r.processes.values();
  assert.deepEqual(p.contents.map(x => [x.key, x.quantity, x.serial]), [[key, 1, true], [S(1), 1, true], [L('B'), 10, false]]);
});

test('a container has periods, and goods meet only when the periods overlap', () => {
  const r = read([
    pack(1, 'ADD', PALLET, [S(1)]), pack(2, 'DELETE', PALLET), pack(3, 'ADD', PALLET, [S(2)]), pack(4, 'ADD', PALLET, [S(3)]),
    ev('AssociationEvent', 5, { action: 'ADD', parentID: S(3), childEPCs: ['https://example.com/part/7'] }),
    pack(6, 'ADD', PALLET, null, [{ epcClass: L('B'), quantity: 10, uom: 'KGM' }]),
    pack(7, 'DELETE', PALLET, null, [{ epcClass: L('B'), quantity: 4, uom: 'KGM' }]),
    pack(8, 'DELETE', PALLET, null, [{ epcClass: L('B') }]),
  ]);
  const [a, b, c, part, lot] = r.memberships;
  assert.deepEqual([met(a, b), met(b, c), met(a, c)], [false, true, false]);
  assert.deepEqual([a.removedBy !== null, b.to, part.kind, part.container], [true, null, 'attached', S(3)]);
  assert.deepEqual([lot.quantity, lot.to], [null, null]);
  assert.equal(r.inside.get(PALLET).length, 4);
  assert.equal(r.holding.get(S(2))[0], b);
});

test('serials belong to the lot that the document names', () => {
  const r = read([
    ev('ObjectEvent', 1, { action: 'ADD', epcList: [S(1), S(2)], ilmd: { 'cbvmda:lotNumber': 'L7' } }),
    ev('TransformationEvent', 2, { outputEPCList: ['https://x.example/01/' + G + '/10/L8/21/3'] }),
    ev('ObjectEvent', 3, { action: 'OBSERVE', epcList: [S(4)], ilmd: { 'cbvmda:lotNumber': 'L7' } }),
  ]);
  assert.deepEqual([...r.lots.get(L('L7')).keys()], [S(1), S(2)]);
  assert.deepEqual([...r.lots.get(L('L8')).keys()], [S(3)]);
  assert.deepEqual([r.lotOf.has(S(4)), [...r.lotOf.get(S(3))]], [false, [L('L8')]]);
});

test('business steps and amounts are read the same way in every spelling', () => {
  for (const bizStep of ['shipping', 'https://ref.gs1.org/cbv/BizStep-shipping', 'cbv:BizStep-shipping']) assert.equal(step({ bizStep }), 'shipping');
  assert.equal(step({ bizStep: 'https://example.com/steps/out' }), 'https://example.com/steps/out');
  assert.equal(step({}), null);
  assert.deepEqual(things({ epcList: [S(1), 'urn:epc:id:sgtin:9521234.054321.1'], quantityList: [{ epcClass: L('B') }] }, 'epc')
    .map(x => [x.key, x.quantity]), [[S(1), 1], [L('B'), null]]);
});
