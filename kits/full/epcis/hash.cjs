'use strict';

const { createHash } = require('node:crypto');
const { CBV, ProfileError, check } = require('./profile.cjs');
const { VOC, lookup } = require('./cbv/catalog.cjs');
const { dlEncode } = require('./digitallink.cjs');
const { describe } = require('./identity.cjs');
const { validateEvent } = require('./validate.cjs');

// Event Hash ID of CBV 2.0 section 8.9.2. The rule numbers below are the ones
// in that section. Where the text is silent this follows the public reference
// implementation (RalphTro/epcis-event-hash-generator, commit 1ec22c7), because
// an Event Hash ID is only useful if two parties compute the same one. Where
// neither settles the spelling, stop with Unsupported and name the field.
const settle = (ok, path, reason) => check(ok, path, reason, 'Unsupported');

// Rules 10 to 12: sort by UTF-8 bytes.
const bytewise = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const ordered = items => items.sort(bytewise).join('');
// Rules 3 to 5: key=value, trimmed, and nothing for a field without a value.
const pair = (k, v) => v === undefined || v === '' ? '' : k + '=' + v;

const QUANTITY = ['epcClass', 'quantity', 'uom'];
const METADATA = 'time startTime endTime deviceID deviceMetadata rawData dataProcessingMethod bizRules'.split(' ');
// The text names neither exception nor coordinateReferenceSystem in its order.
// The reference implementation places them second and last.
const REPORT = ('type exception deviceID deviceMetadata rawData dataProcessingMethod time microorganism chemicalSubstance ' +
  'value component stringValue booleanValue hexBinaryValue uriValue minValue maxValue meanValue sDev percRank percValue uom ' +
  'coordinateReferenceSystem').split(' ');
// Known fields that are not part of the canonical property order.
const LEFT_OUT = ['type', 'eventID', 'recordTime', 'errorDeclaration', 'certificationInfo'];
const VOCABULARY = { bizStep: 'BizStep', disposition: 'Disp', type: 'MeasurementType', exception: 'SensorAlertType', component: 'Comp' };

// Prefixes that the GS1 context declares. The master data namespace has no
// trailing colon, as in the XML binding and the examples of the standard.
const PREFIXES = { gs1: VOC, cbv: CBV, epcis: 'https://ref.gs1.org/epcis/', cbvmda: 'urn:epcglobal:cbv:mda' };

function namespaces(ext) {
  const ns = new Map(Object.entries({ ...PREFIXES, ...ext }).filter(([, base]) => typeof base === 'string'));
  settle(/^https:\/\/(?:ref\.)?gs1\.org\/voc\/$/.test(ns.get('gs1')), '@context.gs1', 'gs1 always means the GS1 Web Vocabulary');
  return ns.set('gs1', VOC);
}

// Rule 6. A string that reads as a number is written like one, since XML does
// not tell the two apart and the hash must not depend on the data binding.
function decimal(text, path) {
  const plain = text.replace(/_/g, '');
  if (!/^[+-]?(?:\p{Nd}+(?:\.\p{Nd}*)?|\.\p{Nd}+)(?:e[+-]?\p{Nd}+)?$/iu.test(plain)) return text;
  settle(plain === text && /^[+-]?[0-9.]+$/.test(text), path,
    'a number with an exponent, an underscore or non-ASCII digits has no agreed spelling');
  let [whole, fraction = ''] = text.replace(/^[+-]/, '').split('.');
  whole = whole.replace(/^0+/, '');
  let end = fraction.length;
  while (fraction[end - 1] === '0') end--;
  fraction = fraction.slice(0, end);
  settle(!fraction || (whole + fraction).replace(/^0+/, '').length <= 28, path, 'more than 28 significant digits');
  const value = (whole || '0') + (fraction && '.' + fraction);
  settle(text[0] !== '-' || value !== '0', path, 'negative zero has no agreed spelling');
  return (text[0] === '-' ? '-' : '') + value;
}

function numeral(value, path) {
  settle(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER && !Object.is(value, -0), path,
    'a number outside the exact range, or negative zero, has no agreed spelling');
  // JavaScript switches to an exponent below 0.000001.
  const m = /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(String(value));
  return m ? m[1] + '0.' + '0'.repeat(m[4] - 1) + m[2] + (m[3] || '') : String(value);
}

// Rules 8 and 9. The text asks for milliseconds and does not say how to get
// there from more digits. The reference implementation rounds half up.
function timestamp(value, path) {
  const m = typeof value === 'string' && /^([^.]+?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(value.trim());
  const second = m ? Date.parse(m[1] + m[3]) : NaN;
  settle(!Number.isNaN(second), path, 'expected a date and time with an offset');
  const digits = (m[2] || '').padEnd(4, '0');
  return new Date(second + Number(digits.slice(0, 3)) + (digits[3] >= '5' ? 1 : 0)).toISOString();
}

// Names that earlier Digital Link versions allowed instead of the AI numbers.
const ALIAS = { gtin: '01', itip: '8006', cpid: '8010', gln: '414', party: '417', gsrnp: '8017', gsrn: '8018', gcn: '255',
  sscc: '00', gdti: '253', ginc: '401', gsin: '402', grai: '8003', giai: '8004', cpv: '22', lot: '10', ser: '21' };
const KEY_SHAPE = /\/(?:00\/\d{18}|01\/(?:\d{8}|\d{12,14})|(?:253|255)\/\d{13}[^/]*|402\/\d{17}|41[47]\/\d{13}|8003\/\d{14}[^/]*|8006\/\d{18}|801[78]\/\d{18})(?:\/|$)/;
// ! ' ( ) * + , : ; = in the escaped form that dlEncode writes.
const LITERAL = /%(?:21|2[789ABC]|3[ABD])/;
const VALUE = { 255: /^\d+$/, 8010: /^[0-9A-Z#/-]+$/, 8011: /^\d+$/ };

// Rules 16 and 17. describe() is the shared reader of GS1 identifiers. It
// accepts more spellings than the standard gives one canonical form for.
function identifier(value, path) {
  const urn = /^urn:epc:/i.test(value);
  if (!urn && (!/^https?:\/\//i.test(value) || /\s/.test(value))) return value;
  const [, host, tail] = urn ? [] : /^(https?:\/\/[^/?#]*)([^?#]*)/i.exec(value);
  const written = urn ? value.replace(/^urn:epc:[a-z]+:[a-z]+:/i, '').replace(/\.\*$/, '')
    : tail.split('/').map(x => (Object.hasOwn(ALIAS, x) ? ALIAS[x] : x)).join('/');
  const id = describe(urn ? value : host + written);
  settle(!id.problem, path, 'looks like a GS1 identifier, but: ' + id.problem);
  if (!id.gs1) {
    settle(urn || !KEY_SHAPE.test(written), path, 'has the shape of a GS1 Digital Link, but its length or check digit is wrong');
    return value;
  }
  const ai = id.parts[0][0];
  // Any text can follow these keys, so /401/login on a private site is no GINC.
  if (!urn && !/^https?:\/\/id\.gs1\.org$/i.test(host) && ['401', '8004', '8010'].includes(ai) && !/^\d{4}/.test(id.parts[0][1])) return value;
  settle(!/^urn:epc:id:(?:sgln|grai|gdti|sgcn):[^.]*\.[^.]*$/i.test(value), path, 'an EPC URN of this scheme needs its last component');
  settle(!/^https?:[^?]*#/i.test(value), path, 'a GS1 Digital Link with a fragment has no canonical form');
  settle(urn || !/\/254\/0(?:\/|$)/.test(written), path, 'write a location without an extension without AI 254');
  settle(id.parts.every(([k, v]) => (VALUE[k] || /^[!"%&'()*+,\-./0-9:;<=>?A-Z_a-z]+$/).test(v)), path, 'unexpected character in a GS1 element');
  // An EPC URN has one spelling for each character. The reference implementation
  // keeps it, so "(" stays literal. In a Digital Link "(" and "%28" both occur.
  const spelled = written.slice(urn ? 0 : Math.max(0, written.indexOf('/' + ai + '/')));
  const escapes = spelled.match(/%../g) || [];
  settle(escapes.every(x => /^%[0-9A-F]{2}$/.test(x) && dlEncode(decodeURIComponent(x)) === x && !LITERAL.test(x)) && (urn || !/[^\w\-.~/%]/.test(spelled)),
    path, 'the canonical spelling of a special character in a GS1 identifier is not agreed');
  return urn ? id.key.replace(new RegExp(LITERAL, 'g'), decodeURIComponent) : id.key;
}

function canonical(value, path, ns) {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return numeral(value, path);
  settle(typeof value === 'string', path, 'expected text, a number or a boolean');
  let text = value.trim();
  const prefix = text.split(':', 1)[0];
  // Only prefixes of GS1 itself are expanded in a value.
  if (prefix !== text && /^https:\/\/(?:ref\.)?gs1\.org\//.test(ns.get(prefix))) text = ns.get(prefix) + text.slice(prefix.length + 1);
  // Rule 14.
  if (/^urn:epcglobal:cbv:(?:bizstep|disp|btt|sdt|er|comp):/i.test(text)) {
    const web = lookup(text)?.entry.web;
    settle(web, path, 'unknown CBV term');
    return web;
  }
  return identifier(decimal(text, path), path);
}

// Rules 14 and 15 for the fields whose values come from a CBV vocabulary.
function vocabulary(group, value, path, ns) {
  const text = canonical(value, path, ns);
  const hit = lookup(text);
  if (hit) {
    settle(hit.entry.group === group, path, 'a term of another CBV vocabulary');
    return hit.entry.web;
  }
  settle(/^[a-z][a-z0-9+.-]*:./i.test(text), path, 'unknown CBV term');
  settle(!ns.has(text.split(':', 1)[0]), path, 'write a private term as its full URI, the standard does not say how a prefix is hashed');
  return text;
}

// Rules 18 to 20: {namespace}local, then =value or the sorted child elements.
// An array repeats the element. JSON-LD keywords keep their name.
function extension(key, value, path, ns, nested = false) {
  // The reference implementation leaves comments out and has a vector for it.
  if (key === 'rdfs:comment') return [];
  const at = path + key;
  let name = key;
  if (!nested || !['id', 'type', '@id', '@type', '@value', '@language'].includes(key)) {
    const prefix = key.split(':', 1)[0], local = key.slice(prefix.length + 1);
    settle(local && ns.has(prefix), at, 'not a field of the standard, and its prefix is not declared');
    settle(!local.endsWith('List'), at, 'how an extension whose name ends in List is hashed is not agreed');
    name = '{' + ns.get(prefix) + '}' + local;
  }
  return (Array.isArray(value) ? value : [value]).map((item, i) => {
    const here = Array.isArray(value) ? at + '[' + i + ']' : at;
    settle(item !== null && !Array.isArray(item), here, 'null and arrays inside arrays cannot be hashed');
    if (typeof item === 'object') return name + ordered(Object.entries(item).flatMap(([k, v]) => extension(k, v, here + '.', ns, true)));
    const text = canonical(item, here, ns);
    return name + (text && '=' + text);
  });
}

// All fields of obj that are not in the canonical order must be extensions.
function extensions(obj, known, path, ns) {
  return Object.entries(obj).filter(([k]) => !known.includes(k)).flatMap(([k, v]) => extension(k, v, path, ns));
}

// The five standard fields with an extension point (rule 20). The reference
// implementation recognizes an extension there by a namespace that ends in
// "/". It puts others in another place, or drops them next to such a one.
function endings(obj, known, ns) {
  return new Set(Object.keys(obj).filter(k => !known.includes(k) && k !== 'rdfs:comment').map(k => !!ns.get(k.split(':', 1)[0])?.endsWith('/')));
}

function fields(name, obj, order, path, ns) {
  let text = '';
  for (const k of order) {
    if (obj[k] === undefined) continue;
    const at = path + k;
    text += pair(k, /^(?:time|startTime|endTime)$/.test(k) ? timestamp(obj[k], at)
      : name === 'sensorReport' && VOCABULARY[k] ? vocabulary(VOCABULARY[k], obj[k], at, ns) : canonical(obj[k], at, ns));
  }
  return text && name + text;
}

// Order of the reference implementation for several reports or elements with
// extensions: it sorts the raw input, before any value is canonical. The text
// asks for sorted substrings. Both are the same most of the time.
function raw(name, value, ns) {
  if (value !== null && typeof value === 'object') {
    const children = Object.entries(value).filter(([k]) => k !== 'rdfs:comment').flatMap(([k, v]) => {
      const prefix = k.split(':', 1)[0];
      const key = prefix !== k && ns.has(prefix) ? '{' + ns.get(prefix) + '}' + k.slice(prefix.length + 1) : k;
      return [].concat(v).map(x => raw(key, x, ns));
    });
    return [name, '', children.sort(compareRaw)];
  }
  const text = String(value), prefix = text.split(':', 1)[0];
  const term = VOCABULARY[name] && lookup(text)?.form === 'compact' && lookup(text).entry.web;
  const gs1 = prefix !== text && /^https:\/\/(?:ref\.)?gs1\.org\//.test(ns.get(prefix)) && ns.get(prefix) + text.slice(prefix.length + 1);
  return [name, term || gs1 || text, []];
}

function compareRaw(a, b) {
  const first = bytewise(a[0], b[0]) || bytewise(a[1], b[1]);
  if (first) return first;
  for (let i = 0; i < Math.min(a[2].length, b[2].length); i++) {
    const next = compareRaw(a[2][i], b[2][i]);
    if (next) return next;
  }
  return a[2].length - b[2].length;
}

function agreed(rows, name, path, ns) {
  const text = ordered(rows.map(x => x.extra));
  const other = rows.map(x => [raw(name, x.source, ns), x.extra]).sort((a, b) => compareRaw(a[0], b[0])).map(x => x[1]).join('');
  settle(text === other, path, 'the order of the extensions of several entries is not agreed');
  return text;
}

function sensorElement(element, path, ns) {
  const list = Array.isArray(element.sensorReport) ? element.sensorReport : [];
  const parts = [['sensorMetadata', element.sensorMetadata || {}, METADATA, path + 'sensorMetadata.'],
    ...list.map((r, i) => ['sensorReport', r, REPORT, path + 'sensorReport[' + i + '].'])].map(([name, obj, order, at]) => {
    const extra = ordered(extensions(obj, order, at, ns));
    settle(!endings(obj, order, ns).has(false), at.slice(0, -1), 'extensions in a namespace that does not end in "/" have no agreed place here');
    return { name, source: obj, text: fields(name, obj, order, at, ns), extra: extra && name + extra };
  });
  const own = ['sensorMetadata', 'sensorReport'];
  settle(!endings(element, own, ns).has(false), path.slice(0, -1), 'extensions in a namespace that does not end in "/" have no agreed place here');
  const [meta, ...reports] = parts;
  const text = meta.text + ordered(reports.map(x => x.text));
  const extra = meta.extra + agreed(reports, 'sensorReport', path + 'sensorReport', ns) + ordered(extensions(element, own, path, ns));
  return { source: element, text: text && 'sensorElement' + text, extra: extra && 'sensorElement' + extra };
}

/**
 * The pre-hash string of one event, before validation. ext holds the prefixes
 * that the document itself declares.
 */
function preHash(event, ext = {}) {
  const ns = namespaces(ext);
  const seen = [...LEFT_OUT];
  const read = key => { seen.push(key); return event[key]; };
  const one = (key, render = canonical) => {
    const value = read(key);
    return value === undefined ? '' : pair(key, render(value, key, ns));
  };
  const list = (key, render) => {
    const value = read(key);
    if (value === undefined) return '';
    settle(Array.isArray(value), key, 'expected an array');
    const text = ordered(value.map((x, i) => render(x, key + '[' + i + ']')));
    return text && key + text;
  };
  const term = group => (value, path) => vocabulary(group, value, path, ns);
  const only = (obj, known, path) => settle(Object.keys(obj).every(k => known.includes(k)), path, 'unexpected field');
  const epcs = key => list(key, (x, path) => pair('epc', canonical(x, path, ns)));
  const quantities = key => list(key, (q, path) => {
    only(q, QUANTITY, path);
    return fields('quantityElement', q, QUANTITY, path + '.', ns);
  });
  const typed = (key, group) => list(key + 'List', (x, path) => {
    only(x, ['type', key], path);
    // Rule 13.
    return (x.type === undefined ? '' : pair('type', vocabulary(group, x.type, path + '.type', ns))) + pair(key, canonical(x[key], path + '.' + key, ns));
  });

  let s = pair('eventType', event.type) + one('eventTime', timestamp) + one('eventTimeZoneOffset') + epcs('epcList') + one('parentID') +
    epcs('inputEPCList') + epcs('childEPCs') + quantities('quantityList') + quantities('childQuantityList') +
    quantities('inputQuantityList') + epcs('outputEPCList') + quantities('outputQuantityList') + one('action') +
    one('transformationID') + one('bizStep', term('BizStep')) + one('disposition', term('Disp'));
  const persistent = read('persistentDisposition');
  if (persistent) {
    only(persistent, ['set', 'unset'], 'persistentDisposition');
    const text = ['set', 'unset'].map(k => ordered((persistent[k] || []).map((x, i) =>
      pair(k, vocabulary('Disp', x, 'persistentDisposition.' + k + '[' + i + ']', ns))))).join('');
    s += text && 'persistentDisposition' + text;
  }
  let outside = '', last = '';
  for (const key of ['readPoint', 'bizLocation']) {
    const place = read(key);
    if (!place) continue;
    s += fields(key, place, ['id'], key + '.', ns);
    const extra = ordered(extensions(place, ['id'], key + '.', ns));
    const kinds = endings(place, ['id'], ns);
    settle(!extra || (!last && kinds.size < 2), last || key, 'extensions in namespaces with and without a final "/" have no agreed order here');
    outside += extra && key + extra;
    if (kinds.has(false)) last = key;
  }
  s += typed('bizTransaction', 'BTT') + typed('source', 'SDT') + typed('destination', 'SDT');
  const sensors = (read('sensorElementList') || []).map((x, i) => sensorElement(x, 'sensorElementList[' + i + '].', ns));
  s += ordered(sensors.map(x => x.text));
  const extra = agreed(sensors, 'sensorElementList', 'sensorElementList', ns);
  settle(!extra || !last, last, 'extensions in a namespace without a final "/" have no agreed order before those of the sensors');
  outside += extra;
  const ilmd = read('ilmd');
  if (ilmd) s += 'ilmd' + ordered(extensions(ilmd, [], 'ilmd.', ns));
  return s + outside + ordered(extensions(event, seen, '', ns));
}

/**
 * eventID  the Event Hash ID of this event
 * bytes    length of the pre-hash string
 * matches  whether the event already carries this ID. null when it carries no
 *          Event Hash ID, or one of another algorithm or CBV version.
 */
function eventHash(event, ext = {}) {
  // The eventID is not an input to the hash. A declaration reuses its
  // original's ID and must never be assigned a fresh Event Hash ID.
  settle(!event?.errorDeclaration, 'errorDeclaration', 'reuse the original eventID for a declaration');
  validateEvent({ eventID: 'urn:example:pending', ...event }, ext);
  const s = preHash(event, ext);
  const eventID = 'ni:///sha-256;' + createHash('sha256').update(s).digest('hex') + '?ver=CBV2.0';
  const comparable = /^ni:\/\/\/sha-256;.*\?ver=CBV2\.0$/i.test(event.eventID);
  return { eventID, bytes: Buffer.byteLength(s), matches: comparable ? event.eventID.toLowerCase() === eventID.toLowerCase() : null };
}

// The older reader of a few EPC schemes, still used by trace, basis and party.
// The hash itself reads identifiers with describe().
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

module.exports = { eventHash, preHash, identity, canonicalJson, contentKey };
