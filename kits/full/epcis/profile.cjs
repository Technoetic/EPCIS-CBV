'use strict';

const { isDeepStrictEqual } = require('node:util');

// Compact names in the EPCIS 2.0.1 context. verify-standards.py checks
// every set against the digest-pinned public context. Never dereference input.
const PINNED = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const CANONICAL = 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld';
const { CBV, TERMS, lookup } = require('./cbv/catalog.cjs');
const OFFSET = /^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/;
const TYPES = ['ObjectEvent', 'AggregationEvent', 'TransactionEvent', 'TransformationEvent', 'AssociationEvent'];

class ProfileError extends Error {
  constructor(path, reason, code = 'InvalidInput') {
    super(path + ' — ' + reason);
    this.code = code;
    this.path = path;
    this.reason = reason;
  }
}

function check(ok, path, reason, code) {
  if (!ok) throw new ProfileError(path, reason, code);
}

// Whether two parsed files say the same. JSON has one zero: a copy of -0.0
// that passed through another program says 0, and RFC 8785 signs both as 0.
function sameContent(a, b) {
  const written = value => JSON.parse(JSON.stringify(value) ?? null);
  return isDeepStrictEqual(a, b) || isDeepStrictEqual(written(a), written(b));
}

function object(value, path) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), path, 'expected an object');
  return value;
}

function list(value, path, min = 0) {
  check(Array.isArray(value) && value.length >= min, path, min ? 'expected a non-empty array' : 'expected an array');
  return value;
}

function distinct(values, path) {
  check(new Set(values).size === values.length, path, 'duplicate list member');
  return values;
}

function instant(value, path = 'time') {
  // JS Date rounds to milliseconds and normalizes invalid calendar dates.
  // Validate the civil day first and compare using signed epoch microseconds.
  const m = typeof value === 'string' && /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  check(m && !value.startsWith('0000') && (m[6] === 'Z' || OFFSET.test(m[6])) &&
    Number.isFinite(Date.parse(value)) && new Date(m[1]).toISOString().slice(0, 10) === m[1],
  path, 'expected a real date and time with an explicit offset');
  check(!(m[5]?.length > 6), path, 'the standard allows any number of fraction digits, but this version reads up to 6. If you write the document, use 6 or fewer', 'Unsupported');
  return BigInt(Date.parse(value)) * 1000n + BigInt((m[5] || '').padEnd(6, '0').slice(3));
}

function byTime(a, b) {
  const diff = instant(a.eventTime) - instant(b.eventTime);
  return diff < 0n ? -1 : diff > 0n ? 1 : a.eventID < b.eventID ? -1 : a.eventID > b.eventID ? 1 :
    Number(!!a.errorDeclaration) - Number(!!b.errorDeclaration);
}

function modulus10(digits) {
  let sum = 0;
  for (let i = digits.length - 1, weight = 1; i >= 0; i--, weight = 4 - weight) {
    sum += (digits.charCodeAt(i) - 48) * weight;
  }
  return sum % 10 === 0;
}

function uri(value, path = 'uri') {
  check(typeof value === 'string' && Buffer.byteLength(value) <= 1000 &&
    /^[a-z][a-z0-9+.-]*:[^\s<>"\\\u0000-\u001f\u007f]+$/i.test(value) &&
    !/%(?![0-9a-f]{2})/i.test(value) && URL.canParse(value), path, 'expected an absolute URI');
  const url = new URL(value);
  const match = /^\/(00|01|414|417)(?:\/([^/]*))?(?:\/|$)/.exec(url.pathname);
  if (/^id\.gs1\.org\.*$/i.test(url.hostname)) {
    check(/^https?:\/\/id\.gs1\.org\//i.test(value) && !url.username && !url.password &&
      !url.port && value.split(/[?#]/, 1)[0].slice(value.indexOf('/', value.indexOf('://') + 3)) === url.pathname &&
      !/^\/[^/]*%/.test(url.pathname), path, 'expected a canonical GS1 Digital Link host and path');
    if (match || url.pathname.startsWith('/8004/')) {
      const parts = url.pathname.slice(1).split('/');
      check(parts.length % 2 === 0 && parts.every((part, i) => i % 2 ? part.length > 0 : /^\d+$/.test(part)),
        path, 'expected a GS1 AI and a non-empty value in each pair');
      const ais = parts.filter((_, i) => i % 2 === 0);
      check(new Set(ais).size === ais.length, path, 'duplicate GS1 Digital Link path AI');
    }
  }
  if (url.hostname === 'id.gs1.org' && match) {
    const [, ai, digits] = match;
    const width = { '00': 18, '01': 14, 414: 13, 417: 13 }[ai];
    check(digits?.length === width && /^[0-9]+$/.test(digits) && modulus10(digits),
      path, 'invalid GS1 Digital Link AI ' + ai + ' length or check digit');
  }
  return value;
}

function term(kind, value, path = kind) {
  const hit = lookup(value);
  const ours = hit?.entry.group === kind;
  if (ours && hit.form !== 'urn') return hit.entry.term;
  // CBV 2.0 section 8.9.2 rule 15: JSON has the bare string.
  check(!ours, path, 'the EPCIS JSON binding does not allow the URN spelling. Write ' + hit?.entry.term + ', or convert the document with cbv normalize');
  uri(value, path);
  // Keep the original EPCIS-only namespace policy for archives and queries.
  // Stricter binding and role checks are selected explicitly with --cbv.
  check(!/^(https?:\/\/(?:ref|ns)\.gs1\.org\/cbv\/|urn:epcglobal:cbv:)/i.test(value),
    path, 'unknown or unsupported CBV term for ' + kind);
  return value;
}

// Extensions in this profile use a single explicit prefix dictionary.
// Restrict the namespace to avoid redefinition of GS1 fields and remote loads.
function context(value) {
  const a = Array.isArray(value) ? value : [value];
  check(a.length >= 1 && a.length <= 2 && [PINNED, CANONICAL].includes(a[0]), '@context', 'use the 2.0.1 or canonical GS1 context');
  const ext = a.length === 2 ? object(a[1], '@context[1]') : {};
  for (const [key, base] of Object.entries(ext)) {
    check(/^(?:ext|x_[a-zA-Z0-9_]{1,30})$/.test(key) && /^https:\/\/[^/?#]+\/[^?#]*(?:\/|#)$/.test(uri(base, '@context[1]')),
      '@context[1]', 'only ext or x_name prefixes mapped to absolute HTTPS namespaces are supported');
  }
  return ext;
}

module.exports = { PINNED, CANONICAL, CBV, OFFSET, TYPES, TERMS, ProfileError, check, sameContent, object, list, distinct,
  instant, byTime, uri, term, context };
