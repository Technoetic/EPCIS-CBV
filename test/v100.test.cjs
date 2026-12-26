'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  conformanceCases, runConformance, rulesetCommitment,
  validationReceipt, verifyReceipt, blastRadius, identifierKind,
} = require('../kits/full/epcis/assurance.cjs');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const r7 = require('../kits/full/examples/epcis/r7.json');
const root = r7.epcisBody.eventList[0].inputQuantityList[0].epcClass;
const serial = r7.epcisBody.eventList[0].outputEPCList[0];
// A fixed secret, so that a run can be repeated. Real ones come from: dte secret
const SECRET = createHash('sha256').update('secret of this test file').digest('hex');

function cli(...args) {
  return JSON.parse(execFileSync(process.execPath,
    [path.join(__dirname, '../scripts/epcis.cjs'), ...args], { encoding: 'utf8' }));
}

test('every conformance case violates exactly one declared rule', () => {
  const result = runConformance();
  assert.equal(result.baseValid, true);
  assert.equal(result.cases, conformanceCases().length);
  assert.equal(result.passed, result.cases);
  for (const r of result.results) {
    assert.deepEqual(r.actual, [r.expect], r.id);
    assert.deepEqual(r.extraFindings, [], r.id);
  }
  const ids = conformanceCases().map(c => c.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('conformance suite runs through the CLI contract surface', () => {
  const result = cli('contracts', 'conformanceSuite');
  assert.equal(result.schema, 'epcis/conformance/1.0');
  assert.equal(result.passed, result.cases);
});

test('receipt pins the ruleset and detects a later ruleset change', () => {
  const { receipt, ...verdict } = validationReceipt([r7], 'compatible');
  assert.equal(receipt.schema, 'epcis/validation-receipt/1.1');
  assert.match(receipt.ruleset.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(receipt.verdict.valid, verdict.valid);
  assert.deepEqual(verifyReceipt(receipt).mismatches, []);
  assert.equal(verifyReceipt(receipt).valid, true);
  const changed = verifyReceipt(receipt, { unitTable: 'sha256:' + '0'.repeat(64) });
  assert.equal(changed.valid, false);
  assert.deepEqual(changed.mismatches, ['unitTable']);
  assert.notEqual(changed.currentDigest, changed.claimedDigest);
  assert.ok(receipt.limits.some(x => x.includes('does not prove the recorded movement')));
});

test('ruleset commitment is deterministic and component-sensitive', () => {
  assert.deepEqual(rulesetCommitment(), rulesetCommitment());
  assert.notEqual(rulesetCommitment({ validator: 'other/9.9.9' }).digest,
    rulesetCommitment().digest);
});

test('masked receipt hides identifiers but keeps the verdict checkable', () => {
  const result = validationReceipt([r7], 'compatible', { mask: true, maskOptions: { secret: SECRET } });
  const text = JSON.stringify(result.receipt.masked);
  assert.ok(!text.includes(serial));
  assert.equal(verifyReceipt(result.receipt).valid, true);
});

test('default review output carries no receipt', () => {
  const plain = review([r7], 'compatible');
  assert.equal('receipt' in plain, false);
  const withReceipt = cli('cbv', 'validate', '--profile', 'compatible',
    '--receipt', '--file', path.join(__dirname, '../kits/full/examples/epcis/r7.json'));
  assert.equal(withReceipt.receipt.schema, 'epcis/validation-receipt/1.1');
  assert.equal(withReceipt.valid, plain.valid);
  assert.equal(withReceipt.errors, plain.errors);
});

test('blast radius from a lot labels every downstream unit estimated', () => {
  const result = blastRadius([r7], { root });
  assert.equal(result.rootKind, 'lot');
  assert.equal(result.counts.exact, 0);
  assert.equal(result.counts.estimated, result.counts.affected);
  assert.ok(result.affected.some(x => x.id === serial && x.depth === 1));
  assert.equal(result.truncated, false);
  // Deterministic: same input, same output.
  assert.deepEqual(blastRadius([r7], { root }), result);
});

test('blast radius from a serial names its container without calling it exact', () => {
  const result = blastRadius([r7], { root: serial });
  assert.equal(result.rootKind, 'serial');
  assert.ok(result.counts.affected > 0);
  const parent = result.affected.find(x => x.via === 'aggregation');
  assert.ok(parent, 'expected an aggregation hop');
  // The container is affected for what it held, not made from the serial.
  assert.equal(parent.relation, 'container');
  assert.equal(parent.tier, 'estimated');
});

test('census exclusion removes synthetic identifiers before traversal', () => {
  const result = blastRadius([r7], { root, exclude: [serial] });
  assert.equal(result.counts.censusExcluded, 1);
  assert.ok(!result.affected.some(x => x.id === serial));
  assert.throws(() => blastRadius([r7], { root, exclude: [root] }), /excluded/);
});

test('output budget truncates deterministically and says so', () => {
  const full = blastRadius([r7], { root });
  assert.ok(full.counts.affected > 1);
  const capped = blastRadius([r7], { root, budget: 1 });
  assert.equal(capped.counts.affected, 1);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.affected, full.affected.slice(0, 1));
  assert.throws(() => blastRadius([r7], { root, budget: 0 }), /budget/);
});

test('blast radius runs through the CLI with exclude and budget', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v100-'));
  try {
    const input = path.join(dir, 'r7.json');
    fs.writeFileSync(input, JSON.stringify(r7));
    const result = cli('contracts', 'blastRadius', '--file', input,
      '--root', root, '--budget', '2', '--exclude', serial);
    assert.equal(result.schema, 'epcis/blast-radius/2.0');
    assert.equal(result.counts.censusExcluded, 1);
    assert.ok(result.counts.affected <= 2);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('identifier kinds separate serials from lots', () => {
  assert.equal(identifierKind(serial), 'serial');
  assert.equal(identifierKind(root), 'lot');
  assert.equal(identifierKind('https://example.com/thing'), 'other');
});
