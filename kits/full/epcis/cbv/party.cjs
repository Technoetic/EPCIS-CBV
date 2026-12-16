'use strict';

const { check, list, instant, object, uri, term } = require('../profile.cjs');
const { validateDocument } = require('../validate.cjs');
const { identity } = require('../hash.cjs');
const { review } = require('./review.cjs');

const CONTEXT = 'https://semiceu.github.io/Core-Business-Vocabulary/releases/2.3.0/context/core-business-ap.jsonld';

// A single contractual link. Never turn a location, unqualified GLN or company
// name into ownership. Only compare PGLN and its canonical AI 417 spelling.
function partyKey(id, path) {
  uri(id, path);
  if (/^https:\/\/id\.gs1\.org\/417\/\d{13}$/.test(id)) return id;
  if (/^urn:epc:id:pgln:\d{6,12}\.\d*$/.test(id)) return identity(id);
}

function indexRows(mapping) {
  object(mapping, 'mapping');
  check(typeof mapping.version === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(mapping.version),
    'mapping.version', 'supply a stable mapping version');
  return list(mapping.rows, 'mapping.rows').map((item, index) => {
    const path = 'mapping.rows[' + index + ']';
    object(item, path);
    const start = instant(item.validFrom, path + '.validFrom');
    const end = instant(item.validUntil, path + '.validUntil');
    check(start < end, path, 'invalid validity interval');
    check(['owning_party', 'possessing_party'].includes(item.role), path, 'expected a party role');
    const key = partyKey(item.party, path + '.party');
    check(key, path, 'expected a PGLN URN or a canonical AI 417 Digital Link');
    for (const k of ['entity', 'issuer', 'scheme']) uri(item[k], path + '.' + k);
    check(typeof item.notation === 'string' && item.notation.trim().length > 0, path, 'use a textual register number');
    return { item, key, start, end, index };
  });
}

// Reject expanded predicates, nested contexts, aliases and graphs. Reading
// only the first compact property could otherwise hide conflicting assertions.
function shape(value, keys) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => keys.includes(k));
}
function compactEntity(e) {
  if (!shape(e, ['@context', '@id', '@type', 'legalIdentifier', 'legalName', 'hasLegalStatus'])) return false;
  const ref = v => shape(v, ['@type', '@id']) && typeof v['@id'] === 'string' &&
    (v['@type'] === undefined || typeof v['@type'] === 'string');
  const id = e.legalIdentifier;
  if (id && (!shape(id, ['@type', '@id', 'notation', 'issuedBy', 'schema']) ||
    (id['@id'] !== undefined && typeof id['@id'] !== 'string') ||
    (id.issuedBy && !ref(id.issuedBy)) || (id.schema && !ref(id.schema)))) return false;
  const name = e.legalName, status = e.hasLegalStatus;
  if (name !== undefined && typeof name !== 'string' &&
    (!shape(name, ['@value', '@language']) || typeof name['@value'] !== 'string' ||
      (name['@language'] !== undefined && typeof name['@language'] !== 'string'))) return false;
  if (status !== undefined && (!shape(status, ['@type', 'legalEntityStatus', 'legalStatusDate']) ||
    typeof status['@type'] !== 'string' || !ref(status.legalEntityStatus) || typeof status.legalStatusDate !== 'string')) return false;
  return true;
}

function matchParty(doc, mapping, entity) {
  const events = validateDocument(doc);
  const rows = indexRows(mapping);
  const hold = reason => ({ matched: false, reason, version: mapping.version });
  if (events.length !== 1 || events[0].errorDeclaration || !events[0].bizStep ||
    term('BizStep', events[0].bizStep) !== 'shipping') return hold('SingleShipmentRequired');
  if (!review([doc], 'compatible').valid) return hold('ShipmentReview');
  const event = events[0];
  const owners = (event.destinationList || []).filter(r => term('SDT', r.type) === 'owning_party');
  if (owners.length !== 1) return hold('OwnerCount');
  const key = partyKey(owners[0].destination, 'destination');
  if (!key) return hold('OwnerKey');
  const time = instant(event.eventTime);
  const active = rows.filter(r => r.item.role === 'owning_party' && r.key === key && r.start <= time && time < r.end);
  if (!active.length) return hold('NoActiveMapping');
  if (active.length !== 1) return hold('OverlappingMappings');
  const { item, index } = active[0];
  if (item.approved !== true) return hold('ApprovalRequired');

  // Only the compact single-node fixture shape is supported. No remote
  // resolution, JSON-LD graph traversal or inference from legal status.
  if (entity?.['@context'] !== CONTEXT || !compactEntity(entity)) return hold('EntityContext');
  const id = entity.legalIdentifier;
  if (entity['@type'] !== 'LegalEntity' || !entity['@id'] || id?.['@type'] !== 'Identifier' ||
      !id.issuedBy?.['@id'] || !id.schema?.['@id'] || id.notation == null) return hold('RegistrationRequired');
  if (entity['@id'] !== item.entity || id.issuedBy['@id'] !== item.issuer ||
      id.schema['@id'] !== item.scheme || id.notation !== item.notation) return hold('RegistrationMismatch');
  return { matched: true, version: mapping.version, row: index, eventID: event.eventID,
    eventTime: event.eventTime, role: item.role, party: key, entity: item.entity };
}

module.exports = { matchParty };
