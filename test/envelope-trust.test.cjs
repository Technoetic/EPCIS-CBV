'use strict';

// What a verdict on a signed file may say. A signature shows that the holder
// of a key signed these bytes. Whose key it is, whether the file is still
// valid and whether its content is the original are separate questions.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  createEd25519KeyPair, signDataIntegrity, verifyDataIntegrity, verifyArtifact, assessTrust, alertsFrom, trustExitCode,
  multikeyOf, encodeMultibaseBase58btc, decodeBase58btc, loadPublicKey,
} = require('../kits/full/epcis/signing.cjs');
const { wrapDte, verifyDte, maskEvents } = require('../kits/full/epcis/dte.cjs');
const { validationReceipt, verifyReceipt } = require('../kits/full/epcis/assurance.cjs');
const { withdrawalImpact } = require('../kits/full/epcis/withdrawal.cjs');
const { runContracts } = require('../kits/full/epcis/extras.cjs');
const r7 = require('../kits/full/examples/epcis/r7.json');

const supplier = createEd25519KeyPair(), attacker = createEd25519KeyPair();
const ISSUER = 'did:example:supplier', ATTACKER = 'did:example:attacker';
const INSIDE = '2026-06-01T00:00:00Z';
const wrap = (more = {}) => wrapDte([r7], { id: 'https://example.org/dte/1', issuer: ISSUER, issuerName: 'Supplier',
  validFrom: '2026-01-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z', signKey: supplier.privateKeyPem,
  verificationMethod: ISSUER + '#1', created: '2026-01-01T00:00:00Z', ...more });
const good = wrap();
const mine = { verifyKey: supplier.publicKeyPem, keyOwner: ISSUER, at: INSIDE };
const verify = (credential, more = {}) => verifyDte(credential, { ...mine, ...more });
const proofed = proof => ({ ...good, proof });
const reasons = report => report.alerts.map(a => a.reason);
const codes = report => report.errors.map(e => e.code);

test('authenticated needs the signature, the time and a known signer together', () => {
  const all = verify(good, { documents: [r7] });
  assert.equal(all.authenticated, true);
  assert.equal(all.reviewRequired, false);
  assert.deepEqual([all.signature, all.validity.status, all.signer, all.content], ['verified', 'current', 'matches-issuer', 'matches']);
  assert.deepEqual([all.validity.validFrom, all.validity.validUntil, all.validity.checkedAt],
    ['2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z', INSIDE]);

  // The key fits, and nobody has said whose key it is.
  const nobody = verify(good, { keyOwner: undefined });
  assert.deepEqual([nobody.valid, nobody.authenticated, nobody.signature, nobody.signer], [true, false, 'verified', 'not-stated-by-caller']);
  assert.deepEqual(reasons(nobody), ['KEY_OWNER_NOT_STATED']);
  assert.throws(() => verifyDte(good, { keyOwner: ISSUER, at: INSIDE }), /together with the key/);
});

test('a claim about the signer that does not hold never passes', () => {
  const foreign = wrap({ signKey: attacker.privateKeyPem, verificationMethod: ATTACKER + '#1' });
  const theirs = { verifyKey: attacker.publicKeyPem };
  const cases = [
    // The issuer is the supplier, and the key is said to be the attacker's.
    [foreign, { ...theirs, keyOwner: ATTACKER }],
    // The caller believes that the issuer owns the key; the proof names another party.
    [foreign, { ...theirs, keyOwner: ISSUER }],
    [good, { keyOwner: ATTACKER }],
    // A DID that starts with the same letters is another party.
    [wrap({ verificationMethod: ISSUER + '2#1' }), {}],
    [wrap({ verificationMethod: 'did:example:supplier:plant#1' }), {}],
  ];
  for (const [credential, options] of cases) {
    const report = verify(credential, options);
    assert.deepEqual([report.valid, report.authenticated, trustExitCode(report)], [false, false, 2]);
    assert.ok(codes(report).includes('SIGNER_NOT_ISSUER'), JSON.stringify(report.errors));
  }
  // The attacker writes the issuer's key address and signs with another key.
  assert.equal(verify(wrap({ signKey: attacker.privateKeyPem })).signature, 'invalid');
});

test('a did:key names the key, so it has to be the supplied one', () => {
  const didKey = pair => 'did:key:' + multikeyOf(pair.publicKey) + '#' + multikeyOf(pair.publicKey);
  // Multicodec 0xed01 in front of the 32 bytes, as in the did:key method.
  assert.deepEqual([...decodeBase58btc(multikeyOf(supplier.publicKey).slice(1)).subarray(0, 2)], [0xed, 0x01]);
  assert.match(multikeyOf(supplier.publicKey), /^z6Mk/);
  assert.equal(verify(wrap({ verificationMethod: didKey(supplier) })).authenticated, true);
  const other = verify(wrap({ verificationMethod: didKey(attacker) }));
  assert.equal(other.authenticated, false);
  assert.match(other.errors[0].message, /VERIFICATION_METHOD_KEY_MISMATCH/);
});

test('the period of validity is compared with the time of the check', () => {
  const at = time => verify(good, { at: time });
  const table = [
    ['2025-12-31T23:59:59Z', 'not-yet-valid', 'NOT_YET_VALID'], ['2026-01-01T00:00:00Z', 'current'],
    // The same moment in another offset.
    ['2026-12-31T23:59:59Z', 'current'], ['2027-01-01T08:59:59+09:00', 'current'],
    ['2027-01-01T00:00:00Z', 'expired', 'EXPIRED'], ['2027-01-01T09:00:00+09:00', 'expired', 'EXPIRED'],
  ];
  for (const [time, status, code] of table) {
    const report = at(time);
    assert.equal(report.validity.status, status, time);
    assert.equal(report.authenticated, !code, time);
    assert.equal(trustExitCode(report), code ? 2 : 0, time);
    if (code) assert.ok(codes(report).includes(code), time);
  }
  // Time needs no key: an expired file that nobody checked is expired too.
  const unchecked = verifyDte(good, { at: '2028-01-01T00:00:00Z' });
  assert.deepEqual([unchecked.valid, unchecked.signature, codes(unchecked)], [false, 'not-checked', ['EXPIRED']]);
  // Without a time the clock is used, so a period that ended long ago is over.
  const past = wrap({ validFrom: '2020-01-01T00:00:00Z', validUntil: '2021-01-01T00:00:00Z' });
  assert.ok(codes(verify(past, { at: undefined })).includes('EXPIRED'));
  const open = verify(wrap({ validFrom: undefined, validUntil: undefined }));
  assert.equal(open.authenticated, true);
  assert.deepEqual(open.notices.map(n => n.reason), ['VALIDITY_NOT_STATED']);
  assert.throws(() => at('today'), /real date and time/);
});

// Signs fields that signDataIntegrity does not offer. The canonical form is
// written out here for text values only, so it does not lean on the module.
const jcs = v => (Array.isArray(v) ? '[' + v.map(jcs).join(',') + ']' : v && typeof v === 'object'
  ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + jcs(v[k])).join(',') + '}' : JSON.stringify(v));
function sign(body, proof) {
  const hash = value => crypto.createHash('sha256').update(jcs(value)).digest();
  const bytes = Buffer.concat([hash(proof), hash(body)]);
  return { ...body, proof: { ...proof, proofValue: encodeMultibaseBase58btc(crypto.sign(null, bytes, supplier.privateKey)) } };
}
const config = { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022', verificationMethod: ISSUER + '#1', proofPurpose: 'assertionMethod' };

test('the times inside a proof count as well', () => {
  const check = more => verifyArtifact(sign({ note: 'x' }, { ...config, ...more }), mine);
  assert.equal(check({}).authenticated, true);
  assert.equal(check({ expires: '2026-06-01T00:00:01Z' }).authenticated, true);
  const over = check({ expires: '2026-05-31T23:59:59Z' });
  assert.deepEqual([over.verified, over.valid, over.expires, over.validity.status], [true, false, '2026-05-31T23:59:59Z', 'expired']);
  // A clock may run five minutes ahead, not more.
  assert.equal(check({ created: '2026-06-01T00:05:00Z' }).valid, true);
  assert.deepEqual(codes(check({ created: '2026-06-01T00:05:01Z' })), ['PROOF_FROM_FUTURE']);
});

test('a present signature is never called missing', () => {
  const unchecked = verifyDte(good, { at: INSIDE });
  assert.deepEqual([unchecked.valid, unchecked.authenticated, unchecked.signature], [true, false, 'not-checked']);
  assert.deepEqual(reasons(unchecked), ['SIGNATURE_NOT_CHECKED']);
  const { receipt } = validationReceipt([r7], 'compatible', { signKey: supplier.privateKeyPem, verificationMethod: ISSUER + '#1', created: '2026-01-01T00:00:00Z' });
  const signed = verifyReceipt(receipt, {}, { documents: [r7] });
  assert.deepEqual([signed.valid, signed.signature, signed.reviewRequired, reasons(signed)], [true, 'not-checked', true, ['SIGNATURE_NOT_CHECKED']]);
  assert.ok(!signed.limits.some(x => /not signed/.test(x)));
  assert.ok(signed.limits.some(x => /carries a signature that was not checked/.test(x)));
  const plain = verifyReceipt(validationReceipt([r7], 'compatible').receipt, {}, { documents: [r7] });
  assert.deepEqual([plain.valid, plain.signature, plain.reviewRequired], [true, 'absent', false]);
  assert.ok(plain.limits.some(x => /not signed/.test(x)));
});

test('a receipt can be attributed, and a wrong attribution is refused', () => {
  const { receipt } = validationReceipt([r7], 'compatible', { signKey: supplier.privateKeyPem, verificationMethod: ISSUER + '#1', created: '2026-01-01T00:00:00Z' });
  const right = verifyReceipt(receipt, {}, { documents: [r7], ...mine });
  assert.deepEqual([right.authenticated, right.signer, right.content, right.reviewRequired], [true, 'matches-key-owner', 'matches', false]);
  const wrong = verifyReceipt(receipt, {}, { ...mine, keyOwner: ATTACKER });
  assert.deepEqual([wrong.valid, wrong.mismatches], [false, ['signer']]);
  assert.deepEqual(verifyReceipt(receipt, {}, { ...mine, at: '2025-01-01T00:00:00Z' }).mismatches, ['validity']);
  // A receipt whose signature does not hold clears no withdrawal.
  const impact = withdrawalImpact([receipt], { ...mine, verifyKey: attacker.publicKeyPem });
  assert.equal(impact.results[0].signature, 'invalid');
  assert.deepEqual(reasons(impact), ['SIGNATURE_NOT_VALID']);
  assert.equal(withdrawalImpact([receipt], mine).reviewRequired, false);
});

test('a list of proofs is read, and what cannot be checked is named', () => {
  const foreign = { type: 'Ed25519Signature2020', proofValue: 'z1' };
  assert.equal(verify(proofed([good.proof])).authenticated, true);
  const mixed = verify(proofed([foreign, good.proof]));
  assert.equal(mixed.authenticated, true);
  assert.match(mixed.notices[0].detail, /Ed25519Signature2020/);
  // Nothing is known to be wrong with these, so exit 3 and not 2.
  for (const proof of [[good.proof, good.proof], foreign, { ...good.proof, cryptosuite: 'ecdsa-jcs-2019' }, { ...good.proof, previousProof: 'urn:uuid:1' }]) {
    const report = verify(proofed(proof));
    assert.deepEqual([report.valid, report.authenticated, report.signature, trustExitCode(report)], [false, false, 'not-checked', 3]);
  }
  assert.match(verify(proofed([good.proof, good.proof])).errors[0].message, /2 proof\(s\).*exactly one/);
  for (const proof of [undefined, [], null, 'signed']) assert.equal(trustExitCode(verify(proofed(proof))), 2);
});

test('a context added after signing is accepted as the W3C text says, and is not the signer\'s', () => {
  // VC Data Integrity EdDSA 1.0, 3.3.2: the document's contexts have to start
  // with those of the proof, and the proof's are the ones that are hashed.
  const added = structuredClone(good);
  added['@context'].push('https://example.org/later');
  const report = verify(added);
  assert.deepEqual([report.valid, report.signature], [true, 'verified']);
  assert.deepEqual(reasons(report), ['CONTEXT_ADDED_AFTER_SIGNING']);
  for (const change of [c => c.reverse(), c => c.unshift('https://example.org/first'), c => c.pop()]) {
    const changed = structuredClone(good);
    change(changed['@context']);
    assert.equal(verify(changed).signature, 'invalid');
  }
  const { '@context': dropped, ...rest } = good.proof;
  assert.equal(verify(proofed(rest)).signature, 'invalid');
  void dropped;
});

test('another proof purpose is not taken for an assertion', () => {
  const login = wrap({ proofPurpose: 'authentication' });
  assert.deepEqual([verify(login).authenticated, reasons(verify(login))], [false, ['UNEXPECTED_PROOF_PURPOSE']]);
  assert.equal(verify(login, { expectedProofPurpose: 'authentication' }).authenticated, true);
});

test('lengths are checked before anything is decoded', () => {
  const start = process.hrtime.bigint();
  const report = verifyDataIntegrity(proofed({ ...good.proof, proofValue: 'z' + '5'.repeat(2000000) }), { publicKey: supplier.publicKeyPem });
  assert.equal(report.errors[0].code, 'INVALID_PROOF_VALUE');
  assert.match(report.errors[0].detail, /2000001 characters, an Ed25519 signature has at most 89/);
  assert.throws(() => decodeBase58btc('5'.repeat(257)), e => e.code === 'TooLarge');
  assert.throws(() => loadPublicKey('x'.repeat(65 * 1024)), e => e.code === 'TooLarge');
  // Decoding 2,000,000 characters takes many minutes.
  assert.ok(process.hrtime.bigint() - start < 2000000000n);
});

test('alerts repeat nothing, and reviewRequired follows from them', () => {
  const same = Array.from({ length: 40 }, (_, i) => ({ code: 'A', message: 'm', path: 'events[' + i + ']' }));
  assert.deepEqual(alertsFrom([...same, { code: 'B', detail: 'd' }]),
    [{ reason: 'A', detail: 'm', examples: ['events[0]', 'events[1]', 'events[2]'], count: 40 }, { reason: 'B', detail: 'd' }]);
  for (const report of [verify(good), verify(good, { keyOwner: undefined }), verifyDte(good, { at: INSIDE }), verify({ ...good, id: 'x' })]) {
    assert.equal(report.reviewRequired, report.alerts.length > 0);
  }
  assert.equal(assessTrust({}, { at: INSIDE }).signature, 'absent');
  // An expired envelope still holds its events: they can be masked.
  assert.equal(maskEvents(wrap({ validUntil: '2026-01-02T00:00:00Z' }), { allowGuessable: true }).events.length, r7.epcisBody.eventList.length);
});

test('the command line turns the verdict into an exit code and a line on stderr', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envelope-trust-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem'), file = path.join(dir, 'signed.json');
  fs.writeFileSync(key, supplier.publicKeyPem);
  fs.writeFileSync(file, JSON.stringify(signDataIntegrity({ issuer: ISSUER, validUntil: '2027-01-01T00:00:00Z' },
    { privateKey: supplier.privateKeyPem, verificationMethod: ISSUER + '#1', created: '2026-01-01T00:00:00Z' })));
  const args = ['contracts', 'verifyArtifact', '--file', file, '--verify-key', key];
  const late = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), ...args,
    '--key-owner', ISSUER, '--at', '2027-02-01T00:00:00Z'], { encoding: 'utf8' });
  assert.equal(late.status, 2);
  assert.match(late.stderr, /^epcis: review required — 1 reason\(s\): EXPIRED/);
  assert.equal(JSON.parse(late.stdout).valid, false);
  // The rest without a new process each time.
  const run = (...more) => {
    const { log, error } = console, before = process.exitCode, stderr = [];
    console.log = () => {};
    console.error = line => stderr.push(line);
    try {
      runContracts([...args, ...more].slice(1));
      return { status: process.exitCode, stderr: stderr.join('\n') };
    } finally { Object.assign(console, { log, error }); process.exitCode = before; }
  };
  assert.deepEqual(run('--key-owner', ISSUER, '--at', INSIDE, '--require-authenticated'), { status: 0, stderr: '' });
  assert.equal(run('--at', INSIDE).status, 0);
  const short = run('--at', INSIDE, '--require-authenticated');
  assert.equal(short.status, 2);
  assert.match(short.stderr, /KEY_OWNER_NOT_STATED/);
});
