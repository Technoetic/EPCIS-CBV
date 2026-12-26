'use strict';

// Signed envelopes and masked files that a careful reader would not accept,
// or would accept and this tool refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { wrapDte, verifyDte, maskEvents } = require('../kits/full/epcis/dte.cjs');
const { createEd25519KeyPair, signDataIntegrity, verifyArtifact, trustExitCode, encodeMultibaseBase58btc } = require('../kits/full/epcis/signing.cjs');
const { parseJSON } = require('../kits/full/epcis/input.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { foldState } = require('../kits/full/epcis/fold.cjs');
const { judge } = require('../kits/full/epcis/lineage.cjs');
const { runDte, runContracts } = require('../kits/full/epcis/extras.cjs');

const secret = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const uuid = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const event = (n, more) => ({ type: 'ObjectEvent', eventID: uuid(n), eventTime: '2026-05-01T00:00:00Z', eventTimeZoneOffset: '+09:00',
  action: 'OBSERVE', bizStep: 'shipping', epcList: ['https://id.gs1.org/01/09521234543213/21/S' + n], ...more });
const document = (eventList, ext) => ({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', ...(ext ? [ext] : [])],
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-05-02T00:00:00Z', epcisBody: { eventList } });
const sensed = (...sensorReport) => ({ sensorElementList: [{ sensorReport }] });

// --- masking ----------------------------------------------------------------
const FULL = { value: 37.123456, minValue: 37.1, maxValue: 37.2, meanValue: 37.15, sDev: 0.01, percRank: 50, percValue: 37.16, uom: 'DD', booleanValue: true,
  stringValue: '37.123456', hexBinaryValue: '25c0', 'ext:lat': 37.123456 };
const masked = more => {
  const { events, masking } = maskEvents(document([event(1, sensed({ ...FULL, ...more }))], { ext: 'https://example.com/own/' }), { secret });
  return { report: events[0].sensorElementList[0].sensorReport[0], removed: masking.removed };
};
const NUMBERS = ['value', 'minValue', 'maxValue', 'meanValue', 'sDev', 'percRank', 'percValue', 'uom', 'booleanValue'];

test('a reading of a type that the standard does not define keeps no number, unit or text', () => {
  for (const more of [{ type: 'https://example.com/voc/Latitude' }, { type: 'https://example.com/voc/ContractPrice', component: 'x' }, { type: 'ext:Latitude' },
    // The name of a standard term of another kind is no measurement type.
    { type: 'shipping' }, { type: 'https://ref.gs1.org/voc/Latitude' },
    // Standard types that can name the place.
    { type: 'Altitude' }, { type: 'https://ref.gs1.org/voc/Altitude' }, { type: 'Length', component: 'altitude' }, { type: 'Angle' },
    { type: 'Angle', component: 'latitude' }, { type: 'Angle', component: 'cbv:Comp-longitude' }, { type: 'Temperature', component: 'https://example.com/lat' },
    // A length or an angle along an axis is a coordinate, with or without the name of its system.
    { type: 'Angle', component: 'x' }, { type: 'Length', component: 'x' },
    { type: 'Length', component: 'x', coordinateReferenceSystem: 'https://example.com/crs' }]) {
    const { report, removed } = masked(more);
    assert.doesNotMatch(JSON.stringify(report), /37\.|"DD"|25c0/, JSON.stringify(more));
    for (const key of [...NUMBERS, 'stringValue', 'hexBinaryValue']) {
      assert.equal(key in report, false, JSON.stringify(more) + ' ' + key);
      assert.equal(removed['sensorElementList[].sensorReport[].' + key], 1, key);
    }
  }
});

test('a reading of a standard type stays as it is, in every spelling of the type', () => {
  for (const more of [{ type: 'Temperature' }, { type: 'https://ref.gs1.org/voc/Temperature' }, { type: 'gs1:Temperature' }, { type: 'Mass' },
    { type: 'Acceleration', component: 'x' }, { type: 'Acceleration', component: 'cbv:Comp-x' }, { type: 'Speed', component: 'x' }, { type: 'Length' }]) {
    const { report } = masked(more);
    assert.deepEqual(NUMBERS.map(k => report[k]), NUMBERS.map(k => FULL[k]), JSON.stringify(more));
    assert.deepEqual([report.type, report.component], [more.type, more.component]);
  }
});

// --- signed files -----------------------------------------------------------
const pair = createEd25519KeyPair(), OWNER = 'did:web:example.org', AT = '2026-06-01T00:00:00Z';
const mine = { verifyKey: pair.publicKeyPem, keyOwner: OWNER, at: AT };
const signing = { signKey: pair.privateKeyPem, privateKey: pair.privateKeyPem, verificationMethod: OWNER + '#key-1', created: '2026-05-02T00:00:00Z' };
const parse = value => parseJSON(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
const wrap = (doc, more = {}) => parse(wrapDte([doc], { id: 'https://example.org/dte/1', issuer: OWNER, issuerName: 'Example Org',
  validFrom: '2026-05-01T00:00:00Z', validUntil: '2027-05-01T00:00:00Z', ...signing, ...more }));
const resign = (credential, more) => {
  const { proof, ...body } = credential;
  void proof;
  return parse(signDataIntegrity({ ...body, ...more }, signing));
};
const plain = document([event(1), event(2)]);
const verify = (credential, more) => verifyDte(credential, { ...mine, ...more });
const reasons = list => list.map(x => x.reason);
const short = r => [r.valid, r.signature, r.authenticated, r.reviewRequired];

test('a context that nobody signed keeps the file from being authenticated', () => {
  // vc-di-eddsa 3.3.2 lets the signature hold; the added context is not part of what it returns.
  const changed = wrap(plain);
  changed['@context'].push({ ext: 'https://attacker.example/vocab/' });
  const report = verify(changed, { documents: [plain] });
  assert.deepEqual(short(report), [true, 'verified', false, true]);
  assert.deepEqual(reasons(report.alerts), ['CONTEXT_ADDED_AFTER_SIGNING']);
  assert.deepEqual([trustExitCode(report), trustExitCode(report, true)], [0, 2]);
  const artifact = signDataIntegrity({ '@context': ['https://example.org/a'], a: 1 }, signing);
  assert.equal(verifyArtifact(artifact, mine).authenticated, true);
  assert.equal(verifyArtifact({ ...artifact, '@context': ['https://example.org/a', 'https://example.org/b'] }, mine).authenticated, false);
  assert.deepEqual(short(verify(wrap(plain), { documents: [plain] })), [true, 'verified', true, false]);
});

test('a credential with a status list is not authenticated until somebody has looked', () => {
  const status = { id: 'https://example.org/status/3#94567', type: 'BitstringStatusListEntry', statusPurpose: 'revocation',
    statusListIndex: '94567', statusListCredential: 'https://example.org/status/3' };
  const good = wrap(plain);
  for (const [credentialStatus, count, first] of [
    [status, 1, { type: 'BitstringStatusListEntry', purpose: 'revocation', address: 'https://example.org/status/3', index: '94567' }],
    [[status, { ...status, statusPurpose: 'suspension' }], 2, { type: 'BitstringStatusListEntry', purpose: 'revocation', address: 'https://example.org/status/3', index: '94567' }],
    [{ id: 'https://example.org/s/1', type: 'Other' }, 1, { type: 'Other', purpose: null, address: 'https://example.org/s/1', index: null }],
    ['https://example.org/s/2', 1, { type: null, purpose: null, address: 'https://example.org/s/2', index: null }], [{}, 1, { type: null, purpose: null, address: null, index: null }]]) {
    const credential = resign(good, { credentialStatus });
    for (const run of [more => verify(credential, more), more => verifyArtifact(credential, { ...mine, ...more })]) {
      const open = run();
      assert.deepEqual(short(open), [true, 'verified', false, true]);
      assert.deepEqual(reasons(open.alerts), ['CREDENTIAL_STATUS_NOT_CHECKED']);
      assert.deepEqual([open.alerts[0].count, open.alerts[0].statuses[0]], [count, first]);
      const looked = run({ statusChecked: true });
      assert.deepEqual(short(looked), [true, 'verified', true, false]);
      assert.deepEqual(reasons(looked.notices), ['CREDENTIAL_STATUS_STATED_BY_CALLER']);
    }
  }
  // The caller's word covers the status and nothing else.
  const stranger = verify(resign(good, { credentialStatus: status }), { statusChecked: true, keyOwner: undefined });
  assert.equal(stranger.authenticated, false);
  // Without a status there is nothing to say, and an empty one is none.
  for (const credential of [good, resign(good, { credentialStatus: [] }), resign(good, { credentialStatus: null })]) {
    const report = verify(credential, { statusChecked: true });
    assert.deepEqual([short(report), report.alerts, report.notices], [[true, 'verified', true, false], [], []]);
  }
});

test('members of a credential that were not read are named', () => {
  const report = verify(resign(wrap(plain), { expires: '2026-05-15T00:00:00Z', revoked: true, termsOfUse: [] }));
  assert.equal(report.authenticated, true);
  assert.deepEqual(report.notices, [{ reason: 'FIELDS_NOT_EVALUATED', detail: report.notices[0].detail, count: 3, fields: ['expires', 'revoked', 'termsOfUse'] }]);
  const bound = signDataIntegrity({ a: 1 }, signing);
  assert.deepEqual(verifyArtifact(sign({ a: 1 }, { ...bare(bound.proof), domain: 'other.example' }), mine).notices.find(x => x.reason === 'FIELDS_NOT_EVALUATED').fields, ['proof.domain']);
  // Quiet: everything that dte wrap writes, and other signed files, which can hold anything.
  assert.deepEqual(verify(wrap(plain, { name: 'May deliveries', budgetMilestones: true })).notices, []);
  assert.equal(reasons(verifyArtifact(signDataIntegrity({ schema: 'example/1', revoked: true }, signing), mine).notices).includes('FIELDS_NOT_EVALUATED'), false);
});

// Signs a proof as given, by the text of vc-di-eddsa 3.3.4: the two SHA-256
// values of proof and document, one after the other. Text values only.
const jcs = v => (v && typeof v === 'object' && !Array.isArray(v) ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + jcs(v[k])).join(',') + '}' : JSON.stringify(v));
const sha = text => crypto.createHash('sha256').update(text).digest();
function bare({ proofValue, ...proof }) { void proofValue; return proof; }
function sign(body, proof) {
  return { ...body, proof: { ...proof, proofValue: encodeMultibaseBase58btc(crypto.sign(null, Buffer.concat([sha(jcs(proof)), sha(jcs(body))]), pair.privateKey)) } };
}

test('times may have any number of fraction digits, and the text is what was signed', () => {
  const base = { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022', verificationMethod: OWNER + '#key-1', proofPurpose: 'assertionMethod' };
  const check = (proof, body = { a: 1 }) => verifyArtifact(sign(body, { ...base, ...proof }), mine);
  for (const created of ['2026-05-01T00:00:00.1234567Z', '2026-05-01T09:00:00.123456789012+09:00', '2026-05-01T00:00:00.1Z', '2026-05-01T00:00:00Z']) {
    const report = check({ created });
    assert.deepEqual([...short(report), report.created], [true, 'verified', true, false, created]);
  }
  assert.equal(check({ expires: '2026-06-01T00:00:00.0000019Z' }).authenticated, true);
  assert.deepEqual(check({ expires: '2026-05-31T23:59:59.9999999Z' }).errors.map(e => e.code), ['PROOF_EXPIRED']);
  for (const created of ['2026-05-01T00:00:00.Z', '2026-05-01T00:00:00.1234567', '2026-02-30T00:00:00.1234567Z', '2026-05-01T00:00:00.123456x7Z']) assert.equal(check({ created }).signature, 'invalid', created);
  // One digit of the text changed after signing.
  const signed = sign({ a: 1 }, { ...base, created: '2026-05-01T00:00:00.1234567Z' });
  assert.equal(verifyArtifact({ ...signed, proof: { ...signed.proof, created: '2026-05-01T00:00:00.1234568Z' } }, mine).signature, 'invalid');
  // The period of the envelope is read in the same way, and can be written.
  const envelope = wrap(plain, { created: '2026-05-02T00:00:00.1234567Z', validFrom: '2026-05-01T00:00:00.1234567Z', validUntil: '2027-05-01T00:00:00.1234567Z' });
  assert.deepEqual([...short(verify(envelope)), verify(envelope).validity.status], [true, 'verified', true, false, 'current']);
  assert.throws(() => wrap(plain, { validFrom: '2026-05-01' }), /expected a real date and time/);
});

test('an old and a new name for the end of the period both count', () => {
  const check = more => verifyArtifact(signDataIntegrity({ a: 1, issuer: OWNER, ...more }, signing), mine);
  assert.equal(check({ validUntil: '2027-01-01T00:00:00Z', expirationDate: '2027-01-01T00:00:00Z' }).authenticated, true);
  const over = check({ validUntil: '2027-01-01T00:00:00Z', expirationDate: '2020-01-01T00:00:00Z' });
  assert.deepEqual([over.authenticated, over.validity.status, over.validity.validUntil], [false, 'expired', '2020-01-01T00:00:00Z']);
  assert.equal(check({ expirationDate: '2027-01-01T00:00:00Z' }).validity.validUntil, '2027-01-01T00:00:00Z');
});

// --- the same events? -------------------------------------------------------
const ONE = { ext: 'https://example.com/one/' }, OTHER = { ext: 'https://example.com/other/' };

test('a prefix that stands for another namespace makes other events', () => {
  const field = [event(1, { 'ext:grade': 'A' })], address = [event(1, { bizStep: 'ext:grading' })];
  const deep = [event(1, sensed({ type: 'Temperature', value: 4, uom: 'CEL', 'ext:probe': 'P' }))];
  for (const events of [field, address, deep]) {
    const report = verify(wrap(document(events, OTHER)), { documents: [document(events, ONE)] });
    assert.deepEqual([...short(report), report.content], [false, 'verified', false, true, 'differs']);
    assert.ok(report.errors.every(e => e.code === 'SOURCE_MISMATCH'));
    assert.match(report.errors[0].message, /the prefix ext stands for https:\/\/example\.com\/one\/ in the source and for https:\/\/example\.com\/other\/ in the envelope/);
    assert.equal(verify(wrap(document(events, ONE)), { documents: [document(events, ONE)] }).content, 'matches');
  }
  // A prefix that only one side declares.
  assert.equal(verify(wrap(document(address)), { documents: [document(address, ONE)] }).content, 'differs');
  // Declared differently and used nowhere, or only seen in free text: the same events.
  const text = [event(1, sensed({ type: 'Temperature', stringValue: 'ext:cold' })), event(2)];
  for (const events of [[event(1)], text]) assert.equal(verify(wrap(document(events, OTHER)), { documents: [document(events, ONE)] }).content, 'matches');
  const free = [event(1, { 'x_a:note': 'ext:cold' })];
  assert.equal(verify(wrap(document(free, { ...OTHER, x_a: 'https://example.com/a/' })), { documents: [document(free, { ...ONE, x_a: 'https://example.com/a/' })] }).content, 'matches');
  // Two sources, each with its own names; the envelope is compared with the right one.
  const both = [document([event(1, { 'ext:grade': 'A' })], ONE), document([event(2, { 'x_b:grade': 'A' })], { x_b: 'https://example.com/b/' })];
  assert.equal(verify(parse(wrapDte(both, { id: 'https://example.org/dte/1', issuer: OWNER, issuerName: 'x', ...signing })), { documents: both }).content, 'matches');
});

test('-0.0 and 0 are one number wherever two copies are compared', () => {
  // RFC 8785 follows ECMAScript, which writes minus zero as 0.
  const report = value => document([event(1, sensed({ type: 'Temperature', value, uom: 'CEL' }))]);
  const minus = parse(JSON.stringify(report(77)).replace(':77,', ':-0.0,')), zero = report(0), one = report(1);
  assert.ok(Object.is(minus.epcisBody.eventList[0].sensorElementList[0].sensorReport[0].value, -0));
  assert.deepEqual(short(verify(wrap(minus), { documents: [minus] })), [true, 'verified', true, false]);
  assert.equal(verify(wrap(zero), { documents: [minus] }).content, 'matches');
  assert.equal(verify(wrap(zero), { documents: [one] }).content, 'differs');
  for (const read of [history, foldState]) {
    assert.equal(read([minus, zero, JSON.parse(JSON.stringify(minus))]).replayed, 2);
    assert.throws(() => read([minus, one]), /different content for the same ID/);
  }
  const declared = value => { const d = report(0); Object.assign(d['@context'], { 1: ONE }); d.epcisBody.eventList[0].errorDeclaration = { declarationTime: '2026-05-01T01:00:00Z', 'ext:cost': value }; return d; };
  for (const read of [history, foldState]) {
    assert.equal(read([declared(-0), declared(0)]).replayed, 1);
    assert.throws(() => read([declared(-0), declared(2)]), /cannot replace a declaration/);
  }
});

// --- files on disk ----------------------------------------------------------
test('what this tool wrote it can read back, above 4 MiB too', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-envelopes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = name => path.join(dir, name), put = (name, value) => { fs.writeFileSync(at(name), typeof value === 'string' ? value : JSON.stringify(value)); return at(name); };
  const run = (command, ...args) => {
    const { log, error } = console, before = process.exitCode, out = [], err = [];
    console.log = x => out.push(x);
    console.error = x => err.push(x);
    process.exitCode = 0;
    try { command(args); return { status: process.exitCode, text: out.join('\n'), json: JSON.parse(out.join('\n')), stderr: err.join('\n') }; }
    finally { Object.assign(console, { log, error }); process.exitCode = before; }
  };
  const many = (events, each) => document(Array.from({ length: events }, (_, i) => event(i, { epcList: Array.from({ length: each }, (_, j) => 'https://id.gs1.org/01/09521234543213/21/' + (i * each + j)) })));
  const MIB = 1024 * 1024, key = put('key.pem', pair.privateKeyPem), pub = put('pub.pem', pair.publicKeyPem), hide = put('secret.txt', secret);
  const source = put('source.json', many(500, 155));
  assert.ok(fs.statSync(source).size < 4 * MIB);
  const wrapped = run(runDte, 'wrap', '--file', source, '--id', 'https://example.org/dte/1', '--issuer', OWNER, '--issuer-name', 'Example Org', '--sign-key', key, '--verification-method', OWNER + '#key-1');
  const envelope = put('envelope.json', wrapped.text);
  assert.ok(fs.statSync(envelope).size > 4 * MIB);
  const trust = ['--verify-key', pub, '--key-owner', OWNER, '--require-authenticated'];
  const seen = run(runDte, 'verify', '--file', envelope, '--source', source, ...trust);
  assert.deepEqual([seen.status, seen.json.authenticated, seen.json.content], [0, true, 'matches']);
  // Masking takes the envelope as well, and its result can be tested.
  const hidden = put('masked.json', run(runDte, 'mask', '--file', envelope, '--secret-file', hide).text);
  assert.ok(fs.statSync(hidden).size > 4 * MIB);
  assert.equal(run(runDte, 'prove', '--masked', hidden, '--uri', 'https://id.gs1.org/01/09521234543213/21/7', '--secret-file', hide).json.linked, true);
  // A document keeps its limit and the advice that goes with it.
  const large = put('large.json', many(600, 160));
  for (const args of [['mask', '--file', large, '--secret-file', hide], ['verify', '--file', envelope, '--source', large]]) {
    assert.throws(() => run(runDte, ...args), e => e.code === 'TooLarge' && /at most 4 MiB. Split the eventList/.test(e.message));
  }
  const status = put('status.json', resign(wrap(plain), { credentialStatus: { id: 'https://example.org/status/3', type: 'X', statusPurpose: 'revocation' } }));
  const now = ['--at', AT, ...trust];
  assert.equal(run(runDte, 'verify', '--file', status, ...now).status, 2);
  assert.match(run(runDte, 'verify', '--file', status, ...now).stderr, /CREDENTIAL_STATUS_NOT_CHECKED/);
  const looked = run(runDte, 'verify', '--file', status, ...now, '--status-checked');
  assert.deepEqual([looked.status, looked.stderr], [0, '']);
  assert.equal(run(runContracts, 'verifyArtifact', '--file', status, ...now, '--status-checked').status, 0);
  assert.equal(run(runContracts, 'verifyArtifact', '--file', status, ...now).status, 2);
  // A judgment repeats every affected thing. This one is padded with spaces.
  const judgment = JSON.stringify(judge([plain], { root: plain.epcisBody.eventList[0].epcList[0], profile: 'baseline' }));
  assert.equal(run(runContracts, 'judgmentStaleness', '--judgment', put('judgment.json', judgment + ' '.repeat(4 * MIB)), '--file', put('plain.json', plain)).json.status, 'current');
});

// --- the source and a context that nobody signed ------------------------------
test('a context added after signing does not change what the events are compared as', () => {
  const graded = ext => document([event(1, { 'ext:grade': 'A' })], ext);
  const signed = ext => wrap(graded(ext)), added = (credential, ...more) => ({ ...credential, '@context': [...credential['@context'], ...more] });
  const check = (credential, source) => {
    const report = verify(credential, { documents: [source] });
    return [report.signature, report.content, report.authenticated, report.errors.map(e => e.code), reasons(report.alerts)];
  };
  const alert = ['CONTEXT_ADDED_AFTER_SIGNING'];
  // The addition gives ext another address, once or twice. What was signed is still the source.
  for (const more of [[OTHER], [OTHER, { x_a: 'https://example.com/a/' }]]) assert.deepEqual(check(added(signed(ONE), ...more), graded(ONE)), ['verified', 'matches', false, [], alert]);
  // The addition gives ext the address that the source has. What was signed is something else.
  const hidden = check(added(signed(OTHER), ONE), graded(ONE));
  assert.deepEqual([hidden[0], hidden[1], hidden[2]], ['verified', 'differs', false]);
  assert.ok(hidden[3].includes('SOURCE_MISMATCH') && hidden[4].includes(alert[0]));
  // Nothing added: nothing to say.
  assert.deepEqual(check(signed(ONE), graded(ONE)), ['verified', 'matches', true, [], []]);
});
