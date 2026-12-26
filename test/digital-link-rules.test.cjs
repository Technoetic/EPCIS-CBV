'use strict';

// Lengths, characters and check digits of GS1 identifiers, in both
// directions. Limits: GS1 Barcode Syntax Dictionary, which
// scripts/verify-standards.py compares with the same table by digest.
const test = require('node:test');
const assert = require('node:assert/strict');
const { translate, toUrn, inspectIdentifier, RULES } = require('../kits/full/epcis/digitallink.cjs');
const { keyOf, flaw } = require('../kits/full/epcis/identity.cjs');

const G = 7;
const HOME = 'https://id.gs1.org/';
const a = n => 'A'.repeat(n);
const move = value => {
  try { return translate(value, { to: value.startsWith('http') ? 'urn' : 'dl', gcpLength: G }); } catch (e) { return { ok: false, code: e.code, reason: e.reason }; }
};

test('pairs printed in the GS1 Tag Data Standard convert in both directions', () => {
  for (const [urn, link] of [
    ['urn:epc:id:sgtin:0614141.812345.6789', '01/80614141123458/21/6789'],
    ['urn:epc:id:sscc:0614141.1234567890', '00/106141412345678908'],
    ['urn:epc:id:sgln:0614141.12345.400', '414/0614141123452/254/400'],
    ['urn:epc:id:grai:0614141.12345.400', '8003/00614141123452400'],
    ['urn:epc:id:giai:0614141.12345400', '8004/061414112345400'],
    ['urn:epc:id:gsrn:0614141.1234567890', '8018/061414112345678902'],
    ['urn:epc:id:gdti:0614141.12345.400', '253/0614141123452400'],
  ]) {
    assert.equal(move(urn).digitalLink, HOME + link);
    assert.equal(move(HOME + link).urn, urn);
  }
});

test('the longest value of every key passes and one more character does not, in both spellings', () => {
  // [URN without its last part, Digital Link without its last part, limit]
  for (const [urn, link, limit, last = a] of [
    ['urn:epc:id:sgtin:9520123.045678.', '01/09520123456788/21/', 20],
    ['urn:epc:class:lgtin:9520123.045678.', '01/09520123456788/10/', 20],
    ['urn:epc:id:upui:9520123.045678.', '01/09520123456788/235/', 28],
    ['urn:epc:id:sgln:9520123.45678.', '414/9520123456788/254/', 20],
    ['urn:epc:id:grai:9520123.45678.', '8003/09520123456788', 16],
    ['urn:epc:id:gdti:9520123.45678.', '253/9520123456788', 17],
    ['urn:epc:id:sgcn:9520123.45678.', '255/9520123456788', 12, n => '1'.repeat(n)],
    ['urn:epc:id:giai:9520123.', '8004/9520123', 30 - G],
    ['urn:epc:id:ginc:9520123.', '401/9520123', 30 - G],
    ['urn:epc:id:cpi:9520123.5PQ7.', '8010/95201235PQ7/8011/', 12, n => '1'.repeat(n)],
    ['urn:epc:id:itip:9520123.045678.01.02.', '8006/095201234567880102/21/', 20],
  ]) {
    assert.equal(move(urn + last(limit)).digitalLink, HOME + link + last(limit));
    assert.equal(move(HOME + link + last(limit)).urn, urn + last(limit));
    for (const value of [urn + last(limit + 1), HOME + link + last(limit + 1)]) {
      const moved = move(value), inspected = inspectIdentifier(value, { gcpLength: G });
      assert.deepEqual([moved.ok, moved.code, inspected.ok], [false, 'InvalidIdentifier', false], value);
      assert.match(moved.reason, new RegExp('has ' + (link.startsWith('8004') || link.startsWith('401') ? 31 : limit + 1) + ' characters'), value);
      // A report never joins by an identifier that breaks its own rules.
      assert.equal(keyOf(value), value);
      assert.ok(flaw(value).sure);
    }
  }
});

test('every key with a check digit is refused when the digit is wrong', () => {
  for (const [ai, value] of [['00', '095201234567891235'], ['01', '09520123456788'], ['253', '9520123456788A'], ['255', '95201234567881'],
    ['402', '95201234567890122'], ['414', '9520123456788'], ['417', '9520123456788'], ['8003', '09520123456788A'], ['8006', '095201234567880102'],
    ['8017', '952012345678901233'], ['8018', '952012345678901233']]) {
    const digit = { 8003: 13, 8006: 13, 253: 12, 255: 12 }[ai] ?? value.length - 1;
    const digits = [...'0123456789'].map(d => value.slice(0, digit) + d + value.slice(digit + 1));
    const passing = digits.filter(v => !RULES[ai](v));
    assert.deepEqual(passing, [value], ai);
    assert.deepEqual(digits.filter(v => !flaw(HOME + ai + '/' + v)), [value], ai);
  }
});

test('characters and forms that a key does not allow', () => {
  for (const [value, text] of [
    [HOME + '01/09520123456788/21/%20A', /character/], [HOME + '01/09520123456788/21/%EA%B0%80', /character/],
    [HOME + '255/952012345678812A', /character/], ['urn:epc:id:cpi:9520123.5pq7.1', /character/], [HOME + '8010/95201235PQ7/8011/012', /leading zero/],
    ['urn:epc:id:itip:9520123.045678.03.02.A', /piece/], [HOME + '8003/19520123456788A', /starts with a 0/], [HOME + '8004/A9520123', /Company Prefix/],
  ]) {
    const moved = move(value);
    assert.equal(moved.ok, false, value);
    assert.match(moved.reason, text);
    assert.equal(inspectIdentifier(value, { gcpLength: G }).ok, false, value);
  }
});

test('a location without an extension becomes the SGLN with extension 0 and back', () => {
  const link = HOME + '414/9520123456788', urn = 'urn:epc:id:sgln:9520123.45678.0';
  assert.equal(move(link).urn, urn);
  assert.equal(move(urn).digitalLink, link);
  assert.equal(keyOf(urn), keyOf(link));
  // Two components were the old output. They are not an SGLN.
  assert.match(flaw('urn:epc:id:sgln:9520123.45678').reason, /Write \.0/);
});

test('a Digital Link on another domain is converted, and the result names what was left out', () => {
  const out = toUrn('https://shop.example.com/p/01/09520123456788/22/2A/21/A1?linkType=all#top', { gcpLength: G });
  assert.equal(out.urn, 'urn:epc:id:sgtin:9520123.045678.A1');
  assert.equal(out.digitalLink, HOME + '01/09520123456788/21/A1');
  assert.deepEqual(out.dropped.map(d => d.part + ' ' + d.value).sort(),
    ['AI 22 2A', 'domain shop.example.com', 'fragment top', 'path p', 'query linkType=all']);
  assert.equal(move(HOME + '01/09520123456788/21/A1').dropped, undefined);
  assert.equal(move('https://shop.example.com/products/tea').code, 'UnsupportedDomain');
  // It only looks like a GS1 key, so it is reported and not called wrong.
  assert.equal(flaw('https://shop.example.com/01/09520123456789/21/A1').sure, false);
  assert.equal(flaw('https://shop.example.com/products/tea'), null);
});
