'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validationReceipt, verifyReceipt, rulesetCommitment, RULE_FILES } = require('../kits/full/epcis/assurance.cjs');
const { canonicalJson } = require('../kits/full/epcis/dte.cjs');

const engine = path.join(__dirname, '../kits/full/epcis');
const r7File = path.join(__dirname, '../kits/full/examples/epcis/r7.json');
const r7 = JSON.parse(fs.readFileSync(r7File, 'utf8'));
const issue = (doc = r7, mode = 'compatible', options) => validationReceipt([doc], mode, options);
const digestOf = value => 'sha256:' + createHash('sha256').update(canonicalJson(value)).digest('hex');
// A fixed secret, so that a run can be repeated. Real ones come from: dte secret
const SECRET = createHash('sha256').update('secret of this test file').digest('hex');
const maskOptions = { secret: SECRET };
// What an unsigned receipt cannot prevent: edit, then recompute the hash.
function reseal(receipt) {
  const { digest, ...content } = receipt;
  return { ...content, digest: digestOf(content) };
}
// The shape v0.10.0 issued: four ruleset components, five verdict counts.
function legacyReceipt(doc = r7) {
  const { receipt } = issue(doc);
  const { code, ...components } = receipt.ruleset.components;
  const { valid, documents, events, errors, warnings } = receipt.verdict;
  return { schema: 'epcis/validation-receipt/1.0', profile: receipt.profile,
    ruleset: { schema: 'epcis/ruleset-commitment/1.0', algorithm: 'sha256', digest: digestOf(components), components },
    verdict: { valid, documents, events, errors, warnings }, limits: [] };
}
function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-receipt-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true }); }
}

test('an untouched receipt verifies alone and against its documents', () => {
  const { receipt } = issue();
  const alone = verifyReceipt(receipt);
  assert.equal(alone.valid, true);
  assert.deepEqual(alone.checks, { ruleset: 'match', seal: 'match', report: 'not-checked',
    documents: 'not-checked', verdict: 'not-checked', masked: 'absent' });
  const full = verifyReceipt(receipt, {}, { documents: [r7] });
  assert.equal(full.valid, true);
  assert.equal(full.checks.documents, 'match');
  assert.equal(full.checks.verdict, 'reproduced');
  // Survives a JSON round trip and does not depend on key order.
  const shuffled = Object.fromEntries(Object.entries(r7).reverse());
  assert.equal(verifyReceipt(JSON.parse(JSON.stringify(receipt)), {}, { documents: [shuffled] }).valid, true);
});

test('every edited receipt field breaks the seal', () => {
  const { receipt } = issue(r7, 'compatible', { mask: true, maskOptions });
  const edits = {
    valid: r => { r.verdict.valid = false; }, errors: r => { r.verdict.errors = 9; },
    warnings: r => { r.verdict.warnings = 9; }, codes: r => { r.verdict.codes = { UnknownTerm: 1 }; },
    report: r => { r.verdict.report = r.documents[0]; }, documents: r => { r.documents[0] = r.verdict.report; },
    profile: r => { r.profile = 'epcis/cbv/2.0/compliant'; }, limits: r => { r.limits = []; },
    masked: r => { r.masked.events.pop(); }, digest: r => { delete r.digest; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const copy = structuredClone(receipt);
    edit(copy);
    const result = verifyReceipt(copy);
    assert.equal(result.valid, false, name);
    assert.deepEqual(result.mismatches, ['seal'], name);
  }
});

test('a recomputed seal is caught only by running the review on the documents again', () => {
  const { receipt } = issue();
  const forged = structuredClone(receipt);
  Object.assign(forged.verdict, { valid: false, errors: 3 });
  const resealed = reseal(forged);
  // Stated limit of an unsigned receipt, pinned so nobody claims otherwise.
  assert.equal(verifyReceipt(resealed).valid, true);
  assert.ok(verifyReceipt(resealed).limits.some(x => x.includes('not signed')));
  const checked = verifyReceipt(resealed, {}, { documents: [r7] });
  assert.equal(checked.valid, false);
  assert.deepEqual(checked.mismatches, ['verdict']);
  const profile = reseal({ ...receipt, profile: 'epcis/cbv/2.0/other' });
  assert.deepEqual(verifyReceipt(profile, {}, { documents: [r7] }).mismatches, ['verdict']);
});

test('forged side fields fail when the documents are supplied', () => {
  const { receipt } = issue(r7, 'compatible', { mask: true, maskOptions });
  const verify = changes => verifyReceipt(reseal({ ...receipt, ...changes }), {}, { documents: [r7], maskOptions });
  assert.equal(verify({}).checks.masked, 'match');
  assert.equal(verify({}).valid, true);
  assert.deepEqual(verify({ masked: { events: [{ fake: 1 }] } }).mismatches, ['masked']);
  assert.deepEqual(verify({ ruleset: { ...receipt.ruleset, algorithm: 'md5' } }).mismatches, ['ruleset']);
  const components = { ...receipt.ruleset.components, extra: 1 };
  assert.deepEqual(verify({ ruleset: { ...receipt.ruleset, components } }).mismatches, ['ruleset']);
  // A field nothing checks is refused even without the documents.
  assert.deepEqual(verifyReceipt(reseal({ ...receipt, note: 'certified' })).mismatches, ['unknownField']);
  for (const profile of [['epcis/cbv/2.0/compatible'], { toString: 1 }, null]) {
    assert.deepEqual(verify({ profile }).mismatches, ['verdict'], JSON.stringify(profile));
  }
  assert.deepEqual(verifyReceipt(receipt, {}, { documents: [{ epcisBody: {}, type: 'EPCISDocument' }], maskOptions }).mismatches,
    ['documents', 'verdict', 'masked']);
  assert.equal(verifyReceipt(receipt, null, null).valid, true);
});

test('another document cannot be presented with the receipt', () => {
  const { receipt } = issue();
  const other = structuredClone(r7);
  other.epcisBody.eventList[0].eventTime = '2026-12-16T00:00:01+09:00';
  const result = verifyReceipt(receipt, {}, { documents: [other] });
  assert.equal(result.valid, false);
  assert.equal(result.checks.documents, 'mismatch');
  assert.throws(() => verifyReceipt(receipt, {}, { documents: [] }), /at least one document/);
});

test('the report printed around a receipt must be the one it describes', () => {
  const output = JSON.parse(JSON.stringify(issue()));
  assert.equal(verifyReceipt(output).checks.report, 'match');
  output.valid = false;
  const result = verifyReceipt(output);
  assert.equal(result.valid, false);
  assert.deepEqual(result.mismatches, ['report']);
});

test('the receipt names the rules that reported something without repeating the payload', () => {
  const doc = structuredClone(r7);
  doc.epcisBody.eventList[0].bizStep = 'teleporting';
  const { receipt, findings } = issue(doc);
  assert.deepEqual(receipt.verdict.codes, { UnknownTerm: 1 });
  assert.equal(findings.length, 1);
  assert.equal(receipt.verdict.omittedFindings, 0);
  const text = JSON.stringify(receipt);
  for (const { eventID } of doc.epcisBody.eventList) assert.ok(!text.includes(eventID));
});

test('the pinned rule files are exactly what review.cjs loads', () => {
  const seen = new Set();
  (function visit(file) {
    const rel = path.relative(engine, file).split(path.sep).join('/');
    if (seen.has(rel)) return;
    seen.add(rel);
    if (!rel.endsWith('.cjs')) return;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/require\('(\.[^']+)'\)/g)) {
      visit(path.resolve(path.dirname(file), m[1]));
    }
  })(path.join(engine, 'cbv/review.cjs'));
  const code = [...seen].filter(f => f.endsWith('.cjs')).sort();
  const data = [...seen].filter(f => !f.endsWith('.cjs')).sort();
  assert.deepEqual([...RULE_FILES], code);
  assert.deepEqual(data, ['cbv/terms.json', 'cbv/unit-table.json']);
  assert.deepEqual(Object.keys(rulesetCommitment().components.code), code);
});

test('editing any rule file changes the ruleset and names the file', () => withDir(dir => {
  const { receipt } = issue();
  const receiptFile = path.join(dir, 'receipt.json');
  fs.writeFileSync(receiptFile, JSON.stringify(receipt));
  fs.cpSync(engine, path.join(dir, 'epcis'), { recursive: true });
  const verify = () => JSON.parse(execFileSync(process.execPath, ['-e',
    'const [, a, r] = process.argv; console.log(JSON.stringify(require(a).verifyReceipt(require(r))))',
    path.join(dir, 'epcis/assurance.cjs'), receiptFile], { encoding: 'utf8' }));
  assert.equal(verify().valid, true);
  for (const rel of RULE_FILES) {
    const file = path.join(dir, 'epcis', rel);
    const source = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, source + '\n// edited\n');
    const result = verify();
    assert.equal(result.valid, false, rel);
    assert.deepEqual(result.mismatches, ['code'], rel);
    assert.deepEqual(result.changedCode, [rel]);
    // Line endings alone are not a rule change.
    fs.writeFileSync(file, source.replace(/\n/g, '\r\n'));
    assert.equal(verify().valid, true, rel + ' CRLF');
    fs.writeFileSync(file, source);
  }
}));

test('v0.10.0 receipts are refused unless the caller accepts what they cannot prove', () => {
  const old = legacyReceipt();
  const refused = verifyReceipt(old);
  assert.equal(refused.valid, false);
  assert.deepEqual(refused.mismatches, ['legacyFormat']);
  assert.equal(refused.checks.seal, 'absent');
  assert.equal(refused.checks.ruleset, 'match');
  assert.equal(verifyReceipt(old, {}, { allowLegacy: true }).valid, true);
  assert.deepEqual(verifyReceipt(old, { terms: 'sha256:0' }, { allowLegacy: true }).mismatches, ['terms']);
  // The documents still settle an old verdict.
  old.verdict.errors = 4;
  assert.equal(verifyReceipt(old, {}, { allowLegacy: true }).valid, true);
  assert.deepEqual(verifyReceipt(old, {}, { allowLegacy: true, documents: [r7] }).mismatches, ['verdict']);
});

test('a receipt issued by v0.10.0 is judged by what it holds', () => {
  // Captured from the released code with r7.json and the compatible profile.
  const old = require('./receipt-v0.10.0.json');
  assert.ok(verifyReceipt(old).mismatches.includes('legacyFormat'));
  const result = verifyReceipt(old, {}, { allowLegacy: true, documents: [r7] });
  assert.equal(result.checks.verdict, 'reproduced');
  assert.equal(result.checks.seal, 'absent');
  // Only its counts can be compared, so nothing else is called a match.
  const printed = { valid: true, documents: 1, events: 8, errors: 0, warnings: 0, findings: ['forged'], receipt: old };
  assert.equal(verifyReceipt(printed, {}, { allowLegacy: true }).checks.report, 'not-checked');
  assert.ok(verifyReceipt({ ...printed, errors: 1 }, {}, { allowLegacy: true }).mismatches.includes('report'));
  for (const extra of [{ documents: [] }, { digest: 'sha256:0' }]) {
    assert.ok(verifyReceipt({ ...old, ...extra }, {}, { allowLegacy: true }).mismatches.includes('unknownField'));
  }
  const codes = { ...old, verdict: { ...old.verdict, codes: { UnknownTerm: 1 } } };
  assert.ok(verifyReceipt(codes, {}, { allowLegacy: true, documents: [r7] }).mismatches.includes('verdict'));
  // Later releases may change the tables or add conformance cases.
  assert.deepEqual(result.mismatches.filter(x => !['terms', 'unitTable', 'validator', 'conformanceCases'].includes(x)), []);
});

test('a masked receipt larger than an event document can still be read back', () => withDir(dir => {
  const { readReceipt, readJSON, MAX_BYTES } = require('../kits/full/epcis/input.cjs');
  const file = path.join(dir, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ padding: 'x'.repeat(MAX_BYTES) }));
  assert.equal(readReceipt(file).padding.length, MAX_BYTES);
  assert.throws(() => readJSON(file), /at most 4 MiB/);
  assert.throws(() => [file].map(readJSON), /at most 4 MiB/);
}));

test('a receipt too large to be read back is refused when it is issued', () => {
  const { receiptText, MAX_RECEIPT_BYTES } = require('../kits/full/epcis/input.cjs');
  assert.equal(receiptText({ a: 1 }), JSON.stringify({ a: 1 }, null, 2));
  assert.throws(() => receiptText('x'.repeat(MAX_RECEIPT_BYTES)), e => e.code === 'TooLarge' && /64 MiB/.test(e.reason));
});

test('relabelling a current receipt as an old one does not skip the new checks', () => {
  const { receipt } = issue();
  const relabelled = { ...receipt, schema: 'epcis/validation-receipt/1.0' };
  assert.equal(verifyReceipt(relabelled).valid, false);
  assert.throws(() => verifyReceipt({ ...receipt, schema: 'epcis/validation-receipt/9.9' }), /unsupported/);
  for (const bad of [null, [], {}, { ruleset: 'x' }, { receipt: null }]) {
    assert.throws(() => verifyReceipt(bad), /ruleset commitment/);
  }
});

test('verifyReceipt runs through the CLI and exits 2 on a mismatch', () => withDir(dir => {
  const cli = (...args) => spawnSync(process.execPath,
    [path.join(__dirname, '../scripts/epcis.cjs'), ...args], { encoding: 'utf8' });
  const file = path.join(dir, 'receipt.json');
  fs.writeFileSync(file, cli('cbv', 'validate', '--file', r7File, '--profile', 'compatible', '--receipt').stdout);
  const ok = cli('contracts', 'verifyReceipt', '--receipt', file, '--file', r7File);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).checks.verdict, 'reproduced');
  const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
  edited.receipt.verdict.errors = 1;
  fs.writeFileSync(file, JSON.stringify(edited.receipt));
  const bad = cli('contracts', 'verifyReceipt', '--receipt', file);
  assert.equal(bad.status, 2);
  assert.deepEqual(JSON.parse(bad.stdout).mismatches, ['seal']);
  fs.writeFileSync(file, JSON.stringify(legacyReceipt()));
  assert.equal(cli('contracts', 'verifyReceipt', '--receipt', file).status, 2);
  assert.equal(cli('contracts', 'verifyReceipt', '--receipt', file, '--allow-legacy').status, 0);
  assert.equal(cli('contracts', 'verifyReceipt').status, 1);
}));
