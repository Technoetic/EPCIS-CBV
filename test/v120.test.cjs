'use strict';

// v0.12.0 opt-in contracts: quantity-weighted lineage with commingling and
// population collapse, and judgment profiles with stale propagation.
// Synthetic documents only; no external project is a runtime dependency.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  weightedBlastRadius, declareProfile, judge, checkJudgment, UNIVERSES,
} = require('../kits/full/epcis/lineage.cjs');
const { blastRadius } = require('../kits/full/epcis/assurance.cjs');

const ROOT = path.join(__dirname, '..');
// A fixed secret, so that a run can be repeated. Real ones come from: dte secret
const SECRET = createHash('sha256').update('secret of this test file').digest('hex');
const lot = name => 'https://id.gs1.org/01/09520123456795/10/' + name;
const serial = n => 'https://id.gs1.org/01/09520123456788/21/' + n;
let seq = 0;
const event = fields => ({
  eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000' + String(++seq).padStart(2, '0'),
  eventTime: '2026-12-16T13:00:00+09:00', eventTimeZoneOffset: '+09:00', ...fields,
});
const doc = events => ({
  '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'],
  type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-16T17:30:00+09:00',
  epcisBody: { eventList: events },
});
const observed = id => event({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'receiving',
  disposition: 'in_progress', epcList: [id] });
const observedLot = (id, quantity, uom = 'KGM') => event({ type: 'ObjectEvent', action: 'OBSERVE',
  bizStep: 'receiving', disposition: 'in_progress',
  quantityList: [{ epcClass: id, quantity, uom }] });
const transform = (inputs, outputs) => event({ type: 'TransformationEvent',
  inputQuantityList: inputs.map(([id, quantity, uom = 'KGM']) =>
    quantity === null ? { epcClass: id, uom } : { epcClass: id, quantity, uom }),
  outputQuantityList: outputs.map(([id, quantity, uom = 'KGM']) =>
    quantity === null ? { epcClass: id, uom } : { epcClass: id, quantity, uom }) });

// A (30 kg) and B (10 kg) commingle into C (40 kg); C packs serial 1001.
function commingled() {
  seq = 0;
  return doc([
    observedLot(lot('A'), 30), observedLot(lot('B'), 10),
    transform([[lot('A'), 30], [lot('B'), 10]], [[lot('C'), 40]]),
    event({ type: 'TransformationEvent',
      inputQuantityList: [{ epcClass: lot('C'), quantity: 40, uom: 'KGM' }],
      outputEPCList: [serial(1001)] }),
  ]);
}

test('commingling shares follow input quantities', () => {
  const result = weightedBlastRadius([commingled()], { root: lot('A') });
  const byId = Object.fromEntries(result.affected.map(x => [x.id, x]));
  assert.equal(byId[lot('C')].fraction, 0.75);
  assert.equal(byId[lot('C')].tier, 'estimated');
  assert.equal(byId[serial(1001)].fraction, 0.75);
  assert.equal(result.custody.model, 'mass-balance');
  assert.equal(result.custody.provenanceCoverage, 1);
  assert.equal(result.commingling.length, 1);
  assert.deepEqual(result.massBalance.filter(m => m.uom === 'KGM').map(m => m.status),
    ['balanced', 'unknown']);
  // Deterministic: the same documents give the same bytes.
  assert.deepEqual(weightedBlastRadius([commingled()], { root: lot('A') }), result);
});

test('mass balance imbalance is reported and tolerance absorbs small gaps', () => {
  seq = 0;
  const d = doc([observedLot(lot('A'), 100),
    transform([[lot('A'), 100]], [[lot('C'), 99]])]);
  assert.equal(weightedBlastRadius([d], { root: lot('A') }).massBalance[0].status, 'imbalanced');
  assert.equal(weightedBlastRadius([d], { root: lot('A'), tolerance: 0.02 })
    .massBalance[0].status, 'balanced');
  assert.throws(() => weightedBlastRadius([d], { root: lot('A'), tolerance: 2 }), /tolerance/);
});

test('mixed input units make the share unknown, not converted', () => {
  seq = 0;
  // A is weighed, B is counted: no conversion is known, so no share is.
  const d = doc([observedLot(lot('A'), 30), observedLot(lot('B'), 10, 'H87'),
    transform([[lot('A'), 30], [lot('B'), 10, 'H87']], [[lot('C'), 40]])]);
  const result = weightedBlastRadius([d], { root: lot('A') });
  const c = result.affected.find(x => x.id === lot('C'));
  assert.equal(c.tier, 'unknown');
  assert.equal(c.fraction, null);
  assert.equal(c.fractionUpperBound, 1);
  assert.equal(result.custody.model, 'unknown');
  assert.equal(result.custody.provenanceCoverage, 0);
});

test('an uncaptured input tier collapses containment to the population', () => {
  seq = 0;
  // B is never observed or produced: the documents do not cover that tier.
  const d = doc([observedLot(lot('A'), 30),
    transform([[lot('A'), 30], [lot('B'), 10]], [[lot('C'), 40]]),
    transform([[lot('C'), 40]], [[lot('D'), 40]])]);
  const result = weightedBlastRadius([d], { root: lot('A') });
  assert.deepEqual(result.uncapturedInputs.map(x => x.input), [lot('B')]);
  const byId = Object.fromEntries(result.affected.map(x => [x.id, x]));
  assert.equal(byId[lot('C')].populationCollapse, true);
  assert.equal(byId[lot('C')].tier, 'unknown');
  assert.equal(byId[lot('D')].populationCollapse, true);
  // The arithmetic lower bound is still shown, labelled as a bound.
  assert.equal(byId[lot('C')].fractionLowerBound, 0.75);
});

test('weighted lineage keeps budget, depth and census discipline', () => {
  const d = commingled();
  const capped = weightedBlastRadius([d], { root: lot('A'), budget: 1 });
  assert.equal(capped.affected.length, 1);
  assert.equal(capped.truncated, true);
  const shallow = weightedBlastRadius([d], { root: lot('A'), maxDepth: 1 });
  assert.deepEqual(shallow.affected.map(x => x.id), [lot('C')]);
  const excluded = weightedBlastRadius([d], { root: lot('A'), exclude: [serial(1001)] });
  assert.equal(excluded.counts.censusExcluded, 1);
  assert.ok(!excluded.affected.some(x => x.id === serial(1001)));
  // The unweighted contract is untouched by the weighted layer.
  assert.equal(blastRadius([d], { root: lot('A') }).schema, 'epcis/blast-radius/2.0');
});

test('profiles declare every decision and reject partial declarations', () => {
  for (const name of Object.keys(UNIVERSES)) {
    const profile = declareProfile(name);
    assert.equal(profile.name, name);
    assert.match(profile.digest, /^sha256:[0-9a-f]{64}$/);
  }
  assert.throws(() => declareProfile('nope'), /unknown profile/);
  assert.throws(() => declareProfile({ name: 'mine', decisions: { tolerance: 0 } }),
    /declare every decision/);
  assert.throws(() => declareProfile({ name: 'mine', decisions: {
    tolerance: 0, masking: 'everything', graphDepth: null, sensorThreshold: null } }), /masking/);
  const mine = declareProfile({ name: 'mine', decisions: {
    tolerance: 0.001, masking: 'identifiers', graphDepth: 4, sensorThreshold: null } });
  assert.equal(mine.decisions.graphDepth, 4);
});

test('a judgment records profile, inputs and receipt, and goes stale on change', () => {
  const d = commingled();
  const maskOptions = { secret: SECRET };
  const judgment = judge([d], { root: lot('A'), profile: 'strict', maskOptions });
  assert.equal(judgment.profile.name, 'strict');
  assert.match(judgment.inputDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(judgment.receiptDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(judgment.lineage.counts.affected, 2);

  const current = checkJudgment(judgment, { documents: [commingled()], maskOptions });
  assert.equal(current.status, 'current');
  assert.deepEqual(current.reasons, []);

  seq = 0;
  const changed = doc([observedLot(lot('A'), 31), observedLot(lot('B'), 10),
    transform([[lot('A'), 31], [lot('B'), 10]], [[lot('C'), 41]])]);
  const staleInputs = checkJudgment(judgment, { documents: [changed], maskOptions });
  assert.equal(staleInputs.status, 'stale');
  assert.deepEqual(staleInputs.reasons, ['inputs-changed']);

  const staleRules = checkJudgment(judgment,
    { documents: [commingled()], maskOptions, rulesetOverrides: { validator: 'epcis-assurance/9.9.9' } });
  assert.deepEqual(staleRules.reasons, ['ruleset-changed']);

  const tampered = { ...judgment, verdict: { valid: true, errors: 0, warnings: 0 } };
  assert.ok(checkJudgment(tampered, {}).reasons.includes('seal-mismatch'));
});

test('weighted lineage and judgment run through the CLI', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v120-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'doc.json');
  fs.writeFileSync(file, JSON.stringify(commingled()));
  const run = args => execFileSync(process.execPath,
    [path.join(ROOT, 'scripts/epcis.cjs'), ...args], { encoding: 'utf8' });
  const weighted = JSON.parse(run(['contracts', 'weightedBlastRadius',
    '--file', file, '--root', lot('A')]));
  assert.equal(weighted.affected.find(x => x.id === lot('C')).fraction, 0.75);

  const judgment = JSON.parse(run(['contracts', 'judgmentProfile',
    '--file', file, '--root', lot('A'), '--profile', 'recall']));
  const judgmentFile = path.join(dir, 'judgment.json');
  fs.writeFileSync(judgmentFile, JSON.stringify(judgment));
  const fresh = JSON.parse(run(['contracts', 'judgmentStaleness',
    '--judgment', judgmentFile, '--file', file]));
  assert.equal(fresh.status, 'current');

  fs.writeFileSync(file, JSON.stringify(doc([observedLot(lot('A'), 1)])));
  assert.throws(() => run(['contracts', 'judgmentStaleness',
    '--judgment', judgmentFile, '--file', file]),
    e => e.status === 2 && JSON.parse(e.stdout).status === 'stale');
});

test('CLI keeps historical packing neighbors separate from material shares and flags legacy judgments', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-material-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.json');
  const judgmentFile = path.join(dir, 'judgment.json');
  const pallet = 'urn:epc:id:sscc:0614141.1234567890';
  const palletKey = 'https://id.gs1.org/00/106141412345678908';
  const sibling = serial(2002);
  const d = commingled();
  const run = (name, args = []) => JSON.parse(execFileSync(process.execPath,
    [path.join(ROOT, 'scripts/epcis.cjs'), 'contracts', name, '--file', file, ...args],
    { encoding: 'utf8' }));
  const opts = ['--root', lot('A')];
  const events = d.epcisBody.eventList;
  const packing = (type, action, children) => event({ type, action, parentID: pallet, childEPCs: children });
  for (const [add, expectedPhysical] of [
    [null, []],
    [packing('AggregationEvent', 'ADD', [serial(1001)]), [palletKey]],
    [packing('AggregationEvent', 'ADD', [sibling]), [palletKey, sibling]],
    [packing('AggregationEvent', 'DELETE', [serial(1001), sibling]), [palletKey, sibling]],
    [packing('AssociationEvent', 'OBSERVE', [serial(1001), serial(2003)]), [palletKey, sibling]],
  ]) {
    if (add) events.push(add);
    fs.writeFileSync(file, JSON.stringify(d));
    const result = run('weightedBlastRadius', opts);
    const byId = new Map(result.affected.map(row => [row.id, row]));
    for (const id of [lot('C'), serial(1001)]) assert.equal(byId.get(id).fraction, 0.75);
    assert.deepEqual([...byId.keys()].filter(id => ![lot('C'), serial(1001)].includes(id)).sort(),
      [...expectedPhysical].sort());
    for (const id of expectedPhysical) {
      const row = byId.get(id);
      assert.deepEqual([row.tier, row.fraction, row.fractionLowerBound, row.fractionUpperBound],
        ['unknown', null, 0, 1]);
    }
  }

  const fresh = run('judgmentProfile', opts);
  assert.equal(fresh.lineage.counts.unknown, 2);
  assert.equal(fresh.lineage.custody.provenanceCoverage, 0.5);
  const legacy = JSON.parse(JSON.stringify(fresh));
  delete legacy.lineage.calculation;
  delete legacy.digest;
  legacy.digest = require('../kits/full/epcis/assurance.cjs').digestOf(legacy);
  fs.writeFileSync(judgmentFile, JSON.stringify(legacy));
  assert.throws(() => run('judgmentStaleness', ['--judgment', judgmentFile]), err => {
    assert.equal(err.status, 2);
    const old = JSON.parse(err.stdout);
    assert.deepEqual(old.reasons, ['lineage-calculation-changed']);
    assert.equal(old.checks.seal, 'match');
    assert.equal(old.checks.ruleset, 'match');
    return true;
  });
});
