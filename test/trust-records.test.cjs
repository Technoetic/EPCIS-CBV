'use strict';

// Logs, receipts and judgments that somebody without a key has rewritten. The
// attacks are written here by hand: every hash is computed in this file from
// RFC 9162 section 2.1.1 and RFC 8785, as an intruder would do it.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEd25519KeyPair, signDataIntegrity } = require('../kits/full/epcis/signing.cjs');
const { createTransparencyLog, transparencyReceipt, transparencyConsistencyProof, verifyTransparencyReceipt } = require('../kits/full/epcis/transparency.cjs');
const { validationReceipt, verifyReceipt } = require('../kits/full/epcis/assurance.cjs');
const { judge, checkJudgment } = require('../kits/full/epcis/lineage.cjs');
const { runContracts } = require('../kits/full/epcis/extras.cjs');

const OPERATOR = 'did:web:example.org', TIME = '2026-01-01T00:00:00Z', LATER = '2026-02-01T00:00:00Z', AT = '2026-06-01T00:00:00Z';
const pair = createEd25519KeyPair(), other = createEd25519KeyPair();
const signer = { signKey: pair.privateKeyPem, verificationMethod: OPERATOR + '#key-1' };
const mine = { verifyKey: pair.publicKeyPem, keyOwner: OPERATOR, at: AT };
const reasons = list => (list || []).map(x => x.reason);

const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map(p => Buffer.from(p)))).digest();
const named = bytes => 'sha256:' + bytes.toString('hex');
// Enough of RFC 8785 for this data: no numbers or characters that need care.
const jcs = v => (Array.isArray(v) ? '[' + v.map(jcs).join(',') + ']' : v && typeof v === 'object'
  ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + jcs(v[k])).join(',') + '}' : JSON.stringify(v));

// A whole log of one or two entries, consistent in itself. head is copied in.
function written(statements, head, format = '2.0') {
  const entries = statements.map((statement, index) => {
    const said = { recordedAt: TIME, artifactSchema: statement.schema ?? null, artifactDigest: named(sha(jcs(statement))) };
    const leaf = format === '1.0' ? statement : { ...said, schema: 'epcis/transparency-leaf/2.0' };
    return { index, ...said, leafHash: named(sha([0], jcs(leaf))), statement };
  });
  const [a, b] = entries.map(e => Buffer.from(e.leafHash.slice(7), 'hex'));
  return { schema: 'epcis/transparency-log/' + format, hashAlgorithm: 'sha256', treeSize: entries.length, rootHash: named(b ? sha([1], a, b) : a), entries,
    ...(head === undefined ? {} : { signedTreeHead: head }), limits: [] };
}

function withDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-records-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
}
// The command in this process: starting node is slow.
function cli(t, ...args) {
  const out = t.mock.method(console, 'log', () => {}), err = t.mock.method(console, 'error', () => {}), before = process.exitCode;
  process.exitCode = undefined;
  try {
    runContracts(args);
    return { code: process.exitCode ?? 0, report: JSON.parse(out.mock.calls[0].arguments[0]), stderr: err.mock.calls.map(c => c.arguments[0]).join('\n') };
  } finally { process.exitCode = before; out.mock.restore(); err.mock.restore(); }
}

const honest = createTransparencyLog([{ n: 'one' }, { n: 'two' }], { timestamp: TIME, ...signer });
const head = honest.signedTreeHead;

test('the logs written in this file are those of the tool', () => {
  assert.equal(written([{ n: 'one' }, { n: 'two' }]).rootHash, honest.rootHash);
  assert.equal(createTransparencyLog([{ n: 'three' }], { existingLog: written([{ n: 'one' }, { n: 'two' }], head), timestamp: LATER, ...signer }).treeSize, 3);
});

test('a log that differs from its signed tree head is refused by everything that reads it', () => {
  const cases = {
    'entry replaced': written([{ n: 'FORGED' }, { n: 'two' }], head),
    'entries swapped': written([{ n: 'two' }, { n: 'one' }], head),
    'last entry removed': written([{ n: 'one' }], head),
    'head of another format': written([{ n: 'one' }, { n: 'two' }], { ...head, schema: 'epcis/transparency-tree-head/1.0' }),
    'head is null': written([{ n: 'one' }, { n: 'two' }], null),
    'head without a size': written([{ n: 'one' }, { n: 'two' }], { ...head, treeSize: undefined }),
  };
  for (const [name, log] of Object.entries(cases)) {
    const refused = e => e.code === 'TREE_HEAD_MISMATCH';
    assert.throws(() => createTransparencyLog([{ n: 'three' }], { existingLog: log, timestamp: LATER, ...signer }), refused, name);
    assert.throws(() => createTransparencyLog([{ n: 'three' }], { existingLog: log, timestamp: LATER }), refused, name + ', unsigned');
    assert.throws(() => transparencyReceipt(log, 0), refused, name);
    assert.throws(() => transparencyConsistencyProof(log, 1), refused, name);
  }
});

// No hash was computed again here: the usual result of an editor or a script.
test('a log that somebody typed in is refused with the place that does not fit, not as a wrong command', t => {
  const put = withDir(t), item = put('three.json', { n: 'three' });
  const typed = {
    'log.entries[0].leafHash': l => { l.entries[0].statement.n = 'FORGED'; },
    'log.entries[1].leafHash': l => { l.entries[1].recordedAt = '2020-01-01T00:00:00Z'; },
    'log.entries[1].artifactSchema': l => { l.entries[1].artifactSchema = 'x/1.0'; },
    'log.entries[0].artifactDigest': l => { l.entries[0].artifactDigest = named(sha('x')); },
    'log.entries[0].index': l => { l.entries.shift(); l.treeSize = l.entries.length; },
    'log.treeSize': l => { l.entries.pop(); },
    'log.rootHash': l => { l.rootHash = named(sha('x')); },
  };
  for (const [place, change] of Object.entries(typed)) {
    const log = structuredClone(honest); change(log);
    const file = put('typed.json', log);
    for (const args of [['transparencyLog', '--existing-log', file, '--file', item], ['transparencyReceipt', '--log', file, '--index', '0'], ['transparencyConsistency', '--log', file, '--old-size', '1']]) {
      const { code, report, stderr } = cli(t, ...args);
      assert.deepEqual([code, report.ok, report.code, report.path, report.reviewRequired], [2, false, 'LOG_MISMATCH', place, true], args[0]);
      assert.ok(stderr.includes('review required — 1 reason(s): LOG_MISMATCH') && report.alerts[0].detail.startsWith(place), stderr);
    }
  }
  // What is no log at all stays a mistake on the command line.
  assert.throws(() => cli(t, 'transparencyReceipt', '--log', item, '--index', '0'), e => e.code === 'InvalidInput');
});

test('a head that was made to fit is caught by its signature when the log is signed again', () => {
  const forged = written([{ n: 'FORGED' }, { n: 'two' }]), fitted = { ...forged, signedTreeHead: { ...head, rootHash: forged.rootHash } };
  const { proof, ...bare } = fitted.signedTreeHead;
  const add = (log, more) => () => createTransparencyLog([{ n: 'three' }], { existingLog: log, timestamp: LATER, ...signer, ...more });
  const invalid = e => e.code === 'INVALID_TREE_HEAD_SIGNATURE';
  assert.throws(add(fitted), invalid);
  assert.throws(add({ ...forged, signedTreeHead: bare }), invalid);
  // Signed by the intruder: the address of the operator's key is only a claim.
  const own = signDataIntegrity(bare, { privateKey: other.privateKeyPem, verificationMethod: OPERATOR + '#key-1', created: TIME });
  assert.throws(add({ ...forged, signedTreeHead: own }), invalid);
  // A new key goes on with a log of the old one, if the caller names the old one.
  const renewed = { signKey: other.privateKeyPem, verificationMethod: OPERATOR + '#key-2' };
  assert.throws(add(honest, renewed), e => invalid(e) && /--verify-key/.test(e.reason));
  const next = add(honest, { ...renewed, verifyKey: pair.publicKeyPem })();
  assert.deepEqual([next.treeSize, next.alerts], [3, undefined]);
  assert.throws(add(fitted, { ...renewed, verifyKey: pair.publicKeyPem }), invalid);
  assert.throws(add(written([{ n: 'one' }]), { verifyKey: pair.publicKeyPem }), e => e.code === 'MISSING_SIGNED_TREE_HEAD');
  assert.throws(() => createTransparencyLog([{ n: 1 }], { verifyKey: pair.publicKeyPem }), e => e.code === 'InvalidInput');
});

test('signing a log that has no signed head needs a look, and a normal log stays quiet', () => {
  const grow = (log, more = {}) => createTransparencyLog([{ n: 'three' }], { existingLog: log, timestamp: LATER, ...more });
  const cut = grow(written([{ n: 'FORGED' }, { n: 'two' }]), signer);
  assert.deepEqual([cut.reviewRequired, reasons(cut.alerts), cut.alerts[0].count], [true, ['EXISTING_LOG_NOT_SIGNED'], 2]);
  for (const [name, log] of Object.entries({
    'signed again': grow(honest, signer), 'never signed': grow(written([{ n: 'one' }])), 'started and signed': honest,
    'empty log, now signed': grow(createTransparencyLog([], { timestamp: TIME }), signer), 'the one that was looked at': createTransparencyLog([], { existingLog: cut, timestamp: LATER, ...signer }),
  })) assert.equal(Object.hasOwn(log, 'alerts'), false, name);
  assert.equal(transparencyReceipt(written([{ n: 'one' }]), 0).treeSize, 1);
});

test('authenticated is about the tree head, and an entry with claims of its own says so', () => {
  const ask = (entry, more = {}) => {
    const log = createTransparencyLog([entry], { timestamp: TIME, ...signer });
    return verifyTransparencyReceipt(entry, transparencyReceipt(log, 0), { ...mine, ...more });
  };
  const credential = { type: ['DigitalTraceabilityEvent', 'VerifiableCredential'], issuer: OPERATOR, validUntil: '2026-02-01T00:00:00Z' };
  const forged = { ...signDataIntegrity(credential, { privateKey: other.privateKeyPem, verificationMethod: OPERATOR + '#key-1', created: TIME }) };
  const receipt = signDataIntegrity({ schema: 'epcis/validation-receipt/1.1' }, { privateKey: pair.privateKeyPem, verificationMethod: OPERATOR + '#key-1', created: TIME });
  for (const [name, entry, command, period] of [
    ['forged and expired credential', forged, 'dte verify --file', '(expired)'],
    ['unsigned credential with a period', credential, 'dte verify --file', '(expired)'],
    ['signed receipt', receipt, 'contracts verifyReceipt --receipt'],
    ['output of validationReceipt', { valid: true, receipt }, 'contracts verifyReceipt --receipt'],
    ['signed judgment', { ...receipt, schema: 'epcis/judgment/2.0' }, 'contracts judgmentStaleness --judgment'],
    ['any signed file', { ...receipt, schema: 'example/1' }, 'contracts verifyArtifact --file'],
    ['a broken proof', { n: 1, proof: 'signed' }, 'contracts verifyArtifact --file'],
  ]) {
    const report = ask(entry), note = report.notices.find(x => x.reason === 'ENTRY_NOT_CHECKED');
    // A logged signed file is the normal case, so this is no alert.
    assert.deepEqual([report.valid, report.authenticated, report.reviewRequired, report.signatureOf], [true, true, false, 'tree-head'], name);
    assert.equal(note?.command, command, name);
    assert.ok(note.detail.includes(command) && note.detail.includes(period || 'signature'), name);
    assert.ok(report.limits.some(x => /authenticated describe the signed tree head/.test(x)));
    assert.ok(report.notices.filter(x => x !== note).every(x => x.about === 'tree-head'), name);
  }
  for (const plain of [{ n: 1 }, [1, 2], { type: 'EPCISDocument' }, { receipt: 'text' }]) assert.equal(reasons(ask(plain).notices).includes('ENTRY_NOT_CHECKED'), false, JSON.stringify(plain));
});

test('an artifact written like a leaf is not logged, and a root alone does not vouch for the time', () => {
  const hidden = { n: 'never logged' };
  const lookalike = { artifactDigest: named(sha(jcs(hidden))), artifactSchema: null, recordedAt: '1999-01-01T00:00:00Z', schema: 'epcis/transparency-leaf/2.0' };
  for (const existingLog of [undefined, written([{ n: 'one' }], undefined, '1.0'), honest]) {
    assert.throws(() => createTransparencyLog([lookalike], { existingLog, timestamp: LATER }), e => e.code === 'InvalidInput' && /like a leaf/.test(e.reason));
  }
  // Another tool can still have written such a log, and the root cannot tell.
  const old = written([{ n: 'one' }, lookalike], undefined, '1.0');
  const receipt = { ...transparencyReceipt(old, 1), schema: 'epcis/transparency-receipt/2.0', recordedAt: lookalike.recordedAt, artifactSchema: null, artifactDigest: named(sha(jcs(hidden))) };
  const tricked = verifyTransparencyReceipt(hidden, receipt, { rootHash: old.rootHash, treeSize: 2 });
  assert.deepEqual([tricked.valid, tricked.recordedAt, reasons(tricked.notices)], [true, '1999-01-01T00:00:00Z', ['RECORDED_TIME_RESTS_ON_ROOT']]);
  // Ordinary checks by root get the note and no alert; a verified head needs no note.
  const byRoot = verifyTransparencyReceipt({ n: 'two' }, transparencyReceipt(honest, 1), { rootHash: honest.rootHash, treeSize: 2 });
  assert.ok(reasons(byRoot.notices).includes('RECORDED_TIME_RESTS_ON_ROOT'));
  const plain = written([{ n: 'one' }]);
  assert.equal(verifyTransparencyReceipt({ n: 'one' }, transparencyReceipt(plain, 0), { rootHash: plain.rootHash, treeSize: 1 }).reviewRequired, false);
  for (const anchor of [mine, { ...mine, rootHash: honest.rootHash, treeSize: 2 }]) {
    const byKey = verifyTransparencyReceipt({ n: 'two' }, transparencyReceipt(honest, 1), anchor);
    assert.deepEqual([byKey.valid, byKey.reviewRequired, reasons(byKey.notices).includes('RECORDED_TIME_RESTS_ON_ROOT')], [true, false, false]);
  }
  const v1 = written([{ n: 'one' }], undefined, '1.0');
  assert.deepEqual(reasons(verifyTransparencyReceipt({ n: 'one' }, transparencyReceipt(v1, 0), { rootHash: v1.rootHash, treeSize: 1 }).notices), ['RECORDED_TIME_NOT_PROTECTED']);
});

const LOT = 'https://id.gs1.org/01/09521000000001/10/';
const event = (n, more) => ({ type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0'), eventTime: '2026-05-01T0' + n + ':00:00Z',
  eventTimeZoneOffset: '+00:00', action: 'OBSERVE', bizStep: 'inspecting', epcList: ['https://id.gs1.org/01/09521000000001/21/' + n], ...more });
const doc = (...events) => ({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'], type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-05-02T00:00:00Z', epcisBody: { eventList: events } });
const sealed = ({ digest, proof, ...content }) => ({ ...content, digest: named(sha(jcs(content))) });

test('verifyReceipt repeats the recorded verdict and asks for a look when it was negative', t => {
  const good = doc(event(1)), bad = doc(event(1, { bizStep: 'https://example.org/vocab/teleporting' })), warned = doc(event(1, { bizStep: 'receiving', disposition: 'in_transit' }));
  const issue = (d, more) => validationReceipt([d], 'compliant', more);
  const shown = r => [r.valid, r.verdict.valid, r.verdict.errors, r.verdict.warnings, reasons(r.alerts)];
  for (const [name, input, options] of [
    ['signed, with its document', issue(bad, signer).receipt, { ...mine, at: undefined, documents: [bad] }], ['signed, alone', issue(bad, signer).receipt, { ...mine, at: undefined }],
    ['unsigned', issue(bad).receipt, {}], ['whole output', JSON.parse(JSON.stringify(issue(bad))), { documents: [bad] }],
    ['masked', issue(bad, { mask: true, maskOptions: { allowGuessable: true } }).receipt, { documents: [bad] }],
  ]) {
    const report = verifyReceipt(input, {}, options);
    // Alone and unsigned, nothing confirms the receipt either.
    assert.deepEqual(shown(report), [true, false, 1, 0, ['RECORDED_VERDICT_FAILED', ...(name === 'unsigned' ? ['RECEIPT_NOT_CONFIRMED'] : [])]], name);
    assert.deepEqual([report.reviewRequired, report.verdict.profile, report.alerts[0].codes], [true, 'epcis/cbv/2.0/compliant', ['PrivateTerm']], name);
  }
  // A document that passed stays quiet, also when it passed with a warning.
  assert.deepEqual(shown(verifyReceipt(issue(good).receipt, {}, { documents: [good] })), [true, true, 0, 0, []]);
  assert.deepEqual(shown(verifyReceipt(issue(warned).receipt, {}, { documents: [warned] })), [true, true, 0, 1, []]);
  // A verdict that contradicts itself or is missing is not a pass.
  const { receipt } = issue(good);
  const edited = verdict => reasons(verifyReceipt(sealed({ ...receipt, verdict })).alerts).filter(x => x !== 'RECEIPT_NOT_CONFIRMED');
  assert.deepEqual(edited({ ...receipt.verdict, errors: 2 }), ['RECORDED_VERDICT_FAILED']);
  assert.deepEqual(edited({ report: receipt.verdict.report }), ['RECORDED_VERDICT_NOT_READABLE']);
  assert.deepEqual(edited('fine'), ['RECORDED_VERDICT_NOT_READABLE']);
  const put = withDir(t), file = put('receipt.json', issue(bad).receipt);
  assert.match(cli(t, 'verifyReceipt', '--receipt', file).stderr, /review required — .*RECORDED_VERDICT_FAILED/);
});

// Lots A and C make B, half of B makes D, and lot E has nothing to do with it.
const made = (n, inputs, outputs) => ({ type: 'TransformationEvent', eventID: event(n).eventID, eventTime: event(n).eventTime, eventTimeZoneOffset: '+00:00', bizStep: 'commissioning',
  ...Object.fromEntries([['inputQuantityList', inputs], ['outputQuantityList', outputs]].map(([k, list]) => [k, list.map(([lot, quantity]) => ({ epcClass: LOT + lot, quantity, uom: 'KGM' }))])) });
const story = [doc(event(1, { epcList: [], quantityList: ['A', 'C', 'E'].map(x => ({ epcClass: LOT + x, quantity: 5, uom: 'KGM' })) }),
  made(2, [['A', 5], ['C', 5]], [['B', 10]]), made(3, [['B', 5]], [['D', 5]]))];
const secret = crypto.createHash('sha512').update('a secret for this test').digest('hex');
const keyed = { profile: 'strict', maskOptions: { secret } }, guessable = { profile: 'strict', maskOptions: { allowGuessable: true } };
const fields = report => (report.alerts.find(x => x.reason === 'JUDGMENT_CONTENTS_DIFFER')?.differences || []).map(x => x.field).sort();

test('a judgment with other numbers than its documents give is not current', () => {
  const judgment = judge(story, { root: LOT + 'A' });
  assert.equal(judgment.lineage.counts.affected, 2);
  const none = { affected: 0, exact: 0, estimated: 0, unknown: 0, censusExcluded: 0 };
  const alter = change => { const copy = structuredClone(judgment); change(copy); return sealed(copy); };
  for (const [name, forged, expected] of [
    ['nothing affected', alter(j => { j.lineage.counts = none; }), ['lineage.counts']],
    ['full coverage', alter(j => { j.lineage.custody.provenanceCoverage = 0.5; }), ['lineage.custody']],
    ['a balance', alter(j => { j.lineage.massBalance[0].status = 'imbalanced'; }), ['lineage.massBalance']],
    ['another verdict', alter(j => { j.verdict.errors = 4; }), ['verdict']],
    ['a field removed', alter(j => { delete j.lineage.exclude; }), ['lineage.exclude']],
    ['a field added', alter(j => { j.approved = true; }), ['approved']],
    ['an alert added', alter(j => { j.alerts.push({ reason: 'X' }); j.reviewRequired = true; }), ['alerts', 'reviewRequired']],
    ['a budget that is none', alter(j => { j.lineage.budget = 'all'; }), ['budget']],
  ]) {
    const report = checkJudgment(forged, { documents: story });
    assert.deepEqual([report.status, report.reasons, report.checks.contents, report.checks.seal, report.authenticated], ['differs', ['contents-differ'], 'mismatch', 'match', false], name);
    assert.deepEqual([fields(report), report.reviewRequired], [expected, true], name);
  }
  // Another root brings its own numbers with it.
  const moved = checkJudgment(alter(j => { j.root = LOT + 'E'; }), { documents: story });
  assert.deepEqual([moved.status, moved.root], ['differs', LOT + 'E']);
  assert.ok(fields(moved).includes('lineage.counts'));
  // Lists of any length are named, short values are shown.
  const shown = checkJudgment(alter(j => { j.lineage.counts = none; }), { documents: story }).alerts[0].differences[0];
  assert.deepEqual([shown.recorded.affected, shown.recalculated.affected], [0, 2]);
  // Signing a forged judgment does not make its numbers right.
  const signed = signDataIntegrity(alter(j => { j.lineage.counts = none; }), { privateKey: pair.privateKeyPem, verificationMethod: OPERATOR + '#key-1', created: TIME });
  const report = checkJudgment(signed, { documents: story, ...mine });
  assert.deepEqual([report.status, report.signature, report.authenticated], ['differs', 'verified', false]);
});

test('an honest judgment is calculated again without a word, whatever was chosen', () => {
  const own = { name: 'own', decisions: { tolerance: 0.2, masking: 'none', graphDepth: 1, sensorThreshold: null } };
  for (const [name, choice, alerts = [], notices = []] of [
    ['defaults', {}], ['recall', { profile: 'recall' }], ['CBV mode', { mode: 'compatible' }], ['another spelling of the root', { root: 'urn:epc:class:lgtin:9521000.000000.A' }],
    ['a budget', { budget: 1 }, ['JUDGMENT_HAS_ALERTS']], ['a depth', { profile: own }, [], ['JUDGMENT_DEPTH_LIMITED']],
    ['a root that is not there', { root: LOT + 'Z' }, ['JUDGMENT_HAS_ALERTS']],
    ['without a lot', { exclude: [LOT + 'D'] }, undefined, ['JUDGMENT_LEFT_THINGS_OUT']],
    ['masked with a secret', keyed], ['masked without one', guessable, ['JUDGMENT_HAS_ALERTS']],
  ]) {
    const judgment = JSON.parse(JSON.stringify(judge(story, { root: LOT + 'A', ...choice })));
    const report = checkJudgment(judgment, { documents: story, maskOptions: choice.maskOptions });
    assert.deepEqual([report.status, report.checks.contents, report.reasons], ['current', 'match', []], name + JSON.stringify(report.alerts));
    if (name !== 'without a lot') assert.deepEqual([reasons(report.alerts), reasons(report.notices)], [alerts, notices], name);
    else assert.ok(reasons(report.notices).includes(notices[0]));
  }
});

test('a masked judgment is compared too, and one that cannot be says why', () => {
  for (const choice of [keyed, guessable]) {
    const judgment = judge(story, { root: LOT + 'A', ...choice }), ask = j => checkJudgment(j, { documents: story, maskOptions: choice.maskOptions });
    const forged = structuredClone(judgment);
    forged.lineage.counts.affected = 0;
    assert.deepEqual(fields(ask(sealed(forged))), ['lineage.counts']);
    assert.deepEqual(fields(ask(sealed({ ...judgment, root: judgment.root.slice(0, -4) + '0000' }))), ['root']);
    const absent = ask(judge(story, { root: LOT + 'Z', ...choice })), cut = ask(judge(story, { root: LOT + 'A', exclude: [LOT + 'D'], ...choice }));
    for (const [report, why] of [[absent, /root is masked/], [cut, /left identifiers out/]]) {
      assert.deepEqual([report.status, report.checks.contents], ['current', 'not-checked']);
      assert.match(report.alerts.find(x => x.reason === 'JUDGMENT_NOT_RECALCULATED').why, why);
    }
  }
});

test('numbers that nobody calculated again or signed need a look', t => {
  const plain = judge(story, { root: LOT + 'A' }), signed = judge(story, { root: LOT + 'A', ...signer });
  const where = r => [r.checks.contents, reasons(r.alerts).includes('JUDGMENT_NOT_RECALCULATED'), reasons(r.notices).includes('JUDGMENT_NOT_RECALCULATED')];
  assert.deepEqual(where(checkJudgment(plain)), ['not-checked', true, false]);
  assert.deepEqual(where(checkJudgment(signed)), ['not-checked', true, false]);
  const known = checkJudgment(signed, { ...mine, at: undefined });
  assert.deepEqual([...where(known), known.reviewRequired, known.status], ['not-checked', false, true, false, 'current']);
  assert.deepEqual(where(checkJudgment(signed, { ...mine, at: undefined, documents: story })), ['match', false, false]);
  assert.deepEqual(where(checkJudgment(plain, { documents: [doc(event(1))] })), ['not-checked', true, false]);
  for (const hostile of [{}, { lineage: null }, { profile: null, lineage: plain.lineage }, { ...plain, verdict: null }, { ...plain, lineage: { ...plain.lineage, exclude: 'x' } }, { ...plain, root: 7 }, { ...plain, masking: { hashTag: {} } }]) {
    const report = checkJudgment({ ...hostile, schema: 'epcis/judgment/2.0' }, { documents: story });
    assert.deepEqual([report.status !== 'current', report.reviewRequired], [true, true], JSON.stringify(hostile).slice(0, 60));
  }
  const put = withDir(t), docs = put('doc.json', story[0]), forged = structuredClone(plain);
  forged.lineage.counts.affected = 0;
  const run = j => cli(t, 'judgmentStaleness', '--judgment', put('judgment.json', j), '--file', docs);
  const bad = run(sealed(forged)), good = run(plain);
  assert.deepEqual([bad.code, bad.report.status, good.code, good.report.status, good.stderr], [2, 'differs', 0, 'current', '']);
  assert.match(bad.stderr, /review required — .*JUDGMENT_CONTENTS_DIFFER/);
});

test('the command line ends with 2 and writes no log, receipt or proof', t => {
  const put = withDir(t), forged = put('forged.json', written([{ n: 'FORGED' }, { n: 'two' }], head)), good = put('good.json', honest);
  const item = put('three.json', { n: 'three' }), key = put('key.pem', pair.privateKeyPem), pub = put('pub.pem', pair.publicKeyPem);
  const newKey = put('new.pem', other.privateKeyPem);
  const sign = ['--sign-key', key, '--verification-method', signer.verificationMethod];
  for (const args of [['transparencyLog', '--existing-log', forged, '--file', item, ...sign], ['transparencyReceipt', '--log', forged, '--index', '0'],
    ['transparencyConsistency', '--log', forged, '--old-size', '1']]) {
    const { code, report, stderr } = cli(t, ...args);
    assert.deepEqual([code, report.ok, report.code, report.reviewRequired], [2, false, 'TREE_HEAD_MISMATCH', true], args[0]);
    for (const field of ['schema', 'signedTreeHead', 'auditPath', 'consistencyPath']) assert.equal(Object.hasOwn(report, field), false, field);
    assert.match(stderr, /review required — .*TREE_HEAD_MISMATCH/);
    const fine = cli(t, ...args.map(x => (x === forged ? good : x)));
    assert.deepEqual([fine.code, fine.stderr], [0, ''], args[0]);
  }
  const add = ['transparencyLog', '--existing-log', good, '--file', item, '--sign-key', newKey, '--verification-method', OPERATOR + '#key-2'];
  assert.equal(cli(t, ...add).code, 2);
  assert.equal(cli(t, ...add, '--verify-key', pub).code, 0);
});
