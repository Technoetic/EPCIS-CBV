'use strict';

// One key for one thing.
//
// The same case may be written as an EPC URN, as a GS1 Digital Link on
// id.gs1.org, or as a Digital Link on a company's own domain with a query
// string. Reports that join events (trace, blast radius, weighted lineage,
// lead time, status basis) and the Event Hash ID read identifiers here, so
// that they cannot disagree about what is the same thing.
//
// The key is the constrained canonical Digital Link of CBV 2.0 section 8.9.2
// rule 17: https://id.gs1.org, no query string, and only the most fine-grained
// level of identification. Anything that is not a GS1 identifier keeps its
// exact text as its key.
const { ORIGIN, toDigitalLink, validCheckDigit, dlEncode } = require('./digitallink.cjs');

const DIGITS = n => new RegExp('^\\d{' + n + '}$');
const checked = n => v => DIGITS(n).test(v) && validCheckDigit(v);
const upTo = n => v => v.length >= 1 && v.length <= n;
const headed = (n, tail) => v => checked(n)(v.slice(0, n)) && v.length <= n + tail;

// Primary keys, and their qualifiers from the finest level to the coarsest.
// A qualifier that is not listed (22, 8019 and others) never changes the key.
const PRIMARY = {
  '00': { scheme: 'sscc', ok: checked(18), holds: 'always' },
  '01': { scheme: 'gtin', ok: checked(14), pad: v => (/^(?:\d{8}|\d{12,13})$/.test(v) ? v.padStart(14, '0') : v),
    finer: { 21: ['sgtin', 'instance', upTo(20)], 235: ['upui', 'instance', upTo(28)], 10: ['lgtin', 'lot', upTo(20)] } },
  253: { scheme: 'gdti', ok: headed(13, 17), split: 13 },
  255: { scheme: 'sgcn', ok: headed(13, 12), split: 13 },
  401: { scheme: 'ginc', ok: upTo(30), holds: 'always' },
  402: { scheme: 'gsin', ok: checked(17), holds: 'always' },
  414: { scheme: 'sgln', ok: checked(13), finer: { 254: ['sgln', 'instance', upTo(20)] } },
  417: { scheme: 'pgln', ok: checked(13) },
  8003: { scheme: 'grai', ok: v => v[0] === '0' && headed(13, 16)(v.slice(1)), split: 14, holds: 'maybe' },
  8004: { scheme: 'giai', ok: upTo(30), holds: 'maybe' },
  8006: { scheme: 'itip', ok: v => DIGITS(18).test(v) && validCheckDigit(v.slice(0, 14)), coarse: 'class',
    finer: { 21: ['itip', 'instance', upTo(20)], 10: ['itip', 'lot', upTo(20)] } },
  8010: { scheme: 'cpi', ok: upTo(30), coarse: 'class', finer: { 8011: ['cpi', 'instance', upTo(12)] } },
  8017: { scheme: 'gsrnp', ok: checked(18) },
  8018: { scheme: 'gsrn', ok: checked(18) },
};

// EPC schemes that have no GS1 key and so no Digital Link. Their URN is the
// only spelling. bic is a shipping container and imovn is a vessel.
const URN_ONLY = { gid: 'maybe', usdod: 'maybe', adi: 'maybe', bic: 'always', imovn: 'always' };

const other = (value, problem = null, more = {}) => ({ key: value, gs1: false, scheme: null, level: 'unknown',
  item: null, lot: null, holds: 'maybe', parts: null, problem, ...more });

function build(ai, value, qualifiers) {
  const spec = PRIMARY[ai];
  // Extension 0 means that the location has no extension.
  if (ai === '414' && qualifiers[254] === '0') delete qualifiers[254];
  let scheme = spec.scheme, level = 'instance', parts = [[ai, value]];
  if (spec.finer) {
    level = spec.coarse || (ai === '01' ? 'class' : 'instance');
    for (const q of ai === '01' ? ['21', '235', '10'] : Object.keys(spec.finer).sort((a, b) => b - a)) {
      if (qualifiers[q] === undefined) continue;
      [scheme, level] = spec.finer[q];
      parts = [[ai, value], [q, qualifiers[q]]];
      break;
    }
  } else if (spec.split) level = value.length > spec.split ? 'instance' : 'class';
  const path = list => ORIGIN + list.map(([k, v]) => '/' + k + '/' + dlEncode(v)).join('');
  const item = ai === '01' || ai === '8006' ? path([[ai, value]]) : null;
  return {
    key: path(parts), gs1: true, scheme, level, item,
    // The lot is known when the identifier itself names one, even though the
    // serial is the finer level and therefore the key.
    lot: item && qualifiers[10] !== undefined ? path([[ai, value], ['10', qualifiers[10]]]) : null,
    // A GTIN that starts with 1 to 8 names a grouping of trade items.
    holds: spec.holds || (ai === '01' && /^[1-8]/.test(value) ? 'maybe' : 'no'),
    parts, problem: null,
  };
}

// Find a primary key in the path. A company may put its own path in front of
// it. On a private domain a value that fails its check is simply not a GS1
// identifier; on id.gs1.org it is a broken one, and that has to be said.
function readPath(url, home) {
  let segments;
  try {
    segments = url.pathname.split('/').slice(1).map(decodeURIComponent);
  } catch {
    return null;
  }
  for (let i = 0; i + 1 < (home ? 2 : segments.length); i++) {
    const spec = Object.hasOwn(PRIMARY, segments[i]) && PRIMARY[segments[i]];
    const rest = segments.slice(i + 2);
    if (!spec || rest.length % 2) continue;
    const value = spec.pad ? spec.pad(segments[i + 1]) : segments[i + 1];
    if (!spec.ok(value)) continue;
    const qualifiers = {};
    let sound = true;
    for (let j = 0; j < rest.length; j += 2) {
      const limit = spec.finer?.[rest[j]]?.[2];
      if (!/^\d{2,4}$/.test(rest[j]) || rest[j] in qualifiers || !rest[j + 1] || (limit && !limit(rest[j + 1]))) sound = false;
      qualifiers[rest[j]] = rest[j + 1];
    }
    if (sound) return build(segments[i], value, qualifiers);
  }
  return null;
}

const PATTERN = /^urn:epc:idpat:(sgtin|upui|itip|grai|gdti|sgcn|cpi):(.+)\.\*$/i;

function readUrn(value) {
  const pattern = PATTERN.exec(value);
  if (!pattern) return new URL(toDigitalLink(value).digitalLink);
  // "Any serial of this class" is the class itself. Borrow a serial to reuse
  // the instance rules for lengths and check digits, then drop it.
  const scheme = pattern[1].toLowerCase();
  const url = new URL(toDigitalLink('urn:epc:id:' + scheme + ':' + pattern[2] + '.1').digitalLink);
  const path = url.pathname.split('/');
  url.pathname = ['grai', 'gdti', 'sgcn'].includes(scheme) ? path.join('/').slice(0, -1) : path.slice(0, 3).join('/');
  return url;
}

function read(value) {
  if (/^urn:epc:/i.test(value)) {
    const alone = /^urn:epc:id:([a-z]+):./i.exec(value)?.[1].toLowerCase();
    if (Object.hasOwn(URN_ONLY, alone)) return other(value, null, { scheme: alone, level: 'instance', holds: URN_ONLY[alone] });
    try {
      return readPath(readUrn(value), true) || other(value, 'the EPC URN does not describe a valid GS1 key');
    } catch (e) {
      return other(value, e.reason || e.message);
    }
  }
  if (!/^https?:/i.test(value) || !URL.canParse(value)) return other(value);
  const url = new URL(value), home = /^id\.gs1\.org\.?$/i.test(url.hostname);
  return readPath(url, home) || other(value, home ? 'not a valid GS1 Digital Link path' : null);
}

const cache = new Map();

/**
 * key     canonical Digital Link of a GS1 identifier, otherwise the text itself
 * gs1     whether it was read as a GS1 identifier
 * scheme  sgtin, lgtin, gtin, sscc, grai, giai, sgln, pgln, ... or null
 * level   instance, lot, class, or unknown for an identifier that is not GS1
 * item    key of the trade item (GTIN) when there is one
 * lot     key of the lot when the identifier itself names it
 * holds   whether it can hold other things: always (a logistic unit), maybe, no
 * parts   [[AI, value], ...] of the key, decoded
 * problem why something that looks like a GS1 identifier could not be read
 */
function describe(value) {
  let hit = cache.get(value);
  if (!hit) {
    hit = Object.freeze(read(String(value)));
    if (cache.size >= 200000) cache.clear();
    cache.set(value, hit);
  }
  return hit;
}

const keyOf = value => describe(value).key;

module.exports = { describe, keyOf, PRIMARY };
