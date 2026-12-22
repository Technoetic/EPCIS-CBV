'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validationReceipt, rulesetCommitment, runConformance, digestOf } = require('../kits/full/epcis/assurance.cjs');
const { withdrawalImpact, readLedgers, RULES, DEPENDENTS } = require('../kits/full/epcis/withdrawal.cjs');
const shipped = require('../kits/full/epcis/cbv/withdrawals.json');

const engine = path.join(__dirname, '../kits/full/epcis');
const base = JSON.parse(fs.readFileSync(path.join(__dirname, '../kits/full/examples/cbv/base.json'), 'utf8'));
const temp = JSON.parse(fs.readFileSync(path.join(__dirname, '../kits/full/examples/cbv/temp.json'), 'utf8'));
const HEX = n => 'sha256:' + String(n).repeat(64);
const OLD = { rulesetOverrides: { validator: 'synthetic/old' } };
const oldRuleset = rulesetCommitment(OLD.rulesetOverrides).digest;
const installed = rulesetCommitment().digest;

function doc(sample, change) {
  const copy = structuredClone(sample);
  change?.(copy.epcisBody.eventList[0]);
  return copy;
}
const clean = doc(base);
const flagged = doc(base, e => { e.bizStep = 'receiving'; e.disposition = 'in_transit'; });
const wrongUnit = doc(temp, e => { e.sensorElementList[0].sensorReport[0].uom = 'KGM'; });
const issue = (document, options) => validationReceipt([document], 'compliant', options).receipt;
const record = changes => ({ id: 'SYNTHETIC-1', date: '2026-12-22', subject: 'rule:ReceivingInTransit',
  effect: 'over-reported', reason: 'Synthetic example. The rule itself is not in doubt.', ...changes });
const ledger = (...withdrawals) => ({ schema: 'epcis/withdrawals/1.0', withdrawals });
const impact = (receipt, ...records) => withdrawalImpact([receipt], { withdrawals: [ledger(...records)] }).results[0];

test('the shipped ledger is valid and holds only real withdrawals', () => {
  assert.deepEqual(readLedgers([shipped]).map(w => w.id), shipped.withdrawals.map(w => w.id));
  assert.ok(shipped.withdrawals.every(w => !/synthetic/i.test(w.id + w.reason)));
  assert.equal(withdrawalImpact([issue(clean)]).counts.receipts, 1);
});

test('a rule that reported too much is traced to the receipts where it reported', () => {
  const hit = impact(issue(flagged), record());
  assert.equal(hit.tier, 'exact');
  assert.deepEqual(hit.matches, [{ withdrawal: 'SYNTHETIC-1', subject: 'rule:ReceivingInTransit',
    tier: 'exact', because: 'rule-reported', codes: ['ReceivingInTransit'] }]);
  assert.equal(impact(issue(clean), record()).tier, null);
  assert.equal(impact(issue(wrongUnit), record()).tier, null);
});

test('a rule that missed something leaves every receipt open', () => {
  for (const effect of ['under-reported', 'both']) {
    const hit = impact(issue(clean), record({ effect }));
    assert.equal(hit.tier, 'estimated');
    assert.equal(hit.matches[0].because, 'rule-may-have-missed');
  }
  assert.equal(impact(issue(flagged), record({ effect: 'both' })).tier, 'exact');
  assert.equal(impact(issue(flagged), record({ effect: 'under-reported' })).tier, 'estimated');
});

test('withdrawing a table or a source file follows its dependent rules', () => {
  const units = record({ subject: 'data:unitTable' });
  assert.deepEqual(impact(issue(wrongUnit), units).matches[0].codes, ['UnitMismatch']);
  assert.equal(impact(issue(flagged), units).tier, null);
  assert.equal(impact(issue(flagged), record({ subject: 'code:cbv/review.cjs' })).tier, 'exact');
  assert.equal(impact(issue(clean), record({ subject: 'data:terms' })).tier, null);
  const summary = withdrawalImpact([issue(clean)], { withdrawals: [ledger(units, record({ id: 'SYNTHETIC-2', subject: 'data:terms' }))] });
  assert.deepEqual(summary.withdrawals.map(w => w.dependentRules), [['UnitMismatch', 'UnitNotChecked'], 'all']);
});

test('ruleset lists separate wrong, corrected and unknown rules', () => {
  const old = issue(flagged, OLD), current = issue(flagged);
  assert.equal(old.ruleset.digest, oldRuleset);
  const listed = record({ rulesets: [oldRuleset] });
  assert.equal(impact(old, listed).tier, 'exact');
  // Not being listed is no evidence of a correction, for the installed rules
  // either: a comment changes the hash, and a mistyped hash matches nothing.
  assert.deepEqual([impact(current, listed).tier, impact(current, listed).matches[0].because], ['estimated', 'ruleset-not-listed']);
  assert.equal(impact(current, record({ rulesets: [current.digest] })).tier, 'estimated');
  assert.equal(impact(current, record({ rulesets: [oldRuleset], correctedRulesets: [installed] })).tier, null);
  assert.equal(impact(current, record({ rulesets: [oldRuleset, installed] })).tier, 'exact');
  const other = issue(flagged, { rulesetOverrides: { validator: 'synthetic/other' } });
  const open = impact(other, listed);
  assert.deepEqual([open.tier, open.matches[0].because], ['estimated', 'ruleset-not-listed']);
  assert.equal(impact(other, record({ rulesets: [oldRuleset], correctedRulesets: [other.ruleset.digest] })).tier, null);
  // Without a list every ruleset counts, until a corrected one is named.
  assert.equal(impact(current, record()).tier, 'exact');
  assert.equal(impact(current, record({ correctedRulesets: [installed] })).tier, null);
});

test('receipts that cannot show their findings stay candidates', () => {
  const altered = structuredClone(issue(clean));
  altered.verdict.events = 7;
  const broken = impact(altered, record());
  assert.deepEqual([broken.consistent, broken.tier, broken.matches[0].because], [false, 'estimated', 'receipt-inconsistent']);
  const many = structuredClone(wrongUnit);
  many.epcisBody.eventList = Array(201).fill(many.epcisBody.eventList[0]);
  const truncated = issue(many);
  assert.ok(truncated.verdict.omittedFindings > 0);
  assert.equal(impact(truncated, record()).matches[0].because, 'findings-not-named');
  const legacy = (errors, warnings) => ({ schema: 'epcis/validation-receipt/1.0', profile: 'epcis/cbv/2.0/compliant',
    ruleset: { digest: digestOf({ terms: 'x' }), components: { terms: 'x' } }, verdict: { valid: !errors, documents: 1, events: 1, errors, warnings } });
  assert.equal(impact(legacy(0, 0), record()).tier, null);
  const edited = legacy(1, 0);
  edited.verdict.errors = 0;
  assert.equal(impact(edited, record()).matches[0].because, 'receipt-inconsistent');
  assert.equal(impact(legacy(0, 1), record()).matches[0].because, 'findings-not-named');
  assert.equal(impact(legacy(1, 0), record({ rulesets: [digestOf({ terms: 'x' })] })).tier, 'estimated');
});

test('a receipt that contradicts itself is never cleared, even with a fresh hash', () => {
  const reseal = ({ digest, ...content }) => ({ ...content, digest: digestOf(content) });
  const good = issue(flagged);
  const units = record({ subject: 'data:unitTable' });
  assert.equal(impact(reseal(good), units).tier, null);
  for (const verdict of [{ codes: {} }, { codes: null }, { codes: 'x' }, { codes: ['ReceivingInTransit'] }, { codes: undefined },
    { codes: { ReceivingInTransit: '1' } }, { warnings: 0 }, { errors: 1 }, { errors: undefined }, { omittedFindings: 1 }, { omittedFindings: null },
    { valid: false }, { valid: undefined }, { valid: false, warnings: 0, codes: {} }, { codes: { NewRule: 1 } }]) {
    const hit = impact(reseal({ ...good, verdict: { ...good.verdict, ...verdict } }), units);
    assert.deepEqual([hit.consistent, hit.tier], [false, 'estimated'], JSON.stringify(verdict));
  }
  // Claiming a corrected ruleset without its components clears nothing.
  const claimed = reseal({ ...good, ruleset: { ...good.ruleset, digest: HEX(2) } });
  assert.equal(impact(claimed, record({ correctedRulesets: [HEX(2)] })).tier, 'estimated');
  for (const schema of ['epcis/validation-receipt/1.0', 'epcis/validation-receipt/1.1']) {
    for (const ruleset of [{}, { digest: 'x' }, { components: null }]) assert.equal(impact({ schema, ruleset }, record()).tier, 'estimated');
  }
  const printed = validationReceipt([clean], 'compliant');
  assert.equal(impact(printed, record()).tier, null);
  assert.equal(impact({ ...printed, warnings: 1 }, record()).tier, 'estimated');
});

test('one receipt can rely on several withdrawals, listed by date', () => {
  const later = record({ id: 'SYNTHETIC-2', effect: 'under-reported', subject: 'rule:UnknownTerm', date: '2026-12-23' });
  const result = withdrawalImpact([issue(flagged), issue(clean), issue(wrongUnit, OLD)],
    { withdrawals: [ledger(later), ledger(record())] });
  assert.deepEqual(result.withdrawals.map(w => w.id), ['SYNTHETIC-1', 'SYNTHETIC-2']);
  assert.deepEqual(result.results.map(r => r.matches.length), [2, 1, 1]);
  assert.deepEqual(result.counts, { receipts: 3, exact: 1, estimated: 2, clear: 0 });
  const text = JSON.stringify(result);
  assert.ok(!text.includes(base.epcisBody.eventList[0].eventID));
});

test('a malformed ledger is refused before any receipt is judged', () => {
  for (const [changes, reason] of [
    [{ id: '' }, /withdrawal ID/], [{ date: '2026-02-30' }, /real date/], [{ date: '22.12.2026' }, /real date/],
    [{ subject: 'rule:Recieving' }, /expected rule/], [{ subject: 'toString' }, /expected rule/],
    [{ effect: 'wrong' }, /over-reported/], [{ reason: ' ' }, /non-empty text/], [{ reason: undefined }, /non-empty text/],
    [{ ruleset: [HEX(1)] }, /unsupported field/], [{ rulesets: [] }, /non-empty array/], [{ rulesets: ['v0.10.0'] }, /ruleset digest/],
    [{ rulesets: [HEX(1), HEX(1)] }, /duplicate/], [{ rulesets: [HEX(1)], correctedRulesets: [HEX(1)] }, /both/],
  ]) assert.throws(() => impact(issue(clean), record(changes)), reason, JSON.stringify(changes));
  assert.throws(() => impact(issue(clean), record(), record()), /duplicate/);
  assert.throws(() => withdrawalImpact([issue(clean)], { withdrawals: [{ schema: 'other', withdrawals: [] }] }), /schema/);
  assert.throws(() => withdrawalImpact([]), /non-empty/);
  assert.throws(() => withdrawalImpact([{}]), /ruleset commitment/);
});

test('the rule register names every code in the review source', () => {
  const found = new Set(['Conflict']);
  for (const rel of ['cbv/review.cjs', 'cbv/fields.cjs']) {
    const source = fs.readFileSync(path.join(engine, rel), 'utf8');
    for (const m of source.matchAll(/(?:\b(?:issue|report)\('|\berror: '|\bid = error \|\| ')([A-Z][A-Za-z]+)'/g)) found.add(m[1]);
    for (const m of source.matchAll(/\bissue\(\w+ \? '(\w+)' : '(\w+)'/g)) found.add(m[1]).add(m[2]);
  }
  assert.deepEqual([...RULES], [...found].sort());
});

test('a broken table or source file changes no finding outside its declared dependents', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-withdrawal-'));
  try {
    fs.cpSync(engine, dir, { recursive: true });
    const script = "const { runConformance } = require(process.argv[1]); console.log(JSON.stringify(runConformance().results))";
    const run = () => JSON.parse(execFileSync(process.execPath, ['-e', script, path.join(dir, 'assurance.cjs')], { encoding: 'utf8' }));
    const codes = r => [...r.actual, ...r.extraFindings].map(f => f.code);
    const expected = runConformance().results.map(codes);
    for (const [subject, file, edit] of [
      ['data:unitTable', 'cbv/unit-table.json', s => s.replaceAll('"CEL"', '"C99"')],
      ['code:cbv/units.cjs', 'cbv/units.cjs', s => s.replace("return 'conflicts'", "return 'matched'")],
      ['code:history.cjs', 'history.cjs', s => s.replace('else absentOriginals.push(id);', 'else {}')
        .replace('else effective.push(row.original);', 'else { effective.push(row.original); absentOriginals.push(id); }')],
    ]) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.notEqual(edit(source), source, subject);
      fs.writeFileSync(path.join(dir, file), edit(source));
      const actual = run().map(codes);
      fs.writeFileSync(path.join(dir, file), source);
      const changed = new Set(actual.flatMap((now, i) => [
        ...now.filter(c => !expected[i].includes(c)), ...expected[i].filter(c => !now.includes(c))]));
      assert.ok(changed.size > 0, subject);
      for (const code of changed) assert.ok(DEPENDENTS[subject].includes(code), subject + ' ' + code);
    }
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('withdrawalImpact runs through the CLI, names the file and exits 2 when a receipt needs review', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-withdrawal-'));
  try {
    const write = (name, value) => { fs.writeFileSync(path.join(dir, name), JSON.stringify(value)); return path.join(dir, name); };
    const cli = (...args) => spawnSync(process.execPath,
      [path.join(__dirname, '../scripts/epcis.cjs'), 'contracts', 'withdrawalImpact', ...args], { encoding: 'utf8' });
    const a = write('a.json', validationReceipt([flagged], 'compliant')), b = write('b.json', issue(clean));
    const notice = write('withdrawals.json', ledger(record()));
    const hit = cli('--receipt', a, '--receipt', b, '--withdrawals', notice);
    assert.equal(hit.status, 2, hit.stderr);
    assert.deepEqual(JSON.parse(hit.stdout).results.map(r => [r.file, r.tier]), [[a, 'exact'], [b, null]]);
    assert.equal(cli('--receipt', b, '--withdrawals', notice).status, 0);
    assert.equal(cli('--withdrawals', notice).status, 1);
    const bad = write('bad.json', {});
    const failed = cli('--receipt', b, '--receipt', bad);
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr.includes(bad));
    assert.ok(cli('--receipt', path.join(dir, 'absent.json')).stderr.includes('absent.json'));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
