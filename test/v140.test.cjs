'use strict';

// v0.14.0 opt-in contracts:
//  P1: RFC 8785 JCS + W3C VC Data Integrity eddsa-jcs-2022 signing/verification
//      + SCITT-style Merkle transparency log, inclusion & consistency proofs.
//  P2: Exact same-dimension QUDT unit conversion, Rec 20 deprecated-unit audit,
//      and opt-in --convert-units on weightedBlastRadius.
//  P3: Prefix-monotonic online Gaussian-FOCuS sensor detector, irregular-sampling
//      interval-weighted statistics, and BioQ-inspired statusBasis decomposition.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  jcsCanonicalize, encodeBase58btc, decodeBase58btc,
  encodeMultibaseBase58btc, decodeMultibaseBase58btc,
  createEd25519KeyPair, loadPublicKey, signDataIntegrity, verifyDataIntegrity,
} = require('../kits/full/epcis/signing.cjs');
const {
  hashLeaf, hashNode, verifyConsistencyPath, createTransparencyLog, transparencyReceipt,
  verifyTransparencyReceipt, transparencyConsistencyProof, verifyTransparencyConsistency,
} = require('../kits/full/epcis/transparency.cjs');
const { wrapDte, verifyDte } = require('../kits/full/epcis/dte.cjs');
const { validationReceipt, verifyReceipt } = require('../kits/full/epcis/assurance.cjs');
const { weightedBlastRadius, judge, checkJudgment } = require('../kits/full/epcis/lineage.cjs');
const {
  auditUnitCode, auditUnitCodes, auditDocumentUnits, sharedMeasurements,
  canConvert, convertUnit, extensiveGroupForCodes,
} = require('../kits/full/epcis/cbv/unit-convert.cjs');
const {
  focusOnlineDetect, checkFocusPrefixMonotonicity, intervalWeightedStatistics,
} = require('../kits/full/epcis/sensor-focus.cjs');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { statusBasis, BASIS_LADDER } = require('../kits/full/epcis/basis.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { tableReport } = require('../kits/full/epcis/evidence.cjs');
const bench = require('../scripts/benchmark-sensor.cjs');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts/epcis.cjs');
const r7File = path.join(ROOT, 'kits/full/examples/epcis/r7.json');
const r7FixFile = path.join(ROOT, 'kits/full/examples/epcis/r7-correction.json');
const coldFile = path.join(ROOT, 'kits/full/examples/epcis/cold-chain.json');
const r7 = JSON.parse(fs.readFileSync(r7File, 'utf8'));
const r7Fix = JSON.parse(fs.readFileSync(r7FixFile, 'utf8'));
const cold = JSON.parse(fs.readFileSync(coldFile, 'utf8'));
const R7_ROOT = r7.epcisBody.eventList[0].inputQuantityList[0].epcClass;
const { createHash } = crypto;
// A fixed secret, so that a run can be repeated. Real ones come from: dte secret
const SECRET = createHash('sha256').update('secret of this test file').digest('hex');

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

function cliJson(args) {
  return JSON.parse(execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }));
}

function withDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v140-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const lot = name => 'https://id.gs1.org/01/09520123456795/10/' + name;
const serial = n => 'https://id.gs1.org/01/09520123456788/21/' + n;
let seq = 0;
const makeEvent = fields => ({
  eventID: 'urn:uuid:2324bc58-04d9-4a70-8e21-b198ab7000' + String(++seq).padStart(2, '0'),
  eventTime: '2026-12-25T10:00:00+09:00',
  eventTimeZoneOffset: '+09:00',
  ...fields,
});
const makeDoc = events => ({
  '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'],
  type: 'EPCISDocument',
  schemaVersion: '2.0',
  creationDate: '2026-12-25T11:00:00+09:00',
  epcisBody: { eventList: events },
});

// ---------------------------------------------------------------------------
// P1: RFC 8785 JCS, Multibase Base58btc, W3C eddsa-jcs-2022 signing
// ---------------------------------------------------------------------------

test('RFC 8785 JCS handles number formatting, UTF-16 key ordering and invalid inputs', () => {
  // RFC 8785 §3.2.2.3 number vectors
  assert.equal(jcsCanonicalize(-0), '0');
  assert.equal(jcsCanonicalize(1e20), '100000000000000000000');
  assert.equal(jcsCanonicalize(1e21), '1e+21');
  assert.equal(jcsCanonicalize(1e-6), '0.000001');
  assert.equal(jcsCanonicalize(1e-7), '1e-7');
  assert.equal(jcsCanonicalize(333333333.33333329), '333333333.3333333');
  assert.equal(jcsCanonicalize({ '/a': 'b/c', '\x01': '\b\t\n\f\r"\\' }), '{"\\u0001":"\\b\\t\\n\\f\\r\\"\\\\","/a":"b/c"}');

  // RFC 8785 §3.2.3 UTF-16 code-unit sort: inspect exact canonical string (not
  // Object.keys(JSON.parse(...)), which hoists array-index keys like "1" first).
  const sorted = jcsCanonicalize({
    '\u20ac': 'Euro Sign',
    '\r': 'Carriage Return',
    '1': 'One',
    '\u0080': 'Control',
    '\ufb33': 'Hebrew Letter',
    '\ud83d\ude00': 'Emoji',
    '\u00f6': 'Latin Small Letter O With Diaeresis',
  });
  assert.equal(sorted,
    '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis","\u20ac":"Euro Sign","\ud83d\ude00":"Emoji","\ufb33":"Hebrew Letter"}');

  // Fail closed on non-JSON / non-I-JSON values
  assert.throws(() => jcsCanonicalize(NaN), /RFC 8785/);
  assert.throws(() => jcsCanonicalize(Infinity), /RFC 8785/);
  assert.throws(() => jcsCanonicalize('\ud800'), /surrogate/);
  assert.throws(() => jcsCanonicalize('\udc00'), /surrogate/);
  assert.throws(() => jcsCanonicalize([undefined]), /undefined/);
  const cyc = {}; cyc.self = cyc;
  assert.throws(() => jcsCanonicalize(cyc), /circular/);
});

test('multibase Base58btc round-trips arbitrary and leading-zero buffers', () => {
  for (const hex of ['00', '000000', '000001ff', 'deadbeef', '00'.repeat(64), 'ff'.repeat(64)]) {
    const buf = Buffer.from(hex, 'hex');
    const mb = encodeMultibaseBase58btc(buf);
    assert.ok(mb.startsWith('z'));
    assert.deepEqual(decodeMultibaseBase58btc(mb), buf);
  }
  assert.equal(encodeBase58btc(Buffer.from('Hello World')), 'JxF12TrwUP45BMd');
  assert.deepEqual(decodeBase58btc('JxF12TrwUP45BMd'), Buffer.from('Hello World'));
  assert.throws(() => decodeMultibaseBase58btc('m1234'), /starting with z/);
  assert.throws(() => decodeMultibaseBase58btc('z0OIl'), /invalid base58btc/);
});

test('eddsa-jcs-2022 signs and verifies JSON & JSON-LD artifacts and detects any tamper', () => {
  const kp1 = createEd25519KeyPair();
  const kp2 = createEd25519KeyPair();
  const vm = 'did:example:issuer#key-1';
  const payload = {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: 'urn:uuid:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    amount: 42.5,
  };
  const signed = signDataIntegrity(payload, {
    privateKey: kp1.privateKeyPem,
    verificationMethod: vm,
    created: '2026-12-25T00:00:00Z',
  });
  assert.equal(signed.proof.type, 'DataIntegrityProof');
  assert.equal(signed.proof.cryptosuite, 'eddsa-jcs-2022');
  assert.equal(signed.proof.verificationMethod, vm);
  assert.deepEqual(signed.proof['@context'], payload['@context']);
  assert.equal(decodeMultibaseBase58btc(signed.proof.proofValue).length, 64);

  // Verifies with PEM, JWK, KeyObject, and key-order-shuffled copy
  for (const pub of [kp1.publicKeyPem, kp1.publicKeyJwk, kp1.publicKey]) {
    const res = verifyDataIntegrity(signed, { publicKey: pub });
    assert.equal(res.verified, true);
    assert.deepEqual(res.errors, []);
  }
  const shuffled = { proof: signed.proof, amount: signed.amount, id: signed.id, '@context': signed['@context'] };
  assert.equal(verifyDataIntegrity(shuffled, { publicKey: kp1.publicKeyPem }).verified, true);

  // Wrong key fails
  assert.equal(verifyDataIntegrity(signed, { publicKey: kp2.publicKeyPem }).verified, false);

  // Tamper document field, proof metadata, @context, or signature bytes
  const tamperPayload = structuredClone(signed);
  tamperPayload.amount = 42.6;
  assert.equal(verifyDataIntegrity(tamperPayload, { publicKey: kp1.publicKeyPem }).verified, false);

  const tamperCreated = structuredClone(signed);
  tamperCreated.proof.created = '2026-12-25T00:00:01Z';
  assert.equal(verifyDataIntegrity(tamperCreated, { publicKey: kp1.publicKeyPem }).verified, false);

  const tamperCtx = structuredClone(signed);
  delete tamperCtx.proof['@context'];
  const ctxRes = verifyDataIntegrity(tamperCtx, { publicKey: kp1.publicKeyPem });
  assert.equal(ctxRes.verified, false);
  assert.ok(ctxRes.errors.some(e => e.code === 'CONTEXT_MISMATCH'));

  // Reject non-Ed25519 keys (e.g. RSA)
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(() => signDataIntegrity(payload, { privateKey: rsa.privateKey, verificationMethod: vm }), /Ed25519/);
  assert.throws(() => verifyDataIntegrity(signed, { publicKey: rsa.publicKey }), /Ed25519/);
});

test('DTE, validationReceipt and judgmentProfile opt-in signing keeps unsigned defaults byte-identical', t => {
  const dir = withDir(t);
  const kp = createEd25519KeyPair();
  const privFile = path.join(dir, 'priv.pem');
  const pubFile = path.join(dir, 'pub.pem');
  fs.writeFileSync(privFile, kp.privateKeyPem);
  fs.writeFileSync(pubFile, kp.publicKeyPem);
  const vm = 'did:example:ns#ed25519-1';

  // 1. DTE wrap + verify (signed vs unsigned)
  const unsignedDte = wrapDte([r7], {
    id: 'https://example.org/dte/1', issuer: 'did:example:ns', issuerName: 'NS',
  });
  const unsignedVer = verifyDte(unsignedDte);
  assert.equal(unsignedVer.authenticated, false);
  assert.equal(unsignedVer.proof.verified, false);
  assert.ok(unsignedVer.warnings.some(w => w.code === 'UNSIGNED_ENVELOPE'));

  const signedDte = wrapDte([r7], {
    id: 'https://example.org/dte/1', issuer: 'did:example:ns', issuerName: 'NS',
    signKey: kp.privateKeyPem, verificationMethod: vm, created: '2026-12-25T00:00:00Z',
  });
  // Without verifyKey: preserves v0.13.0 offline warning behavior
  const noKeyVer = verifyDte(signedDte);
  assert.equal(noKeyVer.authenticated, false);
  assert.equal(noKeyVer.proof.verified, false);
  assert.ok(noKeyVer.warnings.some(w => w.code === 'PROOF_NOT_VERIFIED'));
  // With verifyKey and the owner of that key: cryptographically verified
  const keyVer = verifyDte(signedDte, { verifyKey: kp.publicKeyPem, keyOwner: 'did:example:ns' });
  assert.equal(keyVer.valid, true);
  assert.equal(keyVer.authenticated, true);
  assert.equal(keyVer.proof.verified, true);
  assert.equal(keyVer.reviewRequired, false);
  assert.match(keyVer.keyTrustCaveat, /caller-supplied public key/);
  // Tampered DTE fails verification
  const tamperedDte = structuredClone(signedDte);
  tamperedDte.issuer.name = 'Evil Corp';
  const badDte = verifyDte(tamperedDte, { verifyKey: kp.publicKeyPem });
  assert.equal(badDte.valid, false);
  assert.equal(badDte.authenticated, false);
  assert.ok(badDte.errors.some(e => e.code === 'PROOF_INVALID'));

  // 2. Signed validationReceipt catches resealed forgery
  const { receipt: signedReceipt } = validationReceipt([r7], 'compatible', {
    signKey: kp.privateKeyPem, verificationMethod: vm, created: '2026-12-25T00:00:00Z',
  });
  const okRec = verifyReceipt(signedReceipt, {}, { verifyKey: kp.publicKeyPem });
  assert.equal(okRec.valid, true);
  assert.equal(okRec.checks.signature, 'verified');
  // Forged + resealed receipt still fails Ed25519 signature check even without original documents!
  const forged = structuredClone(signedReceipt);
  forged.verdict.errors = 9;
  const { digest: _d, proof: origProof, ...forgedBody } = forged;
  void _d;
  forged.digest = require('../kits/full/epcis/assurance.cjs').digestOf(forgedBody);
  forged.proof = origProof;
  const badRec = verifyReceipt(forged, {}, { verifyKey: kp.publicKeyPem });
  assert.equal(badRec.valid, false);
  assert.equal(badRec.checks.seal, 'match');
  assert.equal(badRec.checks.signature, 'invalid');
  assert.ok(badRec.mismatches.includes('signature'));

  // 3. Signed judgmentProfile + judgmentStaleness
  const signedJ = judge([r7], {
    root: R7_ROOT, profile: 'strict', maskOptions: { secret: SECRET },
    signKey: kp.privateKeyPem, verificationMethod: vm, created: '2026-12-25T00:00:00Z',
  });
  const freshJ = checkJudgment(signedJ, { documents: [r7], verifyKey: kp.publicKeyPem, maskOptions: { secret: SECRET } });
  assert.equal(freshJ.status, 'current');
  assert.equal(freshJ.checks.signature, 'verified');
  const otherKp = createEd25519KeyPair();
  const wrongKeyJ = checkJudgment(signedJ, { documents: [r7], verifyKey: otherKp.publicKeyPem, maskOptions: { secret: SECRET } });
  assert.equal(wrongKeyJ.status, 'stale');
  assert.ok(wrongKeyJ.reasons.includes('signature-invalid'));

  // 4. CLI end-to-end for signArtifact / verifyArtifact / dte / receipt
  const dteFile = path.join(dir, 'dte.json');
  fs.writeFileSync(dteFile, JSON.stringify(cliJson([
    'dte', 'wrap', '--file', r7File, '--id', 'https://example.org/dte/cli',
    '--issuer', 'did:example:ns', '--issuer-name', 'NS',
    '--sign-key', privFile, '--verification-method', vm,
  ])));
  const dteCliRes = cli(['dte', 'verify', '--file', dteFile, '--verify-key', pubFile, '--key-owner', 'did:example:ns']);
  assert.equal(dteCliRes.status, 0, dteCliRes.stderr);
  assert.equal(JSON.parse(dteCliRes.stdout).authenticated, true);

  const artFile = path.join(dir, 'art.json');
  const signedArtFile = path.join(dir, 'art.signed.json');
  fs.writeFileSync(artFile, JSON.stringify({ hello: 'epcis', count: 3 }));
  fs.writeFileSync(signedArtFile, JSON.stringify(cliJson([
    'contracts', 'signArtifact', '--file', artFile, '--sign-key', privFile, '--verification-method', vm,
  ])));
  assert.equal(cli(['contracts', 'verifyArtifact', '--file', signedArtFile, '--verify-key', pubFile]).status, 0);
  const badPubFile = path.join(dir, 'pub2.pem');
  fs.writeFileSync(badPubFile, otherKp.publicKeyPem);
  assert.equal(cli(['contracts', 'verifyArtifact', '--file', signedArtFile, '--verify-key', badPubFile]).status, 2);
});

// ---------------------------------------------------------------------------
// P1: SCITT-style Merkle transparency log, inclusion & consistency proofs
// ---------------------------------------------------------------------------

test('SCITT Merkle transparency log verifies inclusion and consistency across all sizes 1..16', () => {
  const items = Array.from({ length: 16 }, (_, i) => ({ seq: i, lot: lot('L' + i) }));
  // Domain separation check: leaf hash (0x00 || payload) differs from node hash (0x01 || l || r)
  const l0 = hashLeaf(items[0]);
  const l1 = hashLeaf(items[1]);
  assert.notEqual(l0.toString('hex'), hashNode(l0, l1).toString('hex'));

  const logs = [];
  for (let n = 1; n <= items.length; n++) {
    const log = n === 1
      ? createTransparencyLog([items[0]], { timestamp: '2026-12-25T00:00:00Z' })
      : createTransparencyLog([items[n - 1]], { existingLog: logs[n - 2], timestamp: '2026-12-25T00:00:00Z' });
    logs.push(log);

    // Every leaf index 0..n-1 verifies inclusion
    for (let idx = 0; idx < n; idx++) {
      const rec = transparencyReceipt(log, idx);
      const ver = verifyTransparencyReceipt(items[idx], rec, { rootHash: log.rootHash, treeSize: n });
      assert.equal(ver.valid, true, `inclusion n=${n} idx=${idx}`);
      assert.equal(ver.inclusion, true);
    }
    // Every prefix 1..n verifies append-only consistency
    for (let m = 1; m <= n; m++) {
      const proof = transparencyConsistencyProof(log, m);
      const ver = verifyTransparencyConsistency(m, logs[m - 1].rootHash, n, log.rootHash, proof);
      assert.equal(ver.valid, true, `consistency m=${m} n=${n}`);
      assert.equal(ver.consistent, true);
    }
  }

  // Tamper checks: forged entry, trailing auditPath hash, retroactive history rewrite
  const log8 = logs[7];
  const rec3 = transparencyReceipt(log8, 3);
  const anchor = { rootHash: log8.rootHash, treeSize: 8 };
  assert.equal(verifyTransparencyReceipt({ seq: 3, lot: lot('FORGED') }, rec3, anchor).inclusion, false);
  assert.equal(verifyTransparencyReceipt({ seq: 3, lot: lot('FORGED') }, rec3, anchor).valid, false);
  const extraPath = structuredClone(rec3);
  extraPath.auditPath.push('0'.repeat(64));
  assert.equal(verifyTransparencyReceipt(items[3], extraPath, anchor).inclusion, false);
  assert.equal(verifyTransparencyReceipt(items[3], extraPath, anchor).valid, false);

  // Retroactive rewrite of entry 1 breaks consistency against checkpoint 4
  const forkedItems = items.slice(0, 8).map((x, i) => i === 1 ? { seq: 1, lot: lot('REWRITTEN') } : x);
  const forkedLog = createTransparencyLog(forkedItems, { timestamp: '2026-12-25T00:00:00Z' });
  const fakeCons = transparencyConsistencyProof(forkedLog, 4);
  const consCheck = verifyTransparencyConsistency(4, logs[3].rootHash, 8, forkedLog.rootHash, fakeCons);
  assert.equal(consCheck.valid, false);
  assert.equal(consCheck.consistent, false);
});

test('transparency log with Signed Tree Head runs end-to-end through the CLI', t => {
  const dir = withDir(t);
  const kp = createEd25519KeyPair();
  const privFile = path.join(dir, 'priv.pem');
  const pubFile = path.join(dir, 'pub.pem');
  fs.writeFileSync(privFile, kp.privateKeyPem);
  fs.writeFileSync(pubFile, kp.publicKeyPem);
  const vm = 'did:example:log-op#key-1';

  const a1 = path.join(dir, 'a1.json');
  const a2 = path.join(dir, 'a2.json');
  const a3 = path.join(dir, 'a3.json');
  fs.writeFileSync(a1, JSON.stringify({ event: 1 }));
  fs.writeFileSync(a2, JSON.stringify({ event: 2 }));
  fs.writeFileSync(a3, JSON.stringify({ event: 3 }));

  const log1Path = path.join(dir, 'log1.json');
  const log1 = cliJson([
    'contracts', 'transparencyLog', '--file', a1, '--file', a2,
    '--sign-key', privFile, '--verification-method', vm, '--timestamp', '2026-12-25T00:00:00Z',
  ]);
  fs.writeFileSync(log1Path, JSON.stringify(log1));

  const log2Path = path.join(dir, 'log2.json');
  const log2 = cliJson([
    'contracts', 'transparencyLog', '--existing-log', log1Path, '--file', a3,
    '--sign-key', privFile, '--verification-method', vm, '--timestamp', '2026-12-25T01:00:00Z',
  ]);
  fs.writeFileSync(log2Path, JSON.stringify(log2));

  const recPath = path.join(dir, 'rec.json');
  fs.writeFileSync(recPath, JSON.stringify(cliJson(['contracts', 'transparencyReceipt', '--log', log2Path, '--index', '1'])));
  const incOk = cli(['contracts', 'verifyTransparency', '--entry', a2, '--receipt', recPath, '--verify-key', pubFile]);
  assert.equal(incOk.status, 0, incOk.stderr);
  assert.equal(JSON.parse(incOk.stdout).signature, 'verified');

  const incBad = cli(['contracts', 'verifyTransparency', '--entry', a1, '--receipt', recPath, '--verify-key', pubFile]);
  assert.equal(incBad.status, 2);

  const consPath = path.join(dir, 'cons.json');
  fs.writeFileSync(consPath, JSON.stringify(cliJson(['contracts', 'transparencyConsistency', '--log', log2Path, '--old-size', '2'])));
  const consOk = cli([
    'contracts', 'verifyTransparency', '--consistency', consPath,
    '--old-size', '2', '--old-root', log1.rootHash, '--new-size', '3', '--new-root', log2.rootHash,
  ]);
  assert.equal(consOk.status, 0, consOk.stderr);
  assert.equal(JSON.parse(consOk.stdout).consistent, true);
});

// ---------------------------------------------------------------------------
// P2: Exact same-dimension unit conversion, Rec 20 deprecated audit & lineage
// ---------------------------------------------------------------------------

test('unit conversion handles exact SI ratios, affine temperatures and strict physical refusals', () => {
  // Exact decimal same-dimension conversions
  assert.equal(convertUnit(1500, 'GRM', 'KGM').exactDecimal, '1.5');
  assert.equal(convertUnit(1, 'TNE', 'KGM').value, 1000);
  assert.equal(convertUnit(1, 'LBR', 'KGM').exactDecimal, '0.45359237');
  assert.equal(convertUnit(500, 'MLT', 'LTR').exactDecimal, '0.5');
  assert.equal(convertUnit(1000, 'LTR', 'MTQ').exactDecimal, '1');
  assert.equal(convertUnit(2, 'HUR', 'SEC').value, 7200);
  assert.equal(convertUnit(1, 'KWH', 'JOU').value, 3600000);
  assert.equal(convertUnit(2, 'BAR', 'KPA').value, 200);

  // Affine temperatures using QUDT pre-multiplication offset formula
  assert.equal(convertUnit(32, 'FAH', 'CEL').exactDecimal, '0');
  assert.equal(convertUnit(212, 'FAH', 'CEL').exactDecimal, '100');
  assert.equal(convertUnit(-40, 'FAH', 'CEL').exactDecimal, '-40');
  assert.equal(convertUnit(0, 'CEL', 'KEL').exactDecimal, '273.15');
  assert.equal(convertUnit(273.15, 'KEL', 'FAH').exactDecimal, '32');
  assert.equal(convertUnit(100, 'CEL', 'FAH').exactDecimal, '212');
  assert.throws(() => convertUnit(20, 'CEL', 'KEL', { allowAffine: false }),
    e => e.code === 'AFFINE_RATIO_DISALLOWED');

  // Strict dimension & measurement separation
  assert.equal(canConvert('KGM', 'LTR'), false);
  assert.equal(canConvert('JOU', 'NU'), false);   // Energy vs Torque (same dimension!)
  assert.equal(canConvert('DD', 'P1'), false);    // Angle vs Percent (both dimensionless!)
  assert.equal(canConvert('HTZ', 'BQL'), false);  // Frequency vs Radioactivity
  assert.equal(canConvert('AD', 'C62'), false);   // Byte vs Count
  assert.throws(() => convertUnit(1, 'KGM', 'LTR'), e => e.code === 'INCOMPATIBLE_DIMENSION');
  assert.throws(() => convertUnit(1, 'JOU', 'NU'), e => e.code === 'INCOMPATIBLE_MEASUREMENT');
  assert.throws(() => convertUnit(1, 'DD', 'P1'), e => e.code === 'INCOMPATIBLE_MEASUREMENT');

  // Rec 20 deprecated (D) and marked-for-deletion (X) audit
  assert.equal(auditUnitCode('KGM').status, 'active-reviewed');
  assert.equal(auditUnitCode('84').status, 'deprecated');
  assert.equal(auditUnitCode('84').rec20Status, 'D');
  assert.equal(auditUnitCode('05').status, 'marked-for-deletion');
  assert.equal(auditUnitCode('05').rec20Status, 'X');
  assert.equal(auditUnitCode('ZZZ').status, 'unreviewed');
  assert.throws(() => convertUnit(1, '84', 'KPA'), e => e.code === 'DEPRECATED_UNIT');

  // Table report covers all 112 conversions and 71 D / 309 X codes cleanly
  const rep = tableReport();
  assert.equal(rep.ok, true);
  assert.equal(rep.unitConversions.codes, 112);
  assert.deepEqual(rep.unitConversions.affineCodes, ['CEL', 'FAH']);
  assert.equal(rep.unitConversions.deprecatedD, 71);
  assert.equal(rep.unitConversions.deprecatedX, 309);
});

test('weightedBlastRadius --convert-units resolves same-dimension mass mixtures while leaving default untouched', t => {
  const dir = withDir(t);
  seq = 0;
  const mixedMassDoc = makeDoc([
    makeEvent({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'receiving', disposition: 'in_progress',
      quantityList: [{ epcClass: lot('A'), quantity: 1.5, uom: 'KGM' }] }),
    makeEvent({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'receiving', disposition: 'in_progress',
      quantityList: [{ epcClass: lot('B'), quantity: 500, uom: 'GRM' }] }),
    makeEvent({ type: 'TransformationEvent',
      inputQuantityList: [{ epcClass: lot('A'), quantity: 1.5, uom: 'KGM' }, { epcClass: lot('B'), quantity: 500, uom: 'GRM' }],
      outputQuantityList: [{ epcClass: lot('C'), quantity: 2000, uom: 'GRM' }] }),
  ]);

  // Default (convertUnits off): stays unknown just like v0.13.0
  const plain = weightedBlastRadius([mixedMassDoc], { root: lot('A') });
  assert.equal(plain.affected[0].tier, 'unknown');
  assert.equal(plain.affected[0].fraction, null);
  assert.equal(Object.hasOwn(plain, 'unitConversions'), false);

  // Opt-in convertUnits: true -> 1.5 KGM / (1.5 KGM + 0.5 KGM) = 0.75, balanced 2 KGM = 2 KGM!
  const conv = weightedBlastRadius([mixedMassDoc], { root: lot('A'), convertUnits: true });
  assert.equal(conv.affected[0].tier, 'estimated');
  assert.equal(conv.affected[0].fraction, 0.75);
  assert.equal(conv.custody.model, 'mass-balance');
  assert.equal(conv.massBalance.length, 1);
  assert.equal(conv.massBalance[0].uom, 'KGM');
  assert.equal(conv.massBalance[0].status, 'balanced');
  assert.equal(conv.unitConversions.length, 2);

  // Cross-dimension (KGM + C62 count) remains honest unknown even with convertUnits: true
  const crossDoc = makeDoc([
    makeEvent({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'receiving', disposition: 'in_progress',
      quantityList: [{ epcClass: lot('X'), quantity: 10, uom: 'KGM' }, { epcClass: lot('Y'), quantity: 5, uom: 'C62' }] }),
    makeEvent({ type: 'TransformationEvent',
      inputQuantityList: [{ epcClass: lot('X'), quantity: 10, uom: 'KGM' }, { epcClass: lot('Y'), quantity: 5, uom: 'C62' }],
      outputQuantityList: [{ epcClass: lot('Z'), quantity: 10, uom: 'KGM' }] }),
  ]);
  const cross = weightedBlastRadius([crossDoc], { root: lot('X'), convertUnits: true });
  assert.equal(cross.affected[0].tier, 'unknown');
  assert.equal(cross.affected[0].fraction, null);

  // CLI auditUnit + convertUnit + weightedBlastRadius --convert-units
  const file = path.join(dir, 'mixed.json');
  fs.writeFileSync(file, JSON.stringify(mixedMassDoc));
  const cliConv = cliJson(['contracts', 'weightedBlastRadius', '--file', file, '--root', lot('A'), '--convert-units']);
  assert.equal(cliConv.affected[0].fraction, 0.75);
  assert.equal(cliJson(['contracts', 'convertUnit', '--value', '32', '--from', 'FAH', '--to', 'CEL']).exactDecimal, '0');
  assert.equal(cli(['contracts', 'convertUnit', '--value', '1', '--from', 'JOU', '--to', 'NU']).status, 2);
  assert.equal(cli(['contracts', 'auditUnit', '--code', 'KGM']).status, 0);
  assert.equal(cli(['contracts', 'auditUnit', '--code', '84']).status, 2);

  // Document audit catches deprecated Rec 20 code
  const depDoc = makeDoc([
    makeEvent({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'receiving', disposition: 'in_progress',
      quantityList: [{ epcClass: lot('D1'), quantity: 5, uom: '84' }] }),
  ]);
  const depAudit = auditDocumentUnits([depDoc]);
  assert.equal(depAudit.ok, false);
  assert.equal(depAudit.summary.deprecated, 1);
});

// ---------------------------------------------------------------------------
// P3: Prefix-monotonic FOCuS detector, interval-weighted stats & statusBasis
// ---------------------------------------------------------------------------

test('focus-online achieves 0 prefix-monotonicity violations and detects spikes & excursions', () => {
  for (const kind of ['spike', 'excursion', 'normal', 'defrost', 'missing', 'irregular']) {
    const f = bench.synthetic(kind, 31);
    const mono = checkFocusPrefixMonotonicity(f.points, { threshold: 10 });
    assert.equal(mono.violations, 0, `${kind} had prefix violations`);
    assert.equal(mono.monotonic, true);
    assert.equal(mono.checks, f.points.length - 1);
  }

  // Runs cleanly through sensorTraceAnomaly opt-in method without altering default knn
  const spikeDoc = bench.toDocument(bench.synthetic('spike', 31).points);
  const plainKnn = sensorTraceAnomaly([spikeDoc]);
  assert.equal(Object.hasOwn(plainKnn, 'prefixMonotonic'), false);
  const focusRes = sensorTraceAnomaly([spikeDoc], { method: 'focus-online', threshold: 15, classify: true });
  assert.equal(focusRes.prefixMonotonic, true);
  assert.equal(focusRes.parameters.method, 'focus-online');
  assert.ok(focusRes.anomalies.some(a => a.reason === 'FOCUS_CHANGEPOINT' && a.class === 'deviation'));

  // Benchmark includes focus-online and proves 0 violations across all 12 holdout fixtures
  const b = bench.benchmark();
  assert.ok(b.methods['focus-online']);
  assert.equal(b.methods['focus-online'].syntheticHoldout.intervalRecall, 1);
  assert.equal(b.focusPrefixMonotonicity.violations, 0);
  assert.equal(b.focusPrefixMonotonicity.monotonic, true);
  assert.equal(b.focusPrefixMonotonicity.prefixChecks, 420);
});

test('interval-weighted statistics correct burst-sampling bias and keep default k-NN intact', () => {
  // 10 burst readings at 10 C over 10 minutes + 5 spaced readings at 4 C over 250 minutes
  const points = [
    ...Array.from({ length: 10 }, (_, i) => ({ t: i, value: 10 })),
    ...Array.from({ length: 5 }, (_, i) => ({ t: 10 + (i + 1) * 50, value: 4 })),
  ];
  const stats = intervalWeightedStatistics(points, { timeGapFactor: 100 });
  assert.equal(stats.unweightedMean, 8);
  assert.ok(stats.weightedMean < 5, `expected time-weighted mean near 4 C, got ${stats.weightedMean}`);
  assert.ok(stats.effectiveSampleSize < points.length);
  assert.ok(stats.samplingIrregularity > 0.5);

  // Uniform spacing: weighted === unweighted, irregularity === 0
  const uniform = Array.from({ length: 10 }, (_, i) => ({ t: i * 10, value: 4 + (i % 2) }));
  const uStats = intervalWeightedStatistics(uniform);
  assert.equal(uStats.weightedMean, uStats.unweightedMean);
  assert.equal(uStats.samplingIrregularity, 0);

  // Opt-in via sensorTraceAnomaly preserves exact k-NN alerts
  const doc = bench.toDocument(bench.synthetic('irregular', 36).points);
  const plain = sensorTraceAnomaly([doc]);
  const weighted = sensorTraceAnomaly([doc], { intervalWeighted: true });
  assert.deepEqual(weighted.anomalies, plain.anomalies);
  assert.ok(weighted.series[0].intervalStats);
  assert.equal(Object.hasOwn(plain.series[0], 'intervalStats'), false);
});

test('statusBasis decomposes direct, transformation, container-inferred and retracted states', t => {
  const dir = withDir(t);
  assert.equal(BASIS_LADDER.length, 6);

  // r7.json: serial A (1001) is shipped ONLY via pallet scan (container-inferred shipment!)
  const r7Basis = statusBasis([r7, r7Fix], { root: R7_ROOT });
  assert.equal(r7Basis.schema, 'epcis/status-basis/2.0');
  const serialA = r7Basis.entities.find(e => e.id === r7.epcisBody.eventList[0].outputEPCList[0]);
  assert.ok(serialA);
  assert.equal(serialA.operationalRoles.shipped, true);
  assert.equal(serialA.operationalRoles.shipmentBasis, 'aggregation-inferred');
  assert.equal(serialA.weakBasisPromotion, true);
  assert.ok(r7Basis.weakBasisEntities.includes(serialA.id));

  // Direct shipment vs container-inferred vs error-retracted
  seq = 0;
  const sDirect = serial(5001);
  const sInferred = serial(5002);
  const sRetracted = serial(5003);
  const pallet = 'https://id.gs1.org/00/095201234567891235';
  const retractedEvId = 'urn:uuid:9999bc58-04d9-4a70-8e21-b198ab700099';
  const d = makeDoc([
    makeEvent({ type: 'TransformationEvent', inputQuantityList: [{ epcClass: lot('M1'), quantity: 2, uom: 'C62' }],
      outputEPCList: [sDirect, sInferred] }),
    makeEvent({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'shipping', disposition: 'in_transit',
      epcList: [sDirect] }),
    makeEvent({ type: 'AggregationEvent', action: 'ADD', bizStep: 'packing', parentID: pallet, childEPCs: [sInferred] }),
    makeEvent({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'shipping', disposition: 'in_transit',
      epcList: [pallet] }),
    { eventID: retractedEvId, eventTime: '2026-12-25T10:05:00+09:00', eventTimeZoneOffset: '+09:00',
      type: 'TransformationEvent', inputQuantityList: [{ epcClass: lot('M1'), quantity: 1, uom: 'C62' }],
      outputEPCList: [sRetracted] },
    { eventID: retractedEvId, eventTime: '2026-12-25T10:05:00+09:00', eventTimeZoneOffset: '+09:00',
      type: 'TransformationEvent', inputQuantityList: [{ epcClass: lot('M1'), quantity: 1, uom: 'C62' }],
      outputEPCList: [sRetracted],
      errorDeclaration: { declarationTime: '2026-12-25T10:10:00+09:00', reason: 'did_not_occur' } },
  ]);

  const basis = statusBasis([d], { root: lot('M1') });
  const byId = Object.fromEntries(basis.entities.map(e => [e.id, e]));
  assert.equal(byId[sDirect].strongestBasis, 'direct-serial-observation');
  assert.equal(byId[sDirect].directConfirmed, true);
  assert.equal(byId[sDirect].weakBasisPromotion, false);
  assert.equal(byId[sInferred].operationalRoles.shipmentBasis, 'aggregation-inferred');
  assert.equal(byId[sInferred].weakBasisPromotion, true);
  assert.equal(byId[sRetracted].strongestBasis, 'error-retracted');
  assert.equal(byId[sRetracted].retractedOnly, true);
  assert.ok(basis.retractedEntities.includes(sRetracted));

  // A person is asked for with a reason, as everywhere else. A state that comes from the pallet is only said.
  assert.equal(basis.reviewRequired, true);
  assert.deepEqual(basis.alerts, [{ reason: 'ONLY_RETRACTED_EVIDENCE', count: 1, examples: [sRetracted] }]);
  const kept = statusBasis([d], { root: lot('M1'), includeRetracted: false });
  assert.equal(kept.reviewRequired, false);
  assert.deepEqual(kept.alerts, []);
  assert.deepEqual(kept.notices.find(n => n.reason === 'STATE_WITHOUT_DIRECT_SCAN').examples, [sInferred]);
  const seen = trace(history([r7]), R7_ROOT), seenBasis = statusBasis([r7], { root: R7_ROOT });
  assert.equal(seen.reviewRequired, false);
  assert.equal(seenBasis.reviewRequired, false);
  const typo = statusBasis([r7], { root: R7_ROOT.replace(/R7$/, 'R8') });
  assert.equal(typo.alerts[0].reason, 'ROOT_NOT_OBSERVED');
  assert.equal(typo.reviewRequired, true);

  // CLI invocation
  const f = path.join(dir, 'basis.json');
  fs.writeFileSync(f, JSON.stringify(d));
  const cliBasis = cliJson(['contracts', 'statusBasis', '--file', f, '--root', lot('M1')]);
  assert.equal(cliBasis.summary.retractedOnly, 1);
  assert.equal(cliBasis.summary.weakBasisPromotions, 1);
});

test('cold-chain fixture works cleanly with focus-online and interval-weighted via CLI', () => {
  const res = cliJson(['contracts', 'sensorTraceAnomaly', '--file', coldFile,
    '--method', 'focus-online', '--interval-weighted', '--warmup', '3']);
  assert.equal(res.prefixMonotonic, true);
  assert.equal(res.parameters.intervalWeighted, true);
  assert.equal(Object.hasOwn(res.parameters, 'windowSize'), false);
});

test('audit regression checks: >2^32 Merkle math, key rejection, digest checks, intensive units, focus guards & basis edge cases', t => {
  const dir = withDir(t);
  const kp = createEd25519KeyPair();

  // M-4 + m-8: private PEM/JWK rejected by loadPublicKey; empty buffers rejected by Base58btc
  assert.throws(() => loadPublicKey(kp.privateKeyPem), /public key/);
  assert.throws(() => loadPublicKey(kp.privateKeyJwk), /private component d/);
  assert.throws(() => loadPublicKey(JSON.stringify(kp.privateKeyJwk)), /private component d/);
  assert.throws(() => encodeBase58btc(Buffer.alloc(0)), /non-empty/);
  assert.throws(() => encodeMultibaseBase58btc(Buffer.alloc(0)), /non-empty/);

  // M-1: 64-bit safe integers (> 2^32) work identically in RFC 9162 consistency verification
  const a = hashLeaf({ n: 0 });
  const b = hashLeaf({ n: 1 });
  const c = hashLeaf({ n: 2 });
  const d = hashLeaf({ n: 3 });
  const ab = hashNode(a, b);
  const oldRoot = hashNode(ab, c);
  const newRoot = hashNode(ab, hashNode(c, d));
  assert.equal(verifyConsistencyPath(3, oldRoot, 4, newRoot, [c, d, ab]), true);
  assert.equal(verifyConsistencyPath(3 * (2 ** 32), oldRoot, 4 * (2 ** 32), newRoot, [c, d, ab]), true);

  // M-3: tampered artifactDigest or hashAlgorithm rejected in transparency receipt & consistency
  const log = createTransparencyLog([{ x: 1 }, { x: 2 }], {
    timestamp: '2026-12-25T00:00:00Z',
    signKey: kp.privateKeyPem, verificationMethod: 'did:example:op#k1',
  });
  const rec = transparencyReceipt(log, 0);
  const anchor = { rootHash: log.rootHash, treeSize: 2 };
  assert.equal(verifyTransparencyReceipt({ x: 1 }, rec, anchor).valid, true);
  const badDigestRec = { ...rec, artifactDigest: 'sha256:' + '0'.repeat(64) };
  assert.equal(verifyTransparencyReceipt({ x: 1 }, badDigestRec, anchor).valid, false);
  const badAlgoRec = { ...rec, hashAlgorithm: 'md5' };
  assert.equal(verifyTransparencyReceipt({ x: 1 }, badAlgoRec, anchor).valid, false);
  const cons = transparencyConsistencyProof(log, 1);
  assert.equal(verifyTransparencyConsistency(1, cons.oldRoot, 2, cons.newRoot, { ...cons, hashAlgorithm: 'md5' }).valid, false);
  // M-2: expectedVerificationMethod forwarded and cross-mode / empty --verify-key rejected in CLI
  assert.equal(verifyTransparencyReceipt({ x: 1 }, rec, {
    publicKey: kp.publicKeyPem, expectedVerificationMethod: 'did:example:other#k9',
  }).valid, false);
  const entFile = path.join(dir, 'ent.json');
  const recFile = path.join(dir, 'rec.json');
  const consFile = path.join(dir, 'cons.json');
  const pubFile = path.join(dir, 'pub.pem');
  fs.writeFileSync(entFile, JSON.stringify({ x: 1 }));
  fs.writeFileSync(recFile, JSON.stringify(rec));
  fs.writeFileSync(consFile, JSON.stringify(cons));
  fs.writeFileSync(pubFile, kp.publicKeyPem);
  assert.equal(cli(['contracts', 'verifyTransparency', '--entry', entFile, '--receipt', recFile, '--verify-key', '']).status, 1);
  assert.equal(cli(['contracts', 'verifyTransparency', '--consistency', consFile, '--old-size', '1',
    '--old-root', cons.oldRoot, '--new-size', '2', '--new-root', cons.newRoot, '--verify-key', pubFile]).status, 1);
  assert.equal(cli(['contracts', 'convertUnit', '--value', '', '--from', 'GRM', '--to', 'KGM']).status, 1);

  // R2-M1 + R2-m1 + R2-m2: fail closed on null/private verifyKey, empty proofPurpose, empty --existing-log
  assert.throws(() => verifyTransparencyReceipt({ x: 1 }, rec, { publicKey: null }), /public key/);
  const unsignedLog = createTransparencyLog([{ x: 1 }], { timestamp: '2026-12-25T00:00:00Z' });
  const unsignedRec = transparencyReceipt(unsignedLog, 0);
  assert.throws(() => verifyTransparencyReceipt({ x: 1 }, unsignedRec, { verifyKey: kp.privateKeyPem }), /public key/);
  assert.throws(() => validationReceipt([r7], 'compatible', {
    signKey: kp.privateKeyPem, verificationMethod: 'did:example:op#k1', proofPurpose: '',
  }), /proofPurpose/);
  assert.throws(() => wrapDte([r7], {
    id: 'https://example.org/dte/empty-pp', issuer: 'did:example:ns', issuerName: 'NS',
    signKey: kp.privateKeyPem, verificationMethod: 'did:example:op#k1', proofPurpose: '',
  }), /proofPurpose/);
  assert.throws(() => createTransparencyLog([{ x: 1 }], {
    signKey: kp.privateKeyPem, verificationMethod: 'did:example:op#k1', proofPurpose: '',
  }), /proofPurpose/);
  assert.equal(cli(['contracts', 'transparencyLog', '--file', entFile, '--existing-log', '']).status, 1);
  // R3-m1 + R3-m2: null JSON --existing-log and created: null both fail closed
  const nullJsonFile = path.join(dir, 'null.json');
  fs.writeFileSync(nullJsonFile, 'null');
  assert.equal(cli(['contracts', 'transparencyLog', '--file', entFile, '--existing-log', nullJsonFile]).status, 1);
  assert.throws(() => createTransparencyLog([{ x: 1 }], {
    signKey: kp.privateKeyPem, verificationMethod: 'did:example:op#k1', created: null,
  }), /created/);

  // m-2: signed validationReceipt & judge replace "not signed" limit text
  const { receipt: sRec } = validationReceipt([r7], 'compatible', {
    signKey: kp.privateKeyPem, verificationMethod: 'did:example:op#k1', created: '2026-12-25T00:00:00Z',
  });
  assert.ok(!sRec.limits.some(line => /not signed/.test(line)));
  const sVer = verifyReceipt(sRec, {}, { verifyKey: kp.publicKeyPem });
  assert.ok(!sVer.limits.some(line => /not signed/.test(line)));
  const sJud = judge([r7], {
    root: R7_ROOT, profile: 'strict', maskOptions: { secret: SECRET },
    signKey: kp.privateKeyPem, verificationMethod: 'did:example:op#k1', created: '2026-12-25T00:00:00Z',
  });
  assert.ok(!sJud.limits.some(line => /not signed/.test(line)));

  // M-5 + m-6: prototype-key safety, intensive quantities excluded, Length preferred over Altitude, unified auditUnit schema
  assert.equal(canConvert('toString', 'toString'), false);
  assert.deepEqual(sharedMeasurements('toString', 'toString'), []);
  assert.equal(extensiveGroupForCodes(['toString']), null);
  assert.equal(extensiveGroupForCodes(['BAR', 'KPA']), null);
  assert.equal(extensiveGroupForCodes(['CMT', 'MTR']).measurement, 'Length');
  seq = 0;
  const pressDoc = makeDoc([
    makeEvent({ type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'receiving', disposition: 'in_progress',
      quantityList: [{ epcClass: lot('P1'), quantity: 1, uom: 'BAR' }, { epcClass: lot('P2'), quantity: 100, uom: 'KPA' }] }),
    makeEvent({ type: 'TransformationEvent',
      inputQuantityList: [{ epcClass: lot('P1'), quantity: 1, uom: 'BAR' }, { epcClass: lot('P2'), quantity: 100, uom: 'KPA' }],
      outputQuantityList: [{ epcClass: lot('P3'), quantity: 200, uom: 'KPA' }] }),
  ]);
  const pressRes = weightedBlastRadius([pressDoc], { root: lot('P1'), convertUnits: true });
  assert.equal(pressRes.affected[0].tier, 'unknown');
  assert.equal(pressRes.unitConversions.length, 0);
  const codeAudit = auditUnitCodes(['KGM', '84']);
  assert.equal(codeAudit.mode, 'codes');
  assert.equal(codeAudit.ok, false);
  assert.equal(codeAudit.reviewRequired, true);
  assert.equal(codeAudit.total, 2);
  assert.equal(codeAudit.summary.deprecated, 1);
  assert.ok(Array.isArray(codeAudit.limits));

  // M-6 + m-4: focus-online guards & adjacent opposite-direction spikes do not merge
  const spikeDoc = bench.toDocument(bench.synthetic('spike', 31).points);
  assert.throws(() => sensorTraceAnomaly([spikeDoc], { method: 'focus-online', scoreAxes: true }), /scoreAxes/);
  assert.throws(() => sensorTraceAnomaly([spikeDoc], { method: 'knn', warmup: 6 }), /focus-online/);
  const biphasic = [
    ...Array.from({ length: 6 }, (_, i) => ({ t: i * 10, value: 4.0 })),
    { t: 60, value: 9.0 },
    { t: 70, value: -1.0 },
    { t: 80, value: 4.0 },
  ];
  const bi = focusOnlineDetect(biphasic, { warmup: 6, threshold: 10 });
  assert.equal(bi.intervals.length, 2);
  assert.deepEqual(bi.intervals.map(x => x.direction), ['up', 'down']);

  // M-7 + m-10: statusBasis at: null, includeRetracted: false, TransactionEvent.parentID, void_shipping
  assert.equal(statusBasis([r7], { root: R7_ROOT, at: null }).schema, 'epcis/status-basis/2.0');
  const noRet = statusBasis([r7, r7Fix], { root: R7_ROOT, includeRetracted: false });
  assert.equal(noRet.retractedEntities.length, 0);
  assert.ok(noRet.entities.every(e => !e.evidenceBreakdown['error-retracted']));
  const txPallet = 'https://id.gs1.org/00/095201234567891235';
  const txDoc = makeDoc([
    makeEvent({ type: 'TransactionEvent', action: 'ADD', bizStep: 'shipping', disposition: 'in_transit',
      parentID: txPallet, epcList: [serial(7000)],
      bizTransactionList: [{ type: 'po', bizTransaction: 'https://example.org/po/1' }] }),
  ]);
  const txBasis = statusBasis([txDoc], { root: txPallet });
  assert.equal(txBasis.entities.find(e => e.id === txPallet).strongestBasis, 'direct-serial-observation');
  const sVoid = serial(7001);
  const voidDoc = makeDoc([
    makeEvent({ eventTime: '2026-12-25T10:00:00+09:00', type: 'ObjectEvent', action: 'OBSERVE',
      bizStep: 'shipping', disposition: 'in_transit', epcList: [sVoid] }),
    makeEvent({ eventTime: '2026-12-25T10:05:00+09:00', type: 'ObjectEvent', action: 'OBSERVE',
      bizStep: 'void_shipping', epcList: [sVoid] }),
  ]);
  const voidBasis = statusBasis([voidDoc], { root: sVoid });
  assert.equal(voidBasis.entities[0].operationalRoles.shipped, false);
  assert.equal(voidBasis.entities[0].dispositions[0].voided, true);
});
