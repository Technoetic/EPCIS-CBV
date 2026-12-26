'use strict';

// Blast radius, weighted lineage and judgments on the shared reading of a
// history: split processes, spellings, containers that are used again, and what
// a report says when it cannot know. Expected shares are worked out by hand
// from the stated amounts. Synthetic documents only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { blastRadius, identifierKind } = require('../kits/full/epcis/assurance.cjs');
const { weightedBlastRadius, declareProfile, judge, checkJudgment, UNIVERSES } = require('../kits/full/epcis/lineage.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { readJSON, parseJSON } = require('../kits/full/epcis/input.cjs');
const { runContracts } = require('../kits/full/epcis/extras.cjs');

const S = n => 'https://id.gs1.org/01/09521234543213/21/' + n;
const LOT = n => 'https://id.gs1.org/01/09521234543213/10/' + n;
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1';
const PALLET = 'https://id.gs1.org/00/095212345678901235';
const CRATE = 'https://id.gs1.org/8003/09521234000037X9', CRATE_URN = 'urn:epc:id:grai:9521234.00003.X9';
let seq = 0;
const event = (type, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++seq).padStart(12, '0'),
  eventTime: new Date(Date.parse('2026-12-01T00:00:00Z') + seq * 60000).toISOString(), eventTimeZoneOffset: '+00:00', ...more });
const doc = (...eventList) => ({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', { ext: 'https://example.com/ext/' }],
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList } });
// Serials are text; [lot, amount, unit] is an amount of a lot.
const side = (list, serials, amounts) => {
  const a = list.filter(x => typeof x === 'string'), b = list.filter(Array.isArray).map(([epcClass, quantity, uom = 'KGM']) =>
    ({ epcClass, ...(quantity === undefined ? {} : { quantity }), ...(uom && quantity !== undefined ? { uom } : {}) }));
  return { ...(a.length ? { [serials]: a } : {}), ...(b.length ? { [amounts]: b } : {}) };
};
const make = (inputs, outputs, transformationID) => event('TransformationEvent', { ...(transformationID ? { transformationID } : {}),
  ...side(inputs, 'inputEPCList', 'inputQuantityList'), ...side(outputs, 'outputEPCList', 'outputQuantityList') });
const pack = (action, parentID, ...children) => event('AggregationEvent', { action, parentID, ...side(children, 'childEPCs', 'childQuantityList') });
const fit = (action, parentID, ...parts) => event('AssociationEvent', { action, parentID, ...side(parts, 'childEPCs', 'childQuantityList') });
const see = (...list) => event('ObjectEvent', { action: 'OBSERVE', bizStep: 'receiving', ...side(list, 'epcList', 'quantityList') });

const blast = (events, root, more = {}) => blastRadius([].concat(events), { root, ...more });
const weigh = (events, root, more = {}) => weightedBlastRadius([].concat(events), { root, ...more });
const view = r => Object.fromEntries(r.affected.map(x => [x.id, x.relation + ' ' + x.tier]));
const reasons = list => list.map(x => x.reason);
const row = (r, id) => r.affected.find(x => x.id === id);

test('a process recorded in several events is one process', () => {
  // EPCIS 2.0.1, TransformationEvent: "the inputs to any of those events may
  // have contributed in some way to each of the outputs in any of those same events."
  const id = 'https://example.com/process/7';
  const d = doc(make([[RAW, 30]], [], id), make([[LOT('OTHER'), 10]], [], id), make([], [S(1), [LOT('F'), 40]], id), see([RAW, 30], [LOT('OTHER'), 10]));
  const b = blast(d, RAW), w = weigh(d, RAW);
  assert.deepEqual(view(b), { [S(1)]: 'material estimated', [LOT('F')]: 'material estimated' });
  assert.equal(row(w, LOT('F')).fraction, 0.75);
  assert.equal(row(w, S(1)).fraction, 0.75);
  assert.equal(w.massBalance.length, 2, 'one row per unit of the process, not per event');
  assert.equal(w.massBalance.find(m => m.uom === 'KGM').status, 'balanced');
  assert.equal(w.massBalance[0].eventIDs.length, 3);
  assert.equal(w.massBalance[0].transformationID, id);
  // Both events name inputs and outputs: every output is reached.
  const both = doc(make([[RAW, 5]], [S(1)], id), make([[LOT('X'), 5]], [S(2)], id));
  assert.deepEqual(Object.keys(view(blast(both, RAW))).sort(), [S(1), S(2)]);
  assert.deepEqual(Object.keys(view(blast(both, LOT('X')))).sort(), [S(1), S(2)]);
  // Two processes stay two.
  assert.deepEqual(Object.keys(view(blast(doc(make([[RAW, 5]], [S(1)]), make([[LOT('X'), 5]], [S(2)])), RAW))), [S(1)]);
});

test('every spelling of an identifier is the same thing', () => {
  const urn = 'urn:epc:class:lgtin:9521000.000000.RAW1', own = 'https://brand.example.com/p/01/09521000000001/10/RAW1?17=271231';
  const events = [make([[urn, 5]], ['urn:epc:id:sgtin:9521234.054321.1']), pack('ADD', PALLET, 'https://brand.example.com/01/09521234543213/21/1?x=1')];
  const expected = { [S(1)]: 'material estimated', [PALLET]: 'container estimated' };
  const answers = [RAW, urn, own].map(root => blast(doc(...events), root));
  for (const b of answers) {
    assert.deepEqual(view(b), expected);
    assert.equal(b.root, RAW);
    assert.equal(b.observed, true);
    assert.deepEqual(b.alerts, []);
  }
  assert.ok(answers[2].aliases.some(a => a.from === own && a.to === RAW), 'the text that was asked for is an alias');
  // The same tier, whichever way the crate is written.
  for (const crate of [CRATE, CRATE_URN]) {
    assert.deepEqual(view(blast(doc(pack('ADD', crate, S(1))), crate)), { [S(1)]: 'contents exact' });
    assert.equal(identifierKind(crate), 'serial');
  }
  assert.equal(identifierKind('https://brand.example.com/01/09521234543213/21/1?x=1'), 'serial');
  assert.equal(identifierKind('https://id.gs1.org/01/09521234543213'), 'other');
});

test('a root that no event names is an alert with the likely names, not an empty answer', () => {
  const d = doc(make([[RAW, 5]], [S(1)]));
  const typo = blast(d, 'https://id.gs1.org/01/09521000000001/10/RAW2');
  assert.equal(typo.observed, false);
  assert.equal(typo.reviewRequired, true);
  assert.deepEqual(reasons(typo.alerts), ['ROOT_NOT_OBSERVED']);
  assert.deepEqual(typo.alerts[0].candidates[0], { id: RAW, why: 'same-item' });
  const judged = judge([d], { root: 'https://id.gs1.org/01/09521000000001/10/RAW2' });
  assert.equal(judged.lineage.observed, false);
  assert.equal(judged.reviewRequired, true);
  assert.equal(judged.lineage.custody.provenanceCoverage, null, 'nothing was reached, so nothing is covered');
  // The root is there and really leads nowhere.
  const alone = blast(doc(see([RAW, 5])), RAW);
  assert.equal(alone.reviewRequired, false);
  assert.deepEqual(reasons(alone.notices), ['NOTHING_LINKED']);
  // Only a withdrawn event names it.
  const wrong = see([RAW, 5]), gone = doc(wrong, { ...wrong, errorDeclaration: { declarationTime: '2026-12-09T00:00:00Z' } }, see(S(1)));
  assert.deepEqual(blast(gone, RAW).alerts[0].withdrawnEvents, [wrong.eventID]);
});

test('a container connects goods only while both are in it', () => {
  // The first load leaves the pallet before the second one is put on it.
  const reused = doc(pack('ADD', PALLET, S(1)), pack('DELETE', PALLET), pack('ADD', PALLET, S(2)));
  assert.deepEqual(view(blast(reused, S(1))), { [PALLET]: 'container estimated' });
  // The pallet itself is the question: both loads were on it.
  assert.deepEqual(view(blast(reused, PALLET)), { [S(1)]: 'contents exact', [S(2)]: 'contents exact' });
  // Together on it, and never exact.
  const shared = doc(pack('ADD', PALLET, S(1), S(2)), pack('DELETE', PALLET), pack('ADD', CRATE, S(2), S(3)));
  assert.deepEqual(view(blast(shared, S(1))), { [PALLET]: 'container estimated', [S(2)]: 'co-packed estimated' },
    'the neighbours of a neighbour are not followed');
  // What was made from a neighbour is still listed as co-packed.
  // It is not opened in its turn: a part fitted to it never met the root.
  const used = doc(pack('ADD', PALLET, S(1), S(2)), pack('DELETE', PALLET), make([S(2)], [S(9)]), fit('ADD', S(9), S(7)));
  assert.equal(view(blast(used, S(1)))[S(9)], 'co-packed estimated');
  assert.equal(S(7) in view(blast(used, S(1))), false);
  // A neighbour that was used before it met the root is no path.
  const early = doc(make([[LOT('N'), 1]], [S(8)]), pack('ADD', PALLET, S(1), [LOT('N'), 4]));
  assert.equal(S(8) in view(blast(early, S(1))), false);
});

test('the strongest relation is reported and the budget keeps it first', () => {
  // S2 shared the pallet with the root and was also made from it.
  const d = doc(pack('ADD', PALLET, S(1), S(3)), pack('DELETE', PALLET), make([S(1)], [S(2)]), pack('ADD', CRATE, S(2), S(3)));
  const all = blast(d, S(1));
  assert.deepEqual(view(all), { [S(2)]: 'material exact', [PALLET]: 'container estimated', [CRATE]: 'container estimated', [S(3)]: 'co-packed estimated' });
  assert.deepEqual(all.counts.byRelation, { material: { exact: 1, estimated: 0 }, contents: { exact: 0, estimated: 0 },
    container: { exact: 0, estimated: 2 }, 'co-packed': { exact: 0, estimated: 1 } });
  const cut = blast(d, S(1), { budget: 1 });
  assert.deepEqual(cut.affected.map(x => x.id), [S(2)]);
  assert.deepEqual([cut.truncated, cut.omitted, cut.reviewRequired], [true, 3, true]);
  assert.deepEqual([cut.alerts[0].reason, cut.alerts[0].budget, cut.alerts[0].omitted], ['TRUNCATED', 1, 3]);
});

test('a serial path through a container without a serial number is not exact', () => {
  const tote = 'https://example.com/totes/7';
  const direct = doc(pack('ADD', CRATE, S(1)), make([CRATE], [S(9)]));
  assert.equal(view(blast(direct, S(1)))[S(9)], 'material exact');
  const nested = doc(pack('ADD', tote, S(1)), pack('ADD', CRATE, tote), make([CRATE], [S(9)]));
  assert.equal(view(blast(nested, S(1)))[S(9)], 'material estimated');
  assert.equal(row(blast(nested, S(1)), S(9)).through, CRATE);
});

test('a way through a lot is not exact, even if serials lead to the same product later', () => {
  const [part, tested, sample, next] = [S(1), S(2), S(3), S(9)];
  const born = event('ObjectEvent', { action: 'ADD', bizStep: 'commissioning', epcList: [tested], ilmd: { 'ext:lotNumber': 'L' } });
  // The product belongs to a lot that was made from the part. Serials alone lead
  // to it from the repair on, and the sample was cut before that.
  const b = blast(doc(make([part], [next, [LOT('L'), 10, null]]), born, make([tested], [sample, tested]), make([next, tested], [tested])), part);
  assert.deepEqual(view(b), { [next]: 'material exact', [tested]: 'material exact', [LOT('L')]: 'material estimated', [sample]: 'material estimated' });
});

test('an amount of an item without a number may turn contents into a product', () => {
  const ITEM = 'https://id.gs1.org/01/09521234543213';
  const history = input => doc(make([[RAW, 5]], [S(2), S(4)]), make([input], [S(3)]), fit('ADD', S(4), S(3)));
  const asked = blast(history([ITEM, 1, null]), RAW), known = blast(history(S(2)), RAW);
  assert.equal(row(asked, S(3)).relation, 'contents');
  assert.deepEqual(reasons(asked.alerts), ['CLASS_WITHOUT_LOT']);
  assert.equal(row(known, S(3)).relation, 'material');
  assert.deepEqual(known.alerts, []);
});

test('parts travel with the product that they are fitted to', () => {
  const d = doc(fit('ADD', S(50), S(1)), pack('ADD', PALLET, S(50)));
  assert.deepEqual(view(blast(d, S(1))), { [S(50)]: 'container estimated', [PALLET]: 'container estimated' });
  assert.deepEqual(view(blast(d, S(50))), { [S(1)]: 'contents exact', [PALLET]: 'container estimated' });
  // Taken off before the pallet was loaded.
  const off = doc(fit('ADD', S(50), S(1)), fit('DELETE', S(50), S(1)), pack('ADD', PALLET, S(50)));
  assert.deepEqual(view(blast(off, S(1))), { [S(50)]: 'container estimated' });
});

test('goods in a crate go into the process with their own amounts', () => {
  const d = doc(see([RAW, 30], [LOT('B'), 10]), pack('ADD', CRATE, [RAW, 30]), make([CRATE, [LOT('B'), 10]], [[LOT('F'), 40]]), pack('DELETE', CRATE));
  const w = weigh(d, RAW), f = row(w, LOT('F'));
  assert.deepEqual([f.relation, f.fraction, f.tier], ['material', 0.75, 'estimated']);
  assert.deepEqual(w.massBalance.map(m => [m.uom, m.input, m.output, m.status]), [['KGM', 40, 40, 'balanced']]);
  assert.equal(w.reviewRequired, false);
  assert.equal(row(weigh(d, LOT('B')), LOT('F')).fraction, 0.25);
});

test('a container that nobody recorded a load for is said, an emptied one is not', () => {
  const blind = doc(see([RAW, 5]), make([[RAW, 5]], [S(1)]), make([CRATE], [S(9)]));
  assert.deepEqual(reasons(blast(blind, RAW).alerts), ['UNKNOWN_INPUT_CONTENTS']);
  assert.equal(blast(blind, RAW).alerts[0].id, CRATE);
  assert.equal(row(weigh(doc(see([RAW, 5]), make([[RAW, 5], CRATE], [[LOT('F'), 5]])), RAW), LOT('F')).fraction, null);
  // An empty pallet inside a full crate: the documents show how it was emptied.
  const emptied = doc(pack('ADD', PALLET, S(1)), pack('ADD', CRATE, PALLET, S(2)), pack('DELETE', PALLET), make([CRATE], [S(9)]));
  assert.deepEqual(blast(emptied, S(2)).alerts, []);
  // The question is a container, or it was in something affected.
  assert.deepEqual(reasons(blast(doc(see(PALLET)), PALLET).alerts), ['NO_KNOWN_CONTENTS']);
  const other = 'https://id.gs1.org/00/395212349003972496';
  assert.deepEqual(reasons(blast(doc(pack('ADD', PALLET, other)), PALLET).alerts), ['NO_KNOWN_CONTENTS']);
  // Seen in the container without being put there.
  const loose = blast(doc(pack('ADD', PALLET, S(1)), pack('DELETE', PALLET, S(1), S(2))), S(1));
  assert.deepEqual(reasons(loose.alerts), ['PACKING_NOT_RECORDED']);
});

test('a process uses up what was in the crate', () => {
  // Filled again without an unpack event: the new load never met the old one.
  const again = doc(pack('ADD', CRATE, S(1), S(2)), make([CRATE], [S(9)]), pack('ADD', CRATE, S(3)));
  assert.deepEqual(view(blast(again, S(1))), { [S(9)]: 'material exact', [CRATE]: 'container estimated', [S(2)]: 'co-packed estimated' });
  // Put in and used at one and the same moment: they were together.
  const fill = pack('ADD', CRATE, S(1), S(2)), use = make([CRATE], [S(9)]);
  assert.deepEqual(view(blast(doc(fill, { ...use, eventTime: fill.eventTime }), S(1))),
    { [S(9)]: 'material exact', [CRATE]: 'container estimated', [S(2)]: 'co-packed estimated' });
  // Unpacked on paper afterwards. Used again, the crate does not bring the old load back.
  const paper = [pack('ADD', CRATE, S(1)), make([CRATE], [S(9)]), pack('DELETE', CRATE, S(1))];
  assert.deepEqual(blast(doc(...paper), S(1)).alerts, []);
  for (const last of [paper[2], pack('DELETE', CRATE)]) {
    const reused = blast(doc(paper[0], paper[1], last, make([CRATE], [S(8)])), S(1));
    assert.equal(S(8) in view(reused), false);
    assert.deepEqual(reasons(reused.alerts), ['UNKNOWN_INPUT_CONTENTS']);
  }
});

test('a drum can feed two batches, a serial cannot', () => {
  const drum = weigh(doc(see([RAW, 40]), pack('ADD', CRATE, [RAW, 40]), make([CRATE], [[LOT('F'), 30]]), make([CRATE, [LOT('B'), 5]], [[LOT('G'), 15]])), RAW);
  for (const lot of ['F', 'G']) assert.equal(row(drum, LOT(lot)).relation, 'material');
  // Nobody recorded how much each batch took out of the 40 kg.
  assert.deepEqual([row(drum, LOT('G')).fraction, row(drum, LOT('G')).fractionLowerBound], [null, 0]);
  assert.deepEqual(drum.massBalance.map(m => m.status), ['unknown', 'unknown']);
  assert.equal(drum.reviewRequired, false);
  const twice = blast(doc(pack('ADD', CRATE, S(1)), make([CRATE], [S(8)]), make([CRATE], [S(9)])), S(1));
  assert.deepEqual([view(twice)[S(8)], view(twice)[S(9)]], ['material exact', 'material estimated']);
  assert.deepEqual(reasons(twice.alerts), ['CONTENTS_USED_TWICE']);
});

test('a lot and its serials: known members are listed, unclear amounts are said', () => {
  const born = event('ObjectEvent', { action: 'ADD', bizStep: 'commissioning', epcList: [S(1), S(2)], ilmd: { 'ext:lotNumber': 'L7' } });
  assert.deepEqual(view(blast(doc(born), LOT('L7'))), { [S(1)]: 'material estimated', [S(2)]: 'material estimated' });
  // One piece of the lot was used. Was it serial 1?
  const used = doc(born, make([[LOT('L7'), 1, null]], [S(9)]));
  assert.deepEqual(view(blast(used, LOT('L7')))[S(9)], 'material estimated');
  assert.deepEqual(reasons(blast(used, S(1)).alerts), ['LOT_MAY_INCLUDE_SERIAL']);
  // The item without a lot number: nobody can tell which lot that was.
  const item = 'https://id.gs1.org/01/09521000000001';
  const vague = doc(see([RAW, 5]), make([[item, 5]], [S(9)]));
  assert.deepEqual(reasons(blast(vague, RAW).alerts), ['CLASS_WITHOUT_LOT']);
  assert.equal(blast(vague, RAW).alerts[0].id, item);
});

test('an unread identifier next to the root is an alert, elsewhere a notice', () => {
  const broken = 'urn:epc:id:sgtin:9521234.05432.1'; // one digit short
  const d = doc(make([S(1)], [broken]), see(S(5)));
  assert.deepEqual(reasons(blast(d, S(1)).alerts), ['UNREADABLE_IDENTIFIER']);
  const far = blast(d, S(5));
  assert.deepEqual([far.alerts, reasons(far.notices)], [[], ['UNREADABLE_IDENTIFIER', 'NOTHING_LINKED']]);
});

test('an uncaptured supply is unknown on every path, whatever the lots are called', () => {
  // M is half raw. N is half something that no event captured. S is half M and half N.
  const build = ([m, n]) => doc(see([RAW, 10], [LOT('K'), 5]), make([[RAW, 5], [LOT('K'), 5]], [[LOT(m), 10]]),
    make([[RAW, 5], [LOT('NOBODY'), 5]], [[LOT(n), 10]]), make([[LOT(m), 10], [LOT(n), 10]], [[LOT('S'), 20]]));
  for (const names of [['A', 'Z'], ['Z', 'A'], ['M1', 'N1'], ['Z1', 'N1']]) {
    const w = weigh(build(names), RAW), s = row(w, LOT('S'));
    assert.deepEqual([s.fraction, s.fractionLowerBound, s.fractionUpperBound, s.populationCollapse], [null, 0.5, 1, true], names.join());
    assert.equal(row(w, LOT(names[0])).fraction, 0.5);
    assert.deepEqual(reasons(w.notices), ['UNCAPTURED_INPUTS']);
  }
});

test('a lot that two processes made is a mixture of both', () => {
  const d = doc(see([RAW, 10], [LOT('B'), 10]), make([[RAW, 10]], [[LOT('F'), 10]]), make([[LOT('B'), 10]], [[LOT('F'), 30]]));
  assert.equal(row(weigh(d, RAW), LOT('F')).fraction, 0.25);
  assert.equal(row(weigh(d, LOT('B')), LOT('F')).fraction, 0.75);
});

test('mass balance does not trip over binary fractions', () => {
  const d = out => doc(see([RAW, 0.1], [LOT('B'), 0.2]), make([[RAW, 0.1], [LOT('B'), 0.2]], [[LOT('F'), out]]));
  assert.equal(weigh(d(0.3), RAW).massBalance[0].status, 'balanced');
  assert.equal(weigh(d(0.3001), RAW).massBalance[0].status, 'imbalanced');
});

test('blast radius and trace agree on what was made', () => {
  const id = 'https://example.com/process/1';
  const d = doc(see([RAW, 9]), make([[RAW, 9]], [], id), make([], [S(1), S(2)], id), make([S(1)], [S(3)]), pack('ADD', PALLET, S(2), S(4)));
  const made = blast(d, RAW).affected.filter(x => x.relation === 'material').map(x => x.id).sort();
  assert.deepEqual(made, trace(history([d]), RAW).produced);
});

test('a judgment keeps what was cut off and says what it did not evaluate', () => {
  const d = doc(see([RAW, 5]), make([[RAW, 5]], [S(1), S(2), S(3)]));
  const cut = judge([d], { root: RAW, budget: 2 });
  assert.equal(cut.schema, 'epcis/judgment/2.0');
  assert.deepEqual([cut.lineage.truncated, cut.lineage.budget, cut.lineage.omitted, cut.reviewRequired], [true, 2, 1, true]);
  assert.deepEqual(reasons(cut.alerts), ['TRUNCATED']);
  assert.deepEqual(cut.lineage.counts.byRelation.material, { exact: 0, estimated: 2, unknown: 0 });
  assert.deepEqual(reasons(checkJudgment(cut, { documents: [d] }).alerts), ['JUDGMENT_HAS_ALERTS']);
  const whole = judge([d], { root: RAW });
  assert.deepEqual([whole.lineage.truncated, whole.reviewRequired, whole.alerts, whole.notEvaluated], [false, false, [], []]);
  // No built-in profile carries a number that nothing reads.
  for (const name of Object.keys(UNIVERSES)) assert.equal(declareProfile(name).decisions.sensorThreshold, null);
  // The help names every built-in profile.
  const { commands } = require('../kits/full/epcis/options.cjs');
  assert.equal(commands.contracts.judgmentProfile.options.find(([name]) => name === 'profile')[1], Object.keys(UNIVERSES).join('|'));
  const mine = judge([d], { root: RAW, profile: { name: 'mine', decisions: { tolerance: 0, masking: 'none', graphDepth: null, sensorThreshold: 3 } } });
  assert.deepEqual(mine.notEvaluated, ['sensorThreshold']);
  assert.deepEqual(reasons(mine.notices), ['SENSOR_THRESHOLD_NOT_EVALUATED']);
  // A masked judgment names the gaps without the identifiers in them.
  const gapped = [doc(see([RAW, 5]), make([[RAW, 5]], [S(1)]), make([CRATE], [S(9)]))];
  const strict = judge(gapped, { root: RAW, profile: 'strict', maskOptions: { secret: randomBytes(32).toString('hex') } });
  assert.deepEqual(reasons(strict.alerts), ['UNKNOWN_INPUT_CONTENTS']);
  assert.deepEqual(reasons(judge(gapped, { root: RAW, profile: 'strict', maskOptions: { allowGuessable: true } }).alerts), ['UNKNOWN_INPUT_CONTENTS', 'GUESSABLE_HASHES']);
  assert.equal(JSON.stringify(strict.alerts).includes('8003'), false);
});

test('a judgment made by v0.14.1 can still be read', () => {
  // Written by v0.14.1 for the bundled example with --profile strict.
  const old = JSON.parse(OLD);
  const r7 = require('../kits/full/examples/epcis/r7.json');
  const result = checkJudgment(old, { documents: [r7] });
  assert.equal(result.status, 'stale');
  assert.ok(result.reasons.includes('lineage-calculation-changed'));
  for (const reason of ['seal-mismatch', 'profile-changed', 'inputs-changed']) assert.equal(result.reasons.includes(reason), false, reason);
  assert.deepEqual(reasons(result.notices), ['SENSOR_THRESHOLD_NOT_EVALUATED']);
});

test('the command line says that a report needs review and can fail on it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-lineage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.json');
  fs.writeFileSync(file, JSON.stringify(doc(see([RAW, 5]), make([[RAW, 5]], [S(1), S(2), S(3)]))));
  const args = ['--file', file, '--root', RAW];
  // One real process for the exit code, the rest in this one: starting node is slow.
  const real = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), 'contracts', 'judgmentProfile', ...args, '--budget', '1', '--fail-on-review'], { encoding: 'utf8' });
  assert.deepEqual([real.status, real.stderr], [2, 'epcis: review required — 1 reason(s): TRUNCATED\n']);
  assert.equal(JSON.parse(real.stdout).reviewRequired, true);
  const run = (name, ...more) => {
    const out = t.mock.method(console, 'log', () => {}), err = t.mock.method(console, 'error', () => {}), before = process.exitCode;
    try { runContracts([name, ...args, ...more]); return { code: process.exitCode ?? 0, lines: err.mock.callCount(), report: JSON.parse(out.mock.calls[0].arguments[0]) }; }
    finally { process.exitCode = before; out.mock.restore(); err.mock.restore(); }
  };
  for (const name of ['blastRadius', 'weightedBlastRadius', 'judgmentProfile']) {
    const calm = run(name, '--fail-on-review'), loud = run(name, '--budget', '1'), failing = run(name, '--budget', '1', '--fail-on-review');
    assert.deepEqual([calm.code, calm.lines, calm.report.reviewRequired], [0, 0, false], name);
    assert.deepEqual([loud.code, loud.lines, loud.report.reviewRequired], [0, 1, true], name);
    assert.equal(failing.code, 2, name);
  }
});

test('a limit names itself, the actual size and the way out', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, Buffer.alloc(5 * 1024 * 1024, 32));
  assert.throws(() => readJSON(big), e => e.code === 'TooLarge' && /big\.json has 5\.0 MiB.*at most 4 MiB.*--file/.test(e.reason));
  assert.throws(() => parseJSON(Buffer.from('[1,2]'), 4), e => e.code === 'TooLarge' && /5 bytes.*up to 4/.test(e.reason));
  assert.throws(() => runContracts(['blastRadius', '--root', RAW, ...Array.from({ length: 17 }, () => ['--file', big]).flat()]),
    e => e.code === 'TooLarge' && /17 documents.*up to 16.*Merge/.test(e.reason));
});

const OLD = '{"schema":"epcis/judgment/1.0","profile":{"schema":"epcis/judgment-profile/1.0","name":"strict","decisions":{"tolerance":0,"masking":"identifiers","graphDepth":null,"sensorThreshold":3},"digest":"sha256:4617030b137493b95cc04d908d2acdb8b899042c7b492215ee8a91ebdb476041"},"root":"https://id.gs1.org/01/09520123456795/10/R7","inputs":["sha256:4fff8611abc2160abb037335b0aaf047a225530cfba7c1896089a2b203b68730"],"inputDigest":"sha256:9cbe43f0bfa9cc4f64348efbe72cb1ab6f6e2fdc0a6255025df9879f34f981e7","rulesetDigest":"sha256:3351f8416767d2ecb5a22dbd886c42645668d720b07390dea4d1d0069d5a019c","receiptDigest":"sha256:0a9ae5a841bd4992f6346162528bf96a1694dcf65de9dadb60b40ffbb88eeaf4","verdict":{"valid":true,"errors":0,"warnings":0},"lineage":{"calculation":"transformation-only/1","counts":{"affected":3,"exact":0,"estimated":2,"unknown":1,"censusExcluded":0},"custody":{"model":"unknown","provenanceCoverage":0.666666666667},"massBalance":[{"eventID":"urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700001","uom":null,"status":"unknown"},{"eventID":"urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700001","uom":"KGM","status":"unknown"}]},"limits":["A judgment records the profile, inputs and ruleset it was made under; it does not prove the recorded movement happened.","Stale means the inputs, ruleset or lineage calculation changed since the judgment. Judge again on the current inputs.","The judgment is not signed. Anyone who edits it can recompute its digest."],"digest":"sha256:52d148eb173fad1609392a7bd424736f968908182ed80051e730309721af8f22"}';
