'use strict';

// Signatures, canonical JSON and Merkle logs against values that were made
// elsewhere. test/vectors/README.md names each source and what is not covered.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const signing = require('../kits/full/epcis/signing.cjs');
const log = require('../kits/full/epcis/transparency.cjs');

const w3c = require('./vectors/w3c-eddsa-jcs-2022.json');
const rfc8785 = require('./vectors/rfc8785.json');
const merkle = require('./vectors/merkle-rfc9162.json');

const hex = x => Buffer.from(x).toString('hex');
const bytes = x => Buffer.from(x, 'hex');
const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();

// The example keys of the W3C text are multibase with a two-byte type prefix.
const raw = (text, prefix) => {
  const key = Buffer.from(signing.decodeMultibaseBase58btc(text));
  assert.equal(hex(key.subarray(0, 2)), prefix);
  assert.equal(key.length, 34);
  return key.subarray(2).toString('base64url');
};
const x = raw(w3c.publicKeyMultibase, 'ed01');
const publicKey = { kty: 'OKP', crv: 'Ed25519', x };
const privateKey = { ...publicKey, d: raw(w3c.secretKeyMultibase, '8026') };

test('eddsa-jcs-2022: canonical text and hashes are those of the W3C example', () => {
  assert.equal(String(signing.jcsCanonicalize(w3c.document)), w3c.canonicalDocument);
  assert.equal(signing.jcsSha256Hex(w3c.document), w3c.documentHash);
  assert.equal(String(signing.jcsCanonicalize(w3c.proofOptions)), w3c.canonicalProofOptions);
  assert.equal(signing.jcsSha256Hex(w3c.proofOptions), w3c.proofOptionsHash);
  assert.equal(hex(signing.decodeMultibaseBase58btc(w3c.proofValue)), w3c.signature);
});

test('eddsa-jcs-2022: the W3C example verifies here, and a changed one does not', () => {
  assert.equal(signing.verifyDataIntegrity(w3c.signedDocument, { publicKey }).verified, true);
  const changes = [d => { d.name = 'x'; }, d => { d.proof.created = '2023-02-24T23:36:39Z'; }, d => { d.proof.proofPurpose = 'authentication'; }];
  for (const change of changes) {
    const copy = structuredClone(w3c.signedDocument);
    change(copy);
    let result;
    try { result = signing.verifyDataIntegrity(copy, { publicKey }).verified; } catch { result = false; }
    assert.equal(result, false);
  }
});

test('eddsa-jcs-2022: signing the W3C document gives the published proof', () => {
  const { verificationMethod, created, proofPurpose } = w3c.proofOptions;
  const signed = signing.signDataIntegrity(w3c.document, { privateKey, verificationMethod, created, proofPurpose });
  assert.equal(signed.proof.proofValue, w3c.proofValue);
  assert.deepEqual(signed, w3c.signedDocument);
});

test('RFC 8785: the sample object and the number table of appendix B', () => {
  assert.equal(hex(signing.jcsCanonicalize(JSON.parse(rfc8785.sample))), rfc8785.canonicalUtf8);
  assert.equal(rfc8785.numbers.length, 24);
  for (const [ieee, json] of rfc8785.numbers) {
    const value = bytes(ieee).readDoubleBE();
    assert.equal(String(signing.jcsCanonicalize(value)), json, ieee);
  }
  for (const value of [NaN, Infinity]) assert.throws(() => signing.jcsCanonicalize(value));
});

const leaves = merkle.leaves.map(({ data, leafHash }) => {
  const leaf = sha256(Buffer.from([0]), bytes(data));
  assert.equal(hex(leaf), leafHash);
  return leaf;
});

test('RFC 9162: tree heads of the eight published leaves', () => {
  assert.equal(hex(log.merkleTreeHash([])), merkle.emptyRoot);
  merkle.roots.forEach((root, i) => assert.equal(hex(log.merkleTreeHash(leaves.slice(0, i + 1))), root, 'size ' + (i + 1)));
  // This log hashes canonical JSON, so its leaf function is checked on JSON.
  for (const { text, leafHash } of merkle.jsonLeaves) assert.equal(hex(log.hashLeaf(JSON.parse(text))), leafHash);
});

test('RFC 9162: every inclusion proof is built, verifies, and fails elsewhere', () => {
  for (const { index, size, path } of merkle.inclusion) {
    const root = bytes(merkle.roots[size - 1]), proof = path.map(bytes), where = index + ' of ' + size;
    assert.deepEqual(log.buildInclusionAuditPath(index, leaves.slice(0, size)).map(hex), path, where);
    assert.equal(log.verifyInclusionPath(leaves[index], index, size, root, proof), true, where);
    assert.equal(log.verifyInclusionPath(leaves[(index + 1) % 8], index, size, root, proof), false, where);
    assert.equal(log.verifyInclusionPath(leaves[index], index, size, root, [...proof, root]), false, where);
    if (size > 1) assert.equal(log.verifyInclusionPath(leaves[index], (index + 1) % size, size, root, proof), false, where);
  }
});

test('RFC 9162: every consistency proof is built, verifies, and fails for another tree', () => {
  for (const { from, to, path } of merkle.consistency) {
    const older = bytes(merkle.roots[from - 1]), newer = bytes(merkle.roots[to - 1]), proof = path.map(bytes), where = from + ' to ' + to;
    assert.deepEqual(log.buildConsistencyPath(from, leaves.slice(0, to)).map(hex), path, where);
    assert.equal(log.verifyConsistencyPath(from, older, to, newer, proof), true, where);
    assert.equal(log.verifyConsistencyPath(from, newer, to, older, proof), from === to, where);
    if (proof.length) assert.equal(log.verifyConsistencyPath(from, older, to, newer, proof.slice(1)), false, where);
  }
});

test('RFC 9162 section 2.1.5: the proofs that the text writes out for seven leaves', () => {
  const [a, b, c, d, e, f, j] = leaves;
  const node = (l, r) => sha256(Buffer.from([1]), l, r);
  const g = node(a, b), h = node(c, d), i = node(e, f), k = node(g, h), l = node(i, j);
  const names = new Map(Object.entries({ a, b, c, d, e, f, g, h, i, j, k, l }).map(([name, value]) => [hex(value), name]));
  const seven = leaves.slice(0, 7);
  const spell = proof => proof.map(p => names.get(hex(p))).join(' ');
  assert.equal(hex(log.merkleTreeHash(seven)), hex(node(k, l)));
  assert.deepEqual([0, 3, 4, 6].map(m => spell(log.buildInclusionAuditPath(m, seven))), ['b h l', 'c g l', 'f j k', 'i k']);
  assert.deepEqual([3, 4, 6].map(m => spell(log.buildConsistencyPath(m, seven))), ['c d g l', 'l', 'i j k']);
});
