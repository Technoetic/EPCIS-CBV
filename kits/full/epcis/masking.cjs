'use strict';

// Masking is a list of what may stay, not a list of what to hide: a field that
// this file does not know is removed, never copied. What stays is the shape of
// the history: event type, action, standard vocabulary, times, amounts and
// sensor readings. Identifiers and private URIs become hashes, so that the
// same thing is still recognizable as the same thing. Free text, extensions
// and ILMD are removed.
//
// The hashes are HMAC-SHA-256 with a secret. Without one, anybody who knows
// the GTIN can hash every serial number and compare.
const { createHash, createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { TYPES, OFFSET, ProfileError, check, instant } = require('./profile.cjs');
const { CBV, VOC, lookup } = require('./cbv/catalog.cjs');
const { keyOf } = require('./identity.cjs');

const HASH_PREFIX = 'urn:gs1:vc:sha256:';
const HASH_TAG = 'gs1-vc-connectivity-v1';
const KEYED_PREFIX = 'urn:gs1:vc:hmac-sha256:';
const KEYED_TAG = 'gs1-vc-connectivity-hmac-v2';
const KEYED = 'hmac-sha256', UNKEYED = 'sha256-unkeyed';

const MIN_SECRET_BYTES = 32;
const MAX_SECRET_FILE = 64 * 1024;
const MAKE_ONE = 'make one with: epcis dte secret --out <new file>';

// ---------------------------------------------------------------------------
// 1. The secret
// ---------------------------------------------------------------------------

// Hex, base64 or raw bytes. A short or typed secret can be guessed together
// with the serial number, so it is refused instead of stretched.
function loadSecret(input) {
  check(typeof input === 'string' || input instanceof Uint8Array, 'secret', 'expected the bytes of a secret, or hex or base64 text');
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  check(!/^(?:\xff\xfe|\xfe\xff)/.test(bytes.toString('latin1', 0, 2)), 'secret', 'the file is UTF-16 text; ' + MAKE_ONE);
  const text = bytes.toString('latin1').replace(/^\xef\xbb\xbf/, '').trim();
  let secret = bytes;
  if (/^(?:[0-9a-f]{2})+$/i.test(text)) secret = Buffer.from(text, 'hex');
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) secret = Buffer.from(text, 'base64');
  else check(!/^[\x20-\x7e\s]+$/.test(text), 'secret', 'this is written text, not random bytes; ' + MAKE_ONE);
  check(secret.length >= MIN_SECRET_BYTES, 'secret',
    `${secret.length} bytes, at least ${MIN_SECRET_BYTES} random bytes are needed; ` + MAKE_ONE);
  // 32 random bytes hold about 30 different values. Fewer than 16 does not
  // happen by chance.
  check(new Set(secret).size >= 16, 'secret', 'too repetitive to be random; ' + MAKE_ONE);
  return secret;
}

function readSecretFile(file) {
  let stat;
  try { stat = fs.statSync(file); }
  catch { throw new ProfileError(file, 'secret file not found; ' + MAKE_ONE); }
  check(stat.isFile() && stat.size <= MAX_SECRET_FILE, file, 'expected a secret file of at most 64 KiB');
  return loadSecret(fs.readFileSync(file));
}

function writeSecretFile(file) {
  try {
    fs.writeFileSync(file, randomBytes(MIN_SECRET_BYTES).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    throw new ProfileError(file, e.code === 'EEXIST'
      ? 'the file exists and is not overwritten, files masked with that secret could no longer be checked'
      : 'the secret could not be written: ' + e.code);
  }
}

function hashUri(value, { tag, secret } = {}) {
  check(typeof value === 'string' && value.length > 0, 'identifier', 'expected a non-empty URI');
  if (secret === undefined) return HASH_PREFIX + createHash('sha256').update((tag || HASH_TAG) + '\n' + value).digest('hex');
  // Every spelling of one GS1 identifier gets one hash.
  return KEYED_PREFIX + createHmac('sha256', loadSecret(secret)).update((tag || KEYED_TAG) + '\n' + keyOf(value)).digest('hex');
}

/**
 * hash(value) for identifiers and digest(text) for whole documents, both with
 * the secret. secretId tells a wrong secret from a missing match. It is an
 * HMAC of a constant, so it says nothing about a random secret.
 */
function createMasker(options = {}) {
  const { allowGuessable, tag } = options;
  check(options.secret === undefined || allowGuessable !== true, 'secret', 'supply a secret or allow guessable hashes, not both');
  check(options.secret !== undefined || allowGuessable === true, 'secret',
    'masking needs a secret (--secret-file), or anybody who knows the GTIN can try every serial number; ' + MAKE_ONE +
    '. --allow-guessable accepts that risk');
  if (options.secret === undefined) {
    return { scheme: UNKEYED, tag: tag || HASH_TAG, secretId: null,
      hash: value => hashUri(value, { tag }),
      digest: text => 'sha256:' + createHash('sha256').update(text).digest('hex'),
      alerts: [{ reason: 'GUESSABLE_HASHES', detail: 'the hashes were made without a secret: anybody who knows the GTIN can hash every serial number and compare' }] };
  }
  const secret = loadSecret(options.secret);
  const keyed = text => createHmac('sha256', secret).update(text).digest('hex');
  return { scheme: KEYED, tag: tag || KEYED_TAG, secretId: secretIdOf(secret),
    hash: value => KEYED_PREFIX + keyed((tag || KEYED_TAG) + '\n' + keyOf(value)),
    digest: text => KEYED + ':' + keyed('epcis-masked-digest-v1\n' + text),
    alerts: [] };
}

function secretIdOf(secret) {
  return createHmac('sha256', loadSecret(secret)).update('epcis-masking-secret-id-v1').digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// 2. What may stay
// ---------------------------------------------------------------------------

const stay = ok => ({ ok });
const term = group => ({ group });
const each = item => ({ item });
const members = fields => ({ fields });
// The standard context fixes these two prefixes, and only ext and x_ can be added.
const known = value => (typeof value === 'string' ? lookup(value.replace(/^gs1:/, VOC).replace(/^cbv:/, CBV))?.entry : undefined);
const ID = { id: true }, PLACE_OR_PARTY = { id: true, party: true }, REMOVE = {};

const TIME = stay(value => {
  try { instant(value); return true; }
  catch { return false; }
});
const NUMBER = stay(Number.isFinite);
const UNIT = stay(value => typeof value === 'string' && /^[A-Z0-9]{2,3}$/.test(value));

const AMOUNTS = each(members({ epcClass: ID, quantity: NUMBER, uom: UNIT }));
const LINKS = { deviceID: ID, deviceMetadata: ID, rawData: ID, dataProcessingMethod: ID, bizRules: ID };
const READING = Object.fromEntries(['value', 'minValue', 'maxValue', 'meanValue', 'sDev', 'percRank', 'percValue'].map(k => [k, NUMBER]));
const REPORT = { ...LINKS, ...READING, type: term('MeasurementType'), exception: term('SensorAlertType'), component: term('Comp'),
  time: TIME, uom: UNIT, booleanValue: stay(value => typeof value === 'boolean'), uriValue: ID,
  microorganism: ID, chemicalSubstance: ID, coordinateReferenceSystem: ID, stringValue: REMOVE, hexBinaryValue: REMOVE };
// A reading stays only when the standard says what it measures. Any other type
// can be a position or a price, and a hidden name does not hide the number.
const NO_READING = { ...REPORT, ...Object.fromEntries([...Object.keys(READING), 'uom', 'booleanValue'].map(k => [k, REMOVE])) };
// A coordinate names the place that readPoint hides. Any reading that refers
// to a coordinate system can be one, and so can an axis this file cannot read.
const POSITION = ['latitude', 'longitude', 'easting', 'northing', 'altitude'];
// A length or an angle along any axis is a position too. EPCIS 2.0.1 assumes
// WGS-84 when no coordinate system is named, so x, y and z are a place on earth.
// A plain number along an axis can be the same. An acceleration cannot.
const DISTANCES = ['Length', 'Angle', 'Dimensionless', 'Count'];
function hidesReading(report) {
  const type = known(report?.type);
  if (type?.group !== 'MeasurementType' || type.term === 'Altitude') return true;
  if (report.coordinateReferenceSystem !== undefined) return true;
  // An angle without an axis can be one half of a position.
  if (report.component === undefined) return type.term === 'Angle';
  const axis = known(report.component);
  return axis?.group !== 'Comp' || POSITION.includes(axis.term) || DISTANCES.includes(type.term);
}

const EVENT = members({
  type: stay(value => TYPES.includes(value)),
  action: stay(value => ['ADD', 'OBSERVE', 'DELETE'].includes(value)),
  eventID: ID, transformationID: ID, parentID: ID,
  eventTime: TIME, recordTime: TIME,
  eventTimeZoneOffset: stay(value => typeof value === 'string' && OFFSET.test(value)),
  bizStep: term('BizStep'), disposition: term('Disp'),
  persistentDisposition: members({ set: each(term('Disp')), unset: each(term('Disp')) }),
  epcList: each(ID), childEPCs: each(ID), inputEPCList: each(ID), outputEPCList: each(ID),
  quantityList: AMOUNTS, childQuantityList: AMOUNTS, inputQuantityList: AMOUNTS, outputQuantityList: AMOUNTS,
  readPoint: members({ id: PLACE_OR_PARTY }), bizLocation: members({ id: PLACE_OR_PARTY }),
  bizTransactionList: each(members({ type: term('BTT'), bizTransaction: ID })),
  sourceList: each(members({ type: term('SDT'), source: PLACE_OR_PARTY })),
  destinationList: each(members({ type: term('SDT'), destination: PLACE_OR_PARTY })),
  errorDeclaration: members({ declarationTime: TIME, reason: term('ER'), correctiveEventIDs: each(ID) }),
  certificationInfo: { item: ID, orOne: true },
  sensorElementList: each(members({
    sensorMetadata: members({ ...LINKS, time: TIME, startTime: TIME, endTime: TIME }),
    sensorReport: each({ choose: report => members(hidesReading(report) ? NO_READING : REPORT) }),
  })),
  ilmd: REMOVE,
});

// Applies a rule. The sink decides what a hash looks like and counts by path.
// Unknown names are not repeated in the counts: a name can be private too.
function project(rule, value, path, sink) {
  if (rule.choose) return project(rule.choose(value), value, path, sink);
  if (rule.item && Array.isArray(value)) {
    return value.map(x => project(rule.item, x, path + '[]', sink)).filter(x => x !== undefined);
  }
  if (rule.orOne) return project(rule.item, value, path, sink);
  if (rule.fields && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const out = {}, prefix = path && path + '.';
    for (const [key, inner] of Object.entries(value)) {
      if (!Object.hasOwn(rule.fields, key)) {
        sink.count('removed', prefix + (key.includes(':') ? '<extension>' : '<unknown>'));
        continue;
      }
      const next = project(rule.fields[key], inner, prefix + key, sink);
      if (next !== undefined) out[key] = next;
    }
    return out;
  }
  if (rule.ok?.(value) || (rule.group && known(value)?.group === rule.group)) {
    sink.count('kept', path);
    return value;
  }
  if ((rule.id || rule.group) && typeof value === 'string' && value) return sink.hide(value, path, rule.party === true);
  sink.count('removed', path);
  return undefined;
}

const maskEvent = (event, sink) => project(EVENT, event, '', sink);

// Every value that masking hashes, with the path it was found at.
function hiddenValues(event) {
  const found = [];
  maskEvent(event, { count() {}, hide(value, path) { found.push({ value, path }); return value; } });
  return found;
}

module.exports = { HASH_PREFIX, HASH_TAG, KEYED_PREFIX, KEYED_TAG, KEYED, UNKEYED,
  loadSecret, readSecretFile, writeSecretFile, secretIdOf, hashUri, createMasker, maskEvent, hiddenValues };
