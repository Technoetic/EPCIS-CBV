'use strict';

// Being in a tree is not the same as being in a log that somebody trusts.
// Expected hashes are computed here from RFC 9162 section 2.1.1 (0x00 before
// a leaf, 0x01 before a node), not taken from the module.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createEd25519KeyPair, signDataIntegrity, trustExitCode } = require('../kits/full/epcis/signing.cjs');
const {
  createTransparencyLog, transparencyReceipt, verifyTransparencyReceipt, transparencyConsistencyProof, verifyTransparencyConsistency,
} = require('../kits/full/epcis/transparency.cjs');

const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map(p => Buffer.from(p)))).digest();
const leaf = text => sha([0], text), node = (a, b) => sha([1], a, b), named = bytes => 'sha256:' + bytes.toString('hex');
const pair = createEd25519KeyPair(), OPERATOR = 'did:example:log', TIME = '2026-01-01T00:00:00Z';
const signed = { signKey: pair.privateKeyPem, verificationMethod: OPERATOR + '#1' };
const key = { verifyKey: pair.publicKeyPem, keyOwner: OPERATOR, at: '2026-06-01T00:00:00Z' };
const items = [{ n: 1 }, { n: 2, schema: 'example/1' }, { n: 3 }];
const log = createTransparencyLog(items, { timestamp: TIME, ...signed }), plain = createTransparencyLog(items, { timestamp: TIME });
const codes = report => report.errors.map(e => e.code);
const exit = report => trustExitCode(report);

test('a leaf covers the artifact, its schema and the recorded time', () => {
  const texts = ['{"n":1}', '{"n":2,"schema":"example/1"}', '{"n":3}'];
  const leaves = texts.map((text, i) => leaf('{"artifactDigest":"' + named(sha(text)) + '","artifactSchema":' + (i === 1 ? '"example/1"' : 'null') +
    ',"recordedAt":"' + TIME + '","schema":"epcis/transparency-leaf/2.0"}'));
  assert.deepEqual(log.entries.map(e => e.leafHash), leaves.map(named));
  assert.equal(log.rootHash, named(node(node(leaves[0], leaves[1]), leaves[2])));
  assert.equal(log.schema, 'epcis/transparency-log/2.0');
});

test('inclusion without a trust anchor is no verdict', () => {
  const none = verifyTransparencyReceipt(items[1], transparencyReceipt(plain, 1));
  assert.deepEqual([none.valid, none.inclusion, none.trusted, codes(none), exit(none)], [false, true, false, ['UNANCHORED_ROOT'], 3]);
  // Anybody can build a tree around an entry that no log has ever seen.
  const invented = { invented: true }, hash = leaf('{"invented":true}');
  const forged = { schema: 'epcis/transparency-receipt/1.0', hashAlgorithm: 'sha256', leafIndex: 0, treeSize: 1, leafHash: named(hash),
    artifactDigest: named(sha('{"invented":true}')), rootHash: named(hash), auditPath: [] };
  assert.equal(exit(verifyTransparencyReceipt(invented, forged)), 3);
  assert.deepEqual(codes(verifyTransparencyReceipt(invented, forged, { rootHash: log.rootHash })), ['ROOT_MISMATCH']);
  assert.deepEqual(codes(verifyTransparencyReceipt(invented, forged, key)), ['MISSING_SIGNED_TREE_HEAD']);
  assert.equal(verifyTransparencyReceipt(invented, forged, key).signature, 'absent');
  // A head that nobody checked is no anchor, and it is not called missing.
  const unchecked = verifyTransparencyReceipt(items[1], transparencyReceipt(log, 1));
  assert.deepEqual([exit(unchecked), unchecked.signature], [3, 'not-checked']);
  assert.ok(unchecked.alerts.some(a => a.reason === 'SIGNATURE_NOT_CHECKED'));
});

test('a signed head or a root from the operator is an anchor', () => {
  const receipt = transparencyReceipt(log, 1);
  const byKey = verifyTransparencyReceipt(items[1], receipt, key);
  assert.deepEqual([byKey.valid, byKey.authenticated, byKey.reviewRequired, byKey.anchors], [true, true, false, ['signed-tree-head']]);
  assert.deepEqual([byKey.treeHeadTimestamp, byKey.recordedAt], [TIME, TIME]);
  const byRoot = verifyTransparencyReceipt(items[1], transparencyReceipt(plain, 1), { rootHash: plain.rootHash, treeSize: 3 });
  assert.deepEqual([byRoot.valid, byRoot.authenticated, byRoot.reviewRequired, byRoot.anchors], [true, false, false, ['caller-root']]);
  assert.deepEqual(codes(verifyTransparencyReceipt(items[1], transparencyReceipt(plain, 1), { rootHash: plain.rootHash, treeSize: 4 })), ['TREE_SIZE_MISMATCH']);
  assert.throws(() => verifyTransparencyReceipt(items[1], receipt, { treeSize: 3 }), /together with a root/);
  // The right root does not excuse a head that fails.
  const other = createEd25519KeyPair();
  const mixed = verifyTransparencyReceipt(items[1], receipt, { ...key, verifyKey: other.publicKeyPem, rootHash: log.rootHash, treeSize: 3 });
  assert.deepEqual([mixed.valid, mixed.trusted, exit(mixed)], [false, false, 2]);
  assert.deepEqual(codes(verifyTransparencyReceipt(items[1], receipt, { ...key, keyOwner: 'did:example:other' })), ['SIGNER_NOT_ISSUER']);
});

test('no field of a log or a receipt can be changed unnoticed', () => {
  const edits = {
    leafHash: l => { l.entries[1].leafHash = named(sha('x')); }, recordedAt: l => { l.entries[1].recordedAt = '1999-01-01T00:00:00Z'; },
    artifactSchema: l => { l.entries[1].artifactSchema = 'example/2'; }, artifactDigest: l => { l.entries[1].artifactDigest = named(sha('x')); },
    leafOfAnother: l => { l.entries[1].statement.n = 9; }, 'densely indexed': l => { l.entries.reverse(); }, rootHash: l => { l.rootHash = named(sha('x')); },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const changed = structuredClone(log);
    edit(changed);
    assert.throws(() => transparencyReceipt(changed, 1), name === 'leafOfAnother' ? /leafHash/ : new RegExp(name), name);
    assert.throws(() => createTransparencyLog([{ n: 4 }], { existingLog: changed, timestamp: TIME }), undefined, name);
  }
  const receipt = transparencyReceipt(log, 1);
  for (const [field, value] of [['recordedAt', '1999-01-01T00:00:00Z'], ['artifactSchema', 'example/2'], ['leafIndex', 0], ['treeSize', 4],
    ['rootHash', named(sha('x'))], ['leafHash', named(sha('x'))], ['auditPath', []], ['artifactDigest', named(sha('x'))]]) {
    assert.equal(verifyTransparencyReceipt(items[1], { ...receipt, [field]: value }, key).valid, false, field);
  }
  const head = { ...receipt.signedTreeHead, timestamp: '1999-01-01T00:00:00Z' };
  assert.deepEqual(codes(verifyTransparencyReceipt(items[1], { ...receipt, signedTreeHead: head }, key)), ['INVALID_TREE_HEAD_SIGNATURE']);
});

// A log as v0.14.1 wrote it: the leaf is the artifact alone.
function oldLog(third = []) {
  const texts = ['{"n":1}', '{"n":2}', ...third.map(x => JSON.stringify(x))], leaves = texts.map(leaf);
  const treeSize = texts.length, two = node(leaves[0], leaves[1]), rootHash = named(third.length ? node(two, leaves[2]) : two);
  return { schema: 'epcis/transparency-log/1.0', hashAlgorithm: 'sha256', domainSeparation: { leaf: '0x00', node: '0x01' }, treeSize, rootHash,
    entries: texts.map((text, index) => ({ index, recordedAt: TIME, artifactSchema: JSON.parse(text).schema ?? null, artifactDigest: named(sha(text)), leafHash: named(leaves[index]), statement: JSON.parse(text) })),
    signedTreeHead: signDataIntegrity({ schema: 'epcis/transparency-tree-head/1.0', treeSize, rootHash, timestamp: TIME },
      { privateKey: pair.privateKeyPem, verificationMethod: OPERATOR + '#1', created: TIME }), limits: [] };
}

test('an older log stays readable and says that its times are not protected', () => {
  const old = oldLog(), receipt = transparencyReceipt(old, 1), report = verifyTransparencyReceipt({ n: 2 }, receipt, key);
  assert.equal(receipt.schema, 'epcis/transparency-receipt/1.0');
  assert.deepEqual([report.valid, report.recordedAt, report.treeHeadTimestamp], [true, null, TIME]);
  assert.ok(report.notices.some(n => n.reason === 'RECORDED_TIME_NOT_PROTECTED'));
  assert.ok(report.limits.some(x => /not recordedAt/.test(x)));
  // It grows in its own format, or proofs that were handed out would break.
  const grown = createTransparencyLog([{ n: 3 }], { existingLog: old, timestamp: '2026-02-01T00:00:00Z', ...signed });
  assert.deepEqual([grown.schema, grown.entries[2].leafHash], ['epcis/transparency-log/1.0', named(leaf('{"n":3}'))]);
  const proof = transparencyConsistencyProof(grown, 2);
  assert.equal(verifyTransparencyConsistency(2, old.rootHash, 3, grown.rootHash, proof).consistent, true);
});

test('an entry of an old log cannot be passed off as one with a protected time', () => {
  // In format 1.0 the artifact is the leaf, so an artifact may look like the
  // leaf of format 2.0. The signed head names its version.
  const text = '{"n":7}';
  const lookalike = { artifactDigest: named(sha(text)), artifactSchema: null, recordedAt: '1999-01-01T00:00:00Z', schema: 'epcis/transparency-leaf/2.0' };
  assert.throws(() => createTransparencyLog([lookalike], { existingLog: oldLog(), timestamp: '2026-02-01T00:00:00Z', ...signed }), /like a leaf/);
  // v0.14.1 added it without a word, so such a log can exist.
  const old = oldLog([lookalike]);
  const receipt = { ...transparencyReceipt(old, 2), schema: 'epcis/transparency-receipt/2.0', recordedAt: lookalike.recordedAt, artifactSchema: null, artifactDigest: named(sha(text)) };
  const report = verifyTransparencyReceipt({ n: 7 }, receipt, key);
  assert.equal(report.inclusion, true);
  assert.deepEqual([report.valid, codes(report)], [false, ['TREE_HEAD_MISMATCH']]);
});

test('a log only grows, and says when it lost its signature', () => {
  assert.throws(() => createTransparencyLog([{ n: 4 }], { existingLog: log, timestamp: '2025-12-31T00:00:00Z' }), /cannot go back/);
  const unsigned = createTransparencyLog([{ n: 4 }], { existingLog: log, timestamp: '2026-02-01T00:00:00Z' });
  assert.equal(Object.hasOwn(unsigned, 'signedTreeHead'), false);
  assert.deepEqual([unsigned.reviewRequired, unsigned.alerts.map(a => a.reason)], [true, ['TREE_HEAD_NOT_SIGNED']]);
  assert.equal(Object.hasOwn(plain, 'alerts'), false);
});

test('a proof holds at most 64 hashes', () => {
  const long = Array(65).fill('0'.repeat(64));
  const receipt = verifyTransparencyReceipt(items[1], { ...transparencyReceipt(plain, 1), auditPath: long }, { rootHash: plain.rootHash });
  assert.match(receipt.errors[0].detail, /holds 65 hashes, at most 64/);
  const proof = { ...transparencyConsistencyProof(plain, 2), consistencyPath: long };
  assert.equal(verifyTransparencyConsistency(2, proof.oldRoot, 3, proof.newRoot, proof).errors[0].code, 'INVALID_CONSISTENCY_PATH');
});
