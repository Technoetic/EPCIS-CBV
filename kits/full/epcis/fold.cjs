'use strict';

// Index records needed to scope a record-time warning in memory only.
// A serialized fold must never contain excluded event bodies.
const excludedRecords = new WeakMap();
function excludedAtCutoff(state, id) { return excludedRecords.get(state)?.get(id); }

// Bitemporal point-in-time folding for EPCIS 2.0 histories.
//
// Two independent axes are evaluated deterministically:
//   * eventTime  - when the fact happened in the world (closed upper bound)
//   * recordTime - when the repository learned the assertion or declaration
//
// An original assertion without recordTime is not visible under a record-time
// cutoff (fail closed); it is reported in unknownRecordTime instead of being
// assigned an invented arrival time. A declaration is visible at a record-time
// cutoff only when both its declarationTime and its recordTime (when present)
// are at or before that cutoff. Original event IDs and error declarations are
// never modified and missing replacements are never fabricated.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { PINNED, check, byTime, context, instant } = require('./profile.cjs');
const { validateDocument } = require('./validate.cjs');
const { contentKey } = require('./hash.cjs');

// Opt-in content-key tie-break: same instant is ordered by SHA-256 of the
// event content (eventID excluded) so reissued UUIDs do not reorder rows.
function byTimeContent(a, b) {
  const diff = instant(a.eventTime) - instant(b.eventTime);
  if (diff < 0n) return -1;
  if (diff > 0n) return 1;
  const ka = contentKey(a), kb = contentKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : a.eventID < b.eventID ? -1 : a.eventID > b.eventID ? 1 :
    Number(!!a.errorDeclaration) - Number(!!b.errorDeclaration);
}

function isoOf(value) {
  return value === null || value === undefined ? null : new Date(Number(value / 1000n)).toISOString();
}

function foldState(documents, options = {}) {
  const contentKeyOrder = options.contentKeyOrder === true;
  const eventRaw = options.eventTime ?? options.asOfEventTime ?? options.at;
  const recordRaw = options.recordTime ?? options.asOfRecordTime;
  const eventCutoff = eventRaw === undefined || eventRaw === null ? null : instant(eventRaw, 'asOfEventTime');
  const recordCutoff = recordRaw === undefined || recordRaw === null ? null : instant(recordRaw, 'asOfRecordTime');

  const rows = new Map();
  const prefixes = new Map();
  let replayed = 0;
  for (const doc of documents) {
    const events = validateDocument(doc, true);
    for (const [k, v] of Object.entries(context(doc['@context']))) {
      check(!prefixes.has(k) || prefixes.get(k) === v, '@context', 'conflicting extension prefix', 'Conflict');
      prefixes.set(k, v);
    }
    for (const event of events) {
      const { eventID, errorDeclaration, recordTime, ...data } = event;
      let row = rows.get(eventID);
      if (!row) {
        row = { data };
        rows.set(eventID, row);
      }
      check(isDeepStrictEqual(row.data, data), 'eventID', 'different content for the same ID', 'Conflict');
      const slot = errorDeclaration ? 'declaration' : 'original';
      const recordKey = slot + 'RecordTime';
      const at = recordTime === undefined ? null : instant(recordTime, 'recordTime');
      if (row[slot]) {
        check(isDeepStrictEqual(row[slot].errorDeclaration, errorDeclaration),
          'errorDeclaration', 'cannot replace a declaration', 'Conflict');
        replayed++;
        if (at !== null && (row[recordKey] === null || at < row[recordKey])) row[recordKey] = at;
      } else {
        row[slot] = event;
        row[recordKey] = at;
      }
    }
  }

  const raw = [], effective = [], absentOriginals = [], unresolved = new Set();
  const ignored = [], unknownRecordTime = [], unresolvedDetails = [], absentOriginalDetails = [];
  const visibleDeclarations = new Set(), visibleOriginals = new Set();
  const declarationTime = event => instant(event.errorDeclaration.declarationTime, 'declarationTime');

  for (const [id, row] of rows) {
    const rowEventAt = instant(row.data.eventTime, 'eventTime');
    const eventInWindow = eventCutoff === null || rowEventAt <= eventCutoff;
    if (row.original) {
      let reason = null;
      if (!eventInWindow) reason = 'AFTER_EVENT_TIME';
      else if (recordCutoff !== null) {
        if (row.originalRecordTime === null) {
          reason = 'UNKNOWN_RECORD_TIME';
          unknownRecordTime.push({ eventID: id, slot: 'original', reason });
        } else if (row.originalRecordTime > recordCutoff) reason = 'NOT_YET_RECORDED';
      }
      if (reason) ignored.push({ eventID: id, slot: 'original', reason });
      else {
        visibleOriginals.add(id);
        raw.push(row.original);
      }
    }
    if (row.declaration) {
      let reason = null;
      const declared = declarationTime(row.declaration);
      if (!eventInWindow) reason = 'AFTER_EVENT_TIME';
      else if (recordCutoff !== null) {
        if (declared > recordCutoff) reason = 'DECLARATION_AFTER_AS_OF';
        else if (row.declarationRecordTime !== null && row.declarationRecordTime > recordCutoff) {
          reason = 'NOT_YET_RECORDED';
        }
      }
      if (reason) ignored.push({ eventID: id, slot: 'declaration', reason });
      else {
        visibleDeclarations.add(id);
        raw.push(row.declaration);
        for (const ref of row.declaration.errorDeclaration.correctiveEventIDs || []) {
          if (!rows.has(ref)) {
            unresolved.add(ref);
            unresolvedDetails.push({ correctiveEventID: ref, declaredBy: id, reason: 'ABSENT' });
          }
        }
      }
    }
    if (!row.original) {
      if (visibleDeclarations.has(id)) {
        absentOriginals.push(id);
        absentOriginalDetails.push({ eventID: id, reason: 'ORIGINAL_NOT_IN_INPUT' });
      }
    } else if (visibleDeclarations.has(id) && !visibleOriginals.has(id)) {
      absentOriginals.push(id);
      absentOriginalDetails.push({ eventID: id, reason: 'ORIGINAL_NOT_VISIBLE_AT_AS_OF' });
    }
  }

  for (const id of visibleOriginals) {
    if (!visibleDeclarations.has(id)) effective.push(rows.get(id).original);
  }

  // Check corrective replacement availability at this belief time and detect
  // cycles among the declarations visible as of the requested cutoff.
  for (const id of visibleDeclarations) {
    const row = rows.get(id);
    for (const ref of row.declaration.errorDeclaration.correctiveEventIDs || []) {
      if (!rows.has(ref)) continue;
      if (!visibleOriginals.has(ref) && !visibleDeclarations.has(ref)) {
        if (!unresolved.has(ref)) {
          unresolved.add(ref);
          unresolvedDetails.push({ correctiveEventID: ref, declaredBy: id,
            reason: rows.get(ref).original ? 'CORRECTIVE_NOT_VISIBLE_AT_AS_OF' : 'CORRECTIVE_HAS_NO_ORIGINAL' });
        }
      }
    }
  }
  const pending = new Map();
  for (const id of visibleDeclarations) {
    for (const ref of rows.get(id).declaration.errorDeclaration.correctiveEventIDs || []) {
      if (rows.has(ref)) pending.set(ref, (pending.get(ref) || 0) + 1);
    }
  }
  const ready = [...rows.keys()].filter(id => !pending.has(id));
  for (const id of ready) {
    if (!visibleDeclarations.has(id)) continue;
    for (const ref of rows.get(id).declaration.errorDeclaration.correctiveEventIDs || []) {
      if (!pending.has(ref)) continue;
      pending.set(ref, pending.get(ref) - 1);
      if (pending.get(ref) === 0) ready.push(ref);
    }
  }
  check(ready.length === rows.size, 'correctiveEventIDs', 'cycle in corrections', 'Conflict');

  const order = contentKeyOrder ? byTimeContent : byTime;
  raw.sort(order);
  effective.sort(order);
  const digest = createHash('sha256').update(contentKeyOrder
    ? effective.map(e => instant(e.eventTime).toString() + '\n' + contentKey(e)).join('\n')
    : effective.map(e => e.eventID).join('\n')).digest('hex');
  const asOf = { eventTime: eventRaw ?? null, recordTime: recordRaw ?? null };
  const state = {
    raw, effective, replayed, absentOriginals, unresolved: [...unresolved],
    context: prefixes.size ? [PINNED, Object.fromEntries(prefixes)] : [PINNED],
    asOf,
    bitemporal: {
      asOf,
      counts: {
        rows: rows.size, raw: raw.length, effective: effective.length,
        visibleOriginals: visibleOriginals.size, visibleDeclarations: visibleDeclarations.size,
        ignored: ignored.length, unknownRecordTime: unknownRecordTime.length,
        absentOriginals: absentOriginals.length, unresolvedCorrections: unresolved.size,
      },
      ignored, unknownRecordTime, unresolvedDetails, absentOriginalDetails,
      effectiveEventIDs: effective.map(e => e.eventID),
      stateDigest: 'sha256:' + digest,
      ...(contentKeyOrder ? { contentKeyOrder: true } : {}),
    },
  };
  if (recordCutoff !== null) {
    const excluded = new Map();
    for (const item of ignored) {
      if (item.reason !== 'AFTER_EVENT_TIME') excluded.set(item.eventID, rows.get(item.eventID).data);
    }
    excludedRecords.set(state, excluded);
  }
  return state;
}

module.exports = { foldState, fold_state: foldState, excludedAtCutoff };
