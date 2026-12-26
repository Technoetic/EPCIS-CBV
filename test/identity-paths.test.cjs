'use strict';

// Two things must never get one name, and one thing must never get two. Each
// table has the addresses that go wrong next to the ordinary ones that have to
// stay as they are. Expected pre-hash values were read from the output of the
// public reference implementation of the Event Hash ID.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { keyOf } = require('../kits/full/epcis/identity.cjs');
const { translate, inspectIdentifier } = require('../kits/full/epcis/digitallink.cjs');
const { eventHash, preHash } = require('../kits/full/epcis/hash.cjs');
const { validateEvent, validateDocument } = require('../kits/full/epcis/validate.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');

const CLI = path.join(__dirname, '../kits/full/epcis/cli.cjs');
const HOME = 'https://id.gs1.org', GTIN = '09521234567899', GLN = '9521234567899';
const unit = n => HOME + '/01/' + GTIN + '/21/' + n;
const EXT = { ext: 'https://ns.example.com/epcis/' };
const refusal = fn => { try { fn(); } catch (e) { return e; } return null; };

let count = 0;
const event = (type, hour, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-01T' + String(hour).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00', ...more });
const scan = (hour, bizStep, epcList) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep, epcList });
const pack = (hour, parentID, childEPCs) => event('AggregationEvent', hour, { action: 'ADD', parentID, childEPCs, bizStep: 'packing' });
const doc = events => ({ '@context': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld', EXT], type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: events } });
const run = (events, root) => trace(history([doc(events)]), root);
const plain = more => ({ type: 'ObjectEvent', eventTime: '2026-12-01T00:00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE', epcList: [unit(1)], ...more });
const idOf = value => eventHash(plain({ epcList: [value] })).eventID;

// [address, key in the reports, hash: the same key | null (its own text) | a refusal]
const SHOP = 'https://example.com';
const ADDRESSES = [
  // A number of a key in the path of the company, in front of the real key.
  [SHOP + '/401/9521234/01/' + GTIN + '/21/1', unit(1)],
  [SHOP + '/8004/9521234/01/' + GTIN + '/21/1', unit(1)],
  [SHOP + '/8010/9521234/01/' + GTIN + '/21/1', unit(1)],
  [SHOP + '/plant/8010/line3/01/' + GTIN + '/21/1', unit(1)],
  [SHOP + '/401/shop/01/' + GTIN + '/21/1', unit(1)],
  [SHOP + '/414/' + GLN + '/01/' + GTIN + '/21/1', unit(1)],
  [SHOP + '/01/' + GTIN + '/414/' + GLN, HOME + '/414/' + GLN, /more than one number of a GS1 key/],
  // A serial or lot that is spelled like a key.
  [SHOP + '/01/' + GTIN + '/21/401', unit('401')],
  [SHOP + '/01/' + GTIN + '/10/8004/21/9521234', unit('9521234')],
  // Rooms, machines and orders of a company are no GS1 identifiers.
  [SHOP + '/room/401/A1', null], [SHOP + '/8004/pump-1', null], [SHOP + '/8010/line3', null], [SHOP + '/401/21/7', null],
  [SHOP + '/401/9521234/21/1', null], [SHOP + '/8004/9521234/serial/1', null],
  // Real keys on the domain of a company.
  [SHOP + '/401/9521234ABC', HOME + '/401/9521234ABC'], [SHOP + '/8004/9521234PUMP.1', HOME + '/8004/9521234PUMP.1'],
  [SHOP + '/8010/9521234AB/8011/7', HOME + '/8010/9521234AB/8011/7'], [SHOP + '/414/' + GLN + '/254/D1', HOME + '/414/' + GLN + '/254/D1'],
  [SHOP + '/p/01/' + GTIN + '/22/2A/10/L1/21/1?17=271231', unit(1)], [SHOP + '/00/095212345678901235', HOME + '/00/095212345678901235'],
];

test('an address gets the key of its last complete identifier, and an address without one keeps its text', () => {
  for (const [address, key, stop] of ADDRESSES) {
    assert.equal(keyOf(address), key || address, address);
    if (stop) assert.match(refusal(() => idOf(address)).message, stop, address);
    else assert.equal(idOf(address), idOf(key || address), address);
  }
  // Nothing follows a key on id.gs1.org that names something else.
  for (const tail of ['/401/9521234/01/' + GTIN, '/01/' + GTIN + '/414/' + GLN, '/8004/9521234A/21/1', '/414/' + GLN + '/21/1']) {
    const inspected = inspectIdentifier(HOME + tail);
    assert.deepEqual([inspected.ok, keyOf(HOME + tail)], [false, HOME + tail], tail);
  }
});

test('two serials below one numbered folder stay two, in the keys, in a recall and in the hash', () => {
  for (const folder of ['/401/9521234', '/8004/9521234', '/8010/9521234', '/plant/8010/line3', '/402/95212345678901236', '/417/' + GLN]) {
    for (const tail of ['/21/', '/serial/', '/01/' + GTIN + '/21/']) {
      const [one, two] = [1, 2].map(n => SHOP + folder + tail + n);
      assert.notEqual(keyOf(one), keyOf(two), one);
      const ids = [one, two].map(x => refusal(() => idOf(x)) ? null : idOf(x));
      assert.ok(ids[0] === null || ids[0] !== ids[1], one);
      const out = run([scan(1, 'commissioning', [one, two]), scan(3, 'shipping', [one])], two);
      assert.deepEqual([out.shipped, out.notices.map(n => n.reason)], [[], ['NOT_SEEN_LEAVING']], one);
    }
  }
});

test('a full stop belongs to the serial, and the reference of a 12 digit prefix may be empty', () => {
  // [URN, Digital Link] for each scheme whose last part may hold a full stop, then the empty references.
  for (const [urn, link] of [
    ['urn:epc:id:sgtin:9521234.056789.A.1', '/01/' + GTIN + '/21/A.1'], ['urn:epc:class:lgtin:9521234.056789.A.1', '/01/' + GTIN + '/10/A.1'],
    ['urn:epc:id:upui:9521234.056789.A.1', '/01/' + GTIN + '/235/A.1'], ['urn:epc:id:sgln:9521234.56789.A.1', '/414/' + GLN + '/254/A.1'],
    ['urn:epc:id:grai:9521234.56789.A.1', '/8003/0' + GLN + 'A.1'], ['urn:epc:id:gdti:9521234.56789.2026.12', '/253/' + GLN + '2026.12'],
    ['urn:epc:id:giai:9521234.A.B', '/8004/9521234A.B'], ['urn:epc:id:ginc:9521234.A.B', '/401/9521234A.B'],
    ['urn:epc:id:itip:9521234.056789.01.02.A.1', '/8006/' + GTIN + '0102/21/A.1'],
    ['urn:epc:id:pgln:952123456789.', '/417/' + GLN], ['urn:epc:id:sgln:952123456789..0', '/414/' + GLN],
    ['urn:epc:id:grai:952123456789..A1', '/8003/0' + GLN + 'A1'], ['urn:epc:id:gdti:952123456789..A1', '/253/' + GLN + 'A1'],
    ['urn:epc:id:sgcn:952123456789..11', '/255/' + GLN + '11'], ['urn:epc:id:sgtin:952123456789.0.A.1', '/01/' + GTIN + '/21/A.1'],
  ]) {
    assert.equal(keyOf(urn), HOME + link, urn);
    assert.equal(translate(HOME + link, { to: 'urn', gcpLength: /^urn:[^.]*:(\d+)/.exec(urn)[1].length }).urn, urn);
    assert.ok(preHash(plain({ epcList: [urn] })).includes('epcListepc=' + HOME + link + 'action='), urn);
    assert.ok(validateEvent(event('ObjectEvent', 1, { action: 'OBSERVE', epcList: [urn] })) !== null);
    if (link.includes('/21/')) {
      const out = run([scan(1, 'commissioning', [HOME + link]), scan(3, 'shipping', [urn])], HOME + link);
      assert.deepEqual([out.shipped, out.alerts], [[HOME + link], []], urn);
    }
  }
});

test('what dl translate writes can be read again', () => {
  for (const [link, urn] of [['/414/' + GLN, 'urn:epc:id:sgln:9521234.56789.0'], ['/8003/0' + GLN, 'urn:epc:idpat:grai:9521234.56789.*'],
    ['/253/' + GLN, 'urn:epc:idpat:gdti:9521234.56789.*'], ['/255/' + GLN, 'urn:epc:idpat:sgcn:9521234.56789.*'], ['/01/' + GTIN, 'urn:epc:idpat:sgtin:9521234.056789.*']]) {
    assert.equal(translate(HOME + link, { to: 'urn', gcpLength: 7 }).urn, urn);
    assert.equal(translate(urn, { to: 'dl' }).digitalLink, HOME + link);
    assert.equal(preHash(plain({ epcList: [urn] })), preHash(plain({ epcList: [HOME + link] })));
  }
  for (const value of ['/255/' + GLN + 'ABC', '/253/' + GLN + 'A234567890123456789012', '/8010/9521234ab', '/8004/ABCDEFG1', '/01/' + GTIN + '/235/' + 'A'.repeat(29)]) {
    assert.equal(inspectIdentifier(HOME + value).ok, false, value);
  }
});

test('a name that nobody can read is an alert when it moved and goods are missing, and a notice otherwise', () => {
  const [A, B] = [unit(1), unit(2)], BAD = 'urn:epc:id:sgtin:9521234.056789.S%201', BOX = 'urn:epc:id:sscc:9521234.bad';
  const made = scan(1, 'commissioning', [A]);
  const of = (events, root = A) => {
    const out = run(events, root), has = list => list.some(x => x.reason === 'UNRESOLVED_EPC_SCHEME');
    return has(out.alerts) ? 'alert' : has(out.notices) ? 'notice' : 'nothing';
  };
  const wide = (hour, step, epcClass) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep: step, quantityList: [{ epcClass, quantity: 5 }] });
  for (const [name, events, expected] of [
    ['shipped', [made, scan(3, 'shipping', [BAD])], 'alert'],
    ['received', [made, scan(3, 'receiving', [BAD])], 'alert'],
    ['an unreadable box was shipped', [made, scan(3, 'departing', [BOX])], 'alert'],
    ['packed in a box that was shipped', [made, pack(2, HOME + '/00/095212345678901235', [BAD]), scan(3, 'shipping', [HOME + '/00/095212345678901235'])], 'alert'],
    ['used', [made, event('TransformationEvent', 3, { inputEPCList: [BAD], outputEPCList: [unit(9)] })], 'alert'],
    ['only inspected', [made, scan(3, 'inspecting', [BAD])], 'notice'],
    ['only made', [made, scan(3, 'commissioning', [BAD])], 'notice'],
    ['the goods are seen leaving', [made, scan(3, 'shipping', [A]), scan(4, 'shipping', [BAD])], 'notice'],
    ['another item that can be read', [made, scan(3, 'shipping', ['urn:epc:id:sgtin:9521000.000000.S%201'])], 'notice'],
    ['another item in a web address', [made, scan(3, 'shipping', [HOME + '/01/09521000000001/21/S%201'])], 'notice'],
    ['every name can be read', [made, scan(3, 'shipping', [B])], 'nothing'],
  ]) assert.equal(of(events), expected, name);
  const LOT = HOME + '/01/' + GTIN + '/10/L1', spent = n => event('TransformationEvent', 3, { inputQuantityList: [{ epcClass: LOT, quantity: n }], outputEPCList: [B] });
  const rest = [scan(4, 'shipping', [B]), wide(5, 'shipping', 'urn:epc:class:lgtin:9521234.056789.L%201')];
  assert.equal(of([wide(1, 'receiving', LOT), ...rest], LOT), 'alert');
  assert.equal(of([wide(1, 'receiving', LOT), spent(5), ...rest], LOT), 'notice');
});

test('a hash lists the texts that count as a number, and only those', () => {
  const lot = v => eventHash(plain({ action: 'ADD', ilmd: { 'ext:lotNumber': v } }), EXT);
  const base = lot('100');
  for (const v of ['0100', '+100', '100.0', ' 0100 ']) {
    assert.deepEqual([lot(v).eventID, lot(v).respelled], [base.eventID, ['ilmd.ext:lotNumber']], v);
  }
  for (const v of ['100', 100, ' 100', 'A0100', 'L-100', '1.0.0', '', true]) assert.equal('respelled' in lot(v), false, String(v));
  assert.notEqual(lot('101').eventID, base.eventID);
  const hex = v => eventHash(plain({ sensorElementList: [{ sensorReport: [{ type: 'gs1:Temperature', hexBinaryValue: v }] }] }));
  const at = 'sensorElementList[0].sensorReport[0].hexBinaryValue';
  assert.deepEqual([hex('0012').eventID, hex('0012').respelled, hex('12').respelled], [hex('12').eventID, [at], undefined]);
  assert.equal('respelled' in hex('0A1F'), false);
  const stop = refusal(() => hex('12e4'));
  assert.deepEqual([stop.code, stop.path], ['Unsupported', at]);
  assert.match(stop.reason, /bytes.*UUID/);
});

test('a form that the standard allows and this version does not read is called that', () => {
  const place = { readPoint: { id: HOME + '/414/' + GLN, 'ext:x': { 'ext:y': 1 } } };
  for (const [more, at] of [[{ 'ext:v': { 'ext:w': 1 } }, 'event.ext:v'], [{ 'ext:v': ['a', 'b'] }, 'event.ext:v'], [{ action: 'ADD', ilmd: { 'ext:v': [1] } }, 'ext:v'],
    [place, 'ext:x'], [{ eventTime: '2026-12-01T00:00:00.1234567Z' }, 'event.eventTime']]) {
    for (const e of [refusal(() => eventHash(plain(more), EXT)), refusal(() => validateDocument(doc([event('ObjectEvent', 1, { ...plain(), ...more })])))]) {
      assert.equal(e.code, 'Unsupported', at);
      assert.ok(e.path.endsWith(at.replace(/^event\./, '')), e.path);
      assert.match(e.reason, /standard allows .* this version reads .*If you write the document/);
    }
  }
  // Wrong is still wrong, and what can be read is still read.
  for (const more of [{ 'nope:v': 1 }, { eventTime: '2026-02-30T00:00:00Z' }, { eventTime: '2026-12-01T00:00:00.Z' }, { eventTime: '2026-02-30T00:00:00.1234567Z' }]) {
    assert.equal(refusal(() => validateEvent(event('ObjectEvent', 1, { ...plain(), ...more }), EXT)).code, 'InvalidInput', JSON.stringify(more));
  }
  validateEvent(event('ObjectEvent', 1, { ...plain(), 'ext:v': 'a', eventTime: '2026-12-01T00:00:00.123456Z' }), EXT);
});

test('an invisible character at the edge of a text is named, and ordinary white space is cut off', () => {
  const hash = v => eventHash(plain({ 'ext:v': v }), EXT);
  for (const code of [0xfeff, 0x85, 0x1c, 0x1d, 0x1e, 0x1f]) {
    const c = String.fromCharCode(code), name = 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
    for (const v of [c + 'a', 'a' + c, ' ' + c + ' a', 'a ' + c + '\n', c]) {
      const e = refusal(() => hash(v));
      assert.deepEqual([e?.code, e?.path, e?.reason.includes(name)], ['Unsupported', 'ext:v', true], name);
    }
    if (code !== 0xfeff) continue;
    assert.ok(preHash(plain({ 'ext:v': 'a' + c + 'b' }), EXT).endsWith('=a' + c + 'b'));
  }
  for (const v of [' a', 'a\n', '\ta\u00a0', '\u3000a\u2003']) assert.equal(hash(v).eventID, hash('a').eventID);
});

test('every refusal of the hash says what to write instead', () => {
  const ADVICE = /(?:^|\. )(?:Write|Correct|Remove|Declare|Use|Give|Check|Leave|Escape|Reuse) /i;
  const value = v => [plain({ 'ext:v': v }), EXT];
  for (const [input, part] of [
    [value('1e5'), /exponent/], [value('-0'), /negative zero/], [value('1234567890123456789012345678.5'), /28 significant/], [value(1e300), /number this large/],
    [value('urn:epcglobal:cbv:btt:bogus'), /unknown CBV term/], [value(unit(1) + '/'), /does not end in a slash/], [value(SHOP + '/01/' + GTIN + '/21/1/'), /does not end in a slash/],
    [value(SHOP + '/01/09521234567890/21/1'), /check digit/], [value(HOME + '/01/09521234567890/21/1'), /check digit/], [value(unit(1) + '#a'), /fragment/],
    [value(unit('a%28b')), /special character/], [value('urn:epc:id:sgtin:9521234.056789.A%2f1'), /escaped character/], [value('urn:epc:id:sgln:9521234.56789'), /last component/],
    [value(HOME + '/414/' + GLN + '/254/0'), /extension 0 means/], [value(SHOP + '/01/' + GTIN + '/414/' + GLN), /more than one number/], [value(HOME + '/foo/bar'), /Digital Link path/],
    [[plain({ 'ext:itemList': 1 }), EXT], /ends in List/], [[plain({ bizStep: 'ext:moving' }), EXT], /private term as its full URI/],
    [[plain({ errorDeclaration: { declarationTime: '2026-12-01T00:00:00Z' } })], /original eventID/],
  ]) {
    const e = refusal(() => eventHash(...input));
    assert.equal(e?.code, 'Unsupported', String(part));
    assert.match(e.reason, part);
    assert.match(e.reason, ADVICE);
  }
  const slash = inspectIdentifier(unit(1) + '/'), digit = inspectIdentifier(HOME + '/01/09521234567890/21/1');
  assert.match(slash.reason, /slash/);
  assert.match(digit.reason, /check digit/);
});

test('the command line shows the same', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-paths-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const signed = eventHash(plain({ action: 'ADD', ilmd: { 'ext:lotNumber': '0100' } }), EXT).eventID;
  const file = path.join(dir, 'events.json');
  fs.writeFileSync(file, JSON.stringify(doc([
    { ...plain({ action: 'ADD', ilmd: { 'ext:lotNumber': '0100' } }), eventID: signed },
    event('ObjectEvent', 1, { ...plain(), 'ext:v': ['a', 'b'] }),
  ])));
  const cli = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }); return [r.status, r.stdout, r.stderr]; };
  const [status, out] = cli('hash', '--file', file), rows = [].concat(JSON.parse(out)).flatMap(x => x.events || x.rows || x.results || x);
  assert.equal(status, 3);
  assert.deepEqual([rows[0].status, rows[0].respelled], ['match', ['ilmd.ext:lotNumber']]);
  assert.deepEqual([rows[1].status, rows[1].code, rows[1].path], ['unsupported', 'Unsupported', 'event.ext:v']);
  const [checked, , said] = cli('validate', '--file', file);
  assert.equal(checked, 1);
  assert.match(said, /ext:v.*this version reads scalar extensions only/);
  assert.equal(cli('dl', 'validate', '--value', HOME + '/255/' + GLN + 'ABC')[0], 2);
});
