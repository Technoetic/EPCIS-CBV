'use strict';

// Lots by amount, serials of a lot, and the reports that share the reading of
// trace. Expected amounts are added up by hand.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace, lineageLeadTime } = require('../kits/full/epcis/trace.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');

const ITEM = 'https://id.gs1.org/01/09521234543213', unit = n => ITEM + '/21/' + n, lot = n => ITEM + '/10/' + n;
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1';
const BOX = 'https://id.gs1.org/00/095212345678901235', PALLET = 'https://id.gs1.org/00/095201234567891235';
const CRATE = 'https://id.gs1.org/8003/09521234000037X9';

let count = 0;
const event = (type, hour, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-01T' + String(hour).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00', ...more });
const amount = (epcClass, quantity, uom) => ({ epcClass, ...(quantity === undefined ? {} : { quantity }), ...(uom ? { uom } : {}) });
const make = (hour, output, input = { inputQuantityList: [amount(RAW, 5, 'KGM')] }, more = {}) => event('TransformationEvent', hour,
  { ...input, ...(output ? { outputQuantityList: output } : {}), bizStep: 'commissioning', ...more });
const pack = (hour, action, parentID, more = {}) => event('AggregationEvent', hour, { action, parentID, bizStep: action === 'DELETE' ? 'unpacking' : 'packing', ...more });
const inside = (...list) => ({ childQuantityList: list });
const scan = (hour, bizStep, more) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep, ...(Array.isArray(more) ? { epcList: more } : more) });
const some = (...list) => ({ quantityList: list });
const doc = (events, extra) => ({ '@context': extra ? ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld', extra] : 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld',
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: events } });
const run = (events, root = RAW, extra) => trace(history([doc(events, extra)]), root);
const alerts = out => out.alerts.map(a => a.reason);
const entry = (out, id = lot('F1')) => out.lots.find(l => l.id === id);

test('a lot that leaves by amount is in the summary, added up per unit without rounding', () => {
  const out = run([make(1, [amount(lot('F1'), 500)]), scan(3, 'shipping', some(amount(lot('F1'), 60))),
    scan(4, 'departing', some(amount('urn:epc:class:lgtin:9521234.054321.F1', 15))), scan(5, 'receiving', some(amount(lot('F1'), 60)))]);
  assert.deepEqual([out.counts.producedLots, out.counts.shippedLots, out.counts.receivedLots, out.counts.shipped], [1, 1, 1, 0]);
  assert.deepEqual(entry(out), { id: lot('F1'), produced: [{ quantity: 500, uom: null }], shipped: [{ quantity: 75, uom: null }],
    received: [{ quantity: 60, uom: null }], unknownQuantity: false, notLeft: [{ quantity: 425, uom: null }] });
  assert.equal(out.reviewRequired, false);
  const mixed = run([make(1, [amount(lot('F1'), 10, 'KGM')]), scan(3, 'shipping', some(amount(lot('F1'), 0.1, 'KGM'))),
    scan(4, 'shipping', some(amount(lot('F1'), 0.2, 'KGM'))), scan(5, 'shipping', some(amount(lot('F1'), 7)))]);
  assert.deepEqual(entry(mixed).shipped, [{ quantity: 7, uom: null }, { quantity: 0.3, uom: 'KGM' }]);
  const vague = run([make(1, [amount(lot('F1'), 10)]), scan(3, 'shipping', some(amount(lot('F1'))))]);
  assert.deepEqual([vague.counts.shippedLots, entry(vague).unknownQuantity, vague.notices.map(n => n.reason)], [1, true, ['LOT_AMOUNT_NOT_STATED']]);
});

test('a lot inside a box leaves with the box, as much of it as is left inside', () => {
  const base = [make(1, [amount(lot('F1'), 100)]), pack(2, 'ADD', BOX, inside(amount(lot('F1'), 40))), pack(3, 'ADD', BOX, inside(amount(lot('F1'), 5))),
    pack(4, 'DELETE', BOX, inside(amount(lot('F1'), 15))), pack(5, 'ADD', PALLET, { childEPCs: [BOX] })];
  const out = run([...base, scan(6, 'shipping', [PALLET]), scan(7, 'departing', [PALLET]), scan(8, 'receiving', [PALLET])]);
  assert.deepEqual([out.counts.shippedLots, out.counts.receivedLots, out.alerts], [1, 1, []]);
  assert.deepEqual([entry(out).shipped, entry(out).received], [[{ quantity: 30, uom: null }], [{ quantity: 30, uom: null }]]);
  assert.deepEqual(out.shipments[0].lots, [{ epcClass: lot('F1'), quantity: 30, inferred: true, container: PALLET,
    packingEvents: [base[4], base[1], base[2], base[3]].map(e => e.eventID) }]);
  assert.deepEqual(run([...base, pack(6, 'DELETE', BOX), scan(7, 'shipping', [PALLET])]).counts.shippedLots, 0);
  // The box and the amount in it, named by one event, are one amount.
  const both = run([...base, scan(6, 'shipping', { epcList: [PALLET], ...some(amount(lot('F1'), 30)) })]);
  assert.deepEqual([entry(both).shipped, alerts(both)], [[{ quantity: 30, uom: null }], []]);
  const differ = run([...base, scan(6, 'shipping', { epcList: [PALLET], ...some(amount(lot('F1'), 31)) })]);
  assert.deepEqual(alerts(differ), ['LOT_AMOUNT_UNCERTAIN']);
  // Some of it was taken out, and nobody wrote down how much.
  const unsaid = run([...base, pack(6, 'DELETE', BOX, inside(amount(lot('F1')))), scan(7, 'shipping', [PALLET])]);
  assert.deepEqual([unsaid.counts.shippedLots, entry(unsaid).unknownQuantity, alerts(unsaid)], [1, true, ['CLASS_MEMBERSHIP_NOT_SERIALIZED']]);
});

test('amounts that cannot be right, and loading of an amount that never left, are said', () => {
  const made = make(1, [amount(lot('F1'), 100)]), ship = (hour, step, n) => scan(hour, step, some(amount(lot('F1'), n)));
  assert.deepEqual(alerts(run([made, ship(3, 'departing', 60), ship(4, 'shipping', 60)])), ['LOT_MAY_BE_COUNTED_TWICE']);
  assert.deepEqual(alerts(run([made, ship(3, 'shipping', 60), ship(4, 'shipping', 70)])), ['LOT_LEFT_MORE_THAN_MADE']);
  // The warehouse sends on what it received: not more than was made.
  const chain = run([made, ship(3, 'shipping', 100), ship(4, 'receiving', 100), ship(5, 'shipping', 80)]);
  assert.deepEqual([chain.alerts, chain.notices.some(n => n.reason === 'LOT_COUNTED_AT_EACH_SCAN')], [[], true]);
  assert.deepEqual(alerts(run([made, ship(2, 'loading', 60), ship(3, 'shipping', 20), ship(4, 'shipping', 40)])), []);
  const open = run([made, ship(2, 'loading', 60), ship(3, 'shipping', 20)]);
  assert.deepEqual([alerts(open), open.alerts[0].examples[0].quantity], [['PREPARED_NOT_SHIPPED'], 60]);
  // The loaded box holds nobody knows how much: loose goods of the lot are not it.
  const boxed = [made, pack(2, 'ADD', BOX, inside(amount(lot('F1')))), scan(3, 'loading', [BOX])];
  assert.deepEqual(alerts(run([...boxed, ship(4, 'shipping', 20)])), ['PREPARED_NOT_SHIPPED']);
  assert.deepEqual(alerts(run([...boxed, scan(4, 'shipping', [BOX])])), ['CLASS_MEMBERSHIP_NOT_SERIALIZED']);
  assert.deepEqual(alerts(run([made, ship(2, 'shipping', 60), scan(3, 'transporting', some(amount(lot('F1'), 60)))])), []);
  assert.deepEqual(alerts(run([made, ship(2, 'shipping', 60), scan(3, 'transporting', some(amount(lot('F1'), 30)))])), ['POSSIBLE_SHIPMENT']);
  // On the road before the only departure of that much: that was another load.
  assert.deepEqual(alerts(run([made, scan(2, 'transporting', some(amount(lot('F1'), 60))), ship(3, 'shipping', 60)])), ['POSSIBLE_SHIPMENT']);
  // Seen in the crate, never recorded as put in. Another amount of the lot on
  // the same pallet does not stand for it, and what was put in later does.
  const seen = event('AggregationEvent', 2, { action: 'OBSERVE', parentID: CRATE, ...inside(amount(lot('F1'), 30)), bizStep: 'packing' });
  const pallet = pack(4, 'ADD', PALLET, { childEPCs: [CRATE], ...inside(amount(lot('F1'), 5)) });
  const hidden = run([made, seen, pallet, scan(5, 'shipping', [PALLET])]);
  assert.deepEqual([entry(hidden).shipped, alerts(hidden).includes('OBSERVED_NOT_PACKED')], [[{ quantity: 5, uom: null }], true]);
  const stated = run([made, seen, pack(3, 'ADD', CRATE, inside(amount(lot('F1'), 30))), pallet, scan(5, 'shipping', [PALLET])]);
  assert.deepEqual([entry(stated).shipped, alerts(stated)], [[{ quantity: 35, uom: null }], []]);
});

test('void_shipping takes back an amount of a lot', () => {
  const made = make(1, [amount(lot('F1'), 100)]), go = (hour, step, n) => scan(hour, step, some(amount(lot('F1'), n)));
  const part = run([made, go(3, 'shipping', 60), go(4, 'void_shipping', 25)]);
  assert.deepEqual([entry(part).shipped, alerts(part), part.voided[0].cancelledLots], [[{ quantity: 35, uom: null }], [], [{ epcClass: lot('F1'), quantity: 25 }]]);
  // Two shipments of different size: the one of exactly that size is meant.
  const exact = run([made, go(3, 'shipping', 60), go(4, 'shipping', 15), go(5, 'void_shipping', 60)]);
  assert.deepEqual([entry(exact).shipped, alerts(exact)], [[{ quantity: 15, uom: null }], []]);
  const either = run([made, go(3, 'shipping', 60), go(4, 'shipping', 15), go(5, 'void_shipping', 10)]);
  assert.deepEqual([entry(either).shipped, alerts(either)], [[{ quantity: 75, uom: null }], ['REVIEW_VOID_SHIPPING']]);
  for (const n of [undefined, 61]) {
    const out = run([made, go(3, 'shipping', 60), scan(4, 'void_shipping', some(amount(lot('F1'), n)))]);
    assert.deepEqual([entry(out).shipped, alerts(out)], [[{ quantity: 60, uom: null }], ['REVIEW_VOID_SHIPPING']]);
  }
});

test('a drum used for several batches still counts, and one that was used up can leave', () => {
  const base = [make(1, [amount(lot('F1'), 100, 'KGM')]), pack(2, 'ADD', CRATE, inside(amount(lot('F1'), 40, 'KGM'))),
    make(3, null, { inputEPCList: [CRATE] }, { outputEPCList: [unit(1)] })];
  const out = run([...base, make(4, null, { inputEPCList: [CRATE] }, { outputEPCList: [unit(2)] })]);
  assert.deepEqual([out.produced, out.alerts], [[unit(1), unit(2)], []]);
  assert.deepEqual(alerts(run([...base, scan(4, 'shipping', [CRATE])])), []);
  // The process gives the drum back, and says nothing about what is left in it.
  const back = [...base.slice(0, 2), make(3, null, { inputEPCList: [CRATE] }, { outputEPCList: [unit(1), CRATE] }), scan(4, 'shipping', [CRATE])];
  assert.deepEqual(alerts(run(back)), ['GONE_BEFORE_SCAN']);
});

test('serials of an affected lot are affected, and amounts that may hide them are said', () => {
  const serials = event('ObjectEvent', 1, { action: 'ADD', bizStep: 'commissioning', epcList: [unit(1), unit(2)], ilmd: { 'ext:lotNumber': 'L7' } });
  const ext = { ext: 'https://example.com/ext/' };
  const out = run([serials, scan(3, 'shipping', [unit(1)])], lot('L7'), ext);
  assert.deepEqual([out.observed, out.produced, out.shipped, out.alerts], [true, [unit(1), unit(2)], [unit(1)], []]);
  // The serial is the root, and its lot leaves by amount.
  const hidden = run([serials, scan(3, 'shipping', some(amount(lot('L7'), 1)))], unit(2), ext);
  assert.deepEqual([hidden.counts.shipped, alerts(hidden), hidden.alerts[0].examples], [0, ['LOT_SHIPMENT_MAY_INCLUDE_SERIAL'], [unit(2)]]);
  const made = make(1, [amount(lot('F1'), 100)]);
  for (const id of [ITEM, 'urn:epc:idpat:sgtin:9521234.054321.*']) {
    const unclear = run([made, scan(3, 'shipping', some(amount(id, 60)))]);
    assert.deepEqual([unclear.counts.shippedLots, alerts(unclear)], [0, ['CLASS_SHIPMENT_WITHOUT_LOT']], id);
  }
  assert.deepEqual(alerts(run([made, scan(3, 'shipping', some(amount(lot('F2'), 60)))])), [], 'another lot of the same item');
  assert.deepEqual(alerts(run([made, scan(3, 'shipping', [unit(8)])])), ['SERIAL_WITHOUT_LOT']);
  assert.deepEqual(alerts(run([made, make(3, null, { inputEPCList: [unit(8)] }, { outputEPCList: [unit(9)] })])), ['SERIAL_WITHOUT_LOT']);
});

test('trace, status basis and lead time agree about the same goods', () => {
  const machine = 'https://id.gs1.org/01/09521234101000/21/M1', run7 = 'https://example.com/run/7', urn = n => 'urn:epc:id:sgtin:9521234.054321.' + n;
  const attach = event('AssociationEvent', 6, { action: 'ADD', parentID: machine, childEPCs: [unit(2)], bizStep: 'assembling' });
  const events = [make(1, null, undefined, { transformationID: run7 }), make(2, [amount(lot('F1'), 100)], {}, { transformationID: run7, outputEPCList: [urn(1), unit(2)] }),
    pack(3, 'ADD', CRATE, { childEPCs: [unit(1)] }), make(4, null, { inputEPCList: ['urn:epc:id:grai:9521234.00003.X9'] }, { outputEPCList: [unit(3)] }),
    attach, pack(7, 'ADD', BOX, inside(amount(lot('F1'), 40))), scan(8, 'departing', [unit(3), machine, BOX]),
    event('AggregationEvent', 9, { action: 'OBSERVE', parentID: PALLET, childEPCs: [unit(3)], bizStep: 'accepting' })];
  const out = run(events), basis = statusBasis([doc(events)], { root: RAW }), by = Object.fromEntries(basis.entities.map(e => [e.id, e]));
  assert.deepEqual([out.shipped, out.received, out.counts.shippedLots, out.alerts], [[unit(2), unit(3)], [unit(3)], 1, []]);
  assert.equal(basis.schema, 'epcis/status-basis/2.0');
  for (const id of [...out.shipped, lot('F1')]) {
    assert.equal(by[id].operationalRoles.shipped, true, id);
    assert.notEqual(by[id].strongestBasis, 'unverified', id);
  }
  assert.deepEqual([by[unit(3)], by[unit(2)], by[lot('F1')]].map(e => e.operationalRoles.shipmentBasis),
    ['direct-serial-observation', 'aggregation-inferred', 'aggregation-inferred']);
  assert.equal(by[unit(3)].operationalRoles.receiptBasis, 'aggregation-inferred');
  assert.ok(basis.entities.every(e => !e.operationalRoles.shipped || [...out.shipped, lot('F1')].includes(e.id)));
  // From the first event of the split process at 01:00 to the process that took the crate at 04:00.
  assert.equal(lineageLeadTime([doc(events)], RAW).leadTimeMinutes, 180);
  assert.equal(lineageLeadTime([doc(events)], 'urn:epc:class:lgtin:9521000.000000.RAW1').leadTimeMinutes, 180);
  // A partial void marks only what it took back.
  const three = [unit(1), unit(2), unit(3)];
  const back = statusBasis([doc([make(1, null, undefined, { outputEPCList: three }), scan(3, 'shipping', { epcList: three, disposition: 'in_transit' }),
    scan(4, 'void_shipping', [unit(2)])])], { root: RAW });
  assert.deepEqual(back.entities.filter(e => three.includes(e.id)).map(e => [e.operationalRoles.shipped, e.dispositions[0].voided ?? false]), [[true, false], [false, true], [true, false]]);
});

test('the command says on stderr that a review is needed, and can fail on it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-trace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (events, ...more) => {
    const file = path.join(dir, 'h' + (++count) + '.json');
    fs.writeFileSync(file, JSON.stringify(doc(events)));
    const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), 'trace', '--file', file, '--root', RAW, ...more], { encoding: 'utf8', windowsHide: true });
    return [r.status, r.stderr, JSON.parse(r.stdout)];
  };
  const made = make(1, [amount(lot('F1'), 100)]), open = [made, scan(2, 'shipping', [BOX]), scan(3, 'loading', some(amount(lot('F1'), 5)))];
  const [code, said, out] = cli(open);
  assert.deepEqual([code, said.trim()], [0, 'epcis: review required — 2 reason(s): NO_KNOWN_CONTENTS, PREPARED_NOT_SHIPPED']);
  assert.equal(out.schema, 'epcis/trace/2.0');
  assert.equal(cli(open, '--fail-on-review')[0], 2);
  assert.deepEqual(cli([made, scan(2, 'shipping', some(amount(lot('F1'), 5)))], '--fail-on-review').slice(0, 2), [0, '']);
});
