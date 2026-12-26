'use strict';

// Second review of signed, masked and logged files: each test has a side that
// must be noticed and a side of normal files that must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEd25519KeyPair, signDataIntegrity } = require('../kits/full/epcis/signing.cjs');
const { validationReceipt, verifyReceipt } = require('../kits/full/epcis/assurance.cjs');
const { maskEvents, verifyConnectivity } = require('../kits/full/epcis/dte.cjs');
const { judge, checkJudgment, UNIVERSES } = require('../kits/full/epcis/lineage.cjs');
const { createTransparencyLog, transparencyReceipt, transparencyConsistencyProof } = require('../kits/full/epcis/transparency.cjs');
const { runContracts, runDte } = require('../kits/full/epcis/extras.cjs');

const OWNER = 'did:web:example.org', TIME = '2026-01-01T00:00:00Z', AT = '2026-06-01T00:00:00Z';
const pair = createEd25519KeyPair(), signer = { signKey: pair.privateKeyPem, verificationMethod: OWNER + '#key-1', created: TIME };
const mine = { verifyKey: pair.publicKeyPem, keyOwner: OWNER, at: AT };
const secret = crypto.createHash('sha256').update('secret of this test file').digest('hex'), maskOptions = { secret };
const reasons = list => (list || []).map(x => x.reason);
const copy = value => JSON.parse(JSON.stringify(value));
// Enough of RFC 8785 for this data: no numbers or characters that need care.
const jcs = v => (Array.isArray(v) ? '[' + v.map(jcs).join(',') + ']' : v && typeof v === 'object'
  ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + jcs(v[k])).join(',') + '}' : JSON.stringify(v));
const sealed = ({ digest, proof, ...content }) => ({ ...content, digest: 'sha256:' + crypto.createHash('sha256').update(jcs(content)).digest('hex') });

const ITEM = 'https://id.gs1.org/01/09521234543213/21/', LOT = 'https://id.gs1.org/01/09521234543213/10/';
const event = (n, more) => ({ type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0'), eventTime: '2026-05-0' + n + 'T00:00:00Z',
  eventTimeZoneOffset: '+09:00', action: 'OBSERVE', bizStep: 'shipping', disposition: 'in_transit', epcList: [ITEM + n], ...more });
const doc = (...events) => ({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'], type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-05-20T00:00:00Z', epcisBody: { eventList: events } });
const good = doc(event(1)), warned = doc(event(1, { bizStep: 'receiving' })), failed = doc(event(1, { bizStep: 'teleporting' }));

function withDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-review2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
}
// The command in this process: starting node is slow.
function cli(t, run, ...args) {
  const out = t.mock.method(console, 'log', () => {}), err = t.mock.method(console, 'error', () => {}), before = process.exitCode;
  process.exitCode = undefined;
  let failure = null;
  try { run(args); } catch (e) { failure = e; }
  const result = { failure, printed: out.mock.calls.length, code: failure ? 1 : process.exitCode ?? 0,
    report: out.mock.calls.length ? JSON.parse(out.mock.calls[0].arguments[0]) : null, stderr: err.mock.calls.map(c => c.arguments[0]).join('\n') };
  process.exitCode = before; out.mock.restore(); err.mock.restore();
  return result;
}

test('the report around a masked receipt is not vouched for without the secret', () => {
  const issue = d => copy(validationReceipt([d], 'compliant', { mask: true, maskOptions, ...signer }));
  const ask = (file, more = {}) => verifyReceipt(file, {}, { ...mine, ...more }), file = issue(warned);
  assert.deepEqual(file.receipt.verdict.codes, { ReceivingInTransit: 1 });
  for (const [name, edit] of Object.entries({
    'warnings and findings taken out': f => { f.warnings = 0; f.findings = []; }, 'findings taken out': f => { f.findings = []; }, 'findings key removed': f => { delete f.findings; },
    'another code': f => { f.findings[0].code = 'DeprecatedTerm'; }, 'a finding added': f => { f.findings.push(null); }, 'more events': f => { f.events = 5000; }, 'more documents': f => { f.documents = 12; },
    'not valid': f => { f.valid = false; }, 'another profile': f => { f.profile = 'epcis/cbv/2.0/compatible'; }, 'omitted findings': f => { f.omittedFindings = 3; },
  })) {
    const edited = copy(file); edit(edited);
    const report = ask(edited);
    assert.deepEqual([report.valid, report.authenticated, report.mismatches, report.checks.report], [false, false, ['report'], 'mismatch'], name);
  }
  // What cannot be compared is said, on the honest file as on an edited one.
  const moved = copy(file); moved.findings[0].message = 'Nothing to do.';
  for (const [name, input, fields] of [['honest', file, ['scope', 'findings', 'usage', 'history']], ['another message', moved, ['scope', 'findings', 'usage', 'history']],
    ['a claim added', { ...issue(good), approvedBy: 'x' }, ['scope', 'usage', 'history', 'approvedBy']]]) {
    const report = ask(input), alert = report.alerts.find(x => x.reason === 'REPORT_NOT_COMPARED');
    assert.deepEqual([report.valid, report.authenticated, report.reviewRequired, report.checks.report], [true, false, true, 'not-checked'], name);
    assert.deepEqual(alert.fields, fields, name);
  }
  // The partner without the secret, with the receipt alone.
  for (const input of [file.receipt, { receipt: file.receipt }]) {
    const report = ask(input);
    assert.deepEqual([report.valid, report.authenticated, report.reviewRequired, report.verdict.warnings], [true, true, false, 1]);
  }
  // The owner with the secret.
  const own = ask(file, { maskOptions, documents: [warned] });
  assert.deepEqual([own.valid, own.authenticated, own.reviewRequired, own.checks.report, own.content], [true, true, false, 'match', 'matches']);
  assert.equal(ask(moved, { maskOptions }).checks.report, 'mismatch');
  // A receipt that was not masked covers its report without any secret.
  const plain = copy(validationReceipt([warned], 'compliant', signer));
  assert.deepEqual([ask(plain).authenticated, ask(plain).reviewRequired, ask({ ...plain, warnings: 0 }).mismatches], [true, false, ['report']]);
});

test('a receipt that neither documents nor a key confirm needs a look', t => {
  const { receipt } = validationReceipt([failed], 'compliant');
  const forged = sealed({ ...receipt, verdict: { ...receipt.verdict, valid: true, errors: 0, codes: {} } });
  const put = withDir(t), ask = (value, ...more) => cli(t, runContracts, 'verifyReceipt', '--receipt', put('receipt.json', value), ...more);
  const seen = ask(forged);
  assert.deepEqual([seen.code, seen.report.valid, seen.report.verdict.valid, seen.report.reviewRequired, reasons(seen.report.alerts), reasons(seen.report.notices)],
    [0, true, true, true, ['RECEIPT_NOT_CONFIRMED'], []]);
  assert.match(seen.stderr, /review required — .*RECEIPT_NOT_CONFIRMED/);
  assert.equal(ask(forged, '--file', put('failed.json', failed)).code, 2);
  // Compared with its document, or signed: quiet.
  const known = ask(validationReceipt([good], 'compliant').receipt, '--file', put('good.json', good));
  assert.deepEqual([known.code, known.report.reviewRequired, known.stderr], [0, false, '']);
  const signed = validationReceipt([good], 'compliant', signer).receipt, trust = ['--verify-key', put('pub.pem', pair.publicKeyPem), '--key-owner', OWNER, '--at', AT];
  const alone = ask(signed, ...trust, '--require-authenticated');
  assert.deepEqual([alone.code, alone.report.reviewRequired, reasons(alone.report.notices).includes('DOCUMENTS_NOT_COMPARED'), alone.stderr], [0, false, true, '']);
  assert.ok(reasons(ask(signed).report.alerts).includes('RECEIPT_NOT_CONFIRMED'));
});

const made = (n, from, to) => ({ type: 'TransformationEvent', eventID: event(n).eventID, eventTime: event(n).eventTime, eventTimeZoneOffset: '+09:00', bizStep: 'commissioning',
  inputQuantityList: [{ epcClass: LOT + from[0], quantity: from[1], uom: 'KGM' }], outputQuantityList: [{ epcClass: LOT + to[0], quantity: to[1], uom: 'KGM' }] });
const chain = [doc(made(1, ['A', 100], ['B', 60]), made(2, ['B', 60], ['C', 60]), made(3, ['C', 60], ['D', 60]))];

test('a profile cannot take a built-in name for other decisions, and a limited depth is repeated', () => {
  const loose = { tolerance: 1, masking: 'none', graphDepth: 1, sensorThreshold: null };
  for (const name of ['baseline', 'Baseline', 'strict', 'recall']) {
    assert.throws(() => judge(chain, { root: LOT + 'A', profile: { name, decisions: loose } }), e => e.path === 'profile.name' && /built-in profile/.test(e.reason), name);
  }
  // The same decisions under their own name, and other ones under another name.
  assert.equal(judge(chain, { root: LOT + 'A', profile: { name: 'baseline', decisions: { ...UNIVERSES.baseline } } }).lineage.counts.affected, 3);
  const own = judge(chain, { root: LOT + 'A', profile: { name: 'near', decisions: loose }, ...signer }), ask = j => checkJudgment(j, { documents: chain, ...mine });
  const near = ask(own);
  assert.deepEqual([near.status, near.authenticated, near.reviewRequired, near.notices.find(x => x.reason === 'JUDGMENT_DEPTH_LIMITED')?.maxDepth], ['current', true, false, 1]);
  // A judgment as an earlier version made it: honest numbers, borrowed name.
  const { digest, proof, ...body } = own;
  void digest; void proof;
  const { digest: before, ...profile } = { ...own.profile, name: 'baseline' };
  void before;
  const old = checkJudgment(sealed({ ...body, profile: sealed(profile) }), { documents: chain });
  assert.deepEqual([old.status, old.checks.profile, old.checks.contents, reasons(old.alerts)], ['current', 'match', 'match', ['PROFILE_NAME_TAKEN']]);
  assert.deepEqual([old.alerts[0].decisions, old.alerts[0].builtIn], [loose, UNIVERSES.baseline]);
  // Until v0.14.1 strict itself carried a sensor threshold of 3.
  const strict = { name: 'strict', decisions: { ...UNIVERSES.strict, sensorThreshold: 3 } };
  const former = checkJudgment(judge(chain, { root: LOT + 'A', profile: strict, maskOptions, ...signer }), { documents: chain, maskOptions, ...mine });
  assert.deepEqual([former.status, former.alerts, reasons(former.notices).includes('SENSOR_THRESHOLD_NOT_EVALUATED')], ['current', [], true]);
  for (const change of [{ sensorThreshold: 4 }, { sensorThreshold: 3, tolerance: 1 }]) {
    assert.throws(() => judge(chain, { root: LOT + 'A', maskOptions, profile: { name: 'strict', decisions: { ...UNIVERSES.strict, ...change } } }), e => e.path === 'profile.name');
  }
  for (const name of ['baseline', 'recall']) {
    const report = ask(judge(chain, { root: LOT + 'A', profile: name, ...signer }));
    assert.deepEqual([report.status, report.reviewRequired, reasons(report.notices)], ['current', false, ['VALIDITY_NOT_STATED', 'NO_ISSUER_STATED']], name);
  }
});

test('a log that could not be read again is not made', t => {
  const put = withDir(t);
  // Each number stands on a line of its own behind 80 spaces.
  let wide = Array(420000).fill(1);
  for (let i = 0; i < 38; i++) wide = [wide];
  const file = put('wide.json', { wide }), log = (...args) => cli(t, runContracts, 'transparencyLog', '--timestamp', TIME, ...args);
  const first = log('--file', file);
  assert.deepEqual([first.code, first.failure, first.report.treeSize], [0, null, 1]);
  const refused = log('--existing-log', put('log.json', first.report), '--file', file);
  assert.deepEqual([refused.code, refused.printed, refused.failure.code], [1, 0, 'TooLarge']);
  assert.match(refused.failure.reason, /No log was made\. Keep the last log .* start a new one without --existing-log/);
  // Many large files at once make more text than Node can hold.
  const small = put('small.json', { n: 1 }), stringify = JSON.stringify;
  const full = t.mock.method(JSON, 'stringify', (value, ...more) => { if (value?.entries) throw new RangeError('Invalid string length'); return stringify(value, ...more); });
  const many = log('--file', small);
  full.mock.restore();
  assert.deepEqual([many.code, many.printed, many.failure.code, /start a new one/.test(many.failure.reason)], [1, 0, 'TooLarge', true]);
  assert.equal(log('--file', small).code, 0);
  // A log that an earlier version made so large names the same way out.
  const large = put('large.json', '');
  fs.truncateSync(large, 64 * 1024 * 1024 + 1);
  for (const args of [['transparencyReceipt', '--log', large, '--index', '0'], ['transparencyConsistency', '--log', large, '--old-size', '1'], ['transparencyLog', '--existing-log', large]]) {
    const { failure } = cli(t, runContracts, ...args);
    assert.deepEqual([failure.code, /start a new one/.test(failure.reason), /fewer documents/.test(failure.reason)], ['TooLarge', true, false], args[0]);
  }
});

test('a document that only shares its place with a masked file needs a look', t => {
  const place = { readPoint: { id: 'https://id.gs1.org/414/9521234567899' } }, order = { bizTransactionList: [{ type: 'po', bizTransaction: 'https://example.org/po/7' }] };
  const masked = maskEvents([doc(event(1, { ...place, ...order }))], maskOptions);
  const ask = (...events) => verifyConnectivity(masked, [doc(...events)], maskOptions);
  for (const [name, more, fields] of [['place', place, ['readPoint.id']], ['order', order, ['bizTransactionList[].bizTransaction']]]) {
    const report = ask(event(9, more));
    assert.deepEqual([report.linked, report.goodsOrEventMatched, report.reviewRequired, reasons(report.alerts), report.alerts[0]?.fields], [true, false, true, ['NO_GOODS_OR_EVENT_MATCHED'], fields], name);
  }
  for (const [name, report, linked, goods] of [['the original', ask(event(1, { ...place, ...order })), true, true], ['the same goods later', ask(event(9, { epcList: [ITEM + 1] })), true, true],
    ['the same event ID', ask(event(1, { epcList: [ITEM + 7] })), true, true], ['nothing shared', ask(event(9)), false, false],
    // Whoever asks for a place wants to know about the place.
    ['a place by its address', verifyConnectivity(masked, [place.readPoint.id], maskOptions), true, false]]) {
    assert.deepEqual([report.linked, report.goodsOrEventMatched, report.reviewRequired, report.alerts], [linked, goods, false, []], name);
  }
  // A room as the parent of its devices is a place, and a product number
  // without a lot is on every delivery of the product.
  const { epcList, ...room } = event(1, { type: 'AssociationEvent', action: 'ADD', bizStep: 'assembling', parentID: place.readPoint.id, childEPCs: ['https://id.gs1.org/8004/9521234A1'] });
  void epcList;
  const kind = (n, epcClass) => event(n, { epcList: [], quantityList: [{ epcClass, quantity: 5 }] }), gtin = 'https://id.gs1.org/01/09521234543213', urn = 'urn:epc:idpat:sgtin:9521234.054321.*';
  const against = (a, b) => { const r = verifyConnectivity(maskEvents([doc(a)], maskOptions), [doc(b)], maskOptions); return [r.linked, r.goodsOrEventMatched, reasons(r.alerts).join()]; };
  for (const [name, a, b] of [['room', room, event(9, place)], ['room, no read point', room, { ...room, eventID: event(9).eventID, childEPCs: ['https://id.gs1.org/8004/9521234B2'] }],
    ['product', kind(1, gtin), kind(9, gtin)], ['product as a URN', kind(1, urn), kind(9, urn)]]) assert.deepEqual(against(a, b), [true, false, 'NO_GOODS_OR_EVENT_MATCHED'], name);
  for (const [name, a, b] of [['the room itself', room, room], ['the product itself', kind(1, gtin), kind(1, gtin)], ['the same device', room, { ...room, eventID: event(9).eventID }],
    ['a container', event(1, { epcList: ['https://id.gs1.org/00/095201234567891235'] }), event(9, { epcList: ['https://id.gs1.org/00/095201234567891235'] })],
    ['a private number', event(1, { epcList: ['https://example.com/box/7'] }), event(9, { epcList: ['https://example.com/box/7'] })]]) assert.deepEqual(against(a, b), [true, true, ''], name);
  const lot = maskEvents([doc(event(1, { epcList: [], quantityList: [{ epcClass: LOT + 'A', quantity: 2 }] }))], maskOptions);
  assert.equal(verifyConnectivity(lot, [doc(event(9, { epcList: [], quantityList: [{ epcClass: LOT + 'A', quantity: 5 }] }))], maskOptions).goodsOrEventMatched, true);
  const put = withDir(t), prove = d => cli(t, runDte, 'prove', '--masked', put('masked.json', masked), '--original', put('doc.json', d), '--secret-file', put('secret.txt', secret));
  const other = prove(doc(event(9, place))), same = prove(doc(event(1, place)));
  assert.deepEqual([other.code, same.code, same.stderr], [0, 0, '']);
  assert.match(other.stderr, /review required — .*NO_GOODS_OR_EVENT_MATCHED/);
});

test('a log takes no field that its hashes do not cover', () => {
  // A leaf of RFC 9162 section 2.1.1.
  const hash = (prefix, text) => 'sha256:' + crypto.createHash('sha256').update(Buffer.from([prefix])).update(text).digest('hex');
  const log = copy(createTransparencyLog([{ n: 'one' }, { n: 'two' }], { timestamp: TIME, ...signer }));
  for (const [place, change] of Object.entries({ 'log.entries[1].withdrawn': l => { l.entries[1].withdrawn = '2026-06-02'; }, 'log.approved': l => { l.approved = true; } })) {
    const noted = copy(log); change(noted);
    for (const use of [() => createTransparencyLog([], { existingLog: noted, timestamp: AT, ...signer }), () => transparencyReceipt(noted, 0), () => transparencyConsistencyProof(noted, 1)]) {
      assert.throws(use, e => e.code === 'LOG_MISMATCH' && e.path === place, place);
    }
  }
  // Format 1.0 leaves the schema beside the statement out of the hash too.
  const v1 = { ...log, schema: 'epcis/transparency-log/1.0', signedTreeHead: undefined, entries: [{ ...log.entries[0], leafHash: hash(0, jcs({ n: 'one' })) }], treeSize: 1, rootHash: hash(0, jcs({ n: 'one' })) };
  assert.equal(transparencyReceipt(v1, 0).treeSize, 1);
  assert.throws(() => transparencyReceipt({ ...v1, entries: [{ ...v1.entries[0], artifactSchema: 'approved' }] }, 0), e => e.path === 'log.entries[0].artifactSchema');
  // Every field that the tool itself writes is known, also when the log carries an alert.
  const unsigned = copy(createTransparencyLog([{ n: 'three' }], { existingLog: log, timestamp: AT }));
  assert.deepEqual(reasons(unsigned.alerts), ['TREE_HEAD_NOT_SIGNED']);
  assert.equal(createTransparencyLog([{ withdrawn: true }], { existingLog: unsigned, timestamp: AT, ...signer }).treeSize, 4);
});

test('a list is refused for signing with the way out', () => {
  const key = { privateKey: pair.privateKeyPem, verificationMethod: OWNER + '#key-1' };
  assert.throws(() => signDataIntegrity([{ lot: 'A' }], key), e => e.code === 'InvalidInput' && e.reason.includes('{"items": [...]}'));
  assert.equal(signDataIntegrity({ items: [{ lot: 'A' }] }, key).items.length, 1);
});

test('a length or an angle along any axis is a position, a real vector is not', () => {
  const kept = report => maskEvents([doc(event(1, { sensorElementList: [{ sensorReport: [report] }] }))], maskOptions).events[0].sensorElementList[0].sensorReport[0];
  const numbers = { value: 12.5, minValue: 1.5, maxValue: 20.5, meanValue: 11.5, sDev: 0.5, percRank: 50, percValue: 12 };
  // The 14 components of CBV 2.0, none of them with a coordinate system.
  for (const [type, uom, list] of [['Length', 'MTR', ['x', 'y', 'z', 'axial_distance', 'height', 'spherical_radius', 'easting', 'northing', 'altitude']],
    ['Angle', 'DD', ['azimuth', 'polar_angle', 'elevation_angle', 'latitude', 'longitude']], ['Dimensionless', 'C62', ['x']]]) {
    for (const component of list) {
      for (const spelling of [component, 'https://ref.gs1.org/cbv/Comp-' + component]) {
        assert.deepEqual(kept({ type, component: spelling, uom, ...numbers }), { type, component: spelling }, type + ' ' + spelling);
      }
    }
  }
  for (const [type, uom] of [['Acceleration', 'MSK'], ['Speed', 'MTS'], ['MagneticFluxDensity', 'D33'], ['Force', 'NEW'], ['AngularVelocity', '2A']]) {
    for (const component of ['x', 'y', 'z', 'azimuth']) assert.equal(kept({ type, component, uom, ...numbers }).value, 12.5, type + ' ' + component);
  }
  for (const report of [{ type: 'Temperature', value: 4.5, uom: 'CEL' }, { type: 'Length', value: 1.2, uom: 'MTR' }, { type: 'Count', value: 3, uom: 'C62' }]) assert.deepEqual(kept(report), report);
});
