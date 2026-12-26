'use strict';

// Recall tracing on the records that companies really write: a process that is
// written down at the end of the shift, goods that come back, cases and units
// with two numbers, sales, new labels. Every rule has rows on both sides: the
// records that have to be asked about, and the ones that look alike and are
// complete. The expected answers are worked out by hand. Synthetic documents.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { blastRadius } = require('../kits/full/epcis/assurance.cjs');
const close = d => { let s = 0; [...d].reverse().forEach((c, i) => { s += Number(c) * (i % 2 ? 1 : 3); }); return d + String((10 - (s % 10)) % 10); };
const G = (n, ind = '0') => close(ind + '9521234' + String(n).padStart(5, '0')), W = 'https://id.gs1.org/';
const item = (n, ind) => W + '01/' + G(n, ind), lot = (n, l, ind) => item(n, ind) + '/10/' + l, ser = (n, s, ind) => item(n, ind) + '/21/' + s;
const pal = n => W + '00/' + close('09521234' + String(n).padStart(9, '0')), crate = n => W + '8003/0' + close('952123400077') + 'C' + n;
const gln = n => W + '414/' + close('9521234' + String(n).padStart(5, '0'));
let clock, count;
const T = n => new Date(Date.UTC(2026, 11, 1) + Math.round(n * 3600000)).toISOString();
const ev = (type, hour, more) => { clock = hour ?? clock + 1; const n = String(++count).padStart(12, '0');
  return { type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + n, eventTime: T(clock), eventTimeZoneOffset: '+09:00', ...more }; };
const doc = events => ({ '@context': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld', { ext: 'https://example.com/ext/' }], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00.000Z', epcisBody: { eventList: events } });
const q = (c, n, uom) => ({ epcClass: c, ...(n === undefined ? {} : { quantity: n }), ...(uom ? { uom } : {}) });
const split = (list, a, b) => { const s = list.filter(x => typeof x === 'string'), o = list.filter(x => typeof x === 'object'); return { ...(s.length ? { [a]: s } : {}), ...(o.length ? { [b]: o } : {}) }; };
const at = n => ({ readPoint: { id: gln(n) }, bizLocation: { id: gln(n) } });
const scan = (hour, step, what, more = {}) => ev('ObjectEvent', hour, { action: 'OBSERVE', ...(step ? { bizStep: step } : {}), ...split(what, 'epcList', 'quantityList'), ...more });
const make = (hour, inputs, outputs, more = {}) => ev('TransformationEvent', hour, { ...split(inputs, 'inputEPCList', 'inputQuantityList'), ...split(outputs, 'outputEPCList', 'outputQuantityList'), bizStep: 'commissioning', ...more });
const pack = (hour, parentID, kids, more = {}) => ev('AggregationEvent', hour, { action: 'ADD', parentID, ...split(kids, 'childEPCs', 'childQuantityList'), bizStep: 'packing', ...more });
const unpack = (hour, parentID, kids = [], more = {}) => ev('AggregationEvent', hour, { action: 'DELETE', parentID, ...split(kids, 'childEPCs', 'childQuantityList'), bizStep: 'unpacking', ...more });
const birth = (hour, what, more = {}) => scan(hour, 'commissioning', what, { action: 'ADD', ...more });
const end = (hour, step, what, more = {}) => scan(hour, step, what, { action: 'DELETE', ...more });
const desadv = (hour, what, step) => ev('TransactionEvent', hour, { action: 'ADD', ...(step ? { bizStep: step } : {}), ...split(what, 'epcList', 'quantityList'), bizTransactionList: [{ type: 'desadv', bizTransaction: 'https://example.com/da/1' }] });

const withdrawn = e => [e, { ...e, errorDeclaration: { declarationTime: T(clock + 1), reason: 'did_not_occur' } }];
const R1 = lot(90001, 'R1'), R2 = lot(90002, 'R2'), L1 = lot(20001, 'L1'), S = n => ser(10001, 'S' + n), X = ser(10009, 'X1'), P = pal(1), P2 = pal(2), C = crate(1);
const raw = (l = R1, n = 10) => q(l, n, 'KGM');
const LATE = 'LATE_TRANSFORMATION_INPUT', PAST = 'EARLIER_THAN_REWORK', BOX = 'NO_KNOWN_CONTENTS', OTHER = 'LEFT_BY_OTHER_STEP', BACK = 'CAME_BACK', OPEN = 'CONTENTS_NOT_FOLLOWED', ENDED = 'ENDED_NOT_DESTROYED', STAY = 'NOT_SEEN_LEAVING';
const RUN = 'urn:uuid:00000000-0000-4000-8000-00000000abcd', UNIT = lot(90001, 'R1'), CASE = lot(90001, 'R1', '1');

// Each row: name, () => [root, events], and what is expected.
//   ask     every reason that asks for a review (trace)
//   note    reasons that have to be in the notices, quiet: reasons that must not be there
//   ship    [things, lots] that left, shipments: how many events
//   left    [things, lots] that did not leave, used, ended: how many others
//   rest    amount of the lot L1 that did not leave, null: not known
//   other   [id, amount] that left by a sale or the like
//   blast   every reason that blastRadius asks about, reach: products that it has to list
function table(name, rows) {
  test(name, () => {
    for (const [title, build, want] of rows) {
      clock = 0;
      count = 0;
      const [root, events] = build(), one = doc(events), out = trace(history([one]), root), wide = blastRadius([one], { root });
      const reasons = list => [...new Set(list.map(x => x.reason))].sort(), noted = reasons(out.notices), got = {}, expected = { ...want };
      delete expected.note;
      delete expected.quiet;
      delete expected.reach;
      const row = out.lots.find(l => l.id === L1), sold = out.notices.find(n => n.reason === OTHER);
      const all = {
        ask: () => reasons(out.alerts),
        ship: () => [out.counts.shipped, out.counts.shippedLots],
        shipments: () => out.shipments.length,
        left: () => [out.notLeft.things, out.notLeft.lots],
        used: () => out.notLeft.used,
        ended: () => out.notLeft.ended,
        rest: () => row.notLeft && row.notLeft.reduce((sum, x) => sum + x.quantity, 0),
        other: () => sold.examples.map(x => [x.id, x.quantity ?? null]),
        blast: () => reasons(wide.alerts),
      };
      for (const field of Object.keys(expected)) got[field] = all[field]();
      assert.deepEqual(got, expected, title);
      assert.equal(out.reviewRequired, want.ask.length > 0, title);
      for (const reason of want.note || []) assert.ok(noted.includes(reason), `${title}: no ${reason} in ${noted}`);
      for (const reason of want.quiet || []) assert.ok(!noted.includes(reason), `${title}: ${reason}`);
      for (const id of want.reach || []) assert.ok(wide.affected.some(x => x.id === id && x.relation === 'material'), `${title}: ${id} is not listed`);
    }
  });
}

table('goods that had left or were used up before a process that takes them: written down late, or back for a repair', [
  ['late lot', () => [R1, [birth(9, [q(L1, 50)]), scan(15, 'shipping', [q(L1, 50)]), make(17, [q(L1, 50), raw()], [q(L1, 50)], { bizStep: 'assembling' })]], { ask: [LATE], ship: [0, 1], left: [0, 0] }],
  ['late serial', () => [R1, [birth(9, [S(1)]), scan(15, 'shipping', [S(1)]), make(17, [S(1), raw()], [S(1)], { bizStep: 'assembling' })]], { ask: [LATE], ship: [1, 0], left: [0, 0] }],
  ['late serial on a pallet', () => [R1, [birth(9, [S(1)]), pack(10, P, [S(1)]), scan(15, 'shipping', [P]), make(17, [S(1), raw()], [S(1)], { bizStep: 'assembling' })]], { ask: [LATE], ship: [1, 0] }],
  ['late lot on a pallet', () => [R1, [birth(9, [q(L1, 50)]), pack(10, P, [q(L1, 50)]), scan(15, 'shipping', [P]), make(17, [q(L1, 50), raw()], [q(L1, 50)], { bizStep: 'assembling' })]], { ask: [LATE], ship: [0, 1] }],
  ['late, used in X before', () => [R1, [birth(9, [S(1)]), make(12, [S(1)], [X]), scan(15, 'shipping', [X]), make(17, [S(1), raw()], [S(1)], { bizStep: 'assembling' })]], { ask: [LATE], ship: [1, 0], reach: [X] }],
  ['late lot, used in X before', () => [R1, [birth(9, [q(L1, 50)]), make(12, [q(L1, 50)], [X]), scan(15, 'shipping', [X]), make(17, [q(L1, 50), raw()], [q(L1, 50)], { bizStep: 'assembling' })]], { ask: [LATE], ship: [1, 0], reach: [X] }],
  ['late, sold in the shop before', () => [R1, [birth(9, [S(1)]), scan(15, 'retail_selling', [S(1)]), make(17, [S(1), raw()], [S(1)], { bizStep: 'assembling' })]], { ask: [], note: [OTHER, LATE], ship: [0, 0], left: [0, 0] }],
  ['late, the customer has it already', () => [R1, [birth(9, [S(1)], at(1)), scan(15, 'shipping', [S(1)], at(1)), scan(32, 'receiving', [S(1)], at(7)), make(40, [S(1), raw()], [S(1)], { bizStep: 'assembling', ...at(1) })]], { ask: [LATE], ship: [1, 0] }],
  ['came back, repaired, left again', () => [R1, [make(1, [raw(R2)], [S(1)]), scan(3, 'shipping', [S(1)]), scan(27, 'receiving', [S(1)]), make(29, [S(1), raw()], [S(1)], { bizStep: 'repairing' }), scan(33, 'shipping', [S(1)])]], { ask: [], note: [PAST], ship: [1, 0], shipments: 1 }],
  ['came back by the returns door, repaired', () => [R1, [make(1, [raw(R2)], [S(1)], at(1)), scan(3, 'shipping', [S(1)], at(1)), scan(27, 'receiving', [S(1)], at(2)), make(29, [S(1), raw()], [S(1)], { bizStep: 'repairing', ...at(1) }), scan(33, 'shipping', [S(1)], at(1))]], { ask: [], note: [PAST], ship: [1, 0], shipments: 1 }],
  ['repaired at the customer', () => [R1, [make(1, [raw(R2)], [S(1)], at(1)), scan(3, 'shipping', [S(1)], at(1)), scan(27, 'receiving', [S(1)], at(7)), make(29, [S(1), raw()], [S(1)], { bizStep: 'installing', ...at(7) })]], { ask: [], note: [PAST], ship: [0, 0], shipments: 0 }],
  ['reworked before it left', () => [R1, [make(1, [raw(R2)], [S(1)]), make(5, [S(1), raw()], [S(1)], { bizStep: 'repairing' }), scan(8, 'shipping', [S(1)])]], { ask: [], ship: [1, 0], quiet: [PAST, LATE] }],
  ['voided, then reworked', () => [R1, [make(1, [raw(R2)], [S(1)]), scan(3, 'shipping', [S(1)]), scan(4, 'void_shipping', [S(1)]), make(5, [S(1), raw()], [S(1)], { bizStep: 'assembling' }), scan(8, 'shipping', [S(1)])]], { ask: [], ship: [1, 0], shipments: 1 }],
  ['a part of the lot left, the rest is reworked', () => [R1, [make(1, [raw(R2)], [q(L1, 100)]), scan(3, 'shipping', [q(L1, 50)]), make(5, [q(L1, 50), raw()], [q(L1, 50)], { bizStep: 'repairing' }), scan(8, 'shipping', [q(L1, 50)])]], { ask: [], note: [PAST], ship: [0, 1] }],
  ['100 of 100 left, 40 came back, 40 reworked', () => [R1, [make(1, [raw(R2)], [q(L1, 100)]), scan(3, 'shipping', [q(L1, 100)]), scan(27, 'receiving', [q(L1, 40)]), make(29, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'repairing' }), scan(33, 'shipping', [q(L1, 40)])]], { ask: [], note: [PAST], ship: [0, 1], shipments: 1 }],
  ['a part was used before, and the process uses some of its own output', () => [R1, [birth(1, [q(L1, 50)]), make(2, [q(L1, 10)], [X]), make(3, [q(L1, 20), raw()], [], { transformationID: RUN }), make(4, [], [q(L1, 30)], { transformationID: RUN }), make(5, [q(L1, 35)], [], { transformationID: RUN }), scan(6, 'shipping', [X, q(L1, 15)])]], { ask: [], note: [PAST], ship: [0, 1] }],
  ['less was there than the process used at first', () => [R1, [birth(1, [q(L1, 50)]), make(2, [q(L1, 40)], [X]), make(3, [q(L1, 20), raw()], [], { transformationID: RUN }), make(4, [], [q(L1, 20)], { transformationID: RUN }), scan(6, 'shipping', [X, q(L1, 10)])]], { ask: [], note: [LATE], ship: [1, 1], reach: [X] }],
  ['commissioned 50, 20 of them reworked, all 50 left', () => [R1, [birth(1, [q(L1, 50)]), make(3, [q(L1, 20), raw()], [q(L1, 20)], { bizStep: 'repairing' }), scan(6, 'shipping', [q(L1, 50)])]], { ask: [], ship: [0, 1], left: [0, 0] }],
  ['commissioned 50, 20 of them reworked, 60 left', () => [R1, [birth(1, [q(L1, 50)]), make(3, [q(L1, 20), raw()], [q(L1, 20)], { bizStep: 'repairing' }), scan(6, 'shipping', [q(L1, 60)])]], { ask: ['LOT_LEFT_MORE_THAN_MADE'], ship: [0, 1] }],
  ['made and commissioned, 60 of 50 left', () => [R1, [make(1, [raw()], [q(L1, 50)]), birth(1, [q(L1, 50)]), scan(6, 'shipping', [q(L1, 60)])]], { ask: ['LOT_LEFT_MORE_THAN_MADE'], ship: [0, 1] }],
]);

table('before the process: out and back at one instant, and goods that others received', [
  ['out and back at one instant, then repaired', () => [R1, [make(1, [raw(R2)], [S(1)]), scan(3, 'shipping', [S(1)]), scan(3, 'receiving', [S(1)]), make(5, [S(1), raw()], [S(1)], { bizStep: 'repairing' }), scan(8, 'shipping', [S(1)])]], { ask: [], note: [PAST], quiet: [LATE], ship: [1, 0], shipments: 1 }],
  ['the same on a pallet', () => [R1, [make(1, [raw(R2)], [S(1)]), pack(2, P, [S(1)]), scan(3, 'shipping', [P]), scan(3, 'receiving', [P]), unpack(4, P), make(5, [S(1), raw()], [S(1)], { bizStep: 'assembling' }), scan(8, 'shipping', [S(1)])]], { ask: [], note: [PAST], quiet: [LATE], ship: [1, 0], shipments: 1 }],
  ['a dealer passes it on at one instant, written down late', () => [R1, [make(1, [raw(R2)], [S(1)]), scan(3, 'shipping', [S(1)]), scan(9, 'receiving', [S(1)]), scan(9, 'shipping', [S(1)]), make(20, [S(1), raw()], [S(1)], { bizStep: 'assembling' })]], { ask: [LATE], ship: [1, 0], shipments: 2 }],
  ['back, then out and back at one instant', () => [R1, [make(1, [raw(R2)], [S(1)]), scan(3, 'shipping', [S(1)]), scan(9, 'receiving', [S(1)]), scan(12, 'shipping', [S(1)]), scan(12, 'receiving', [S(1)]), make(20, [S(1), raw()], [S(1)], { bizStep: 'repairing' }), scan(22, 'shipping', [S(1)])]], { ask: [], note: [PAST], quiet: [LATE], ship: [1, 0], shipments: 1 }],
  ['the customer has it at the same instant', () => [R1, [make(1, [raw(R2)], [S(1)], at(1)), scan(3, 'shipping', [S(1)], at(1)), scan(3, 'receiving', [S(1)], at(7)), make(9, [S(1), raw()], [S(1)], { bizStep: 'assembling', ...at(1) })]], { ask: [LATE], ship: [1, 0] }],
  ['back and out again at one instant, written down late', () => [R1, [make(1, [raw(R2)], [S(1)], at(1)), scan(3, 'shipping', [S(1)], at(1)), scan(9, 'receiving', [S(1)], at(1)), scan(9, 'shipping', [S(1)], at(1)), make(20, [S(1), raw()], [S(1)], { bizStep: 'assembling', ...at(1) })]], { ask: [LATE], ship: [1, 0], shipments: 2 }],
  ['shipped and voided at one instant, then reworked', () => [R1, [make(1, [raw(R2)], [S(1)]), scan(3, 'shipping', [S(1)]), scan(3, 'void_shipping', [S(1)]), make(5, [S(1), raw()], [S(1)], { bizStep: 'assembling' }), scan(8, 'shipping', [S(1)])]], { ask: [], quiet: [LATE], ship: [1, 0], shipments: 1 }],
  ['a lot out and back at one instant, then repaired', () => [R1, [make(1, [raw(R2)], [q(L1, 100)]), scan(3, 'shipping', [q(L1, 100)]), scan(3, 'receiving', [q(L1, 100)]), make(5, [q(L1, 100), raw()], [q(L1, 100)], { bizStep: 'repairing' }), scan(8, 'shipping', [q(L1, 100)])]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['late lot, the customer has it already', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 100)], at(1)), scan(9, 'receiving', [q(L1, 100)], at(7)), make(20, [q(L1, 100), raw()], [q(L1, 100)], { bizStep: 'assembling', ...at(1) })]], { ask: [LATE], ship: [0, 1] }],
  ['the customer has 100, 40 came back and are reworked', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 100)], at(1)), scan(9, 'receiving', [q(L1, 100)], at(7)), scan(15, 'receiving', [q(L1, 40)], at(1)), make(20, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'repairing', ...at(1) }), scan(22, 'shipping', [q(L1, 40)], at(1))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['the customer has 100, 40 came back, 100 are written down', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 100)], at(1)), scan(9, 'receiving', [q(L1, 100)], at(7)), scan(15, 'receiving', [q(L1, 40)], at(1)), make(20, [q(L1, 100), raw()], [q(L1, 100)], { bizStep: 'assembling', ...at(1) })]], { ask: [LATE], ship: [0, 1] }],
  ['the lot went by a warehouse to the other plant and is reworked there', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 100)], at(1)), scan(5, 'receiving', [q(L1, 100)], at(4)), scan(6, 'shipping', [q(L1, 100)], at(4)), scan(8, 'receiving', [q(L1, 100)], at(2)), make(9, [q(L1, 100), raw()], [q(L1, 100)], { bizStep: 'assembling', ...at(2) }), scan(12, 'shipping', [q(L1, 100)], at(2))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['the other plant sent it on before it was written down', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 100)], at(1)), scan(5, 'receiving', [q(L1, 100)], at(2)), scan(8, 'shipping', [q(L1, 100)], at(2)), make(9, [q(L1, 100), raw()], [q(L1, 100)], { bizStep: 'assembling', ...at(2) })]], { ask: [LATE], ship: [0, 1] }],
  ['the customer sent 60 on, 40 came back and are reworked', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 100)], at(1)), scan(9, 'receiving', [q(L1, 100)], at(7)), scan(10, 'shipping', [q(L1, 60)], at(7)), scan(15, 'receiving', [q(L1, 40)], at(1)), make(20, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'assembling', ...at(1) }), scan(22, 'shipping', [q(L1, 40)], at(1))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['60 went to the other plant and were used there, 40 are reworked here', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 60)], at(1)), scan(5, 'receiving', [q(L1, 60)], at(2)), make(6, [q(L1, 60)], [X], at(2)), make(9, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'assembling', ...at(1) }), scan(12, 'shipping', [q(L1, 40)], at(1))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['60 were sold by the shop, 40 are reworked here', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 60)], at(1)), scan(5, 'receiving', [q(L1, 60)], at(7)), scan(6, 'retail_selling', [q(L1, 60)], at(7)), make(9, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'assembling', ...at(1) }), scan(12, 'shipping', [q(L1, 40)], at(1))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['the dock has a number of its own, late', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 100)], at(2)), make(9, [q(L1, 100), raw()], [q(L1, 100)], { bizStep: 'assembling', ...at(1) })]], { ask: [LATE], ship: [0, 1] }],
  ['the dock has a number of its own, 60 left and 40 are reworked', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 60)], at(2)), make(9, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'assembling', ...at(1) }), scan(12, 'shipping', [q(L1, 40)], at(2))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['0.3 made, 0.1 and 0.1 left, 0.1 is reworked', () => [R1, [make(1, [raw(R2)], [q(L1, 0.3, 'KGM')]), scan(3, 'shipping', [q(L1, 0.1, 'KGM')]), scan(4, 'shipping', [q(L1, 0.1, 'KGM')]), make(5, [q(L1, 0.1, 'KGM'), raw()], [q(L1, 0.1, 'KGM')], { bizStep: 'repairing' }), scan(8, 'shipping', [q(L1, 0.1, 'KGM')])]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['late, only the customer wrote the way down', () => [R1, [make(1, [raw(R2)], [S(1)], at(1)), scan(9, 'receiving', [S(1)], at(7)), make(20, [S(1), raw()], [S(1)], { bizStep: 'assembling', ...at(1) })]], { ask: ['ARRIVED_WITHOUT_LEAVING', LATE] }],
  ['late lot, only the customer wrote the way down', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(9, 'receiving', [q(L1, 100)], at(7)), make(20, [q(L1, 100), raw()], [q(L1, 100)], { bizStep: 'assembling', ...at(1) })]], { ask: ['ARRIVED_WITHOUT_LEAVING', LATE] }],
  ['sent to the other hall without a scan and repaired there', () => [R1, [make(1, [raw(R2)], [S(1)], at(1)), scan(9, 'receiving', [S(1)], at(2)), make(20, [S(1), raw()], [S(1)], { bizStep: 'assembling', ...at(2) }), scan(22, 'shipping', [S(1)], at(2))]], { ask: [], quiet: [LATE], ship: [1, 0], shipments: 1 }],
  ['two customers have it all, late', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(9, 'receiving', [q(L1, 60)], at(7)), scan(9, 'receiving', [q(L1, 40)], at(8)), make(20, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'assembling', ...at(1) })]], { ask: ['ARRIVED_WITHOUT_LEAVING', LATE] }],
  ['two customers have 60 of it, 40 are reworked', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 60)], at(1)), scan(9, 'receiving', [q(L1, 30)], at(7)), scan(9, 'receiving', [q(L1, 30)], at(8)), make(20, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'assembling', ...at(1) }), scan(22, 'shipping', [q(L1, 40)], at(1))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
  ['a customer sent it to another one', () => [R1, [make(1, [raw(R2)], [q(L1, 100)], at(1)), scan(3, 'shipping', [q(L1, 60)], at(1)), scan(9, 'receiving', [q(L1, 60)], at(7)), scan(10, 'shipping', [q(L1, 60)], at(7)), scan(12, 'receiving', [q(L1, 60)], at(8)), make(20, [q(L1, 40), raw()], [q(L1, 40)], { bizStep: 'assembling', ...at(1) }), scan(22, 'shipping', [q(L1, 40)], at(1))]], { ask: [], note: [PAST], quiet: [LATE], ship: [0, 1], shipments: 1 }],
]);

table('cases and the units in them have two numbers', [
  ['supplier case lot, units used', () => [CASE, [scan(0, 'receiving', [q(CASE, 5)]), make(1, [q(UNIT, 60)], [S(1), S(2)]), scan(3, 'shipping', [S(1), S(2)])]], { ask: [BOX], blast: [BOX] }],
  ['cases made, units leave', () => [R1, [make(1, [raw()], [q(lot(20001, 'L1', '1'), 50)]), scan(3, 'shipping', [q(L1, 500)])]], { ask: [BOX], blast: [BOX] }],
  ['cases made, a unit by serial without a lot leaves', () => [R1, [make(1, [raw()], [q(lot(20001, 'L1', '1'), 50)]), scan(3, 'shipping', [ser(20001, 'U1')])]], { ask: [BOX] }],
  ['cases made, units without a lot leave', () => [R1, [make(1, [raw()], [q(lot(20001, 'L1', '1'), 50)]), scan(3, 'shipping', [q(item(20001), 500)])]], { ask: [BOX], blast: [BOX] }],
  ['cases left as cases, units of another lot leave', () => [R1, [make(1, [raw()], [q(lot(20001, 'L1', '1'), 50)]), scan(2, 'shipping', [q(lot(20001, 'L1', '1'), 50)]), make(2, [raw(R2)], [q(lot(20001, 'L2'), 500)]), scan(3, 'shipping', [q(lot(20001, 'L2'), 500)])]], { ask: [], blast: [] }],
  ['cases in stock, units of a lot with its own origin leave', () => [R1, [make(1, [raw()], [q(lot(20001, 'L1', '1'), 50)]), make(2, [raw(R2)], [q(lot(20001, 'L2'), 500)]), scan(3, 'shipping', [q(lot(20001, 'L2'), 500)])]], { ask: [], blast: [] }],
  ['cases in stock, units of a bought lot come and go', () => [R1, [make(1, [raw()], [q(lot(20001, 'L1', '1'), 50)]), scan(2, 'receiving', [q(lot(20001, 'Q7'), 500)]), scan(3, 'shipping', [q(lot(20001, 'Q7'), 500)])]], { ask: [], blast: [] }],
  ['cases in stock, units of a lot from nowhere leave', () => [R1, [make(1, [raw()], [q(lot(20001, 'L1', '1'), 50)]), scan(3, 'shipping', [q(lot(20001, 'Q8'), 500)])]], { ask: [BOX] }],
  ['case lot used as such', () => [CASE, [scan(0, 'receiving', [q(CASE, 5)]), make(1, [q(CASE, 5)], [S(1), S(2)]), scan(3, 'shipping', [S(1), S(2)])]], { ask: [], blast: [], ship: [2, 0] }],
  ['case lot only received', () => [CASE, [scan(0, 'receiving', [q(CASE, 5)])]], { ask: [], blast: [BOX] }],
  ['units recorded as taken out of the case', () => { const K1 = ser(20001, 'K1', '1'), U = [ser(20001, 'U1'), ser(20001, 'U2')]; return [K1, [pack(1, K1, U), unpack(2, K1), scan(3, 'shipping', U)]]; }, { ask: [OPEN] }],
]);

table('asked about a pallet or a crate: its contents go their own way once they are out', [
  ['pallet asked, contents left by themselves', () => [P, [pack(0, P, [S(1), S(2)]), scan(1, 'receiving', [P]), unpack(2, P), scan(3, 'shipping', [S(1), S(2)])]], { ask: [OPEN] }],
  ['pallet asked, contents were used', () => [P, [pack(0, P, [S(1), S(2)]), scan(1, 'receiving', [P]), unpack(2, P), make(3, [S(1), S(2)], [X]), scan(4, 'shipping', [X])]], { ask: [OPEN] }],
  ['pallet asked, contents left without unpacking on record', () => [P, [pack(0, P, [S(1), S(2)]), scan(1, 'receiving', [P]), scan(3, 'shipping', [S(1)])]], { ask: [OPEN] }],
  ['pallet asked, a case on it was opened', () => { const K1 = ser(20001, 'K1', '1'), U = [ser(20001, 'U1'), ser(20001, 'U2')]; return [P, [pack(0, K1, U), pack(0.5, P, [K1]), scan(1, 'shipping', [P]), unpack(2, K1, [U[0]])]]; }, { ask: [OPEN] }],
  ['pallet asked, it left with everything', () => [P, [pack(0, P, [S(1), S(2)]), scan(1, 'shipping', [P])]], { ask: [], note: [OPEN], ship: [1, 0] }],
  ['drum asked, used whole', () => [P, [pack(0, P, [q(R2, 5, 'KGM')]), scan(1, 'receiving', [P]), make(2, [P], [X]), scan(3, 'shipping', [X])]], { ask: [], ship: [1, 0] }],
  ['pallet made by a process, contents left by themselves', () => [R1, [make(1, [raw()], [P]), pack(1, P, [S(1), S(2)]), unpack(2, P), scan(3, 'shipping', [S(1), S(2)])]], { ask: [OPEN] }],
  ['products packed and unpacked are followed themselves', () => [R1, [make(1, [raw()], [S(1), S(2)]), pack(2, P, [S(1), S(2)]), scan(3, 'shipping', [P]), scan(4, 'receiving', [P]), unpack(5, P)]], { ask: [], ship: [2, 0], quiet: [OPEN] }],
]);

table('an unknown case or pallet is asked about only if the goods can be in it', [
  ['traded cases of another item go on', () => [R1, [scan(-5, 'receiving', [q(lot(20077, 'Z1', '1'), 40)]), scan(0, 'receiving', [raw()]), make(1, [raw()], [q(L1, 500)]), scan(2, 'shipping', [q(L1, 300)]), scan(3, 'shipping', [q(lot(20077, 'Z1', '1'), 10)])]], { ask: [], note: [BOX, STAY], rest: 200 }],
  ['traded cases that came later', () => [R1, [scan(0, 'receiving', [raw()]), make(1, [raw()], [q(L1, 500)]), scan(2, 'receiving', [q(lot(20077, 'Z1', '1'), 40)]), scan(3, 'shipping', [q(lot(20077, 'Z1', '1'), 10)])]], { ask: [] }],
  ['a sealed pallet that was here before', () => [R1, [scan(-5, 'receiving', [pal(9)]), scan(0, 'receiving', [raw()]), make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [pal(9)])]], { ask: [], note: [BOX] }],
  ['a serialised case of another item', () => [R1, [scan(-5, 'receiving', [ser(20077, 'C1', '1')]), scan(0, 'receiving', [raw()]), make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [ser(20077, 'C1', '1')])]], { ask: [], note: [BOX] }],
  ['a pallet that nobody saw before', () => [R1, [make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [pal(9)])]], { ask: [BOX] }],
  ['a pallet whose number was made before the goods', () => [R1, [birth(0, [pal(9)]), make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [pal(9)])]], { ask: [BOX] }],
  ['a crate that was here before can be filled', () => [R1, [scan(-5, 'receiving', [C]), make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [C])]], { ask: [BOX] }],
  ['cases of the same item leave', () => [R1, [make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [q(lot(20001, 'K5', '1'), 10)])]], { ask: [BOX] }],
  ['cases with the same lot number leave', () => [R1, [make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [q(lot(20077, 'L1', '1'), 10)])]], { ask: [BOX] }],
  ['a serialised case of the same item leaves', () => [R1, [make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [ser(20001, 'C1', '1')])]], { ask: [BOX] }],
]);

table('goods that were sold, dispensed or brought back', [
  ['shipped to the shop and sold', () => [R1, [make(1, [raw()], [S(1), S(2)], at(1)), scan(3, 'shipping', [S(1), S(2)], at(1)), scan(5, 'receiving', [S(1), S(2)], at(8)), scan(6, 'retail_selling', [S(1)], at(8))]], { ask: [], note: [OTHER], ship: [2, 0], left: [0, 0], other: [[S(1), null]] }],
  ['60 shipped, 40 sold', () => [R1, [make(1, [raw()], [q(L1, 100)]), scan(2, 'retail_selling', [q(L1, 40)]), scan(3, 'shipping', [q(L1, 60)])]], { ask: [], note: [OTHER], quiet: [STAY], other: [[L1, 40]], rest: 0, left: [0, 0] }],
  ['50 shipped, 50 sold', () => [R1, [make(1, [raw()], [q(L1, 100)]), scan(2, 'retail_selling', [q(L1, 50)]), scan(3, 'shipping', [q(L1, 50)])]], { ask: [], note: [OTHER], other: [[L1, 50]], rest: 0, left: [0, 0] }],
  ['60 shipped, 10 dispensed', () => [R1, [make(1, [raw()], [q(L1, 100)]), scan(2, 'shipping', [q(L1, 60)]), scan(3, 'dispensing', [q(L1, 10)])]], { ask: [], note: [OTHER, STAY], other: [[L1, 10]], rest: 30, left: [0, 1] }],
  ['the truck passes the gate', () => [R1, [make(1, [raw()], [q(L1, 100), S(1)]), scan(2, 'shipping', [q(L1, 60), S(1)]), scan(2.2, 'entering_exiting', [q(L1, 60), S(1)])]], { ask: [], quiet: [OTHER], note: [STAY], rest: 40, ship: [1, 1] }],
  ['sold and then delivered, all of it', () => [R1, [make(1, [raw()], [q(L1, 100), S(1)]), scan(2, 'retail_selling', [q(L1, 100), S(1)]), scan(3, 'shipping', [q(L1, 100), S(1)])]], { ask: [], quiet: [OTHER, STAY], ship: [1, 1], left: [0, 0] }],
  ['sold and brought back', () => [R1, [make(1, [raw()], [S(1)], at(8)), scan(3, 'retail_selling', [S(1)], at(8)), scan(5, 'receiving', [S(1)], { ...at(8), disposition: 'returned' }), scan(6, 'stocking', [S(1)], at(8))]], { ask: [], note: [BACK, STAY], quiet: [OTHER, 'ARRIVED_WITHOUT_LEAVING'], left: [1, 0] }],
  ['through the door and put on the shelf', () => [R1, [make(1, [raw()], [S(1)], at(8)), scan(3, 'entering_exiting', [S(1)], at(8)), scan(5, 'storing', [S(1)], at(8))]], { ask: [], note: [STAY], quiet: [OTHER], left: [1, 0] }],
  ['shipped and back at the plant', () => [R1, [make(1, [raw()], [S(1), S(2)], at(1)), scan(3, 'shipping', [S(1), S(2)], at(1)), scan(29, 'receiving', [S(1)], { ...at(1), disposition: 'returned' }), scan(30, 'storing', [S(1)], at(1))]], { ask: [], note: [BACK], ship: [2, 0] }],
  ['shipped and received by the customer', () => [R1, [make(1, [raw()], [S(1), S(2)], at(1)), scan(3, 'shipping', [S(1), S(2)], at(1)), scan(29, 'receiving', [S(1)], at(7)), scan(30, 'storing', [S(1)], at(7))]], { ask: [], quiet: [BACK], ship: [2, 0] }],
  ['back, and shipped again', () => [R1, [make(1, [raw()], [S(1)], at(1)), scan(3, 'shipping', [S(1)], at(1)), scan(29, 'receiving', [S(1)], at(1)), scan(33, 'shipping', [S(1)], at(1))]], { ask: [], quiet: [BACK], ship: [1, 0] }],
]);

table('a crate that was poured out can go back', [
  ['poured crate goes back', () => [R1, [pack(0, C, [raw()]), scan(0.5, 'receiving', [C]), make(1, [C], [S(1)]), scan(3, 'shipping', [C]), scan(4, 'shipping', [S(1)])]], { ask: [], ship: [1, 0] }],
  ['poured crate of a product lot goes back', () => [R1, [make(0, [raw()], [q(L1, 100)]), pack(0.5, C, [q(L1, 40)]), make(1, [C], [X]), scan(3, 'shipping', [C]), scan(4, 'shipping', [X, q(L1, 60)])]], { ask: [], left: [0, 0] }],
  ['the process names less than the crate held', () => [R1, [pack(0, C, [raw(R1, 500)]), scan(0.5, 'receiving', [C]), make(1, [C, raw(R1, 300)], [S(1)]), scan(3, 'shipping', [C]), scan(4, 'shipping', [S(1)])]], { ask: ['USED_LOT_MAY_REMAIN'] }],
  ['the drum fed two batches and goes back', () => [R1, [pack(0, C, [raw(R1, 500)]), scan(0.5, 'receiving', [C]), make(1, [C], [S(1)]), make(2, [C], [S(2)]), scan(3, 'shipping', [C]), scan(4, 'shipping', [S(1), S(2)])]], { ask: ['USED_LOT_MAY_REMAIN'] }],
]);

table('several loads, one departure, and nothing left to ask about', [
  ['loaded by pallet, one line', () => [R1, [make(1, [raw()], [q(L1, 100)]), pack(1.5, P, [q(L1, 60)]), pack(1.5, P2, [q(L1, 40)]), scan(2, 'loading', [P]), scan(2.2, 'loading', [P2]), scan(3, 'shipping', [q(L1, 100)])]], { ask: [], left: [0, 0] }],
  ['loaded 60 and 40 of 200, one line', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 60)]), scan(2.2, 'loading', [q(L1, 40)]), scan(3, 'shipping', [q(L1, 100)])]], { ask: [], rest: 100, left: [0, 1] }],
  ['staged 60 and 40, shipped 50 and 50, of 200', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'staging_outbound', [q(L1, 60)]), scan(2.2, 'staging_outbound', [q(L1, 40)]), scan(3, 'shipping', [q(L1, 50)]), scan(4, 'shipping', [q(L1, 50)])]], { ask: [] }],
  ['loaded 3 x 30, all 100 left', () => [R1, [make(1, [raw()], [q(L1, 100)]), scan(2, 'loading', [q(L1, 30)]), scan(2.1, 'loading', [q(L1, 30)]), scan(2.2, 'loading', [q(L1, 30)]), scan(3, 'shipping', [q(L1, 100)])]], { ask: [] }],
  ['loaded 60 and 40, only 60 left', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 60)]), scan(2.2, 'loading', [q(L1, 40)]), scan(3, 'shipping', [q(L1, 60)])]], { ask: ['PREPARED_NOT_SHIPPED'] }],
  ['loaded 40, then 100 of 200 leave', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 40)]), scan(3, 'shipping', [q(L1, 100)])]], { ask: ['PREPARED_NOT_SHIPPED'] }],
  ['loaded loose, and a pallet that was packed before is withdrawn', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(1.5, P, [q(L1, 100)]), scan(2, 'loading', [q(L1, 60)]), scan(2.2, 'loading', [q(L1, 40)]), ...withdrawn(scan(3, 'shipping', [P]))]], { ask: ['PREPARED_NOT_SHIPPED'], ship: [0, 0] }],
  ['loaded loose, and a pallet that was packed before leaves', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(1.5, P, [q(L1, 100)]), scan(2, 'loading', [q(L1, 60)]), scan(2.2, 'loading', [q(L1, 40)]), scan(3, 'shipping', [P])]], { ask: ['PREPARED_NOT_SHIPPED'], ship: [0, 1] }],
  ['loaded loose, packed on one pallet and left', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 60)]), scan(2.2, 'loading', [q(L1, 40)]), pack(2.5, P, [q(L1, 100)]), scan(3, 'shipping', [P])]], { ask: [], ship: [0, 1], rest: 100 }],

  ['a pallet scanned twice at loading, 4 others left', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(2, P, [q(L1, 2)]), scan(3, 'loading', [P]), scan(4, 'loading', [P]), scan(5, 'consigning', [q(L1, 4)])]], { ask: ['PREPARED_NOT_SHIPPED'] }],
  ['a pallet scanned twice at loading, one line', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(2, P, [q(L1, 2)]), scan(3, 'loading', [P]), scan(4, 'loading', [P]), scan(5, 'consigning', [q(L1, 2)])]], { ask: [] }],
  ['a pallet scanned twice at loading and left', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(2, P, [q(L1, 2)]), scan(3, 'loading', [P]), scan(4, 'loading', [P]), scan(5, 'consigning', [P])]], { ask: [] }],
  ['two pallets, one of them scanned twice, one line', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(2, P, [q(L1, 2)]), pack(2, P2, [q(L1, 3)]), scan(3, 'loading', [P]), scan(4, 'loading', [P]), scan(4.5, 'loading', [P2]), scan(5, 'consigning', [q(L1, 5)])]], { ask: [] }],
  ['loaded 7, then a voided 5, 4 and 2 in crates among others', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 7)]), scan(3, 'shipping', [q(L1, 36)]), scan(4, 'void_shipping', [q(L1, 36)]), scan(5, 'shipping', [q(L1, 5)]), scan(6, 'void_shipping', [q(L1, 5)]), pack(7, C, [q(L1, 4)]), pack(7.5, crate(2), [q(L1, 2)]), scan(8, 'departing', [C, crate(2)])]], { ask: ['PREPARED_NOT_SHIPPED'] }],
  ['loaded 7, 5 of them taken back, 2 left in a crate', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 7)]), scan(3, 'shipping', [q(L1, 5)]), scan(4, 'void_shipping', [q(L1, 5)]), pack(5, C, [q(L1, 2)]), scan(6, 'departing', [C])]], { ask: [] }],
  ['loaded 7 and 9, only the 9 left, and 5 and 2 of others', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 7)]), scan(2.2, 'loading', [q(L1, 9)]), scan(3, 'shipping', [q(L1, 9)]), scan(4, 'shipping', [q(L1, 5)]), scan(5, 'shipping', [q(L1, 3)]), scan(6, 'shipping', [q(L1, 2)])]], { ask: ['PREPARED_NOT_SHIPPED'] }],
  ['two trucks, 30 and 30, 20 and 20', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 30)]), scan(2.1, 'loading', [q(L1, 30)]), scan(3, 'shipping', [q(L1, 60)]), scan(4, 'loading', [q(L1, 20)]), scan(4.1, 'loading', [q(L1, 20)]), scan(5, 'shipping', [q(L1, 40)])]], { ask: [] }],
  ['two trucks loaded side by side', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 30)]), scan(2.1, 'loading', [q(L1, 20)]), scan(2.2, 'loading', [q(L1, 30)]), scan(2.3, 'loading', [q(L1, 20)]), scan(3, 'shipping', [q(L1, 60)]), scan(5, 'shipping', [q(L1, 40)])]], { ask: [] }],
  ['50 and 50 loaded, 40 and 60 left', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 50)]), scan(2.1, 'loading', [q(L1, 50)]), scan(3, 'shipping', [q(L1, 40)]), scan(5, 'shipping', [q(L1, 60)])]], { ask: [] }],
  ['50 and 50 loaded, 30 of others left before them', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 50)]), scan(2.1, 'loading', [q(L1, 50)]), scan(3, 'shipping', [q(L1, 30)]), scan(5, 'shipping', [q(L1, 100)])]], { ask: [] }],
  ['50 stayed, 30 and 40 loaded after them left', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 50)]), scan(2.1, 'loading', [q(L1, 30)]), scan(2.2, 'loading', [q(L1, 40)]), scan(3, 'shipping', [q(L1, 70)])]], { ask: ['PREPARED_NOT_SHIPPED'] }],
  ['50 and 50 loaded, 30 and 40 left', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 50)]), scan(2.1, 'loading', [q(L1, 50)]), scan(3, 'shipping', [q(L1, 30)]), scan(5, 'shipping', [q(L1, 40)])]], { ask: ['PREPARED_NOT_SHIPPED'] }],
  ['60 loaded, left as 20 and 40', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 60)]), scan(3, 'shipping', [q(L1, 20)]), scan(5, 'shipping', [q(L1, 40)])]], { ask: [] }],
  ['10, 20 and 30 loaded, 30 and 30 left', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 10)]), scan(2.1, 'loading', [q(L1, 20)]), scan(2.2, 'loading', [q(L1, 30)]), scan(3, 'shipping', [q(L1, 30)]), scan(5, 'shipping', [q(L1, 30)])]], { ask: [] }],
  ['0.1 and 0.2 loaded, 0.3 left', () => [R1, [make(1, [raw()], [q(L1, 200, 'KGM')]), scan(2, 'loading', [q(L1, 0.1, 'KGM')]), scan(2.1, 'loading', [q(L1, 0.2, 'KGM')]), scan(3, 'shipping', [q(L1, 0.3, 'KGM')])]], { ask: [] }],
  ['loaded 4, 2 left, and 2 were packed after that', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 4)]), scan(4, 'departing', [q(L1, 2)]), pack(5, C, [q(L1, 2)]), scan(9, 'shipping', [C])]], { ask: ['PREPARED_NOT_SHIPPED'], rest: 196 }],
  ['loaded 5, 2 of them in a crate, left at one time', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 5)]), pack(3, C, [q(L1, 2)]), scan(4, 'shipping', [C]), scan(4, 'shipping', [q(L1, 3)])]], { ask: [], rest: 195 }],
  ['loaded 5, 2 packed, the others left first', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 5)]), pack(3, C, [q(L1, 2)]), scan(4, 'departing', [q(L1, 3)]), scan(5, 'shipping', [C])]], { ask: [], rest: 195 }],
  ['staged 4, packed and left in two crates, one after the other', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'staging_outbound', [q(L1, 4)]), pack(3, C, [q(L1, 2)]), scan(4, 'shipping', [C]), pack(5, crate(2), [q(L1, 2)]), scan(6, 'shipping', [crate(2)])]], { ask: [], rest: 196 }],
  ['loaded 3 and 3, 2 left, and 4 were packed after that', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 3)]), scan(2.1, 'loading', [q(L1, 3)]), scan(4, 'departing', [q(L1, 2)]), pack(5, C, [q(L1, 4)]), scan(9, 'shipping', [C])]], { ask: ['PREPARED_NOT_SHIPPED'], rest: 194 }],
  ['loaded 3 and 3, 4 of them in a crate, left at one time', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(2, 'loading', [q(L1, 3)]), scan(2.1, 'loading', [q(L1, 3)]), pack(3, C, [q(L1, 4)]), scan(4, 'shipping', [C]), scan(4, 'shipping', [q(L1, 2)])]], { ask: [], rest: 194 }],
  ['loaded 6, a pallet of others left next, then 2 and 4', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(1.5, P, [q(L1, 64)]), scan(2, 'loading', [q(L1, 6)]), scan(3, 'shipping', [P]), pack(5, C, [q(L1, 4)]), scan(6, 'shipping', [q(L1, 2)]), scan(7, 'shipping', [C])]], { ask: ['PREPARED_NOT_SHIPPED'], rest: 130 }],
  ['loaded 6 and a pallet, the pallet left, then 2 and 4', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(1.5, P, [q(L1, 64)]), scan(2, 'loading', [P]), scan(2.1, 'loading', [q(L1, 6)]), scan(3, 'shipping', [P]), scan(3.1, 'shipping', [q(L1, 2)]), scan(3.2, 'shipping', [q(L1, 4)])]], { ask: [], rest: 130 }],
  ['loaded 60 and 40, a pallet of others left, then 100 in one line', () => [R1, [make(1, [raw()], [q(L1, 300)]), pack(1.5, P, [q(L1, 30)]), scan(2, 'loading', [q(L1, 60)]), scan(2.2, 'loading', [q(L1, 40)]), scan(3, 'shipping', [P]), scan(3.1, 'shipping', [q(L1, 100)])]], { ask: [], rest: 170 }],
  ['a pallet that was loaded, left and came back', () => [R1, [make(1, [raw()], [q(L1, 64)], at(1)), pack(1.5, P, [q(L1, 64)], at(1)), scan(2, 'loading', [P], at(1)), scan(3, 'shipping', [P], at(1)), scan(9, 'receiving', [P], at(1))]], { ask: [], ship: [0, 1] }],
  ['10 of a lot came back and were loaded again', () => [R1, [make(1, [raw()], [q(L1, 64)], at(1)), scan(2, 'loading', [q(L1, 64)], at(1)), scan(3, 'shipping', [q(L1, 64)], at(1)), scan(9, 'receiving', [q(L1, 10)], at(1)), scan(12, 'loading', [q(L1, 10)], at(1))]], { ask: ['PREPARED_NOT_SHIPPED'], ship: [0, 1] }],
  ['10 of a lot came back, were loaded and left again', () => [R1, [make(1, [raw()], [q(L1, 64)], at(1)), scan(2, 'loading', [q(L1, 64)], at(1)), scan(3, 'shipping', [q(L1, 64)], at(1)), scan(9, 'receiving', [q(L1, 10)], at(1)), scan(12, 'loading', [q(L1, 10)], at(1)), scan(13, 'shipping', [q(L1, 10)], at(1))]], { ask: [], ship: [0, 1] }],
  ['a pallet that was loaded, came back and was loaded again', () => [R1, [make(1, [raw()], [q(L1, 64)], at(1)), pack(1.5, P, [q(L1, 64)], at(1)), scan(2, 'loading', [P], at(1)), scan(3, 'shipping', [P], at(1)), scan(9, 'receiving', [P], at(1)), scan(12, 'loading', [P], at(1))]], { ask: ['PREPARED_NOT_SHIPPED'], ship: [0, 1] }],
  ['the warehouse loads what it received, and nobody records the departure', () => [R1, [make(1, [raw()], [q(L1, 64)], at(1)), scan(3, 'shipping', [q(L1, 64)], at(1)), scan(9, 'receiving', [q(L1, 64)], at(7)), scan(12, 'loading', [q(L1, 64)], at(7))]], { ask: ['PREPARED_NOT_SHIPPED'], ship: [0, 1] }],
  ['loaded, and used at the other plant, 40 are open', () => [R1, [make(1, [raw()], [q(L1, 100)], at(1)), scan(2, 'shipping', [q(L1, 60)], at(1)), make(5, [q(L1, 60)], [X], at(2)), scan(6, 'loading', [q(L1, 40)], at(1)), scan(7, 'shipping', [X], at(2))]], { ask: ['PREPARED_NOT_SHIPPED'], rest: 40, left: [0, 1] }],
  ['despatch advice before the truck', () => [R1, [make(1, [raw()], [q(L1, 100)]), desadv(2.5, [q(L1, 100)]), scan(3, 'shipping', [q(L1, 100)])]], { ask: [] }],
  ['despatch advice for 60 of 100 before the truck', () => [R1, [make(1, [raw()], [q(L1, 100)]), desadv(2.5, [q(L1, 60)]), scan(3, 'shipping', [q(L1, 60)])]], { ask: [], rest: 40 }],
  ['despatch advice and no truck', () => [R1, [make(1, [raw()], [q(L1, 100)]), desadv(2.5, [q(L1, 60)])]], { ask: ['POSSIBLE_SHIPMENT'] }],
  ['counted without a step, then all left', () => [R1, [make(1, [raw()], [q(L1, 100)]), scan(2, null, [q(L1, 100)]), scan(3, 'shipping', [q(L1, 100)])]], { ask: [] }],
  ['counted without a step, 60 left', () => [R1, [make(1, [raw()], [q(L1, 100)]), scan(2, null, [q(L1, 100)]), scan(3, 'shipping', [q(L1, 60)])]], { ask: ['OBSERVED_WITHOUT_STEP'], rest: 40 }],
]);

table('departures that were taken back, and a second record of the same goods', [
  ['an order for 5, scanned as 1 and 4, both scans taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), desadv(3, [q(L1, 5)], 'consigning'), scan(4, 'shipping', [q(L1, 1)]), scan(5, 'shipping', [q(L1, 4)]), scan(6, 'void_shipping', [q(L1, 1)]), scan(7, 'void_shipping', [q(L1, 4)])]], { ask: ['REVIEW_VOID_SHIPPING'], ship: [0, 1], rest: 195 }],
  ['an order for 5, 1 scanned and taken back, then 4 scanned and taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), desadv(3, [q(L1, 5)], 'consigning'), scan(4, 'shipping', [q(L1, 1)]), scan(5, 'void_shipping', [q(L1, 1)]), scan(6, 'shipping', [q(L1, 4)]), scan(7, 'void_shipping', [q(L1, 4)])]], { ask: ['REVIEW_VOID_SHIPPING'], ship: [0, 1], rest: 195 }],
  ['an order for 5, scanned in two crates, both taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), pack(2, C, [q(L1, 1)]), pack(2, crate(2), [q(L1, 4)]), desadv(3, [q(L1, 5)], 'consigning'), scan(4, 'shipping', [C]), scan(5, 'shipping', [crate(2)]), scan(6, 'void_shipping', [C]), scan(7, 'void_shipping', [crate(2)])]], { ask: ['REVIEW_VOID_SHIPPING'], ship: [0, 1], rest: 195 }],
  ['an order for 7, and 1 and 4 of others taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), desadv(3, [q(L1, 7)], 'consigning'), scan(4, 'shipping', [q(L1, 1)]), scan(5, 'shipping', [q(L1, 4)]), scan(6, 'void_shipping', [q(L1, 1)]), scan(7, 'void_shipping', [q(L1, 4)])]], { ask: [], ship: [0, 1], rest: 193 }],
  ['5 at two steps, both taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(3, 'consigning', [q(L1, 5)]), scan(4, 'shipping', [q(L1, 5)]), scan(6, 'void_shipping', [q(L1, 5)]), scan(7, 'void_shipping', [q(L1, 5)])]], { ask: [], ship: [0, 0], rest: 200 }],
  ['5 at two steps, one taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(3, 'consigning', [q(L1, 5)]), scan(4, 'shipping', [q(L1, 5)]), scan(6, 'void_shipping', [q(L1, 5)])]], { ask: ['REVIEW_VOID_SHIPPING'], ship: [0, 1], rest: 195 }],
  ['1 at two steps, taken back, 2 more left, 1 taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(3, 'consigning', [q(L1, 1)]), scan(4, 'shipping', [q(L1, 1)]), scan(5, 'void_shipping', [q(L1, 1)]), scan(6, 'shipping', [q(L1, 2)]), scan(7, 'void_shipping', [q(L1, 1)])]], { ask: ['REVIEW_VOID_SHIPPING'], ship: [0, 1] }],
  ['1 at two steps, taken back twice, 2 more left, 1 taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(3, 'consigning', [q(L1, 1)]), scan(4, 'shipping', [q(L1, 1)]), scan(5, 'void_shipping', [q(L1, 1)]), scan(5.5, 'void_shipping', [q(L1, 1)]), scan(6, 'shipping', [q(L1, 2)]), scan(7, 'void_shipping', [q(L1, 1)])]], { ask: [], ship: [0, 1], rest: 199 }],
  ['1 left and was taken back, 2 more left, 1 taken back', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(4, 'shipping', [q(L1, 1)]), scan(5, 'void_shipping', [q(L1, 1)]), scan(6, 'shipping', [q(L1, 2)]), scan(7, 'void_shipping', [q(L1, 1)])]], { ask: [], ship: [0, 1], rest: 199 }],
  ['5 at two steps and 8 of others left, then 5 taken back twice', () => [R1, [make(1, [raw()], [q(L1, 200)]), scan(3, 'consigning', [q(L1, 5)]), scan(4, 'shipping', [q(L1, 5)]), scan(5, 'shipping', [q(L1, 8)]), scan(6, 'void_shipping', [q(L1, 5)]), scan(7, 'void_shipping', [q(L1, 5)])]], { ask: [], ship: [0, 1], rest: 192 }],
]);

table('taken out of the wrong container, and the root is built in afterwards', [
  ['the pallet it stands on leaves', () => [R1, [make(1, [raw()], [X]), pack(2, P, [S(1), S(2)]), unpack(3, C, [S(1)]), pack(4, S(1), [X]), scan(5, 'shipping', [P])]], { ask: ['UNMATCHED_DELETE'], ship: [1, 0] }],
  ['the pallet it stands on is used up', () => [R1, [make(1, [raw()], [X]), pack(2, P, [S(1), S(2)]), unpack(3, C, [S(1)]), pack(4, S(1), [X]), make(5, [P], [S(9)])]], { ask: ['UNMATCHED_DELETE'] }],
  ['it went into a part of that thing', () => [R1, [make(1, [raw()], [X]), pack(2, P, [S(1), S(2)]), unpack(3, C, [S(1)]), pack(4, S(1), [S(5)]), pack(4.5, S(5), [X]), scan(5, 'shipping', [P])]], { ask: ['UNMATCHED_DELETE'], ship: [1, 0] }],
  ['the pallet stays', () => [R1, [make(1, [raw()], [X]), pack(2, P, [S(1), S(2)]), unpack(3, C, [S(1)]), pack(4, S(1), [X])]], { ask: [], ship: [0, 0] }],
  ['it is taken off that pallet too', () => [R1, [make(1, [raw()], [X]), pack(2, P, [S(1), S(2)]), unpack(3, C, [S(1)]), pack(4, S(1), [X]), unpack(4.5, P, [S(1)]), scan(5, 'shipping', [P])]], { ask: [], ship: [0, 0] }],
  ['it leaves by itself', () => [R1, [make(1, [raw()], [X]), pack(2, P, [S(1), S(2)]), unpack(3, C, [S(1)]), pack(4, S(1), [X]), scan(5, 'shipping', [S(1)])]], { ask: [], ship: [1, 0] }],
  ['the root is built into the other thing', () => [R1, [make(1, [raw()], [X]), pack(2, P, [S(1), S(2)]), unpack(3, C, [S(1)]), pack(4, S(2), [X]), scan(5, 'shipping', [P])]], { ask: [], ship: [1, 0] }],
]);

table('a serial that was made from the root, and its lot that is only on the list as contents', [
  ['a crate goes into a unit of the lot that is in it, and one of the lot is used', () => [C, [birth(1, [L1 + '/21/7', L1 + '/21/8']), pack(2, C, [q(L1, 6), S(1)]), make(3, [C, L1 + '/21/7'], [L1 + '/21/7'], { bizStep: 'assembling' }), make(5, [q(L1, 1)], [X])]], { ask: [OPEN, 'LOT_INPUT_MAY_INCLUDE_SERIAL'], blast: ['LOT_MAY_INCLUDE_SERIAL'] }],
  ['a crate goes into another unit, and one of the lot is used', () => [C, [birth(1, [L1 + '/21/7', L1 + '/21/8']), pack(2, C, [q(L1, 6), S(1)]), make(3, [C, S(5)], [S(5)], { bizStep: 'assembling' }), make(5, [q(L1, 1)], [X])]], { ask: [OPEN], blast: [] }],
]);

table('a drum that a process used, and what is taken out of it afterwards', [
  ['a drum was used, emptied on paper, and emptied again', () => [R1, [pack(1, C, [raw(R1, 38), raw(R2, 3)]), make(2, [C], [S(1)]), unpack(3, C, [raw(R1, 38), raw(R2, 3)]), unpack(5, C, [raw(R1, 4), raw(lot(90003, 'R3'), 2)])]], { ask: ['UNMATCHED_DELETE'], blast: ['PACKING_NOT_RECORDED'] }],
  ['a drum was used and emptied on paper', () => [R1, [pack(1, C, [raw(R1, 38), raw(R2, 3)]), make(2, [C], [S(1)]), unpack(3, C, [raw(R1, 38), raw(R2, 3)])]], { ask: [], blast: [] }],
  ['a drum was used and emptied on paper in two scans', () => [R1, [pack(1, C, [raw(R1, 38), raw(R2, 3)]), make(2, [C], [S(1)]), unpack(3, C, [raw(R1, 38)]), unpack(3.5, C, [raw(R2, 3)])]], { ask: [], blast: [] }],
]);

table('what has not left, in things and in amounts', [
  ['100 of 500 left', () => [R1, [make(1, [raw()], [q(L1, 500)]), scan(3, 'shipping', [q(L1, 100)])]], { ask: [], note: [STAY], rest: 400, left: [0, 1] }],
  ['one of two pallets left', () => [R1, [make(1, [raw()], [q(L1, 100)]), pack(2, P, [q(L1, 60)]), pack(2, P2, [q(L1, 40)]), scan(3, 'shipping', [P]), scan(4, 'departing', [P])]], { ask: [], note: [STAY], rest: 40, left: [0, 1] }],
  ['all serials of the lot left', () => [R1, [make(1, [raw()], [q(L1, 3)]), birth(2, [L1 + '/21/1', L1 + '/21/2', L1 + '/21/3']), scan(3, 'shipping', [L1 + '/21/1', L1 + '/21/2', L1 + '/21/3'])]], { ask: [], quiet: [STAY], left: [0, 0], rest: 0 }],
  ['two of three serials left', () => [R1, [make(1, [raw()], [q(L1, 3)]), birth(2, [L1 + '/21/1', L1 + '/21/2', L1 + '/21/3']), scan(3, 'shipping', [L1 + '/21/1', L1 + '/21/2'])]], { ask: [], note: [STAY], left: [1, 0], rest: 1 }],
  ['one serial and 99 by amount', () => [R1, [make(1, [raw()], [q(L1, 100)]), birth(2, [L1 + '/21/1']), scan(3, 'shipping', [L1 + '/21/1']), scan(4, 'shipping', [q(L1, 99)])]], { ask: [], quiet: [STAY], left: [0, 0], rest: 0 }],
  ['the lot was destroyed', () => [R1, [make(1, [raw()], [q(L1, 100)]), end(2, 'destroying', [q(L1, 100)], { disposition: 'destroyed' })]], { ask: [], quiet: [STAY], left: [0, 0], rest: 0 }],
  ['30 of the lot were destroyed', () => [R1, [make(1, [raw()], [q(L1, 100)]), end(2, 'destroying', [q(L1, 30)], { disposition: 'destroyed' }), scan(3, 'shipping', [q(L1, 50)])]], { ask: [], note: [STAY], left: [0, 1], rest: 20 }],
  ['a warehouse sends on a part of what it got', () => [R1, [make(1, [raw()], [q(L1, 100)], at(1)), scan(2, 'shipping', [q(L1, 60)], at(1)), scan(5, 'receiving', [q(L1, 60)], at(2)), scan(6, 'shipping', [q(L1, 30)], at(2))]], { ask: [], note: [STAY], left: [0, 1], rest: 40 }],
  ['a warehouse sends on all of it', () => [R1, [make(1, [raw()], [q(L1, 100)], at(1)), scan(2, 'shipping', [q(L1, 100)], at(1)), scan(5, 'receiving', [q(L1, 100)], at(2)), scan(6, 'shipping', [q(L1, 100)], at(2))]], { ask: [], quiet: [STAY], left: [0, 0], rest: 0 }],
  ['the same without places', () => [R1, [make(1, [raw()], [q(L1, 100)]), scan(2, 'shipping', [q(L1, 100)]), scan(5, 'receiving', [q(L1, 100)]), scan(6, 'shipping', [q(L1, 100)])]], { ask: [], quiet: [STAY], left: [0, 0] }],
  ['made in kilograms, shipped in grams', () => [R1, [make(1, [raw()], [q(L1, 100, 'KGM')]), scan(3, 'shipping', [q(L1, 100000, 'GRM')])]], { ask: [], quiet: [STAY], left: [0, 0], rest: null }],
  ['used completely', () => [R1, [make(1, [raw()], [q(L1, 100)]), make(2, [q(L1, 100)], [X]), scan(3, 'shipping', [X])]], { ask: [], quiet: [STAY], left: [0, 0], used: 1, rest: 0 }],
  ['60 used, 40 left', () => [R1, [make(1, [raw()], [q(L1, 100)]), make(2, [q(L1, 60)], [X]), scan(3, 'shipping', [X, q(L1, 40)])]], { ask: [], quiet: [STAY], left: [0, 0], rest: 0 }],
  ['a serial was destroyed, one was sold on a DELETE', () => [R1, [make(1, [raw()], [S(1), S(2), S(3)]), end(2, 'destroying', [S(2)], { disposition: 'destroyed' }), end(3, 'retail_selling', [S(1)], { disposition: 'retail_sold' })]], { ask: [], note: [OTHER, STAY], quiet: [ENDED], left: [1, 0], used: 0, ended: 1 }],
]);

table('one piece leaves after a return', [
  ['returned, then one piece leaves, no places', () => [R1, [make(1, [raw()], [S(1)]), scan(3, 'shipping', [S(1)]), scan(9, 'receiving', [S(1)]), scan(11, 'shipping', [q(item(10001), 1)])]], { ask: ['CLASS_SHIPMENT_WITHOUT_LOT'] }],
  ['returned, then one piece leaves another place', () => [R1, [make(1, [raw()], [S(1)], at(1)), scan(3, 'shipping', [S(1)], at(1)), scan(9, 'receiving', [S(1)], at(7)), scan(11, 'shipping', [q(item(10001), 1)], at(1))]], { ask: [] }],
]);

table('the number of a thing ended, and the thing may go on under a new one', [
  ['a new label', () => [R1, [make(1, [raw()], [S(1)]), end(2, 'decommissioning', [S(1)]), birth(2, [S('1B')]), scan(3, 'shipping', [S('1B')])]], { ask: [ENDED], ship: [0, 0], used: 0, ended: 1 }],
  ['a new label, the lot is in the number', () => [R1, [make(1, [raw()], [S(1)]), end(2, 'decommissioning', [S(1)]), birth(2, [lot(10001, 'N5') + '/21/1B'])]], { ask: [ENDED] }],
  ['number ended, nothing new', () => [R1, [make(1, [raw()], [S(1), S(2)]), end(2, 'decommissioning', [S(1)]), scan(3, 'shipping', [S(2)])]], { ask: [], note: [ENDED], used: 0, ended: 1 }],
  ['scrapped, and other products with their own origin come later', () => [R1, [make(1, [raw()], [S(1)]), end(2, 'destroying', [S(1)]), make(3, [raw(R2)], [S(5)]), birth(4, [S(6)]), scan(5, 'shipping', [S(5), S(6)])]], { ask: [], quiet: [ENDED], ended: 1 }],
  ['number ended, other products have their own origin', () => [R1, [make(1, [raw()], [S(1)]), end(2, 'decommissioning', [S(1)]), make(3, [raw(R2)], [S(5)]), scan(5, 'shipping', [S(5)])]], { ask: [], note: [ENDED] }],
]);
