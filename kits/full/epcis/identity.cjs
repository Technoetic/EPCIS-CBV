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
//
// Lengths, characters and check digits are those of digitallink.cjs.
const { ORIGIN, toDigitalLink, readLink, dlEncode, validCheckDigit } = require('./digitallink.cjs');

// Primary keys, and their qualifiers from the finest level to the coarsest.
// A qualifier that is not listed (22, 8019 and others) never changes the key.
const PRIMARY = {
  '00': { scheme: 'sscc', holds: 'always' },
  '01': { scheme: 'gtin', finer: { 21: ['sgtin', 'instance'], 235: ['upui', 'instance'], 10: ['lgtin', 'lot'] } },
  253: { scheme: 'gdti', split: 13 },
  255: { scheme: 'sgcn', split: 13 },
  401: { scheme: 'ginc', holds: 'always' },
  402: { scheme: 'gsin', holds: 'always' },
  414: { scheme: 'sgln', finer: { 254: ['sgln', 'instance'] } },
  417: { scheme: 'pgln' },
  8003: { scheme: 'grai', split: 14, holds: 'maybe' },
  8004: { scheme: 'giai', holds: 'maybe' },
  8006: { scheme: 'itip', coarse: 'class', finer: { 21: ['itip', 'instance'], 10: ['itip', 'lot'] } },
  8010: { scheme: 'cpi', coarse: 'class', finer: { 8011: ['cpi', 'instance'] } },
  8017: { scheme: 'gsrnp' },
  8018: { scheme: 'gsrn' },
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

function read(value) {
  let address = value;
  if (/^urn:epc:/i.test(value)) {
    const alone = /^urn:epc:id:([a-z]+):./i.exec(value)?.[1].toLowerCase();
    if (Object.hasOwn(URN_ONLY, alone)) return other(value, null, { scheme: alone, level: 'instance', holds: URN_ONLY[alone] });
    try {
      address = toDigitalLink(value).digitalLink;
    } catch (e) {
      return other(value, e.reason || e.message);
    }
  }
  if (!/^https?:/i.test(address) || !URL.canParse(address)) return other(value);
  const link = readLink(address);
  // On a private domain a value that fails its check is simply not a GS1
  // identifier; on id.gs1.org it is a broken one, and that has to be said.
  if (link.problem) return other(value, link.home ? link.problem.reason : null);
  return build(link.ai, link.value, link.qualifiers);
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

/**
 * Why an identifier is not the GS1 identifier that it looks like, or null.
 * { reason, sure }: sure is false for an address on a private domain, which
 * may only look like a GS1 Digital Link.
 */
function flaw(value) {
  const { problem } = describe(value);
  if (problem) return { reason: problem, sure: true };
  // CBV 2.0 section 8.5.3: a business transaction named under a GLN.
  if (/^urn:epcglobal:cbv:bt:/i.test(value)) {
    const gln = /^urn:epcglobal:cbv:bt:(\d{13}):[^:]+$/i.exec(value)?.[1];
    if (!gln) return { reason: 'expected urn:epcglobal:cbv:bt:<GLN of 13 digits>:<number without a colon>', sure: true };
    return validCheckDigit(gln) ? null : { reason: 'invalid GS1 check digit in the GLN of the business transaction', sure: true };
  }
  if (/^urn:epc:id:(?:sgln|grai|gdti|sgcn):[^.]*\.[^.]*$/i.test(value)) {
    return { reason: 'an EPC URN of this scheme ends in a serial number, or in the extension of a location. Write .0 for a location without extension', sure: true };
  }
  if (!/^https?:.*\/(?:00|01|253|255|402|41[47]|800[346]|801[078])\/\d{12}/i.test(value) || describe(value).gs1) return null;
  const { problem: near } = readLink(value);
  return near && near.code !== 'UnsupportedDomain' ? { reason: near.reason, sure: false } : null;
}

module.exports = { describe, keyOf, flaw, PRIMARY };
