'use strict';

// Offline EPC URN <-> GS1 Digital Link Web URI converter for the 16
// identifier schemes used by EPCIS 2.0. No network calls and no external
// registry: a Digital Link -> URN conversion needs the GS1 Company Prefix
// length (gcpLength) or a local prefix table supplied by the caller.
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

function digits(value, path) {
  check(/^\d+$/.test(value), path, 'expected numeric component', 'InvalidIdentifier');
  return value;
}

function text(value, path, max = 30) {
  const decoded = urnDecode(value);
  check(decoded.length >= 1 && decoded.length <= max, path, 'unexpected identifier component length', 'InvalidIdentifier');
  return decoded;
}

function checkLength(total, expected, path) {
  check(total === expected, path, `expected ${expected} numeric digits`, 'InvalidIdentifier');
}

function fail(code, message) {
  throw new ProfileError('identifier', message, code);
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

function splitGcp(baseDigits, cpStart, cpEnd, options) {
  const region = baseDigits.slice(cpStart, cpEnd);
  const gcpLength = resolveGcp(region, options);
  check(gcpLength <= region.length, 'gcpLength', 'GCP length exceeds the company prefix region', 'InvalidIdentifier');
  return {
    gcpLength,
    cp: baseDigits.slice(cpStart, cpStart + gcpLength),
    rest: baseDigits.slice(cpStart + gcpLength, cpEnd),
  };
}

function parseUrn(urn) {
  const lgtin = /^urn:epc:class:lgtin:([^.]+)\.([^.]+)\.(.+)$/i.exec(urn);
  if (lgtin) {
    const [, cp, ref, lot] = lgtin;
    digits(cp, 'epc'); digits(ref, 'epc');
    checkLength(cp.length + ref.length, 13, 'lgtin');
    const gtin13 = ref[0] + cp + ref.slice(1);
    const gtin14 = withCheckDigit(gtin13);
    return { scheme: 'lgtin', level: 'class', cp, ref, tail: text(lot, 'lot'),
      digitalLink: `${ORIGIN}/01/${gtin14}/10/${dlEncode(urnDecode(lot))}`,
      canonicalUrn: `urn:epc:class:lgtin:${cp}.${ref}.${urnEncode(urnDecode(lot))}` };
  }
  const m = /^urn:epc:id:([a-z]+):(.+)$/i.exec(urn);
  if (!m) fail('UnsupportedScheme', 'expected an EPC URN for one of the 16 supported schemes');
  const scheme = m[1].toLowerCase();
  if (!Object.hasOwn(SCHEMES, scheme) || scheme === 'lgtin') {
    fail('UnsupportedScheme', `unsupported EPC URN scheme: ${scheme}`);
  }
  const parts = m[2].split('.');
  const [cp, ref, third, fourth, fifth] = parts;
  const need = (n) => check(parts.length >= n && parts.slice(0, n).every(x => x.length >= 0),
    'identifier', `unexpected EPC URN component count for ${scheme}`, 'InvalidIdentifier');
  let result;
  switch (scheme) {
    case 'sgtin':
    case 'upui': {
      need(3);
      check(parts.length === 3, 'identifier', `${scheme} needs 3 components`, 'InvalidIdentifier');
      digits(cp, 'sgtin'); digits(ref, 'sgtin');
      checkLength(cp.length + ref.length, 13, scheme);
      const gtin14 = withCheckDigit(ref[0] + cp + ref.slice(1));
      const serial = text(third, 'serial');
      const ai = scheme === 'sgtin' ? '21' : '235';
      result = { scheme, level: 'id', cp, ref, tail: serial,
        digitalLink: `${ORIGIN}/01/${gtin14}/${ai}/${dlEncode(serial)}`,
        canonicalUrn: `urn:epc:id:${scheme}:${cp}.${ref}.${urnEncode(serial)}` };
      break;
    }
    case 'sscc': {
      check(parts.length === 2, 'identifier', 'sscc needs 2 components', 'InvalidIdentifier');
      digits(cp, 'sscc'); digits(ref, 'sscc');
      checkLength(cp.length + ref.length, 17, 'sscc');
      const sscc18 = withCheckDigit(ref[0] + cp + ref.slice(1));
      result = { scheme, level: 'id', cp, ref,
        digitalLink: `${ORIGIN}/00/${sscc18}`,
        canonicalUrn: `urn:epc:id:sscc:${cp}.${ref}` };
      break;
    }
    case 'sgln': {
      check(parts.length === 2 || parts.length === 3, 'identifier', 'sgln needs 2 or 3 components', 'InvalidIdentifier');
      digits(cp, 'sgln'); check(/^\d*$/.test(ref), 'sgln', 'expected numeric component', 'InvalidIdentifier');
      checkLength(cp.length + ref.length, 12, 'sgln');
      const gln13 = withCheckDigit(cp + ref);
      const ext = parts.length === 3 ? text(parts[2], 'sgln extension') : null;
      const suffix = ext !== null && ext !== '0' ? `/254/${dlEncode(ext)}` : '';
      result = { scheme, level: 'id', cp, ref, tail: ext,
        digitalLink: `${ORIGIN}/414/${gln13}${suffix}`,
        canonicalUrn: `urn:epc:id:sgln:${cp}.${ref}${parts.length === 3 ? '.' + urnEncode(ext) : ''}` };
      break;
    }
    case 'pgln': {
      check(parts.length === 2, 'identifier', 'pgln needs 2 components', 'InvalidIdentifier');
      digits(cp, 'pgln'); digits(ref, 'pgln');
      checkLength(cp.length + ref.length, 12, 'pgln');
      const gln13 = withCheckDigit(cp + ref);
      result = { scheme, level: 'id', cp, ref,
        digitalLink: `${ORIGIN}/417/${gln13}`,
        canonicalUrn: `urn:epc:id:pgln:${cp}.${ref}` };
      break;
    }
    case 'grai': {
      check(parts.length === 2 || parts.length === 3, 'identifier', 'grai needs 2 or 3 components', 'InvalidIdentifier');
      digits(cp, 'grai'); check(/^\d*$/.test(ref), 'grai', 'expected numeric component', 'InvalidIdentifier');
      checkLength(cp.length + ref.length, 12, 'grai');
      const base = '0' + withCheckDigit(cp + ref);
      const serial = parts.length === 3 ? text(parts[2], 'grai serial') : '';
      result = { scheme, level: 'id', cp, ref, tail: serial || null,
        digitalLink: `${ORIGIN}/8003/${base}${serial ? dlEncode(serial) : ''}`,
        canonicalUrn: `urn:epc:id:grai:${cp}.${ref}${parts.length === 3 ? '.' + urnEncode(serial) : ''}` };
      break;
    }
    case 'giai': {
      check(parts.length === 2, 'identifier', 'giai needs 2 components', 'InvalidIdentifier');
      digits(cp, 'giai');
      const refText = text(ref, 'giai asset reference');
      result = { scheme, level: 'id', cp, ref: refText,
        digitalLink: `${ORIGIN}/8004/${cp}${dlEncode(refText)}`,
        canonicalUrn: `urn:epc:id:giai:${cp}.${urnEncode(refText)}` };
      break;
    }
    case 'gsrn':
    case 'gsrnp': {
      check(parts.length === 2, 'identifier', `${scheme} needs 2 components`, 'InvalidIdentifier');
      digits(cp, scheme); digits(ref, scheme);
      checkLength(cp.length + ref.length, 17, scheme);
      const code = withCheckDigit(cp + ref);
      result = { scheme, level: 'id', cp, ref,
        digitalLink: `${ORIGIN}/${scheme === 'gsrn' ? '8018' : '8017'}/${code}`,
        canonicalUrn: `urn:epc:id:${scheme}:${cp}.${ref}` };
      break;
    }
    case 'gdti': {
      check(parts.length === 2 || parts.length === 3, 'identifier', 'gdti needs 2 or 3 components', 'InvalidIdentifier');
      digits(cp, 'gdti'); check(/^\d*$/.test(ref), 'gdti', 'expected numeric component', 'InvalidIdentifier');
      checkLength(cp.length + ref.length, 12, 'gdti');
      const base = withCheckDigit(cp + ref);
      const serial = parts.length === 3 ? text(parts[2], 'gdti serial') : '';
      result = { scheme, level: 'id', cp, ref, tail: serial || null,
        digitalLink: `${ORIGIN}/253/${base}${serial ? dlEncode(serial) : ''}`,
        canonicalUrn: `urn:epc:id:gdti:${cp}.${ref}${parts.length === 3 ? '.' + urnEncode(serial) : ''}` };
      break;
    }
    case 'cpi': {
      check(parts.length === 3, 'identifier', 'cpi needs 3 components', 'InvalidIdentifier');
      digits(cp, 'cpi');
      const part = text(ref, 'cpi component part');
      const serial = text(third, 'cpi serial');
      result = { scheme, level: 'id', cp, ref: part, tail: serial,
        digitalLink: `${ORIGIN}/8010/${cp}${dlEncode(part)}/8011/${dlEncode(serial)}`,
        canonicalUrn: `urn:epc:id:cpi:${cp}.${urnEncode(part)}.${urnEncode(serial)}` };
      break;
    }
    case 'sgcn': {
      check(parts.length === 2 || parts.length === 3, 'identifier', 'sgcn needs 2 or 3 components', 'InvalidIdentifier');
      digits(cp, 'sgcn'); check(/^\d*$/.test(ref), 'sgcn', 'expected numeric component', 'InvalidIdentifier');
      checkLength(cp.length + ref.length, 12, 'sgcn');
      const base = withCheckDigit(cp + ref);
      const serial = parts.length === 3 ? text(parts[2], 'sgcn serial') : '';
      result = { scheme, level: 'id', cp, ref, tail: serial || null,
        digitalLink: `${ORIGIN}/255/${base}${serial ? dlEncode(serial) : ''}`,
        canonicalUrn: `urn:epc:id:sgcn:${cp}.${ref}${parts.length === 3 ? '.' + urnEncode(serial) : ''}` };
      break;
    }
    case 'ginc': {
      check(parts.length === 2, 'identifier', 'ginc needs 2 components', 'InvalidIdentifier');
      digits(cp, 'ginc');
      const refText = text(ref, 'ginc reference');
      result = { scheme, level: 'id', cp, ref: refText,
        digitalLink: `${ORIGIN}/401/${cp}${dlEncode(refText)}`,
        canonicalUrn: `urn:epc:id:ginc:${cp}.${urnEncode(refText)}` };
      break;
    }
    case 'gsin': {
      check(parts.length === 2, 'identifier', 'gsin needs 2 components', 'InvalidIdentifier');
      digits(cp, 'gsin'); digits(ref, 'gsin');
      checkLength(cp.length + ref.length, 16, 'gsin');
      const code = withCheckDigit(cp + ref);
      result = { scheme, level: 'id', cp, ref,
        digitalLink: `${ORIGIN}/402/${code}`,
        canonicalUrn: `urn:epc:id:gsin:${cp}.${ref}` };
      break;
    }
    case 'itip': {
      check(parts.length === 5, 'identifier', 'itip needs 5 components', 'InvalidIdentifier');
      digits(cp, 'itip'); digits(ref, 'itip'); digits(third, 'itip piece'); digits(fourth, 'itip total');
      checkLength(cp.length + ref.length, 13, 'itip');
      checkLength(third.length, 2, 'itip piece');
      checkLength(fourth.length, 2, 'itip total');
      const gtin14 = withCheckDigit(ref[0] + cp + ref.slice(1));
      const serial = text(fifth, 'itip serial');
      result = { scheme, level: 'id', cp, ref, tail: serial,
        digitalLink: `${ORIGIN}/8006/${gtin14}${third}${fourth}/21/${dlEncode(serial)}`,
        canonicalUrn: `urn:epc:id:itip:${cp}.${ref}.${third}.${fourth}.${urnEncode(serial)}` };
      break;
    }
    default:
      fail('UnsupportedScheme', `unsupported EPC URN scheme: ${scheme}`);
  }
  return result;
}

function parseDigitalLink(uri, options = {}) {
  let url;
  try { url = new URL(uri); }
  catch { fail('InvalidIdentifier', 'expected an absolute GS1 Digital Link URL'); }
  check(/^https?:$/.test(url.protocol) && url.hostname === 'id.gs1.org' && !url.port &&
    !url.username && !url.password && !url.search && !url.hash,
  'digitalLink', 'expected canonical https://id.gs1.org/<AI>/<value> without query or fragment', 'UnsupportedDomain');
  check(uri.startsWith('https://id.gs1.org/'), 'digitalLink',
    'expected canonical https://id.gs1.org/<AI>/<value>', 'InvalidIdentifier');
  check(!/\/\//.test(url.pathname.slice(1)) && !url.pathname.endsWith('/'), 'digitalLink',
    'unexpected empty path segment', 'InvalidIdentifier');
  const segments = url.pathname.slice(1).split('/').map(dlDecode);
  const ai = key => segments[0] === key ? segments[1] : null;
  const pair = (index, key) => segments[index] === key ? segments[index + 1] : null;
  let scheme, result;
  if (segments.length === 2 && ai('00')) {
    const digits18 = digits(ai('00'), 'sscc');
    checkLength(digits18.length, 18, 'sscc');
    check(validCheckDigit(digits18), 'sscc', 'invalid GS1 check digit', 'CheckDigitMismatch');
    scheme = 'sscc';
    const base17 = digits18.slice(0, 17);
    const ext = base17[0];
    const { cp, rest } = splitGcp(base17, 1, 17, options);
    check(rest.length >= 1, 'sscc', 'SSCC serial reference is empty', 'InvalidIdentifier');
    result = { scheme, level: 'id', urn: `urn:epc:id:sscc:${cp}.${ext}${rest}`, digitalLink: uri,
      gcpLength: resolveGcpInfo(base17.slice(1), options) };
  } else if (segments[0] === '01' && segments.length === 4 && pair(2, '21')) {
    const gtin14 = digits(ai('01'), 'sgtin');
    checkLength(gtin14.length, 14, 'sgtin');
    check(validCheckDigit(gtin14), 'sgtin', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const serial = pair(2, '21');
    check(serial.length >= 1 && serial.length <= 20, 'sgtin', 'serial number length out of range', 'InvalidIdentifier');
    const base13 = gtin14.slice(0, 13);
    const { cp, rest } = splitGcp(base13, 1, 13, options);
    scheme = 'sgtin';
    result = { scheme, level: 'id', urn: `urn:epc:id:sgtin:${cp}.${base13[0]}${rest}.${urnEncode(serial)}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base13.slice(1), options) };
  } else if (segments[0] === '01' && segments.length === 4 && pair(2, '10')) {
    const gtin14 = digits(ai('01'), 'lgtin');
    checkLength(gtin14.length, 14, 'lgtin');
    check(validCheckDigit(gtin14), 'lgtin', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const lot = pair(2, '10');
    check(lot.length >= 1 && lot.length <= 20, 'lgtin', 'lot length out of range', 'InvalidIdentifier');
    const base13 = gtin14.slice(0, 13);
    const { cp, rest } = splitGcp(base13, 1, 13, options);
    scheme = 'lgtin';
    result = { scheme, level: 'class', urn: `urn:epc:class:lgtin:${cp}.${base13[0]}${rest}.${urnEncode(lot)}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base13.slice(1), options) };
  } else if (segments[0] === '01' && segments.length === 4 && pair(2, '235')) {
    const gtin14 = digits(ai('01'), 'upui');
    checkLength(gtin14.length, 14, 'upui');
    check(validCheckDigit(gtin14), 'upui', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const serial = pair(2, '235');
    check(serial.length >= 1, 'upui', 'UPUI serial is empty', 'InvalidIdentifier');
    const base13 = gtin14.slice(0, 13);
    const { cp, rest } = splitGcp(base13, 1, 13, options);
    scheme = 'upui';
    result = { scheme, level: 'id', urn: `urn:epc:id:upui:${cp}.${base13[0]}${rest}.${urnEncode(serial)}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base13.slice(1), options) };
  } else if (segments[0] === '414' && (segments.length === 2 || (segments.length === 4 && pair(2, '254')))) {
    const gln13 = digits(ai('414'), 'sgln');
    checkLength(gln13.length, 13, 'sgln');
    check(validCheckDigit(gln13), 'sgln', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base12 = gln13.slice(0, 12);
    const { cp, rest } = splitGcp(base12, 0, 12, options);
    const ext = pair(2, '254');
    scheme = 'sgln';
    result = { scheme, level: 'id',
      urn: `urn:epc:id:sgln:${cp}.${rest}${ext !== null ? '.' + urnEncode(ext) : ''}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base12, options) };
  } else if (segments.length === 2 && ai('417')) {
    const gln13 = digits(ai('417'), 'pgln');
    checkLength(gln13.length, 13, 'pgln');
    check(validCheckDigit(gln13), 'pgln', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base12 = gln13.slice(0, 12);
    const { cp, rest } = splitGcp(base12, 0, 12, options);
    scheme = 'pgln';
    result = { scheme, level: 'id', urn: `urn:epc:id:pgln:${cp}.${rest}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base12, options) };
  } else if (segments.length === 2 && ai('8003')) {
    const value = ai('8003');
    check(value.length >= 14 && value[0] === '0', 'grai', 'GRAI value needs a leading 0 and 14-digit base', 'InvalidIdentifier');
    const baseDigits = value.slice(1, 14);
    check(validCheckDigit(baseDigits), 'grai', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base12 = baseDigits.slice(0, 12);
    const { cp, rest } = splitGcp(base12, 0, 12, options);
    const serial = value.slice(14);
    check(serial.length <= 16, 'grai', 'GRAI serial too long', 'InvalidIdentifier');
    scheme = 'grai';
    result = { scheme, level: 'id', urn: `urn:epc:id:grai:${cp}.${rest}${serial ? '.' + urnEncode(serial) : ''}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base12, options) };
  } else if (segments.length === 2 && ai('8004')) {
    const value = ai('8004');
    check(value.length >= 7, 'giai', 'GIAI value is too short', 'InvalidIdentifier');
    const { cp, rest } = splitGcp(value, 0, value.length, options);
    check(rest.length >= 1, 'giai', 'GIAI asset reference is empty', 'InvalidIdentifier');
    scheme = 'giai';
    result = { scheme, level: 'id', urn: `urn:epc:id:giai:${cp}.${urnEncode(rest)}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(value, options) };
  } else if (segments.length === 2 && (ai('8017') || ai('8018'))) {
    const key = segments[0], value = segments[1];
    scheme = key === '8017' ? 'gsrnp' : 'gsrn';
    check(/^\d{18}$/.test(value), scheme, 'expected 18 numeric digits', 'InvalidIdentifier');
    check(validCheckDigit(value), scheme, 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base17 = value.slice(0, 17);
    const { cp, rest } = splitGcp(base17, 0, 17, options);
    check(rest.length >= 1, scheme, 'service reference is empty', 'InvalidIdentifier');
    result = { scheme, level: 'id', urn: `urn:epc:id:${scheme}:${cp}.${rest}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base17, options) };
  } else if (segments.length === 2 && ai('253')) {
    const value = ai('253');
    check(value.length >= 13, 'gdti', 'GDTI value needs at least a 13-digit base', 'InvalidIdentifier');
    const base13 = value.slice(0, 13);
    check(validCheckDigit(base13), 'gdti', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base12 = base13.slice(0, 12);
    const { cp, rest } = splitGcp(base12, 0, 12, options);
    const serial = value.slice(13);
    scheme = 'gdti';
    result = { scheme, level: 'id', urn: `urn:epc:id:gdti:${cp}.${rest}${serial ? '.' + urnEncode(serial) : ''}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base12, options) };
  } else if (segments[0] === '8010' && ((segments.length === 2) || (segments.length === 4 && pair(2, '8011')))) {
    const cpiValue = ai('8010');
    check(cpiValue.length >= 7, 'cpi', 'CPI value is too short', 'InvalidIdentifier');
    const serial = pair(2, '8011');
    check(serial !== null && serial.length >= 1, 'cpi', 'CPI requires /8011/<serial>', 'InvalidIdentifier');
    const { cp, rest } = splitGcp(cpiValue, 0, cpiValue.length, options);
    check(rest.length >= 1, 'cpi', 'CPI component part is empty', 'InvalidIdentifier');
    scheme = 'cpi';
    result = { scheme, level: 'id', urn: `urn:epc:id:cpi:${cp}.${urnEncode(rest)}.${urnEncode(serial)}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(cpiValue, options) };
  } else if (segments.length === 2 && ai('255')) {
    const value = ai('255');
    check(value.length >= 13, 'sgcn', 'SGCN value needs at least 13 digits', 'InvalidIdentifier');
    const base13 = value.slice(0, 13);
    check(/^\d{13}$/.test(base13), 'sgcn', 'expected numeric SGCN base', 'InvalidIdentifier');
    check(validCheckDigit(base13), 'sgcn', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base12 = base13.slice(0, 12);
    const { cp, rest } = splitGcp(base12, 0, 12, options);
    const serial = value.slice(13);
    check(serial.length <= 17, 'sgcn', 'SGCN serial too long', 'InvalidIdentifier');
    scheme = 'sgcn';
    result = { scheme, level: 'id', urn: `urn:epc:id:sgcn:${cp}.${rest}${serial ? '.' + urnEncode(serial) : ''}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base12, options) };
  } else if (segments.length === 2 && ai('401')) {
    const value = ai('401');
    check(value.length >= 7, 'ginc', 'GINC value is too short', 'InvalidIdentifier');
    const { cp, rest } = splitGcp(value, 0, value.length, options);
    check(rest.length >= 1, 'ginc', 'GINC reference is empty', 'InvalidIdentifier');
    scheme = 'ginc';
    result = { scheme, level: 'id', urn: `urn:epc:id:ginc:${cp}.${urnEncode(rest)}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(value, options) };
  } else if (segments.length === 2 && ai('402')) {
    const value = ai('402');
    check(/^\d{17}$/.test(value), 'gsin', 'expected 17 numeric digits', 'InvalidIdentifier');
    check(validCheckDigit(value), 'gsin', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base16 = value.slice(0, 16);
    const { cp, rest } = splitGcp(base16, 0, 16, options);
    check(rest.length >= 1, 'gsin', 'GSIN serial reference is empty', 'InvalidIdentifier');
    scheme = 'gsin';
    result = { scheme, level: 'id', urn: `urn:epc:id:gsin:${cp}.${rest}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base16, options) };
  } else if (segments[0] === '8006' && segments.length === 4 && pair(2, '21')) {
    const value = ai('8006');
    check(/^\d{18}$/.test(value), 'itip', 'ITIP needs an 18-digit value', 'InvalidIdentifier');
    const gtin14 = value.slice(0, 14);
    check(validCheckDigit(gtin14), 'itip', 'invalid GS1 check digit', 'CheckDigitMismatch');
    const base13 = gtin14.slice(0, 13);
    const { cp, rest } = splitGcp(base13, 1, 13, options);
    const serial = pair(2, '21');
    check(serial.length >= 1 && serial.length <= 20, 'itip', 'ITIP serial length out of range', 'InvalidIdentifier');
    scheme = 'itip';
    result = { scheme, level: 'id',
      urn: `urn:epc:id:itip:${cp}.${base13[0]}${rest}.${value.slice(14, 16)}.${value.slice(16, 18)}.${urnEncode(serial)}`,
      digitalLink: uri, gcpLength: resolveGcpInfo(base13.slice(1), options) };
  } else {
    fail('UnsupportedScheme', 'unsupported or malformed GS1 Digital Link path');
  }
  return { ...result, scheme, ...SCHEMES[scheme] };
}

function resolveGcpInfo(cpDigits, options) {
  const resolved = resolveGcp(cpDigits, options);
  return resolved;
}

function parseUrnWithOptions(urn) {
  const parsed = parseUrn(urn);
  if (!parsed) fail('InvalidIdentifier', 'unrecognised EPC URN');
  return parsed;
}

function toDigitalLink(value) {
  const parsed = parseUrnWithOptions(value);
  return {
    ok: true,
    input: value,
    inputKind: 'epc-urn',
    ...SCHEMES[parsed.scheme],
    scheme: parsed.scheme,
    urn: parsed.canonicalUrn,
    digitalLink: parsed.digitalLink,
    checkDigit: 'not-present-in-urn',
  };
}

function toUrn(value, options = {}) {
  const parsed = parseDigitalLink(value, options);
  return {
    ok: true,
    input: value,
    inputKind: 'digital-link',
    ...SCHEMES[parsed.scheme],
    scheme: parsed.scheme,
    urn: parsed.urn,
    digitalLink: parsed.digitalLink,
    checkDigit: 'valid',
    gcpLength: parsed.gcpLength,
  };
}

function inspectIdentifier(value, options = {}) {
  if (typeof value !== 'string' || !value) {
    return { ok: false, code: 'InvalidIdentifier', reason: 'expected a non-empty identifier' };
  }
  if (/^urn:epc:/i.test(value)) {
    try {
      const out = toDigitalLink(value);
      return { ...out, urn: value, canonicalUrn: out.urn };
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      return { ok: false, inputKind: 'epc-urn', code: e.code || 'InvalidIdentifier', reason: e.message };
    }
  }
  try {
    const parsed = parseDigitalLink(value, options);
    return { ok: true, input: value, inputKind: 'digital-link', ...SCHEMES[parsed.scheme],
      scheme: parsed.scheme, level: parsed.level, urn: parsed.urn, digitalLink: value,
      checkDigit: 'valid', gcpLength: parsed.gcpLength };
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    if (e.code === 'GcpLengthRequired') return { ok: true, input: value, inputKind: 'digital-link',
      checkDigit: 'valid', gcpLengthRequired: true, code: e.code, reason: e.message };
    return { ok: false, inputKind: 'digital-link', code: e.code || 'InvalidIdentifier', reason: e.message };
  }
}

function translate(value, { to, gcpLength, gcpTable } = {}) {
  check(to === 'dl' || to === 'urn', 'to', 'expected dl or urn', 'InvalidInput');
  if (to === 'dl') return toDigitalLink(value);
  return toUrn(value, { gcpLength, gcpTable });
}

module.exports = {
  ORIGIN,
  SCHEMES,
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
