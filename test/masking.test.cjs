'use strict';

// A masked file may show the shape of a history and nothing else. What may
// stay is listed in masking.cjs; everything else has to be a hash or gone.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadSecret, readSecretFile, writeSecretFile, secretIdOf } = require('../kits/full/epcis/masking.cjs');
const { maskEvents, verifyConnectivity, collectIdentifiers, hashUri, wrapDte, canonicalJson } = require('../kits/full/epcis/dte.cjs');
const { validationReceipt, verifyReceipt, digestOf } = require('../kits/full/epcis/assurance.cjs');
const { judge, checkJudgment } = require('../kits/full/epcis/lineage.cjs');
const { runDte } = require('../kits/full/epcis/extras.cjs');
const { validateDocument } = require('../kits/full/epcis/validate.cjs');

const secret = createHash('sha256').update('secret of this test file').digest('hex');
const other = createHash('sha256').update('another secret').digest('hex');
const hashed = value => 'urn:gs1:vc:hmac-sha256:' +
  createHmac('sha256', Buffer.from(secret, 'hex')).update('gs1-vc-connectivity-hmac-v2\n' + value).digest('hex');
const uuid = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const SERIAL = 'https://id.gs1.org/01/09521234543213/21/SERIALX1', LOT = 'https://id.gs1.org/01/09521234543213/10/LOTX1';
const at = hour => `2026-11-20T${String(hour).padStart(2, '0')}:00:00Z`;
const document = (...eventList) => ({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', { ext: 'https://example.com/NAMESPACE-X/' }],
  id: 'https://example.com/DOCUMENT-X', type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-01T00:00:00Z',
  sender: 'https://id.gs1.org/417/9521321000018', instanceIdentifier: 'INSTANCE-X', epcisBody: { eventList } });
const event = more => ({ type: 'ObjectEvent', eventID: uuid(1), eventTime: at(12), eventTimeZoneOffset: '+09:00', action: 'ADD', epcList: [SERIAL], ...more });

// Every field that ends in -X is private.
const FULL = event({
  recordTime: at(13), bizStep: 'commissioning', disposition: 'https://example.com/DISPOSITION-X',
  persistentDisposition: { set: ['available'], unset: ['https://example.com/PERSISTENT-X'] },
  quantityList: [{ epcClass: LOT, quantity: 7.5, uom: 'KGM' }],
  readPoint: { id: 'https://id.gs1.org/414/9521321000018', 'ext:gate-X': 'GATE-X' }, bizLocation: { id: 'geo:37.123456,127.123456' },
  bizTransactionList: [{ type: 'po', bizTransaction: 'https://example.com/ORDER-X' }, { type: 'https://example.com/ORDERTYPE-X', bizTransaction: 'urn:epcglobal:cbv:bt:9521321000018:NUMBER-X' }],
  sourceList: [{ type: 'owning_party', source: 'https://id.gs1.org/417/9520123456788' }],
  destinationList: [{ type: 'https://ref.gs1.org/cbv/SDT-possessing_party', destination: 'https://id.gs1.org/417/9521321000018' }],
  certificationInfo: ['https://example.com/CERTIFICATE-X'], ilmd: { 'ext:batch-X': 'BATCH-X', 'ext:weight': 81234567 },
  errorDeclaration: { declarationTime: at(14), reason: 'incorrect_data', correctiveEventIDs: [uuid(2)], 'ext:who-X': 'PERSON-X' },
  sensorElementList: [{
    sensorMetadata: { time: at(11), startTime: at(9), endTime: at(10), deviceID: 'https://example.com/DEVICE-X', deviceMetadata: 'https://example.com/DEVICEDATA-X',
      rawData: 'https://example.com/RAW-X', dataProcessingMethod: 'https://example.com/METHOD-X', bizRules: 'https://example.com/RULES-X', 'ext:shift-X': 'SHIFT-X' },
    sensorReport: [
      { type: 'Temperature', value: 4.5, minValue: 1.5, maxValue: 9.5, meanValue: 5.5, sDev: 0.5, percRank: 50, percValue: 5.25, uom: 'CEL', time: at(10), booleanValue: true,
        exception: 'ALARM_CONDITION', stringValue: 'STRING-X', hexBinaryValue: 'a1b2c3d4e5f6', uriValue: 'https://example.com/VALUE-X',
        microorganism: 'https://www.ncbi.nlm.nih.gov/taxonomy/1126011', chemicalSubstance: 'https://identifiers.org/inchikey:CZMRCDWAGMRECN-UGDNZRGBSA-N', 'ext:note-X': 'NOTE-X' },
      { type: 'https://example.com/MEASURE-X', value: 3 },
    ],
  }],
  'ext:customer-X': 'CUSTOMER-X',
});
const PRIVATE = [...JSON.stringify(document(FULL)).matchAll(/[A-Za-z]+-X/g)].map(m => m[0]);

test('every field is a hash, a known harmless value, or gone', () => {
  const doc = document(FULL);
  validateDocument(doc);
  assert.ok(PRIVATE.length > 25);
  const result = maskEvents([doc], { secret }), text = JSON.stringify(result);
  for (const word of [...PRIVATE, 'SERIALX1', 'LOTX1', '9521234543213', '9521321000018', '9520123456788', '37.123456', '81234567', 'a1b2c3d4e5f6', '1126011', 'CZMRCDW', uuid(1), 'example.com']) {
    assert.equal(text.toLowerCase().includes(word.toLowerCase()), false, word);
  }
  // The expected result is written out: identifiers by the published recipe,
  // HMAC-SHA-256 over the tag, a line feed and the identifier.
  assert.deepEqual(result.events, [{
    type: 'ObjectEvent', eventID: hashed(uuid(1)), eventTime: at(12), eventTimeZoneOffset: '+09:00', action: 'ADD', epcList: [hashed(SERIAL)],
    recordTime: at(13), bizStep: 'commissioning', disposition: hashed('https://example.com/DISPOSITION-X'),
    persistentDisposition: { set: ['available'], unset: [hashed('https://example.com/PERSISTENT-X')] },
    quantityList: [{ epcClass: hashed(LOT), quantity: 7.5, uom: 'KGM' }],
    readPoint: { id: hashed('https://id.gs1.org/414/9521321000018') }, bizLocation: { id: hashed('geo:37.123456,127.123456') },
    bizTransactionList: [{ type: 'po', bizTransaction: hashed('https://example.com/ORDER-X') },
      { type: hashed('https://example.com/ORDERTYPE-X'), bizTransaction: hashed('urn:epcglobal:cbv:bt:9521321000018:NUMBER-X') }],
    sourceList: [{ type: 'owning_party', source: hashed('https://id.gs1.org/417/9520123456788') }],
    destinationList: [{ type: 'https://ref.gs1.org/cbv/SDT-possessing_party', destination: hashed('https://id.gs1.org/417/9521321000018') }],
    certificationInfo: [hashed('https://example.com/CERTIFICATE-X')],
    errorDeclaration: { declarationTime: at(14), reason: 'incorrect_data', correctiveEventIDs: [hashed(uuid(2))] },
    sensorElementList: [{
      sensorMetadata: { time: at(11), startTime: at(9), endTime: at(10), deviceID: hashed('https://example.com/DEVICE-X'), deviceMetadata: hashed('https://example.com/DEVICEDATA-X'),
        rawData: hashed('https://example.com/RAW-X'), dataProcessingMethod: hashed('https://example.com/METHOD-X'), bizRules: hashed('https://example.com/RULES-X') },
      sensorReport: [
        { type: 'Temperature', value: 4.5, minValue: 1.5, maxValue: 9.5, meanValue: 5.5, sDev: 0.5, percRank: 50, percValue: 5.25, uom: 'CEL', time: at(10), booleanValue: true,
          exception: 'ALARM_CONDITION', uriValue: hashed('https://example.com/VALUE-X'), microorganism: hashed('https://www.ncbi.nlm.nih.gov/taxonomy/1126011'),
          chemicalSubstance: hashed('https://identifiers.org/inchikey:CZMRCDWAGMRECN-UGDNZRGBSA-N') },
        { type: hashed('https://example.com/MEASURE-X') },
      ],
    }],
  }]);
  // The report names the places and counts, and never a private field name.
  assert.deepEqual([result.masking.hashed.epcList, result.masking.hashed['sourceList[].source']], [undefined, 1]);
  assert.equal(result.masking.hashed['epcList[]'], 1);
  assert.equal(result.masking.removed['<extension>'], 1);
  assert.equal(result.masking.removed.ilmd, 1);
  for (const p of ['document.sender', 'document.id', 'document.@context', 'document.instanceIdentifier']) assert.equal(result.masking.removed[p], 1, p);
  assert.equal(result.summary.hashedValues, Object.values(result.masking.hashed).reduce((a, b) => a + b));
  assert.deepEqual([result.reviewRequired, result.alerts, result.scheme], [false, [], 'hmac-sha256']);
});

test('the identifiers of the other event types are hashes too', () => {
  const box = 'https://id.gs1.org/00/095212340000000013', order = 'https://example.com/ORDER-X';
  const common = { eventTime: at(12), eventTimeZoneOffset: '+09:00' }, amount = [{ epcClass: LOT, quantity: 2 }], hashedAmount = [{ epcClass: hashed(LOT), quantity: 2 }];
  const pairs = [
    [{ type: 'TransformationEvent', transformationID: order, inputEPCList: [SERIAL], inputQuantityList: amount, outputEPCList: [box], outputQuantityList: amount },
      { type: 'TransformationEvent', transformationID: hashed(order), inputEPCList: [hashed(SERIAL)], inputQuantityList: hashedAmount, outputEPCList: [hashed(box)], outputQuantityList: hashedAmount }],
    ...['AggregationEvent', 'AssociationEvent'].map(type => [{ type, action: 'ADD', parentID: box, childEPCs: [SERIAL], childQuantityList: amount },
      { type, action: 'ADD', parentID: hashed(box), childEPCs: [hashed(SERIAL)], childQuantityList: hashedAmount }]),
    [{ type: 'TransactionEvent', action: 'ADD', parentID: box, epcList: [SERIAL], bizTransactionList: [{ bizTransaction: order }] },
      { type: 'TransactionEvent', action: 'ADD', parentID: hashed(box), epcList: [hashed(SERIAL)], bizTransactionList: [{ bizTransaction: hashed(order) }] }],
  ];
  const { events } = maskEvents(document(...pairs.map(([input], i) => ({ ...input, ...common, eventID: uuid(i) }))), { secret });
  assert.deepEqual(events, pairs.map(([, expected], i) => ({ ...expected, ...common, eventID: hashed(uuid(i)) })));
});

test('fields that nobody knows are removed and counted, whatever they hold', () => {
  const strange = { ...event(), unknown: { epcList: [SERIAL] }, epcList: SERIAL, bizStep: { id: 'STEP-X' }, quantityList: [{ epcClass: LOT, quantity: 'AMOUNT-X', uom: 'long unit', batch: 'B-X' }, 'TEXT-X', null],
    eventTime: 'yesterday', eventTimeZoneOffset: 'Seoul', action: 'SECRET-X', readPoint: 'PLACE-X', constructor: 'C-X', sensorElementList: [{ sensorReport: [null, { type: null, value: '4' }] }] };
  const result = maskEvents(strange, { secret });
  assert.deepEqual(result.events, [{ type: 'ObjectEvent', eventID: hashed(uuid(1)), quantityList: [{ epcClass: hashed(LOT) }], sensorElementList: [{ sensorReport: [{}] }] }]);
  assert.equal(result.masking.removed['<unknown>'], 2);
  assert.equal(result.masking.removed['quantityList[].<unknown>'], 1);
  assert.equal(result.masking.removed.epcList, 1);
});

test('a coordinate names the hidden place and goes too', () => {
  const report = more => maskEvents(event({ sensorElementList: [{ sensorReport: [{ type: 'Length', value: 41.5, uom: 'MTR', ...more }] }] }), { secret })
    .events[0].sensorElementList[0].sensorReport[0].value;
  for (const more of [{ component: 'latitude' }, { component: 'https://ref.gs1.org/cbv/Comp-longitude' }, { component: 'easting' }, { component: 'https://example.com/lat' },
    { component: 'x', coordinateReferenceSystem: 'http://www.opengis.net/def/crs/EPSG/0/4978' }, { component: 'x' }, { component: 'height' }]) assert.equal(report(more), undefined, JSON.stringify(more));
  for (const more of [{}, { type: 'Acceleration', component: 'x', uom: 'MSK' }]) assert.equal(report(more), 41.5, JSON.stringify(more));
});

test('the same thing stays recognizable: spellings, corrections, both ends', () => {
  const urn = 'urn:epc:id:sgtin:9521234.054321.SERIALX1', shop = 'https://shop.example.com/x/01/09521234543213/21/SERIALX1?17=271231';
  const fixed = event({ eventID: uuid(2), epcList: [urn], bizStep: 'shipping', action: 'OBSERVE' });
  const wrong = event({ errorDeclaration: { declarationTime: at(14), correctiveEventIDs: [uuid(2)] } });
  const { events } = maskEvents(document(wrong, fixed, event({ eventID: uuid(3), epcList: [shop] })), { secret });
  assert.equal(events[0].errorDeclaration.correctiveEventIDs[0], events[1].eventID);
  assert.deepEqual([events[1].epcList, events[2].epcList], [events[0].epcList, events[0].epcList]);
  assert.notEqual(events[0].eventID, events[1].eventID);
});

test('the party map shows what the caller chose to show, in any spelling', () => {
  const partyMap = { 'urn:epc:id:pgln:9520123.45678': 'did:example:seller' };
  const result = maskEvents(document(FULL), { secret, partyMap });
  assert.equal(result.events[0].sourceList[0].source, 'did:example:seller');
  assert.equal(result.events[0].destinationList[0].destination, hashed('https://id.gs1.org/417/9521321000018'));
  assert.deepEqual([result.masking.mapped, result.summary.mappedParties, result.summary.unmappedParties], [{ 'sourceList[].source': 1 }, 1, 3]);
  assert.equal(result.notices[0].reason, 'UNMAPPED_PARTY');
  // Only parties and places: an entry for a product is not used.
  assert.equal(maskEvents(document(FULL), { secret, partyMap: { [SERIAL]: 'did:example:x' } }).events[0].epcList[0], hashed(SERIAL));
});

test('masking needs a secret, or the word that guessing is acceptable', () => {
  assert.throws(() => maskEvents(document(FULL)), e => e.code === 'InvalidInput' && /--secret-file/.test(e.message) && /dte secret --out/.test(e.message));
  assert.throws(() => maskEvents(document(FULL), { secret, allowGuessable: true }), /not both/);
  const open = maskEvents(document(FULL), { allowGuessable: true });
  assert.equal(open.scheme, 'sha256-unkeyed');
  assert.deepEqual([open.reviewRequired, open.alerts.map(a => a.reason)], [true, ['GUESSABLE_HASHES']]);
  // Why: whoever knows the GTIN finds the serial number.
  const guess = value => 'urn:gs1:vc:sha256:' + createHash('sha256').update('gs1-vc-connectivity-v1\n' + value).digest('hex');
  assert.equal(open.events[0].epcList[0], guess(SERIAL));
  const keyed = maskEvents(document(FULL), { secret });
  assert.equal(JSON.stringify(keyed).includes(guess(SERIAL)), false);
  assert.equal(JSON.stringify(keyed).includes(secret), false);
  assert.notEqual(keyed.events[0].epcList[0], maskEvents(document(FULL), { secret: other }).events[0].epcList[0]);
  assert.match(keyed.secretId, /^[0-9a-f]{16}$/);
});

test('a secret is read as hex, base64 or bytes, and a weak one is refused', t => {
  const bytes = Buffer.from(secret, 'hex'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'masking-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const form of [secret, secret.toUpperCase() + '\r\n', bytes, bytes.toString('base64'), bytes.toString('base64url'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(secret)])]) {
    assert.deepEqual(loadSecret(form), bytes);
  }
  for (const [weak, why] of [['', /at least 32/], ['a1b2c3', /at least 32/], [randomBytes(31), /at least 32/], ['the quick brown fox jumps over the lazy dog', /written text/],
    ['00'.repeat(32), /repetitive/], [Buffer.from('\ufeff' + secret, 'utf16le'), /UTF-16/]]) assert.throws(() => loadSecret(weak), why);
  const file = path.join(dir, 'secret.txt');
  writeSecretFile(file);
  const first = fs.readFileSync(file, 'utf8');
  assert.match(first, /^[0-9a-f]{64}\n$/);
  assert.equal(readSecretFile(file).length, 32);
  assert.throws(() => writeSecretFile(file), /not overwritten/);
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  assert.throws(() => readSecretFile(path.join(dir, 'none')), /not found/);
});

test('connectivity needs the same secret, and a wrong one is not a missing link', () => {
  const masked = maskEvents(document(FULL), { secret }), ids = collectIdentifiers(document(FULL));
  assert.ok(ids.includes(uuid(2)) && ids.includes('https://example.com/RAW-X'));
  const all = verifyConnectivity(masked, ids, { secret });
  assert.deepEqual([all.linked, all.unmatched, all.scheme], [true, [], 'hmac-sha256']);
  assert.equal(verifyConnectivity(masked, ['urn:epc:id:sgtin:9521234.054321.SERIALX1'], { secret }).linked, true);
  assert.equal(verifyConnectivity(masked, ['https://id.gs1.org/01/09521234543213/21/SERIALX2'], { secret }).linked, false);
  assert.throws(() => verifyConnectivity(masked, ids), /supply it with --secret-file/);
  assert.throws(() => verifyConnectivity(masked, ids, { secret: other }), /not the secret/);
  // A file that an earlier version made, with the fields it replaced.
  const old = { schema: 'epcis/dte-mask/1.0', hashTag: 'gs1-vc-connectivity-v1', events: [{ ...event(), epcList: [hashUri(SERIAL)] }] };
  const report = verifyConnectivity(old, document(event()));
  assert.deepEqual([report.linked, report.unmatched, report.scheme], [true, [], 'sha256-unkeyed']);
  assert.throws(() => verifyConnectivity(old, [SERIAL], { secret }), /masked without a secret/);
  assert.throws(() => verifyConnectivity({ events: [event()] }, [SERIAL]), /no masked values/);
});

test('an envelope loses its name, issuer and signature with the mask', () => {
  const credential = wrapDte([document(event())], { id: 'https://example.com/CREDENTIAL-X', issuer: 'did:example:ISSUER-X', issuerName: 'NAME-X', name: 'TITLE-X' });
  const result = maskEvents(credential, { secret });
  assert.doesNotMatch(JSON.stringify(result), /-X/);
  for (const p of ['envelope.id', 'envelope.issuer', 'envelope.name']) assert.equal(result.masking.removed[p], 1, p);
  const advisory = maskEvents(credential, { secret, envelope: 'source-advisory' });
  assert.deepEqual(advisory.source.eventRefs, [{ eventID: hashed(uuid(1)), eventTime: at(12) }]);
});

test('a masked receipt allows no guess, and the holder of the secret can check it', () => {
  const doc = document(FULL), maskOptions = { secret };
  assert.throws(() => validationReceipt([doc], 'compatible', { mask: true }), /masking needs a secret/);
  const printed = validationReceipt([doc], 'compatible', { mask: true, maskOptions }), { receipt } = printed;
  assert.doesNotMatch(JSON.stringify(printed), /[A-Za-z]-X\b/);
  assert.equal(receipt.schema, 'epcis/validation-receipt/1.2');
  assert.match(receipt.documents[0], /^hmac-sha256:/);
  assert.match(receipt.verdict.report, /^hmac-sha256:/);
  assert.equal(JSON.stringify(receipt).includes(digestOf(doc)), false);
  assert.equal(receipt.documents[0], 'hmac-sha256:' + createHmac('sha256', Buffer.from(secret, 'hex')).update('epcis-masked-digest-v1\n' + canonicalJson(doc)).digest('hex'));

  const right = verifyReceipt(receipt, {}, { documents: [doc], maskOptions });
  assert.deepEqual([right.valid, right.checks.documents, right.checks.verdict, right.checks.masked], [true, 'match', 'reproduced', 'match']);
  const changed = structuredClone(doc);
  changed.epcisBody.eventList[0].epcList = ['https://id.gs1.org/01/09521234543213/21/SERIALX2'];
  assert.deepEqual(verifyReceipt(receipt, {}, { documents: [changed], maskOptions }).mismatches, ['documents', 'masked']);
  assert.throws(() => verifyReceipt(receipt, {}, { documents: [doc], maskOptions: { secret: other } }), /not the secret/);
  assert.throws(() => verifyReceipt(receipt, {}, { documents: [doc] }), /supply it with --secret-file/);
  // Without the documents the seal and the rules are still checked.
  const alone = verifyReceipt(receipt);
  assert.deepEqual([alone.valid, alone.checks.documents, alone.content], [true, 'not-checked', 'not-checked']);
  // The report printed around the receipt is compared by whoever can.
  assert.equal(verifyReceipt(printed).checks.report, 'not-checked');
  assert.equal(verifyReceipt(printed, {}, { maskOptions }).checks.report, 'match');
  assert.equal(verifyReceipt({ ...printed, errors: 9 }, {}, { maskOptions }).checks.report, 'mismatch');
});

test('an older masked receipt is named as one, not as a forgery', () => {
  const doc = document(event());
  const { receipt } = validationReceipt([doc], 'compatible');
  const { digest, ...content } = { ...receipt, masked: { schema: 'epcis/dte-mask/1.0', events: [] } };
  void digest;
  const old = { ...content, digest: digestOf(content) };
  const report = verifyReceipt(old, {}, { documents: [doc] });
  assert.deepEqual([report.valid, report.mismatches, report.checks.masked, report.checks.documents], [false, ['legacyMask'], 'older-calculation', 'match']);
  assert.ok(report.alerts.some(a => a.reason === 'OLDER_MASK'));
  assert.match(report.errors[0].detail, /older calculation/);
  // Nobody compared the masked events, whether the caller accepts that or not.
  const accepted = verifyReceipt(old, {}, { documents: [doc], allowLegacy: true });
  assert.deepEqual([report.content, accepted.content, accepted.valid, accepted.alerts.map(a => a.reason)], ['partial', 'partial', true, ['OLDER_MASK']]);
  assert.equal(verifyReceipt(old, {}, { documents: [document(event({ action: 'OBSERVE' }))], allowLegacy: true }).content, 'differs');
  // A receipt that a version really issued also names its code: the option does not hide that.
  const issued = structuredClone(old); issued.ruleset.components.code['validate.cjs'] = 'sha256:' + '0'.repeat(64);
  const { digest: before, ...body } = issued; void before;
  const upgraded = verifyReceipt({ ...body, digest: digestOf(body) }, {}, { documents: [doc], allowLegacy: true });
  assert.deepEqual([upgraded.valid, upgraded.mismatches.includes('code'), upgraded.checks.verdict, upgraded.content], [false, true, 'reproduced', 'partial']);
  assert.match(upgraded.errors[0].detail, /checks\.verdict/);
});

test('a judgment that masks identifiers masks its root and digests too', () => {
  const doc = document(event()), maskOptions = { secret };
  const judgment = judge([doc], { root: SERIAL, profile: 'strict', maskOptions });
  assert.equal(judgment.root, hashed(SERIAL));
  assert.equal(JSON.stringify(judgment).includes(digestOf(doc)), false);
  assert.doesNotMatch(JSON.stringify(judgment), /SERIALX1/);
  assert.equal(judgment.masking.secretId, secretIdOf(secret));
  assert.equal(checkJudgment(judgment, { documents: [doc], maskOptions }).checks.inputs, 'match');
  assert.equal(checkJudgment(judgment, { documents: [document(event({ action: 'OBSERVE' }))], maskOptions }).checks.inputs, 'changed');
  assert.throws(() => checkJudgment(judgment, { documents: [doc] }), /supply it with --secret-file/);
  assert.throws(() => checkJudgment(judgment, { documents: [doc], maskOptions: { secret: other } }), /not the secret/);
  assert.throws(() => judge([doc], { root: SERIAL, profile: 'strict' }), /masking needs a secret/);
  assert.equal(judge([doc], { root: SERIAL, profile: 'baseline' }).root, SERIAL);
});

test('the command line makes the secret, uses it and refuses to go without', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'masking-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'doc.json'), key = path.join(dir, 'mask.secret');
  fs.writeFileSync(file, JSON.stringify(document(FULL)));
  const bare = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), 'dte', 'mask', '--file', file], { encoding: 'utf8' });
  assert.deepEqual([bare.status, bare.stdout], [1, '']);
  assert.match(bare.stderr, /masking needs a secret/);
  const run = (...args) => {
    const { log, error } = console, before = process.exitCode, out = [], err = [];
    console.log = x => out.push(x);
    console.error = x => err.push(x);
    try { runDte(args); return { status: process.exitCode ?? 0, json: JSON.parse(out.join('')), stderr: err.join('\n') }; }
    finally { Object.assign(console, { log, error }); process.exitCode = before; }
  };
  const made = run('secret', '--out', key);
  assert.equal(JSON.stringify(made.json).includes(fs.readFileSync(key, 'utf8').trim()), false);
  const masked = run('mask', '--file', file, '--secret-file', key);
  assert.deepEqual([masked.status, masked.stderr], [0, '']);
  const output = path.join(dir, 'masked.json');
  fs.writeFileSync(output, JSON.stringify(masked.json));
  assert.equal(run('prove', '--masked', output, '--original', file, '--secret-file', key).json.linked, true);
  const none = run('prove', '--masked', output, '--uri', 'https://example.com/none', '--secret-file', key);
  assert.deepEqual([none.status, none.json.linked], [2, false]);
  assert.match(run('mask', '--file', file, '--allow-guessable').stderr, /GUESSABLE_HASHES/);
});
