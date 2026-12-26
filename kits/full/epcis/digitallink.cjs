'use strict';

// Offline EPC URN <-> GS1 Digital Link Web URI converter for the 16
// identifier schemes used by EPCIS 2.0. No network calls and no external
// registry: a Digital Link -> URN conversion needs the GS1 Company Prefix
// length (gcpLength) or a local prefix table supplied by the caller.
//
// Both directions, dl validate, the shared identifier reading (identity.cjs)
// and the sending check use the same table of rules (RULES).
const { check, ProfileError } = require('./profile.cjs');

const ORIGIN = 'https://id.gs1.org';
const SCHEMES = Object.freeze({
  sgtin: { name: 'SGTIN', level: 'id', ai: ['01', '21'] },
  lgtin: { name: 'LGTIN', level: 'class', ai: ['01', '10'] },
  sscc: { name: 'SSCC', level: 'id', ai: ['00'] },
  sgln: { name: 'SGLN', level: 'id', ai: ['414', '254'] },
  pgln: { name: 'PGLN', level: 'id', ai: ['417'] },
  grai: { name: 'GRAI', level: 'id', ai: ['8003'] },
  giai: { name: 'GIAI', level: 'id', ai: ['8004'] },
  gsrn: { name: 'GSRN', level: 'id', ai: ['8018'] },
  gsrnp: { name: 'GSRNP', level: 'id', ai: ['8017'] },
  gdti: { name: 'GDTI', level: 'id', ai: ['253'] },
  cpi: { name: 'CPI', level: 'id', ai: ['8010', '8011'] },
  sgcn: { name: 'SGCN', level: 'id', ai: ['255'] },
  ginc: { name: 'GINC', level: 'id', ai: ['401'] },
  gsin: { name: 'GSIN', level: 'id', ai: ['402'] },
  itip: { name: 'ITIP', level: 'id', ai: ['8006', '21'] },
  upui: { name: 'UPUI', level: 'id', ai: ['01', '235'] },
});

function checkDigit(base) {
  let sum = 0;
  for (let i = base.length - 1, weight = 3; i >= 0; i--, weight = 4 - weight) {
    sum += (base.charCodeAt(i) - 48) * weight;
  }
  return String((10 - sum % 10) % 10);
}

function withCheckDigit(base) {
  return base + checkDigit(base);
}

function validCheckDigit(digits) {
  return typeof digits === 'string' && /^\d{2,}$/.test(digits) &&
    withCheckDigit(digits.slice(0, -1)) === digits;
}

// Format of each key and qualifier, from the GS1 Barcode Syntax Dictionary.
// verify-standards.py compares the pinned dictionary with this table.
const CSET82 = /^[!"%&'()*+,\-./0-9:;<=>?A-Z_a-z]*$/;
const CSET39 = /^[#\-/0-9A-Z]*$/;
const bad = (reason, code = 'InvalidIdentifier') => ({ code, reason });
const text = (what, min, max, set = CSET82) => v => v.length < min || v.length > max
  ? bad(`${what} has ${v.length} characters, allowed are ${min} to ${max}`)
  : set.test(v) ? null : bad(`${what} has a character that GS1 does not allow there`);
const key = (what, n) => v => !new RegExp('^[0-9]{' + n + '}$').test(v) ? bad(`${what} needs ${n} numeric digits`)
  : validCheckDigit(v) ? null : bad(`invalid GS1 check digit in ${what}`, 'CheckDigitMismatch');
const both = (n, first, rest) => v => first(v.slice(0, n)) || rest(v.slice(n));
// These keys start with a company prefix and have no other fixed part.
const prefixed = (what, max, set) => v => text(what, 5, max, set)(v) ||
  (/^[0-9]{4}/.test(v) ? null : bad(`${what} starts with a GS1 Company Prefix, so with digits`));

const RULES = Object.freeze({
  '00': key('SSCC', 18),
  '01': key('GTIN', 14),
  10: text('lot', 1, 20),
  21: text('serial number', 1, 20),
  235: text('UPUI serial', 1, 28),
  253: both(13, key('GDTI', 13), text('GDTI serial', 0, 17)),
  254: text('GLN extension', 1, 20),
  255: both(13, key('SGCN', 13), text('SGCN serial', 0, 12, /^[0-9]*$/)),
  401: prefixed('GINC', 30),
  402: key('GSIN', 17),
  414: key('GLN', 13),
  417: key('GLN', 13),
  8003: v => v[0] !== '0' ? bad('GRAI starts with a 0') : both(13, key('GRAI', 13), text('GRAI serial', 0, 16))(v.slice(1)),
  8004: prefixed('GIAI', 30),
  8006: v => key('GTIN of the ITIP', 14)(v.slice(0, 14)) || (/^[0-9]{4}$/.test(v.slice(14)) && Number(v.slice(14, 16)) > 0 && Number(v.slice(14, 16)) <= Number(v.slice(16))
    ? null : bad('ITIP needs a piece number and a total after the GTIN, two digits each, and the piece cannot exceed the total')),
  8010: prefixed('CPI', 30, CSET39),
  8011: v => text('CPI serial', 1, 12, /^[0-9]*$/)(v) || (/^0./.test(v) ? bad('CPI serial has a leading zero') : null),
  8017: key('GSRNP', 18),
  8018: key('GSRN', 18),
});
const problemOf = (ai, value) => RULES[ai](value);

function fail(code, message) {
  throw new ProfileError('identifier', message, code);
}

// Every reader of a web address removes such a part, even in the form %2E.
const steps = value => /^\.{1,2}$/.test(value)
  ? bad('a value that is only "." or ".." cannot be written in a web address, because it is read there as a step between folders') : null;

function obey(parts) {
  for (const [ai, value] of parts) {
    const problem = problemOf(ai, value) || steps(value);
    if (problem) fail(problem.code, problem.reason);
  }
}

// GS1 Digital Link path values percent-encode everything outside this set.
function dlEncode(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, ch =>
    '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

function dlDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ProfileError('digitalLink', 'invalid percent-encoding', 'InvalidIdentifier');
  }
}

const linkOf = parts => ORIGIN + parts.map(([ai, value]) => '/' + ai + '/' + dlEncode(value)).join('');

// EPC URN component characters. Keep the subset used by the TDS URN syntax
// literal and percent-encode the rest so a round trip is deterministic.
function urnEncode(text) {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9!'()*+,\-.:;=_~]/.test(ch)
      ? ch
      : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

function urnDecode(value) {
  check(/^(?:[A-Za-z0-9!'()*+,\-.:;=_~]|%[0-9A-Fa-f]{2})+$/.test(value),
    'identifier', 'unexpected character in EPC URN component', 'InvalidIdentifier');
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ProfileError('identifier', 'invalid percent-encoding', 'InvalidIdentifier');
  }
}

function parseGcpLength(value) {
  const n = Number(value);
  check(Number.isSafeInteger(n) && n >= 6 && n <= 12, 'gcpLength', 'GCP length must be an integer from 6 to 12', 'InvalidIdentifier');
  return n;
}

function resolveGcp(cpDigits, options = {}) {
  if (options.gcpLength !== undefined && options.gcpLength !== null) return parseGcpLength(options.gcpLength);
  if (options.gcpTable && typeof options.gcpTable === 'object') {
    let best = null;
    for (const key of Object.keys(options.gcpTable)) {
      if (!/^\d{6,12}$/.test(key) || !cpDigits.startsWith(key)) continue;
      if (!best || key.length > best.length) best = key;
    }
    if (best) return parseGcpLength(options.gcpTable[best] ?? best.length);
  }
  fail('GcpLengthRequired', 'supply gcpLength (or a local gcpTable) to split the GS1 Company Prefix');
}

// How a scheme places the company prefix in the digits of its key.
//   lead  digits before the prefix (indicator of a GTIN, extension of an SSCC)
//   size  digits without the check digit; none when the reference is free text
//   more  the components after the reference, which go to `tail`
const LAYOUT = {
  sgtin: { lead: 1, size: 13, more: 1, tail: '21' },
  lgtin: { lead: 1, size: 13, more: 1, tail: '10' },
  upui: { lead: 1, size: 13, more: 1, tail: '235' },
  itip: { lead: 1, size: 13, more: 3, tail: '21' },
  sscc: { lead: 1, size: 17, more: 0 },
  gsrn: { lead: 0, size: 17, more: 0 },
  gsrnp: { lead: 0, size: 17, more: 0 },
  gsin: { lead: 0, size: 16, more: 0 },
  pgln: { lead: 0, size: 12, more: 0 },
  sgln: { lead: 0, size: 12, more: 1, tail: '254' },
  grai: { lead: 0, size: 12, more: 1, zero: '0' },
  gdti: { lead: 0, size: 12, more: 1 },
  sgcn: { lead: 0, size: 12, more: 1 },
  giai: { more: 0 },
  ginc: { more: 0 },
  cpi: { more: 1, tail: '8011' },
};
// CBV section 8.3.1 allows these patterns as the URN of an object class.
const PATTERNS = ['sgtin', 'upui', 'itip', 'grai', 'gdti', 'sgcn', 'cpi'];
const EXTENSION_NOTE = 'an EPC URN of a location always ends in its extension, and .0 means that there is none';

function parseUrn(urn) {
  const m = /^urn:epc:(id|class|idpat):([a-z]+):(.+)$/i.exec(urn);
  if (!m) fail('UnsupportedScheme', 'expected an EPC URN for one of the 16 supported schemes');
  const kind = m[1].toLowerCase(), scheme = m[2].toLowerCase(), pattern = kind === 'idpat';
  if (!Object.hasOwn(SCHEMES, scheme) || (kind === 'class') !== (scheme === 'lgtin') || (pattern && !PATTERNS.includes(scheme))) {
    fail('UnsupportedScheme', `unsupported EPC URN scheme: ${kind === 'id' ? '' : kind + ':'}${scheme}`);
  }
  const { size, more, tail, zero } = LAYOUT[scheme];
  // A serial number may itself contain dots.
  const all = m[3].split('.'), parts = all.slice(0, more + 1);
  if (all.length > more + 1) parts.push(all.slice(more + 1).join('.'));
  // The location without extension and the class of an asset, document or
  // coupon are often written with two components.
  const short = parts.length === 2 && ['sgln', 'grai', 'gdti', 'sgcn'].includes(scheme);
  if (parts.length !== more + 2 && !short) fail('InvalidIdentifier', `${scheme} needs ${more + 2} components separated by dots`);
  const [cp, ref, ...rest] = parts;
  if (!/^[0-9]{6,12}$/.test(cp)) fail('InvalidIdentifier', 'expected a GS1 Company Prefix of 6 to 12 numeric digits');
  let head;
  if (size) {
    if (!/^[0-9]*$/.test(ref) || cp.length + ref.length !== size) {
      fail('InvalidIdentifier', `expected ${size} numeric digits in company prefix and reference, found ${cp.length + ref.length} characters`);
    }
    head = (zero || '') + withCheckDigit(LAYOUT[scheme].lead ? ref[0] + cp + ref.slice(1) : cp + ref);
  } else {
    head = cp + urnDecode(ref);
  }
  if (scheme === 'itip') {
    const pieces = rest.splice(0, 2);
    if (!pieces.every(x => /^[0-9]{2}$/.test(x))) fail('InvalidIdentifier', 'expected 2 numeric digits for the piece and 2 for the total of an ITIP');
    head += pieces.join('');
  }
  if (pattern && rest[0] !== '*') fail('InvalidIdentifier', 'only the pattern for one whole class, which ends in .*, names an object class');
  const last = rest.length && !pattern ? urnDecode(rest[0]) : null;
  const [ai] = SCHEMES[scheme].ai;
  const pairs = last === null || (scheme === 'sgln' && last === '0') ? [[ai, head]] : tail ? [[ai, head], [tail, last]] : [[ai, head + last]];
  obey(pairs);
  return { scheme, pairs, urn: writeUrn(scheme, pairs, cp.length),
    ...(scheme === 'sgln' && short ? { notes: [EXTENSION_NOTE] } : {}) };
}

// The URN for the parts of a Digital Link, once the company prefix is known.
function writeUrn(scheme, pairs, gcpLength) {
  const { lead, size, tail, zero } = LAYOUT[scheme];
  const value = pairs[0][1].slice(zero ? 1 : 0);
  const cp = value.slice(lead || 0, (lead || 0) + gcpLength);
  if (cp.length !== gcpLength || !/^[0-9]+$/.test(cp)) fail('InvalidIdentifier', 'GCP length exceeds the company prefix region');
  let ref, last = tail ? pairs[1]?.[1] : undefined;
  if (size) {
    ref = value.slice(0, lead) + value.slice(lead + gcpLength, size);
    if (scheme === 'itip') ref += '.' + value.slice(14, 16) + '.' + value.slice(16, 18);
    else if (!tail && value.length > size + 1) last = value.slice(size + 1);
  } else {
    ref = urnEncode(value.slice(gcpLength));
    if (!ref) fail('InvalidIdentifier', 'the part after the company prefix is empty');
  }
  if (scheme === 'sgln') last ??= '0';
  if (!LAYOUT[scheme].more) return `urn:epc:id:${scheme}:${cp}.${ref}`;
  if (last === undefined) return `urn:epc:idpat:${scheme}:${cp}.${ref}.*`;
  return `urn:epc:${scheme === 'lgtin' ? 'class' : 'id'}:${scheme}:${cp}.${ref}.${urnEncode(last)}`;
}

const PRIMARY = ['00', '01', '253', '255', '401', '402', '414', '417', '8003', '8004', '8006', '8010', '8017', '8018'];
// Which key a qualifier belongs to: the "dlpkey" entries of the dictionary.
const QUALIFIES = { 10: ['01', '8006'], 21: ['01', '8006'], 22: ['01', '8006'], 235: ['01'], 254: ['414'],
  7040: ['414', '417', '8004'], 8011: ['8010'], 8019: ['8017', '8018'] };
// Keys without a check digit. Any text can follow these numbers in an address.
const LOOSE = ['401', '8004', '8010'];

// Names that earlier Digital Link versions allowed instead of the AI numbers.
const SHORT = { gtin: '01', itip: '8006', cpid: '8010', gln: '414', party: '417', gsrnp: '8017', gsrn: '8018', gcn: '255',
  sscc: '00', gdti: '253', ginc: '401', gsin: '402', grai: '8003', giai: '8004', cpv: '22', lot: '10', ser: '21' };
const numberOf = name => Object.hasOwn(SHORT, name) ? SHORT[name] : name;

// All other application identifiers of the GS1 Barcode Syntax Dictionary.
const DATE = /^(?:1[1-35-7]|7006)$/, MEASURE = /^3(?:1[0-6]|2\d|3[0-7]|4\d|5[0-7]|6\d)[0-5]$/;
const OTHERS = new RegExp('^(?:0[23]|20|24[0-3]|25[01]|30|37|39[0-3]\\d|394[0-3]|395[0-5]|40[03]|41[0-356]|42[0-7]|43[01]\\d|432[0-6]|433[0-3]|' +
  '700[1-57-9]|701[01]|702[0-3]|703\\d|7041|71[0-7]|723\\d|724[0-2]|725\\d|800[125789]|801[2-4]|8020|8026|8030|804[0-3]|811[0-2]|8200|9\\d)$');

// An application identifier and its value behind a key, or why it cannot be
// there. Two serials below a numbered company folder must never get one key,
// so nothing that names something else is passed over. A date (17) or a measure
// (3103) names nothing, and its value has a fixed form. Any other identifier
// may only follow a key that already names one thing: .../01/<GTIN>/30/1 and
// /30/2 may be two units.
function qualifierProblem(ai, k, v, named) {
  if (!/^\d{2,4}$/.test(k) || !v) return bad('expected each application identifier once, with a value');
  if (PRIMARY.includes(k)) return bad(`${k} starts another GS1 key and cannot qualify ${ai}`);
  if (Object.hasOwn(QUALIFIES, k) ? !QUALIFIES[k].includes(ai) : LOOSE.includes(ai)) return bad(`${k} does not qualify ${ai}`);
  if (Object.hasOwn(QUALIFIES, k)) return (Object.hasOwn(RULES, k) ? problemOf(k, v) : null) || steps(v);
  if (DATE.test(k)) return /^\d\d(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])$/.test(v) ? null : bad(`${k} needs a date of 6 digits`);
  if (MEASURE.test(k)) return /^\d{6}$/.test(v) ? null : bad(`${k} needs 6 digits`);
  if (!OTHERS.test(k)) return bad(`${k} is not a GS1 application identifier, so the address names something else`);
  return named ? steps(v) : bad(`${k} does not say which one is meant, and no serial number does`);
}

// Whether the key itself names one thing, not a class, a lot or a place.
const ONE = { 253: 13, 255: 13, 8003: 14 };
const namesOne = (ai, value, ais) => ['00', '402', '8017', '8018'].includes(ai) || value.length > ONE[ai] || ['21', '235', '254'].some(k => ais.includes(k));

// Whether an address of a company that cannot be read was meant to be a GS1
// Digital Link. Rooms, orders and process steps are not: 01 and 00 are common
// names of folders, so a long number behind them is not enough.
function meant(name, ai, written, value, ais) {
  if (name !== ai) return (LOOSE.includes(ai) ? /^\d{6}/ : ai === '01' ? /^\d{8}/ : /^\d{12}/).test(written);
  const qualified = ais.some(k => QUALIFIES[k]?.includes(ai));
  if (LOOSE.includes(ai)) return qualified && /^\d{6}/.test(value);
  if (!/^\d{12}/.test(written)) return false;
  if (!problemOf(ai, value) || qualified) return true;
  // Units of machine 402 are often numbered by date and time.
  if (!/^\d{13}/.test(written) || STAMP.test(written)) return false;
  return ai === '01' ? /^\d{13,14}$/.test(written) : ai !== '00' || /^\d{16,20}$/.test(value);
}
const STAMP = /^(?:20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d*|1[4-9]\d{11})$/;

// Whether a company put names of its own behind a key that is right in itself,
// such as /units/17, /2026/1 or /21/A1/info. That is no slip of the pen: the
// same address names the same thing each time.
const assigned = k => PRIMARY.includes(k) || Object.hasOwn(QUALIFIES, k) || DATE.test(k) || MEASURE.test(k) || OTHERS.test(k);
const ownNames = (ai, value, ais) => !problemOf(ai, value) && ais.some(k => !assigned(k));

/**
 * Find the GS1 key in a web address. A company may use its own domain, put its
 * own path in front of the key, and add a query string. That path may contain
 * numbers which look like a key, so the last one that is complete counts.
 *
 * { ai, value, qualifiers, home, at, before, url }, or { problem, home, near }.
 * at is the position of the key among the parts of the path. On a private
 * domain a value that breaks its rule may simply not be a GS1 identifier. On
 * id.gs1.org it is a broken one. near is the problem of an address on a private
 * domain that was probably meant to be one, and near.own is true when only the
 * names behind the key are the company's own.
 */
function readLink(address) {
  const url = new URL(address), home = /^id\.gs1\.org\.?$/i.test(url.hostname);
  let segments;
  try {
    // url.pathname has lost the parts "." and ".." and with them a serial.
    segments = address.replace(/^https?:\/*[^/?#]*/i, '').split(/[?#]/, 1)[0].split('/').slice(1).map(decodeURIComponent);
  } catch {
    return { home, problem: bad('invalid percent-encoding') };
  }
  if (segments.length > 1 && segments.at(-1) === '') {
    if (home) return { home, problem: bad('a GS1 Digital Link does not end in a slash') };
    segments.pop();
  }
  let problem = null, near = null;
  for (let i = home ? 0 : segments.length - 2; i >= 0 && i + 1 < segments.length; i--) {
    const ai = numberOf(segments[i]), rest = segments.slice(i + 2), ais = rest.filter((_, j) => j % 2 === 0).map(numberOf);
    if (!PRIMARY.includes(ai)) continue;
    const short = ai === '01' && /^(?:\d{8}|\d{12,13})$/.test(segments[i + 1]);
    const value = short ? segments[i + 1].padStart(14, '0') : segments[i + 1];
    const qualifiers = {};
    let wrong = problemOf(ai, value);
    // Room 401 or an order number is no key. A company prefix has 6 digits or more.
    if (!wrong && !home && LOOSE.includes(ai) && !/^\d{6}/.test(value)) wrong = bad('a GS1 Company Prefix has 6 to 12 digits');
    if (!wrong && rest.length % 2) wrong = bad('expected a value after each application identifier in the path');
    for (let j = 0; j < rest.length && !wrong; j += 2) {
      const [k, v] = [ais[j / 2], rest[j + 1]];
      wrong = k in qualifiers ? bad('expected each application identifier once, with a value') : qualifierProblem(ai, k, v, namesOne(ai, value, ais));
      qualifiers[k] = v;
    }
    if (!wrong) return { ai, value, qualifiers, home, at: i, before: segments.slice(0, i).join('/'), url };
    problem ||= wrong;
    if (!home && meant(segments[i], ai, segments[i + 1], value, ais)) near ||= { ...wrong, own: ownNames(ai, value, ais) };
  }
  return { home, near, problem: problem || bad(home ? 'unsupported or malformed GS1 Digital Link path' : 'no GS1 key in this web address', home ? 'UnsupportedScheme' : 'UnsupportedDomain') };
}

const BY_AI = Object.fromEntries(Object.entries(SCHEMES).filter(([, s]) => s.ai.length === 1).map(([scheme, s]) => [s.ai[0], scheme]));

function parseDigitalLink(value) {
  if (typeof value !== 'string' || !URL.canParse(value) || !/^https?:\/\//i.test(value)) {
    fail('InvalidIdentifier', 'expected an absolute GS1 Digital Link URL');
  }
  const link = readLink(value);
  if (link.problem) fail(link.problem.code, link.problem.reason);
  const { ai, qualifiers, url, home, before } = link;
  if (url.username || url.password || (home && url.port)) fail('InvalidIdentifier', 'a GS1 Digital Link has no user name, and id.gs1.org no port');
  // The finest level names the object. CBV section 8.9.2 rule 17 has the same order.
  const [scheme, finer] = ai === '01' ? ('21' in qualifiers ? ['sgtin', '21'] : '235' in qualifiers ? ['upui', '235'] : '10' in qualifiers ? ['lgtin', '10'] : ['sgtin'])
    : ai === '414' ? ['sgln', '254'] : ai === '8006' ? ['itip', '21'] : ai === '8010' ? ['cpi', '8011'] : [BY_AI[ai]];
  const pairs = [[ai, link.value]];
  if (finer && finer in qualifiers && !(ai === '414' && qualifiers[254] === '0')) pairs.push([finer, qualifiers[finer]]);
  const dropped = [
    ...(home ? [] : [{ part: 'domain', value: url.host }]),
    ...(before ? [{ part: 'path', value: before }] : []),
    ...Object.entries(qualifiers).filter(([k]) => k !== finer).map(([k, v]) => ({ part: 'AI ' + k, value: v })),
    ...(url.search ? [{ part: 'query', value: url.search.slice(1) }] : []),
    ...(url.hash ? [{ part: 'fragment', value: url.hash.slice(1) }] : []),
  ];
  return { scheme, pairs, digitalLink: linkOf(pairs), dropped, checkDigit: LOOSE.includes(ai) ? 'none-in-this-key' : 'valid' };
}

const levelOf = urn => urn.startsWith('urn:epc:id:') ? 'id' : 'class';
// What the canonical identifier does not say any more.
const leftOut = dropped => dropped.length ? { dropped, notes: ['dropped is not part of the identifier. Keep it elsewhere if you need it'] } : {};

function toDigitalLink(value) {
  const { scheme, pairs, urn, notes } = parseUrn(String(value));
  return {
    ok: true,
    input: value,
    inputKind: 'epc-urn',
    ...SCHEMES[scheme],
    level: levelOf(urn),
    scheme,
    urn,
    digitalLink: linkOf(pairs),
    checkDigit: 'not-present-in-urn',
    ...(notes ? { notes } : {}),
  };
}

function toUrn(value, options = {}) {
  const { scheme, pairs, digitalLink, dropped, checkDigit: digit } = parseDigitalLink(value);
  const { lead = 0, size, zero } = LAYOUT[scheme];
  const digits = pairs[0][1].slice(zero ? 1 : 0);
  const gcpLength = resolveGcp(digits.slice(lead, size), options);
  const urn = writeUrn(scheme, pairs, gcpLength);
  return {
    ok: true,
    input: value,
    inputKind: 'digital-link',
    ...SCHEMES[scheme],
    level: levelOf(urn),
    scheme,
    urn,
    digitalLink,
    checkDigit: digit,
    gcpLength,
    ...leftOut(dropped),
  };
}

function inspectIdentifier(value, options = {}) {
  if (typeof value !== 'string' || !value) {
    return { ok: false, code: 'InvalidIdentifier', reason: 'expected a non-empty identifier' };
  }
  const urn = /^urn:epc:/i.test(value);
  try {
    if (!urn) return toUrn(value, options);
    const out = toDigitalLink(value);
    return { ...out, urn: value, canonicalUrn: out.urn };
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    if (e.code === 'GcpLengthRequired') {
      const { digitalLink, dropped, checkDigit: digit } = parseDigitalLink(value);
      return { ok: true, input: value, inputKind: 'digital-link', digitalLink,
        checkDigit: digit, gcpLengthRequired: true, code: e.code, reason: e.message, ...leftOut(dropped) };
    }
    return { ok: false, inputKind: urn ? 'epc-urn' : 'digital-link', code: e.code || 'InvalidIdentifier', reason: e.message };
  }
}

// A value that is already in the wanted form comes back in its canonical spelling.
function translate(value, { to, gcpLength, gcpTable } = {}) {
  check(to === 'dl' || to === 'urn', 'to', 'expected dl or urn', 'InvalidInput');
  if (/^urn:/i.test(value)) return toDigitalLink(value);
  if (to === 'urn') return toUrn(value, { gcpLength, gcpTable });
  const { scheme, digitalLink, dropped, checkDigit: digit } = parseDigitalLink(value);
  return { ok: true, input: value, inputKind: 'digital-link', ...SCHEMES[scheme], scheme, digitalLink, checkDigit: digit, ...leftOut(dropped) };
}

module.exports = {
  ORIGIN,
  SCHEMES,
  RULES,
  PRIMARY,
  numberOf,
  problemOf,
  readLink,
  checkDigit,
  withCheckDigit,
  validCheckDigit,
  toDigitalLink,
  toUrn,
  translate,
  inspectIdentifier,
  dlEncode,
  dlDecode,
  urnEncode,
  urnDecode,
  schemes: () => Object.entries(SCHEMES).map(([scheme, meta]) => ({ scheme, ...meta })),
};
