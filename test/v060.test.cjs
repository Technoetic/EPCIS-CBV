'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dl = require('../kits/full/epcis/digitallink.cjs');
const { foldState } = require('../kits/full/epcis/fold.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const dte = require('../kits/full/epcis/dte.cjs');
const contracts = require('../kits/full/epcis/contracts.cjs');
const { readJSON } = require('../kits/full/epcis/input.cjs');

const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'scripts/epcis.cjs');
const example = name => readJSON(path.join(root, 'kits/full/examples/epcis', name + '.json'));
const r7 = example('r7');
const fix = example('r7-correction');
const cold = example('cold-chain');
const lot = r7.epcisBody.eventList[0].inputQuantityList[0].epcClass;
const ship = r7.epcisBody.eventList[5];
const make = r7.epcisBody.eventList[0];
// A fixed secret, so that a run can be repeated. Real ones come from: dte secret
const SECRET = createHash('sha256').update('secret of this test file').digest('hex');

function run(args, cwd = root) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, timeout: 20000,
  });
  assert.ifError(r.error);
  return { status: r.status, out: r.stdout, error: r.stderr };
}
function json(r) { return JSON.parse(r.out); }
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v060-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

// ---------------------------------------------------------------------------
// 1. GS1 Digital Link <-> EPC URN translator (16 schemes)
// ---------------------------------------------------------------------------

test('Digital Link translator round-trips all 16 EPCIS identifier schemes', () => {
  const vectors = [
    ['urn:epc:id:sgtin:234567890.1123.9999', 'https://id.gs1.org/01/12345678901231/21/9999', 9],
    ['urn:epc:class:lgtin:4023333.002000.2019-10-07', 'https://id.gs1.org/01/04023333020008/10/2019-10-07', 7],
    ['urn:epc:id:sscc:123456.06663868985', 'https://id.gs1.org/00/012345666638689852', 6],
    ['urn:epc:id:sgln:1234567890.11.1111', 'https://id.gs1.org/414/1234567890111/254/1111', 10],
    ['urn:epc:id:pgln:123456.789012', 'https://id.gs1.org/417/1234567890128', 6],
    ['urn:epc:id:grai:1234567890.12.4ABC', 'https://id.gs1.org/8003/012345678901284ABC', 10],
    ['urn:epc:id:giai:123456789012.123', 'https://id.gs1.org/8004/123456789012123', 12],
    ['urn:epc:id:gsrn:1234567890.1234567', 'https://id.gs1.org/8018/123456789012345675', 10],
    ['urn:epc:id:gsrnp:1234567890.1234567', 'https://id.gs1.org/8017/123456789012345675', 10],
    ['urn:epc:id:gdti:1234567890.12.ABC', 'https://id.gs1.org/253/1234567890128ABC', 10],
    ['urn:epc:id:cpi:3813667.83201294-5A.489332', 'https://id.gs1.org/8010/381366783201294-5A/8011/489332', 7],
    ['urn:epc:id:sgcn:1234567890.12.1234', 'https://id.gs1.org/255/12345678901281234', 10],
    ['urn:epc:id:ginc:1234567890.1234', 'https://id.gs1.org/401/12345678901234', 10],
    ['urn:epc:id:gsin:123456.7890123456', 'https://id.gs1.org/402/12345678901234560', 6],
    ['urn:epc:id:itip:234567.1890123.56.78.1111', 'https://id.gs1.org/8006/123456789012315678/21/1111', 6],
    ['urn:epc:id:upui:234567.1890123.1111ANC', 'https://id.gs1.org/01/12345678901231/235/1111ANC', 6],
  ];
  assert.equal(dl.schemes().length, 16);
  for (const [urn, link, gcp] of vectors) {
    const out = dl.toDigitalLink(urn);
    assert.equal(out.digitalLink, link, urn);
    assert.equal(out.checkDigit, 'not-present-in-urn');
    const back = dl.toUrn(link, { gcpLength: gcp });
    assert.equal(back.urn, urn, link);
    // Asset, component and consignment numbers have no check digit to be valid.
    assert.equal(back.checkDigit, /^urn:epc:id:(?:giai|cpi|ginc):/.test(urn) ? 'none-in-this-key' : 'valid', urn);
    assert.equal(dl.toUrn(out.digitalLink, { gcpLength: gcp }).urn, urn);
    const info = dl.inspectIdentifier(link, { gcpLength: gcp });
    assert.equal(info.ok, true);
    assert.equal(info.urn, urn);
  }
  // Percent-encoded serial survives both directions.
  const urn = 'urn:epc:id:sgtin:234567.1890123.!%22%25';
  const link = dl.toDigitalLink(urn);
  assert.equal(link.digitalLink, 'https://id.gs1.org/01/12345678901231/21/%21%22%25');
  assert.equal(dl.toUrn(link.digitalLink, { gcpLength: 6 }).urn, urn);
  // GCP length is explicit; table lookup also works.
  assert.throws(() => dl.toUrn('https://id.gs1.org/00/012345666638689852'), /gcpLength/);
  assert.equal(dl.toUrn('https://id.gs1.org/00/012345666638689852', { gcpTable: { 123456: 6 } }).urn,
    'urn:epc:id:sscc:123456.06663868985');
  const noGcp = dl.inspectIdentifier('https://id.gs1.org/00/012345666638689852');
  assert.equal(noGcp.ok, true);
  assert.equal(noGcp.gcpLengthRequired, true);
  assert.equal(noGcp.checkDigit, 'valid');
});

test('Digital Link translator rejects bad check digits, unsupported schemes and non-canonical hosts', () => {
  assert.throws(() => dl.toUrn('https://id.gs1.org/00/012345666638689853', { gcpLength: 6 }),
    e => e.code === 'CheckDigitMismatch');
  assert.throws(() => dl.toUrn('https://id.gs1.org/01/12345678901232/21/9999', { gcpLength: 9 }),
    e => e.code === 'CheckDigitMismatch');
  assert.throws(() => dl.toUrn('https://id.gs1.org/417/1234567890129', { gcpLength: 6 }),
    e => e.code === 'CheckDigitMismatch');
  assert.throws(() => dl.toDigitalLink('urn:epc:id:xyz:123456.7'),
    e => e.code === 'UnsupportedScheme');
  assert.throws(() => dl.toDigitalLink('urn:epc:id:sgtin:12345.1234567.1'),
    e => e.code === 'InvalidIdentifier');
  // Digital Links on other domains and with a query are read. The result
  // names what is not part of the identifier.
  for (const [value, dropped] of [
    ['https://example.org/00/012345666638689852', [{ part: 'domain', value: 'example.org' }]],
    ['https://id.gs1.org/00/012345666638689852?foo=1', [{ part: 'query', value: 'foo=1' }]],
  ]) {
    const out = dl.toUrn(value, { gcpLength: 6 });
    assert.equal(out.urn, 'urn:epc:id:sscc:123456.06663868985');
    assert.deepEqual(out.dropped, dropped);
  }
  assert.throws(() => dl.toUrn('https://example.org/page', { gcpLength: 6 }),
    e => e.code === 'UnsupportedDomain');
  assert.equal(dl.validCheckDigit('012345666638689852'), true);
  assert.equal(dl.validCheckDigit('012345666638689853'), false);
});

test('CLI dl commands translate, validate and report check-digit failures with exit 2', t => {
  const dir = tempDir(t);
  const ok = json(run(['dl', 'translate', '--value', 'urn:epc:id:sgtin:234567890.1123.9999', '--to', 'dl'], dir));
  assert.equal(ok.digitalLink, 'https://id.gs1.org/01/12345678901231/21/9999');
  const back = json(run(['dl', 'translate', '--value', 'https://id.gs1.org/01/12345678901231/21/9999',
    '--to', 'urn', '--gcp-length', '9'], dir));
  assert.equal(back.urn, 'urn:epc:id:sgtin:234567890.1123.9999');
  const bad = run(['dl', 'validate', '--value', 'https://id.gs1.org/00/012345666638689853', '--gcp-length', '6'], dir);
  assert.equal(bad.status, 2);
  assert.equal(json(bad).ok, false);
  assert.equal(json(bad).code, 'CheckDigitMismatch');
  assert.equal(json(run(['dl', 'schemes'])).count, 16);
  const missing = run(['dl', 'translate', '--value', 'https://id.gs1.org/00/012345666638689852', '--to', 'urn'], dir);
  assert.equal(missing.status, 2);
  assert.equal(json(missing).code, 'GcpLengthRequired');
});

// ---------------------------------------------------------------------------
// 2. Bitemporal fold_state(as_of)
// ---------------------------------------------------------------------------

function withRecordTimes(doc, recordTimeFor) {
  const events = doc.epcisBody.eventList.map((e, i) => {
    const rt = typeof recordTimeFor === 'function' ? recordTimeFor(e, i) : recordTimeFor;
    return rt ? { ...e, recordTime: rt } : { ...e };
  });
  return { ...doc, epcisBody: { eventList: events } };
}

test('bitemporal fold separates event-time facts from record-time knowledge', () => {
  const base = withRecordTimes(r7, (e, i) => i === 5 ? '2026-12-16T06:00:00Z' : '2026-12-16T04:00:0' + i + 'Z');
  const before = foldState([base], { recordTime: '2026-12-16T05:59:59Z' });
  assert.equal(before.effective.length, 7);
  assert.ok(before.bitemporal.ignored.some(x => x.eventID === ship.eventID && x.reason === 'NOT_YET_RECORDED'));
  const at = foldState([base], { recordTime: '2026-12-16T06:00:00Z' });
  assert.equal(at.effective.length, 8);
  assert.equal(trace(at, lot).shipments.length, 1);

  const eventCut = foldState([r7], { eventTime: '2026-12-16T13:10:00+09:00' });
  assert.equal(eventCut.effective.length, 3);
  const reversed = foldState([{ ...r7, epcisBody: { eventList: [...r7.epcisBody.eventList].reverse() } }],
    { eventTime: '2026-12-16T13:10:00+09:00' });
  assert.deepEqual(eventCut.bitemporal.effectiveEventIDs, reversed.bitemporal.effectiveEventIDs);
  assert.equal(eventCut.bitemporal.stateDigest, reversed.bitemporal.stateDigest);

  // Missing recordTime fails closed under a record-time cutoff and is reported.
  const missing = foldState([r7], { recordTime: '2026-12-16T23:59:59Z' });
  assert.equal(missing.effective.length, 0);
  assert.equal(missing.bitemporal.unknownRecordTime.length, 8);
});

test('bitemporal fold applies declarations only when declarationTime and recordTime are within as_of', () => {
  const base = withRecordTimes(r7, '2026-12-16T04:00:00Z');
  const declRecord = withRecordTimes(fix, '2026-12-16T09:05:00Z');
  const replacementId = fix.epcisBody.eventList[1].eventID;

  const early = foldState([base, declRecord], { recordTime: '2026-12-16T08:59:59Z' });
  assert.equal(early.effective.length, 8);
  assert.ok(early.effective.some(e => e.eventID === ship.eventID));
  assert.ok(!early.effective.some(e => e.eventID === replacementId));

  // declarationTime is 09:00Z, but the repository only recorded it at 09:05Z.
  const declaredNotRecorded = foldState([base, declRecord], { recordTime: '2026-12-16T09:00:00Z' });
  assert.ok(declaredNotRecorded.effective.some(e => e.eventID === ship.eventID));
  assert.ok(declaredNotRecorded.bitemporal.ignored.some(x =>
    x.eventID === ship.eventID && x.slot === 'declaration' && x.reason === 'NOT_YET_RECORDED'));

  const after = foldState([base, declRecord], { recordTime: '2026-12-16T09:05:00Z' });
  assert.ok(!after.effective.some(e => e.eventID === ship.eventID));
  assert.ok(after.effective.some(e => e.eventID === replacementId));
  assert.equal(after.effective.length, 8);
  assert.equal(trace(after, lot).shipments[0].eventID, replacementId);
  assert.equal(trace(after, lot).shipments[0].readPoint, fix.epcisBody.eventList[1].readPoint.id);

  // Without recordTime on the declaration, declarationTime is the knowledge boundary.
  const declTimeOnly = structuredClone(declRecord);
  delete declTimeOnly.epcisBody.eventList[0].recordTime;
  declTimeOnly.epcisBody.eventList[1].recordTime = '2026-12-16T09:05:00Z';
  const justBefore = foldState([base, declTimeOnly], { recordTime: '2026-12-16T08:59:59Z' });
  assert.ok(justBefore.effective.some(e => e.eventID === ship.eventID));
  const boundary = foldState([base, declTimeOnly], { recordTime: '2026-12-16T09:00:00Z' });
  assert.ok(!boundary.effective.some(e => e.eventID === ship.eventID));
  assert.deepEqual(boundary.unresolved, [replacementId]);
  assert.equal(boundary.bitemporal.unresolvedDetails[0].reason, 'CORRECTIVE_NOT_VISIBLE_AT_AS_OF');
  const complete = foldState([base, declTimeOnly], { recordTime: '2026-12-16T09:05:00Z' });
  assert.ok(complete.effective.some(e => e.eventID === replacementId));
  assert.equal(complete.unresolved.length, 0);
});

test('bitemporal fold reports absent originals and rejects correction cycles', () => {
  const declOnly = { ...fix, epcisBody: { eventList: [fix.epcisBody.eventList[0]] } };
  const folded = foldState([declOnly]);
  assert.deepEqual(folded.absentOriginals, [ship.eventID]);
  assert.deepEqual(folded.unresolved, [fix.epcisBody.eventList[1].eventID]);
  assert.equal(folded.effective.length, 0);
  const err = fix.epcisBody.eventList[0].errorDeclaration;
  const cyclic = { ...fix.epcisBody.eventList[1], errorDeclaration: { ...err, correctiveEventIDs: [ship.eventID] } };
  const doc = { ...fix, epcisBody: { eventList: [fix.epcisBody.eventList[0], cyclic] } };
  assert.throws(() => foldState([r7, doc]), /cycle/);
});

test('CLI fold and trace --as-of-record-time reproduce a delayed correction', t => {
  const dir = tempDir(t);
  const base = withRecordTimes(r7, '2026-12-16T04:00:00Z');
  const corrected = withRecordTimes(fix, '2026-12-16T09:05:00Z');
  const baseFile = writeJson(dir, 'base.json', base);
  const fixFile = writeJson(dir, 'fix.json', corrected);
  const before = json(run(['fold', '--file', baseFile, '--file', fixFile,
    '--as-of-record-time', '2026-12-16T08:00:00Z'], dir));
  assert.equal(before.counts.effective, 8);
  assert.ok(before.effectiveEventIDs.includes(ship.eventID));
  const after = json(run(['fold', '--file', baseFile, '--file', fixFile,
    '--as-of-record-time', '2026-12-16T09:06:00Z'], dir));
  assert.equal(after.counts.effective, 8);
  assert.ok(!after.effectiveEventIDs.includes(ship.eventID));
  assert.ok(after.effectiveEventIDs.includes(fix.epcisBody.eventList[1].eventID));
  const traced = json(run(['trace', '--file', baseFile, '--file', fixFile, '--root', lot,
    '--as-of-record-time', '2026-12-16T09:06:00Z', '--disclosure'], dir));
  assert.equal(traced.shipments[0].eventID, fix.epcisBody.eventList[1].eventID);
  assert.equal(traced.disclosure.filtersApplied.some(f => f.param === 'as_of_record_time'), true);
  assert.equal(traced.disclosure.recordWindow.at, '2026-12-16T09:06:00Z');
  assert.equal(traced.disclosure.truncated, false);
});

// ---------------------------------------------------------------------------
// 3. UNTP DTE / VC envelope, masking and commitments
// ---------------------------------------------------------------------------

test('DTE wrapper keeps EPCIS events unmodified and verifies offline', () => {
  const credential = dte.wrapDte([r7, cold], {
    id: 'https://example.org/credentials/dte-r7',
    issuer: 'did:web:example.org', issuerName: 'Example Org',
    validFrom: '2026-12-16T00:00:00Z', validUntil: '2027-12-16T00:00:00Z',
  });
  assert.deepEqual(credential['@context'].slice(0, 3), [
    dte.CREDENTIAL_CONTEXT, dte.UNTP_CONTEXT,
    'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld',
  ]);
  assert.deepEqual(credential.type, ['DigitalTraceabilityEvent', 'VerifiableCredential']);
  assert.equal(credential.issuer.id, 'did:web:example.org');
  assert.deepEqual(credential.credentialSubject.slice(0, 8), r7.epcisBody.eventList);
  assert.deepEqual(credential.credentialSubject[8], cold.epcisBody.eventList[0]);
  const report = dte.verifyDte(credential, { documents: [r7, cold] });
  assert.equal(report.valid, true);
  assert.deepEqual(report.errors, []);
  assert.equal(report.sourceComparison.matched, 9);
  assert.equal(report.proof.verified, false);
  assert.ok(report.warnings.some(w => w.code === 'UNSIGNED_ENVELOPE'));
  assert.deepEqual(dte.extractEvents(credential), credential.credentialSubject);

  const tampered = structuredClone(credential);
  tampered.credentialSubject[0].bizStep = 'packing';
  const bad = dte.verifyDte(tampered, { documents: [r7, cold] });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some(e => e.code === 'EVENT_MODIFIED'));
  assert.ok(bad.errors.some(e => e.code === 'SOURCE_MISMATCH'));

  const signedShape = structuredClone(credential);
  signedShape.proof = { type: 'DataIntegrityProof' };
  const withProof = dte.verifyDte(signedShape);
  assert.equal(withProof.valid, true);
  assert.equal(withProof.reviewRequired, true);
  assert.ok(withProof.warnings.some(w => w.code === 'PROOF_NOT_VERIFIED'));

  assert.throws(() => dte.wrapDte([r7], { id: 'not a uri', issuer: 'did:web:x', issuerName: 'X' }));
  assert.throws(() => dte.wrapDte([r7], { id: 'https://example.org/c/1', issuer: 'example.org', issuerName: 'X' }));
});

test('hash URI masking hides identifiers and verifies connectivity without network', () => {
  assert.throws(() => dte.maskEvents([r7]), /masking needs a secret/);
  const noMap = dte.maskEvents([r7], { secret: SECRET });
  const serialized = JSON.stringify(noMap);
  for (const secret of [lot, ship.epcList[0], make.outputEPCList[0],
    make.readPoint.id, 'https://example.org/orders/WO-17']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.ok(noMap.events[0].outputEPCList[0].startsWith(dte.KEYED_PREFIX));
  assert.ok(noMap.notices.some(n => n.reason === 'UNMAPPED_PARTY'));
  const ids = dte.collectIdentifiers(r7);
  const proof = dte.verifyConnectivity(noMap, ids, { secret: SECRET });
  assert.equal(proof.linked, true);
  assert.equal(proof.matches.length, ids.length);
  assert.equal(proof.unmatched.length, 0);
  const wrong = dte.verifyConnectivity(noMap, ['https://id.gs1.org/00/123456789012345675'], { secret: SECRET });
  assert.equal(wrong.linked, true);
  const unknown = dte.verifyConnectivity(noMap, ['https://example.org/not-present'], { secret: SECRET });
  assert.equal(unknown.linked, false);
  // Domain-separated hashes differ by tag and stay stable for the same input.
  assert.equal(dte.hashUri(lot), dte.hashUri(lot));
  assert.notEqual(dte.hashUri(lot), dte.hashUri(lot, { tag: 'other' }));

  const mapped = dte.maskEvents([r7], { secret: SECRET, partyMap: { [make.readPoint.id]: 'did:example:place-7' } });
  assert.equal(mapped.events[0].readPoint.id, 'did:example:place-7');
  assert.equal(mapped.summary.mappedParties >= 1, true);
});

test('salted SHA-256 commitments are deterministic and tamper-evident', () => {
  const value = { eventID: 'urn:example:e1', value: 3.8, tags: ['a', 'b'] };
  const c = dte.commitValue(value, { salt: '0123456789abcdef' });
  assert.equal(c.algorithm, 'sha256');
  assert.equal(dte.verifyCommitment({ tags: ['a', 'b'], value: 3.8, eventID: 'urn:example:e1' }, c), true);
  assert.equal(dte.verifyCommitment({ ...value, value: 3.9 }, c), false);
  assert.equal(dte.verifyCommitment(value, { ...c, salt: 'fedcba9876543210' }), false);
  const random = dte.commitValue(value);
  assert.equal(dte.verifyCommitment(value, random), true);
  assert.notEqual(random.salt, c.salt);
});

test('CLI dte wrap, verify, mask and prove operate on local files', t => {
  const dir = tempDir(t);
  const wrap = run(['dte', 'wrap', '--file', path.join(root, 'kits/full/examples/epcis/r7.json'),
    '--id', 'https://example.org/credentials/dte-1', '--issuer', 'did:web:example.org',
    '--issuer-name', 'Example'], dir);
  assert.equal(wrap.status, 0, wrap.error);
  const credFile = writeJson(dir, 'cred.json', json(wrap));
  const verify = run(['dte', 'verify', '--file', credFile,
    '--source', path.join(root, 'kits/full/examples/epcis/r7.json')], dir);
  assert.equal(verify.status, 0, verify.error);
  assert.equal(json(verify).valid, true);
  const secretFile = path.join(dir, 'mask.secret');
  assert.equal(run(['dte', 'secret', '--out', secretFile], dir).status, 0);
  const masked = json(run(['dte', 'mask', '--file', path.join(root, 'kits/full/examples/epcis/r7.json'),
    '--secret-file', secretFile], dir));
  const maskedFile = writeJson(dir, 'masked.json', masked);
  const prove = run(['dte', 'prove', '--masked', maskedFile, '--secret-file', secretFile,
    '--original', path.join(root, 'kits/full/examples/epcis/r7.json')], dir);
  assert.equal(prove.status, 0, prove.error);
  assert.equal(json(prove).linked, true);
  const tampered = structuredClone(json(wrap));
  tampered.credentialSubject[0].bizStep = 'packing';
  const badFile = writeJson(dir, 'bad.json', tampered);
  const bad = run(['dte', 'verify', '--file', badFile,
    '--source', path.join(root, 'kits/full/examples/epcis/r7.json')], dir);
  assert.equal(bad.status, 2);
  assert.equal(json(bad).valid, false);
});

// ---------------------------------------------------------------------------
// 4. BioQ / AstroQ offline contracts
// ---------------------------------------------------------------------------

function transformation(eventID, time, inputs, { suppliers = [], readPoint = make.readPoint.id } = {}) {
  const ev = {
    type: 'TransformationEvent',
    eventID,
    eventTime: time,
    eventTimeZoneOffset: '+09:00',
    transformationID: 'urn:example:batch-' + eventID.slice(-3),
    inputQuantityList: inputs.map(epcClass => ({ epcClass })),
    readPoint: { id: readPoint },
  };
  if (suppliers.length) {
    ev.sourceList = suppliers.map(source => ({ type: 'owning_party', source }));
  }
  return ev;
}

test('lotCooccurrence aggregates pairs, rare combinations, mixed suppliers and unmapped resources', () => {
  const A = 'https://id.gs1.org/01/09520123456795/10/LOT-A';
  const B = 'https://id.gs1.org/01/09520123456795/10/LOT-B';
  const E1 = make.readPoint.id;
  const E2 = 'https://id.gs1.org/414/1234567890128/254/8';
  const S1 = 'urn:epc:id:pgln:4012345.00001';
  const S2 = 'urn:epc:id:pgln:4012345.00002';
  const events = [
    transformation('urn:example:t-001', '2026-12-16T09:00:00+09:00', [A, B],
      { suppliers: [S1, S2], readPoint: E1 }),
    transformation('urn:example:t-002', '2026-12-16T10:00:00+09:00', [A],
      { suppliers: [S1], readPoint: E1 }),
    transformation('urn:example:t-003', '2026-12-16T11:00:00+09:00', [A],
      { suppliers: [S1], readPoint: E1 }),
  ];
  const doc = { ...r7, epcisBody: { eventList: events } };
  const result = contracts.lotCooccurrence([doc], { rareThreshold: 1 });
  assert.equal(result.reviewRequired, true);
  assert.match(result.caveat, /not proof of causation/);
  assert.equal(result.stats.events, 3);
  assert.equal(result.stats.contexts, 3);
  const findPair = (typeA, idA, typeB, idB) => result.pairs.find(p =>
    (p.a.type === typeA && p.a.id === idA && p.b.type === typeB && p.b.id === idB) ||
    (p.a.type === typeB && p.a.id === idB && p.b.type === typeA && p.b.id === idA));
  const aE1 = findPair('material', A, 'equipment', E1);
  assert.deepEqual({ lotCount: aE1.lotCount, cooccurCount: aE1.cooccurCount, support: aE1.support, lift: aE1.lift },
    { lotCount: 3, cooccurCount: 3, support: 1, lift: 1 });
  assert.deepEqual(Object.keys(aE1.a).sort(), ['id', 'type']);
  const bE1 = findPair('material', B, 'equipment', E1);
  assert.equal(bE1.lotCount, 1);
  assert.ok(result.anomalies.some(a => a.reason === 'RARE_COMBINATION' &&
    [a.pair.a.id, a.pair.b.id].includes(B)));
  assert.ok(result.anomalies.some(a => a.reason === 'MIXED_SUPPLIER' &&
    a.role === 'source' && [a.pair.a.id, a.pair.b.id].sort().join() === [S1, S2].sort().join()));
  assert.equal(result.disclosure.schema, 'epcis/query-window-disclosure/1.0');
  assert.equal(result.disclosure.effective, true);

  // Window filtering narrows the contexts, and repeated runs are deterministic.
  const filtered = contracts.lotCooccurrence([doc], { window: {
    ge: '2026-12-16T09:00:00+09:00', lt: '2026-12-16T11:00:00+09:00' } });
  assert.equal(filtered.stats.contexts, 2);
  const again = contracts.lotCooccurrence([doc], { rareThreshold: 1 });
  assert.deepEqual(result, again);

  // An unsupported EPC URN is reported instead of being guessed.
  const unmappedDoc = { ...r7, epcisBody: { eventList: [
    transformation('urn:example:t-010', '2026-12-16T09:00:00+09:00', ['urn:epc:id:xyz:123456.7']),
  ] } };
  const unmapped = contracts.lotCooccurrence([unmappedDoc]);
  assert.ok(unmapped.anomalies.some(a => a.reason === 'UNMAPPED_RESOURCE' &&
    a.pair.a.id === 'urn:epc:id:xyz:123456.7'));
});

test('identifierRetirementChain maps URN, CBV term and corrected event IDs with fail-closed states', () => {
  const sgtin = contracts.identifierRetirementChain({ identifier: 'urn:epc:id:sgtin:234567890.1123.9999' });
  assert.equal(sgtin.steps[0].to.value, 'https://id.gs1.org/01/12345678901231/21/9999');
  assert.equal(sgtin.status, 'mapped');
  const unknown = contracts.identifierRetirementChain({ identifier: 'urn:epc:id:xyz:1.2' });
  assert.equal(unknown.steps[0].status, 'unmapped');
  assert.equal(unknown.reviewRequired, true);
  const already = contracts.identifierRetirementChain({ identifier: 'https://id.gs1.org/00/012345666638689852' });
  assert.equal(already.steps[0].note, 'ALREADY_DIGITAL_LINK');
  assert.equal(already.steps[0].gcpLengthRequired, true);
  const badDl = contracts.identifierRetirementChain({ identifier: 'https://id.gs1.org/00/012345666638689853' });
  assert.equal(badDl.steps[0].status, 'fail-closed');
  assert.equal(badDl.steps[0].reason, 'CheckDigitMismatch');

  const mappedTerm = contracts.identifierRetirementChain({ term: { group: 'BizStep', value: 'shipping' } });
  assert.equal(mappedTerm.steps[0].to.value, 'https://ref.gs1.org/cbv/BizStep-shipping');
  assert.equal(mappedTerm.steps[0].to.term, 'shipping');
  const urnTerm = contracts.identifierRetirementChain({ term: { group: 'BizStep',
    value: 'urn:epcglobal:cbv:bizstep:shipping' } });
  assert.equal(urnTerm.status, 'mapped');
  const removed = contracts.identifierRetirementChain({ term: { group: 'BizStep', value: 'transforming' } });
  assert.equal(removed.steps[0].status, 'fail-closed');
  assert.equal(removed.steps[0].reason, 'REMOVED_IN_CBV_2_0');
  const wrong = contracts.identifierRetirementChain({ term: { group: 'Disp', value: 'shipping' } });
  assert.equal(wrong.steps[0].status, 'fail-closed');
  assert.equal(wrong.steps[0].reason, 'WRONG_VOCABULARY');
  const missing = contracts.identifierRetirementChain({ term: { group: 'BizStep', value: 'no_such_step' } });
  assert.equal(missing.steps[0].status, 'unmapped');
  const deprecated = contracts.identifierRetirementChain({ term: { group: 'Disp', value: 'no_pedigree_match' } });
  assert.equal(deprecated.steps[0].deprecated, true);
  assert.equal(deprecated.reviewRequired, true);

  const docs = [r7, fix];
  const corrected = contracts.identifierRetirementChain({ eventID: ship.eventID }, { documents: docs });
  assert.equal(corrected.steps.length, 1);
  assert.equal(corrected.steps[0].to.value, fix.epcisBody.eventList[1].eventID);
  assert.equal(corrected.steps[0].basis, 'ERROR_DECLARATION');
  assert.deepEqual(corrected.terminal, { kind: 'event-id', value: fix.epcisBody.eventList[1].eventID,
    present: true, corrected: false });
  assert.equal(corrected.reviewRequired, false);
  const current = contracts.identifierRetirementChain({ eventID: make.eventID }, { documents: docs });
  assert.equal(current.steps.length, 0);
  assert.equal(current.status, 'mapped');
  assert.equal(current.terminal.present, true);
  const notFound = contracts.identifierRetirementChain({ eventID: 'urn:example:missing' }, { documents: docs });
  assert.equal(notFound.steps[0].status, 'unmapped');
  assert.equal(notFound.steps[0].reason, 'EVENT_NOT_FOUND');
  const noDocs = contracts.identifierRetirementChain({ eventID: ship.eventID });
  assert.equal(noDocs.steps[0].status, 'fail-closed');
  assert.equal(noDocs.steps[0].reason, 'NO_CORRECTION_HISTORY');
});

test('queryWindowDisclosure surfaces truncation, filters, windows and order as opt-in metadata', t => {
  const dir = tempDir(t);
  const r7File = path.join(root, 'kits/full/examples/epcis/r7.json');
  const whereFile = writeJson(dir, 'limit.json', { orderBy: 'eventTime', orderDirection: 'ASC', eventCountLimit: 2 });
  const plain = json(run(['query', '--file', r7File, '--where', whereFile], dir));
  assert.equal(Object.hasOwn(plain, 'disclosure'), false);
  assert.equal(plain.epcisBody.queryResults.resultsBody.eventList.length, 2);
  const withDisclosure = json(run(['query', '--file', r7File, '--where', whereFile, '--disclosure'], dir));
  const d = withDisclosure.disclosure;
  assert.equal(d.schema, 'epcis/query-window-disclosure/1.0');
  assert.deepEqual(d.order, { by: 'eventTime', direction: 'ASC' });
  assert.equal(d.matchedCount, 8);
  assert.equal(d.returnedCount, 2);
  assert.equal(d.omittedCount, 6);
  assert.equal(d.truncated, true);
  assert.equal(d.limits.eventCountLimit, 2);
  assert.ok(d.warnings.some(w => w.code === 'LIMIT_APPLIED' && w.limit === 2));
  assert.equal(d.filtersApplied.length, 0);

  const filtered = json(run(['query', '--file', r7File,
    '--where', path.join(root, 'kits/full/examples/epcis/r7-query.json'), '--disclosure'], dir));
  assert.equal(filtered.disclosure.truncated, false);
  assert.deepEqual(filtered.disclosure.eventWindow, {
    ge: '2026-12-16T04:00:00Z', lt: '2026-12-16T09:00:00Z',
  });
  assert.ok(filtered.disclosure.filtersApplied.some(f => f.param === 'MATCH_anyEPCClass'));

  const viaContract = json(run(['contracts', 'queryWindowDisclosure', '--file', r7File,
    '--where', whereFile], dir));
  assert.deepEqual(viaContract.disclosure, withDisclosure.disclosure);
});

function sensorDoc(values, { uoms = [], gapIndex = -1, duplicateIndex = -1 } = {}) {
  const base = cold.epcisBody.eventList[0];
  const start = Date.UTC(2026, 11, 16, 0, 0, 0);
  const events = values.map((value, i) => {
    let offset = i * 10 * 60 * 1000;
    if (gapIndex >= 0 && i > gapIndex) offset += 60 * 60 * 1000;
    if (duplicateIndex >= 0 && i > duplicateIndex) offset -= 0; // duplicate handled below
    if (duplicateIndex >= 0 && i === duplicateIndex + 1) offset -= 10 * 60 * 1000;
    const iso = new Date(start + offset).toISOString().replace('.000Z', 'Z');
    const ev = structuredClone(base);
    ev.eventID = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab70' + String(1000 + i).padStart(4, '0');
    ev.eventTime = iso;
    ev.eventTimeZoneOffset = '+00:00';
    ev.sensorElementList[0].sensorMetadata = {
      deviceID: 'https://id.gs1.org/8004/4012345SENSOR991', time: iso,
    };
    ev.sensorElementList[0].sensorReport = [{
      type: 'Temperature', value, uom: uoms[i] || 'CEL',
    }];
    return ev;
  });
  return { ...cold, epcisBody: { eventList: events } };
}

test('sensorTraceAnomaly scores injected outlier windows and reports gaps without guessing', () => {
  const normal = [2.4, 2.6, 2.5, 2.7, 2.8, 2.6, 2.5, 2.7, 2.9, 2.6, 2.4, 2.5,
    2.6, 2.5, 2.7, 2.8, 2.6, 2.5, 2.7, 2.6, 2.4, 2.5, 2.7, 2.6];
  const values = normal.map((v, i) => i >= 12 && i <= 14 ? v + 40 : v);
  const doc = sensorDoc(values);
  const result = contracts.sensorTraceAnomaly([doc], {
    windowSize: 4, step: 1, k: 2, threshold: 2.5, normalize: 'zscore', distance: 'euclidean',
  });
  assert.equal(result.insufficient, false);
  assert.equal(result.series.length, 1);
  assert.equal(result.series[0].status, 'ok');
  assert.equal(result.series[0].scored, true);
  assert.equal(result.series[0].points.length, 24);
  const knn = result.anomalies.filter(a => a.reason === 'KNN_DISTANCE');
  assert.ok(knn.length >= 1);
  const injected = doc.epcisBody.eventList.slice(12, 15).map(e => e.eventID);
  assert.ok(knn.some(a => a.evidenceEventIDs.some(id => injected.includes(id))));
  for (const a of knn) {
    assert.ok(a.score >= 2.5);
    assert.ok(a.nearestEventIDs.length > 0);
  }
  assert.match(result.caveat, /not a physical non-conformance/);
  assert.equal(result.disclosure.schema, 'epcis/query-window-disclosure/1.0');

  // DTW and normalize none still work on the same series.
  const dtw = contracts.sensorTraceAnomaly([doc], {
    windowSize: 4, k: 2, threshold: 2.5, distance: 'dtw', normalize: 'none',
  });
  assert.ok(dtw.anomalies.some(a => a.reason === 'KNN_DISTANCE'));

  const short = contracts.sensorTraceAnomaly([sensorDoc(normal.slice(0, 3))]);
  assert.equal(short.insufficient, true);
  assert.equal(short.series[0].status, 'insufficient');
  assert.equal(short.series[0].insufficient, true);
  assert.equal(short.anomalies.length, 0);

  const unordered = contracts.sensorTraceAnomaly([sensorDoc(normal.slice(0, 12), { duplicateIndex: 4 })]);
  assert.equal(unordered.series[0].status, 'unordered');
  assert.equal(unordered.anomalies.length, 0);

  const gap = contracts.sensorTraceAnomaly([sensorDoc(normal.slice(0, 12), { gapIndex: 6 })]);
  assert.ok(gap.anomalies.some(a => a.reason === 'TIME_GAP'));

  const units = sensorDoc([2.4, 2.5], { uoms: ['CEL', 'FAH'] });
  const unitResult = contracts.sensorTraceAnomaly([units]);
  assert.ok(unitResult.anomalies.some(a => a.reason === 'UNIT_GAP'));
});

test('CLI exposes the four offline contracts', t => {
  const dir = tempDir(t);
  const r7File = path.join(root, 'kits/full/examples/epcis/r7.json');
  const fixFile = path.join(root, 'kits/full/examples/epcis/r7-correction.json');
  const co = json(run(['contracts', 'lotCooccurrence', '--file', r7File], dir));
  assert.equal(co.schema, 'epcis/lot-cooccurrence/1.0');
  assert.ok(Array.isArray(co.pairs));
  const chain = json(run(['contracts', 'identifierRetirementChain', '--term-group', 'BizStep',
    '--term', 'shipping'], dir));
  assert.equal(chain.status, 'mapped');
  const eventChain = json(run(['contracts', 'identifierRetirementChain',
    '--event-id', ship.eventID, '--file', r7File, '--file', fixFile], dir));
  assert.equal(eventChain.steps[0].to.value, fix.epcisBody.eventList[1].eventID);
  const sensorDocFile = writeJson(dir, 'sensor.json', sensorDoc([2.4, 2.6, 2.5, 2.7, 2.8, 2.6, 2.5, 2.7,
    2.9, 2.6, 2.4, 2.5, 42.6, 42.5, 42.7, 2.8, 2.6, 2.5]));
  const sensor = json(run(['contracts', 'sensorTraceAnomaly', '--file', sensorDocFile,
    '--window-size', '4', '--k', '2'], dir));
  assert.equal(sensor.schema, 'epcis/sensor-trace-anomaly/1.0');
  assert.ok(sensor.anomalies.some(a => a.reason === 'KNN_DISTANCE'));
});
