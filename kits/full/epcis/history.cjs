'use strict';

const { isDeepStrictEqual } = require('node:util');
const { PINNED, check, byTime, context } = require('./profile.cjs');
const { validateDocument } = require('./validate.cjs');

// An eventID has one assertion and at most one error declaration. A filtered
// query response may contain just the declaration. Never fabricate its original.
function history(documents) {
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
      if (row[slot]) {
        check(isDeepStrictEqual(row[slot].errorDeclaration, errorDeclaration),
          'errorDeclaration', 'cannot replace a declaration', 'Conflict');
        replayed++;
      } else row[slot] = event;
    }
  }

  const raw = [], effective = [], absentOriginals = [], unresolved = new Set();
  const pending = new Map();
  const refs = row => row.declaration?.errorDeclaration.correctiveEventIDs || [];
  for (const [id, row] of rows) {
    if (row.original) raw.push(row.original);
    else absentOriginals.push(id);
    if (row.declaration) raw.push(row.declaration);
    else effective.push(row.original);
    for (const ref of refs(row)) {
      if (!rows.has(ref)) unresolved.add(ref);
      else pending.set(ref, (pending.get(ref) || 0) + 1);
    }
  }
  // Kahn's algorithm handles long chains and diamonds without recursion.
  const ready = [...rows.keys()].filter(id => !pending.has(id));
  for (const id of ready) {
    for (const ref of refs(rows.get(id))) {
      if (!pending.has(ref)) continue;
      pending.set(ref, pending.get(ref) - 1);
      if (pending.get(ref) === 0) ready.push(ref);
    }
  }
  check(ready.length === rows.size, 'correctiveEventIDs', 'cycle in corrections', 'Conflict');
  return {
    raw: raw.sort(byTime), effective: effective.sort(byTime), replayed, absentOriginals,
    unresolved: [...unresolved], context: prefixes.size ? [PINNED, Object.fromEntries(prefixes)] : [PINNED],
  };
}

module.exports = { history };
