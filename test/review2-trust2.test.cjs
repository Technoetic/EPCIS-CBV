'use strict';

// Second review of signed, masked and logged files: each test has a side that
// must be noticed and a side of normal files that must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEd25519KeyPair } = require('../kits/full/epcis/signing.cjs');
const { validationReceipt, verifyReceipt } = require('../kits/full/epcis/assurance.cjs');
const { maskEvents } = require('../kits/full/epcis/dte.cjs');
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
