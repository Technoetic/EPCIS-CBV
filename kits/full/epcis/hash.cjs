'use strict';

const { createHash } = require('node:crypto');
const { CBV, check, term } = require('./profile.cjs');
const { classify } = require('./cbv/fields.cjs');
const { validateEvent } = require('./validate.cjs');

// CBV 2.0 `8.9, restricted to the forms documented in docs/epcis.md.
// These deliberately fail closed when canonicalization needs a different
// identity scheme, richer extensions, unsupported sensor fields or precision.
const ordered = items => items.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).join('');
const pair = (k, v) => v === undefined ? '' : k + '=' + String(v).trim();

function digit(base) {
  let sum = 0;
  for (let i = base.length - 1, weight = 3; i >= 0; i--, weight = 4 - weight) sum += Number(base[i]) * weight;
  return base + (10 - sum % 10) % 10;
}

function identity(value) {
  if (/^urn:epc:/i.test(value)) {
    const m = /^urn:epc:(id|class):(sgtin|lgtin|sscc|sgln|pgln):(\d{6,12})\.(\d*)(?:\.([A-Za-z0-9_-]+))?$/.exec(value);
    check(m, 'hash', 'supply canonical GS1 Digital Link identifiers for this EPC scheme');
    const [, kind, scheme, prefix, ref, tail] = m;
    const key = prefix + ref;
    const gln = scheme === 'sgln' || scheme === 'pgln';
    const sscc = scheme === 'sscc';
    check(key.length === (gln ? 12 : sscc ? 17 : 13) && (kind === 'class') === (scheme === 'lgtin') &&
      !!tail === !(sscc || scheme === 'pgln'), 'hash', 'unexpected EPC component lengths or class');
    const base = 'https://id.gs1.org/';
    if (gln) return base + (scheme === 'pgln' ? '417/' : '414/') + digit(key) + (tail && tail !== '0' ? '/254/' + tail : '');
    const code = digit(ref[0] + prefix + ref.slice(1));
    return base + (sscc ? '00/' + code : '01/' + code + (scheme === 'sgtin' ? '/21/' : '/10/') + tail);
  }
  const url = new URL(value);
  if (url.hostname === 'id.gs1.org') {
    check(/^https?:\/\/id\.gs1\.org\//i.test(value) && !url.hash && !url.port && !url.username && !url.password,
      'hash', 'expected an unambiguous GS1 hostname and path');
    const path = url.pathname;
    check(value.slice(value.indexOf('/', value.indexOf('://') + 3)).split('?')[0] === path,
      'hash', 'canonicalize identifier segments first');
    check(/^\/(?:00\/\d{18}|01\/\d{14}(?:\/(?:10|21|235)\/[^/]+)?|414\/\d{13}(?:\/254\/[^/]+)?|417\/\d{13}|8004\/[^/]+)$/.test(path),
      'hash', 'use a supported canonical GS1 Digital Link path');
    return 'https://id.gs1.org' + path;
  }
  check(!/^https?:\/\/[^/]+\/(?:[^/]+\/)*(?:00|01|414|417|8004)\/\d{6}/.test(value), 'hash', 'resolve custom GS1 domains first');
  return value;
}

function vocabulary(kind, value) {
  const short = term(kind, value);
  check(!/^(ext|x_[a-zA-Z0-9_]+):/.test(short), 'hash', 'expand the extension prefix with cbv normalize --to web');
  return short.includes(':') ? short : CBV + kind + '-' + short;
}

function numeric(v) {
  check(!/e/i.test(String(v)) && Math.abs(v) <= Number.MAX_SAFE_INTEGER, 'hash', 'unsupported numeric precision');
  return String(v);
}

function date(value) {
  check(!/\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(value), 'hash', 'use millisecond timestamps');
  return new Date(value).toISOString();
}

function extensions(obj, ext) {
  return ordered(Object.keys(obj).filter(k => k.includes(':')).map(k => {
    const [prefix, local] = k.split(':');
    check(Object.hasOwn(ext, prefix), 'hash', 'unknown namespace');
    return pair('{' + ext[prefix] + '}' + local, typeof obj[k] === 'number' ? numeric(obj[k]) : obj[k]);
  }));
}

function sensor(name, obj, ext) {
  const keys = (name === 'sensorMetadata'
    ? 'time startTime endTime deviceID deviceMetadata rawData dataProcessingMethod bizRules'
    : 'type deviceID deviceMetadata rawData dataProcessingMethod time microorganism chemicalSubstance value component stringValue booleanValue hexBinaryValue uriValue minValue maxValue meanValue sDev percRank percValue uom').split(' ');
  check(Object.keys(obj).every(k => keys.includes(k) || k.includes(':')), 'hash', 'unsupported sensor term');
  return name + keys.filter(k => k in obj).map(k => {
    let value = obj[k];
    if (/^(time|startTime|endTime)$/.test(k)) value = date(value);
    else if (k === 'type' || k === 'component') {
      const { entry, form } = classify(k === 'type' ? 'MeasurementType' : 'Comp', value, ext);
      check(form === 'compact' || form === 'web' || (form === 'extension' && /^https?:\/\//.test(value)),
        'hash', 'unsupported sensor vocabulary or CURIE');
      if (entry) value = entry.web;
    } else if (typeof value === 'number') value = numeric(value);
    else if (k === 'deviceID') value = identity(value);
    return pair(k, value);
  }).join('') + extensions(obj, ext);
}

function eventHash(event, ext = {}) {
  // The eventID is not an input to the hash. A declaration reuses its
  // original's ID and must never be assigned a fresh Event Hash ID.
  check(!event.errorDeclaration, 'hash', 'reuse the original eventID for a declaration');
  const e = validateEvent({ eventID: 'urn:example:pending', ...event }, ext);
  const array = (key, render) => e[key]?.length ? key + ordered(e[key].map(render)) : '';
  const epcs = key => array(key, value => pair('epc', identity(value)));
  const quantities = key => array(key, q => 'quantityElement' + pair('epcClass', identity(q.epcClass)) +
    pair('quantity', q.quantity === undefined ? undefined : numeric(q.quantity)) + pair('uom', q.uom));
  let s = pair('eventType', e.type) + pair('eventTime', date(e.eventTime)) + pair('eventTimeZoneOffset', e.eventTimeZoneOffset);
  s += epcs('epcList') + pair('parentID', e.parentID && identity(e.parentID)) + epcs('inputEPCList') + epcs('childEPCs');
  s += quantities('quantityList') + quantities('childQuantityList') + quantities('inputQuantityList');
  s += epcs('outputEPCList') + quantities('outputQuantityList') + pair('action', e.action) + pair('transformationID', e.transformationID);
  if (e.bizStep) s += pair('bizStep', vocabulary('BizStep', e.bizStep));
  if (e.disposition) s += pair('disposition', vocabulary('Disp', e.disposition));
  if (e.persistentDisposition) {
    s += 'persistentDisposition';
    for (const k of ['set', 'unset']) s += ordered((e.persistentDisposition[k] || []).map(x => pair(k, vocabulary('Disp', x))));
  }
  for (const k of ['readPoint', 'bizLocation']) {
    if (e[k]) s += k + pair('id', identity(e[k].id)) + extensions(e[k], ext);
  }
  for (const k of ['bizTransaction', 'source', 'destination']) {
    s += array(k + 'List', x => pair('type', x.type && vocabulary(k === 'bizTransaction' ? 'BTT' : 'SDT', x.type)) + pair(k, identity(x[k])));
  }
  if (e.sensorElementList) {
    s += ordered(e.sensorElementList.map(x => 'sensorElement' + (x.sensorMetadata ? sensor('sensorMetadata', x.sensorMetadata, ext) : '') +
      ordered(x.sensorReport.map(r => sensor('sensorReport', r, ext))) + extensions(x, ext)));
  }
  if (e.ilmd) s += 'ilmd' + extensions(e.ilmd, ext);
  s += extensions(e, ext);
  const eventID = 'ni:///sha-256;' + createHash('sha256').update(s).digest('hex') + '?ver=CBV2.0';
  return { eventID, bytes: Buffer.byteLength(s), matches: event.eventID?.startsWith('ni:///sha-256;') ? event.eventID === eventID : null };
}

// Key-sorted canonical JSON used for content fingerprints (opt-in
// contentKeyOrder). This is deliberately separate from eventHash, which
// canonicalizes CBV vocabulary and identifiers for the GS1 Event Hash ID.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

// SHA-256 of the event content with only eventID removed. Renaming eventID
// therefore leaves the content key unchanged; any other field changes it.
function contentKey(event) {
  check(event && typeof event === 'object' && !Array.isArray(event), 'event', 'expected an event object');
  const { eventID, ...rest } = event;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

module.exports = { eventHash, identity, canonicalJson, contentKey };
