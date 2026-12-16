#!/usr/bin/env node
'use strict';

// Reproduce the same decisions every release without storing customer data or
// republishing GS1 documents. verify-standards.py verifies examples before use.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const { readJSON, parseJSON } = require('../kits/full/epcis/input.cjs');

function scenarios() {
  const rows = [];
  const add = (name, example, patch, code, receives = false) => {
    const doc = readJSON(path.join(__dirname, '../kits/full/examples/cbv', example + '.json'));
    patch?.(...doc.epcisBody.eventList);
    rows.push({ name, doc, code, receives });
  };
  for (const key of ['base', 'route', 'check', 'temp', 'xyz', 'fix']) add(key, key);
  add('no-step', 'base', e => delete e.bizStep, 'MissingBizStep', true);
  add('no-disp', 'base', e => delete e.disposition);
  add('no-time', 'base', e => delete e.eventTimeZoneOffset, 'EPCISProfile');
  add('no-action', 'base', e => delete e.action, 'EPCISProfile');
  add('no-id', 'base', e => delete e.eventID, 'EPCISProfile');
  add('bad-id', 'base', e => { e.eventID = 'https://example.org/id/E1'; }, 'EventIDShape', true);
  add('fake', 'base', e => { e.disposition = 'urn:epcglobal:cbv:disp:quarantined'; }, 'ReservedNamespace');
  add('private', 'base', e => { e.disposition = 'https://example.org/vocab/quality-hold'; }, 'PrivateTerm', true);
  add('stepcapital', 'base', e => { e.bizStep = 'Shipping'; }, 'UnknownTerm');
  add('wrongkind', 'base', e => { e.bizStep = 'urn:epcglobal:cbv:disp:in_transit'; }, 'WrongVocabulary');
  add('stepurn', 'base', e => { e.bizStep = 'urn:epcglobal:cbv:bizstep:shipping'; }, 'LegacyUrn');
  add('stepurl', 'base', e => { e.bizStep = 'https://ref.gs1.org/cbv/BizStep-shipping'; });
  add('baddigit', 'base', e => { e.epcList[0] = 'https://id.gs1.org/00/123456789012345678'; }, 'EPCISProfile');
  add('wrongrole', 'base', e => { e.epcList[0] = 'urn:epc:id:pgln:0614141.00001'; }, 'IdentifierRole');
  add('didnot', 'fix', e => { e.errorDeclaration.reason = 'did_not_occur'; }, 'DidNotOccurWithCorrection', true);
  add('both', 'check', (_, e) => { e.persistentDisposition.unset = ['completeness_verified']; }, 'EPCISProfile');
  add('no-ttp', 'route', e => delete e.bizTransactionList[0].type);
  add('no-sdt', 'route', e => delete e.destinationList[0].type, 'EPCISProfile');
  const sensor = e => e.sensorElementList[0].sensorReport;
  add('badcomp', 'xyz', e => { sensor(e)[0].component = 'X'; }, 'UnknownTerm');
  add('othercomp', 'xyz', e => { sensor(e)[0].component = 'geocoordinate'; }, 'UnknownTerm');
  add('badunit', 'temp', e => { sensor(e)[0].uom = 'KGM'; }, 'UnitMismatch');
  add('barestep', 'base', e => { e.bizStep = 'https://example.org/vocab/inspection'; }, 'PrivateTerm', true);
  add('alert-only', 'temp', e => delete sensor(e)[1].type, 'EPCISProfile');
  add('caseuri', 'base', e => { e.bizStep = 'https://ref.gs1.org/cbv/BizStep-Shipping'; }, 'ReservedNamespace');
  add('gsabs', 'base', e => { e.disposition = 'https://ref.gs1.org/cbv/Disp-quarantined'; }, 'ReservedNamespace');
  add('stepfull', 'base', e => {
    e.bizStep = 'https://ref.gs1.org/cbv/BizStep-shipping';
    e.disposition = 'https://ref.gs1.org/cbv/Disp-in_transit';
  });
  add('noduration', 'base', e => { e.eventTimeZoneOffset = '+08:00'; });
  add('typo', 'base', e => { e.bizStep = 'shiping'; }, 'UnknownTerm');
  add('badcompuri', 'xyz', e => { sensor(e)[0].component = 'https://ref.gs1.org/cbv/comp-x'; }, 'ReservedNamespace');
  add('pair', 'route', e => { e.destinationList[0].type = 'possessing_party'; });
  add('orderless', 'base', e => { e.bizStep = 'packing'; });
  add('dup', 'route', e => e.destinationList.reverse());
  add('wrongform', 'base', e => { e.bizStep = 'in_transit'; }, 'WrongVocabulary');
  add('mismatch', 'base', e => { e.bizStep = 'receiving'; });
  assert.equal(rows.length, 40);
  return rows;
}

function verify(examples = []) {
  const rows = scenarios();
  assert.ok(Array.isArray(examples) && [0, 4].includes(examples.length));
  for (const [i, doc] of examples.entries()) {
    rows.push({ name: 'gs1-' + (i + 1), doc, code: 'EPCISProfile', context: true });
  }
  const results = rows.map(({ name, doc, code, receives, context }) => {
    const send = review([doc]), receive = review([doc], 'compatible');
    assert.equal(send.valid, !code, name + ' sending');
    assert.equal(receive.valid, !code || !!receives, name + ' receiving');
    for (const r of [send, receive]) {
      if (!r.valid) assert.equal(r.findings.find(f => f.severity === 'error').code, code, name);
      if (context) assert.match(r.findings[0].path, /@context/);
    }
    return { name, compliant: send.valid, compatible: receive.valid, findings: send.findings.map(f => f.code) };
  });
  return { cases: results.length, compliant: results.filter(x => x.compliant).length,
    compatible: results.filter(x => x.compatible).length, results };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  assert.ok(!args.length || (args.length === 1 && args[0] === '--stdin-examples'));
  console.log(JSON.stringify(verify(args.length ? parseJSON(fs.readFileSync(0)) : []), null, 2));
}

module.exports = { scenarios, verify };
