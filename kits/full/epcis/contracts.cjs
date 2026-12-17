'use strict';

// Offline BioQ/AstroQ-style result contracts. Each function works only on
// local EPCIS documents and standard rules; no service is contacted.
const { check, instant, term } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { trace } = require('./trace.cjs');
const { compile } = require('./query.cjs');
const { lookup, entries, groups } = require('./cbv/catalog.cjs');
const { inspectIdentifier, toDigitalLink } = require('./digitallink.cjs');

const COOCCURRENCE_CAVEAT =
  'Co-occurrence is not proof of causation or contamination; zero co-occurrences do not establish safety.';
const RETIREMENT_CAVEAT =
  'Proposed substitution with evidence only; differences between CBV 1.2.2 and 2.0 do not imply automatic conversion.';
const SENSOR_CAVEAT =
  'Anomaly scores are statistical signals from local sensor reports, not a physical non-conformance determination.';

function round6(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? value : Number(value.toFixed(6));
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function loadHistory(documents, options = {}) {
  if (options.history) return options.history;
  if (options.fold) return foldState(documents, options.fold);
  return history(documents);
}

function normalizeWindow(window) {
  if (!window) return null;
  const geRaw = window.ge ?? window.GE_eventTime;
  const ltRaw = window.lt ?? window.LT_eventTime;
  const ge = geRaw !== undefined && geRaw !== null ? instant(geRaw, 'window.ge') : null;
  const lt = ltRaw !== undefined && ltRaw !== null ? instant(ltRaw, 'window.lt') : null;
  if (ge !== null && lt !== null) check(ge < lt, 'window', 'window start must precede its end', 'InvalidInput');
  return { ge, lt, raw: { ge: geRaw ?? null, lt: ltRaw ?? null } };
}

function inWindow(event, window) {
  if (!window) return true;
  const at = instant(event.eventTime);
  return (window.ge === null || at >= window.ge) && (window.lt === null || at < window.lt);
}

function eventIdentifiers(ev) {
  const out = [];
  for (const f of ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList']) for (const v of ev[f] || []) out.push(v);
  if (ev.parentID) out.push(ev.parentID);
  for (const f of ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList']) {
    for (const q of ev[f] || []) out.push(q.epcClass);
  }
  return out;
}

function rootScope(h, root) {
  const result = trace(h, root);
  const scope = new Set([result.root]);
  for (const key of ['produced', 'outputClasses', 'contributingInputs', 'shipped', 'received']) {
    for (const v of result[key] || []) scope.add(v);
  }
  for (const t of result.transformations || []) for (const id of t.events || []) scope.add(id);
  for (const s of [...(result.shipments || []), ...(result.receipts || [])]) {
    for (const v of [...(s.scanned || []), ...(s.affected || []), ...(s.direct || [])]) scope.add(v);
    for (const inf of s.inferred || []) scope.add(inf.id);
  }
  for (const list of ['packaging', 'associations', 'transactions']) {
    for (const entry of result[list] || []) {
      scope.add(entry.parent);
      for (const m of entry.members || []) scope.add(m);
    }
  }
  return scope;
}

// ---------------------------------------------------------------------------
// queryWindowDisclosure
// ---------------------------------------------------------------------------

function normalizeFilterEntry(entry) {
  if (typeof entry === 'string') return { param: entry };
  if (typeof entry === 'number') return { code: String(entry) };
  if (!entry || typeof entry !== 'object') return { param: String(entry) };
  if (typeof entry.code === 'string') return { ...entry };
  return { ...entry };
}

function queryWindowDisclosure(input = {}) {
  const limits = { ...(input.limits || {}) };
  const out = {
    schema: 'epcis/query-window-disclosure/1.0',
    filtersApplied: (input.filtersApplied || []).map(normalizeFilterEntry),
    order: input.order && input.order.by
      ? { by: input.order.by, direction: input.order.direction || 'DESC' } : null,
    eventWindow: input.eventWindow
      ? { ge: input.eventWindow.ge ?? null, lt: input.eventWindow.lt ?? null,
        ...(input.eventWindow.at !== undefined ? { at: input.eventWindow.at } : {}) } : null,
    recordWindow: input.recordWindow
      ? { ge: input.recordWindow.ge ?? null, lt: input.recordWindow.lt ?? null,
        ...(input.recordWindow.at !== undefined ? { at: input.recordWindow.at } : {}) } : null,
    effective: !!input.effective,
    limits,
    truncated: !!input.truncated,
    omittedCount: input.omittedCount ?? 0,
    matchedCount: input.matchedCount ?? null,
    returnedCount: input.returnedCount ?? null,
    page: input.page ?? null,
    appliedBy: input.appliedBy || 'cli',
    warnings: (input.warnings || []).map(normalizeFilterEntry),
  };
  return out;
}

function queryWindowForQuery(query, counts = {}, options = {}) {
  const filters = [];
  for (const key of Object.keys(query).sort()) {
    if (['orderBy', 'orderDirection', 'eventCountLimit', 'maxEventCount'].includes(key)) continue;
    filters.push({ param: key, value: structuredClone(query[key]) });
  }
  const eventWindow = query.GE_eventTime !== undefined || query.LT_eventTime !== undefined
    ? { ge: query.GE_eventTime ?? null, lt: query.LT_eventTime ?? null } : null;
  const recordWindow = query.GE_recordTime !== undefined || query.LT_recordTime !== undefined
    ? { ge: query.GE_recordTime ?? null, lt: query.LT_recordTime ?? null } : null;
  const limits = {};
  if (options.sqlScanLimit !== undefined) limits.sqlScanLimit = options.sqlScanLimit;
  if (query.eventCountLimit !== undefined) limits.eventCountLimit = query.eventCountLimit;
  if (query.maxEventCount !== undefined) limits.maxEventCount = query.maxEventCount;
  if (options.pageSize !== undefined) limits.pageSize = options.pageSize;
  if (options.snapshotTtlSec !== undefined) limits.snapshotTtlSec = options.snapshotTtlSec;
  const matched = counts.matchedCount ?? null;
  const returned = counts.returnedCount ?? null;
  const truncated = !!counts.truncated || (matched !== null && returned !== null && returned < matched);
  const omitted = counts.omittedCount ?? (truncated && matched !== null && returned !== null ? matched - returned : 0);
  const warnings = [...(options.warnings || [])];
  if (truncated && query.eventCountLimit !== undefined) {
    warnings.push({
      code: 'LIMIT_APPLIED',
      message: 'eventCountLimit returned an initial slice of the matching events',
      limit: query.eventCountLimit,
      matchedCount: matched,
      returnedCount: returned,
      omittedCount: omitted,
    });
  }
  if (options.ignoredBySql && options.ignoredBySql.length) {
    warnings.push({
      code: 'FILTER_IGNORED_BY_SQL',
      message: 'some filters are applied only after the SQL scan result and do not narrow the database scan',
      parameters: [...options.ignoredBySql].sort(),
    });
  }
  return queryWindowDisclosure({
    filtersApplied: filters,
    order: query.orderBy ? { by: query.orderBy, direction: query.orderDirection || 'DESC' } : null,
    eventWindow, recordWindow,
    effective: !!options.effective,
    limits,
    truncated,
    omittedCount: omitted,
    matchedCount: matched,
    returnedCount: returned,
    page: options.page ?? null,
    appliedBy: options.appliedBy || 'cli',
    warnings,
  });
}

function disclosureForLocalQuery(query, events, result, options = {}) {
  const base = {};
  for (const [k, v] of Object.entries(query)) {
    if (['orderBy', 'orderDirection', 'eventCountLimit', 'maxEventCount'].includes(k)) continue;
    base[k] = v;
  }
  const matched = compile(base)(events).length;
  const returned = result.length;
  return queryWindowForQuery(query, { matchedCount: matched, returnedCount: returned,
    truncated: returned < matched, omittedCount: matched - returned }, {
    ...options, appliedBy: 'cli',
  });
}

// ---------------------------------------------------------------------------
// lotCooccurrence
// ---------------------------------------------------------------------------

function cooccurrenceContextId(ev) {
  if (ev.type === 'TransformationEvent' && ev.transformationID) return 'process:' + ev.transformationID;
  if ((ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') && ev.parentID) {
    return 'aggregation:' + ev.eventID;
  }
  return 'event:' + ev.eventID;
}

function sdTerm(value) {
  const hit = lookup(value);
  if (hit?.entry.group === 'SDT') return hit.entry.term;
  try { return term('SDT', value); } catch { return null; }
}

function lotCooccurrence(documents, options = {}) {
  const h = loadHistory(documents, options);
  let events = (options.events || h.effective).slice();
  const window = normalizeWindow(options.window || options.eventWindow);
  events = events.filter(ev => inWindow(ev, window));
  if (options.root) {
    const scope = rootScope(h, options.root);
    events = events.filter(ev => eventIdentifiers(ev).some(id => scope.has(id)) ||
      (ev.type === 'TransformationEvent' && scope.has(ev.transformationID)));
  }
  const resourcesWanted = new Set((options.resources || ['material', 'equipment', 'supplier']));
  for (const r of resourcesWanted) {
    check(['material', 'equipment', 'supplier'].includes(r), 'resources',
      'expected material, equipment or supplier', 'InvalidInput');
  }
  const minCount = options.minCount === undefined ? 1 : Number(options.minCount);
  check(Number.isSafeInteger(minCount) && minCount >= 1, 'minCount', 'expected a positive integer', 'InvalidInput');
  const rareThreshold = options.rareThreshold === undefined ? 1 : Number(options.rareThreshold);
  check(Number.isSafeInteger(rareThreshold) && rareThreshold >= 0, 'rareThreshold', 'expected a non-negative integer', 'InvalidInput');

  const warnings = [];
  const contexts = new Map(); // id -> { resources: Map(key->{type,id}), events:Set, suppliersByRole: Map(role->Map(id->Set eventIDs)) }
  const unmapped = new Map(); // key -> { resource, eventIDs:Set }
  const resourceContexts = new Map();

  function context(id) {
    if (!contexts.has(id)) contexts.set(id, { resources: new Map(), events: new Set(),
      suppliersByRole: new Map() });
    return contexts.get(id);
  }
  function addResource(ctx, ctxId, type, id, field, eventID) {
    if (!id || !resourcesWanted.has(type)) return;
    const key = type + '\u0000' + id;
    if (!ctx.resources.has(key)) ctx.resources.set(key, { type, id, basis: new Set() });
    ctx.resources.get(key).basis.add(type + ':' + field);
    if (type !== 'supplier' && /^urn:epc:/i.test(id)) {
      try { toDigitalLink(id); }
      catch (e) {
        if (!unmapped.has(key)) unmapped.set(key, { resource: { type, id }, eventIDs: new Set() });
        unmapped.get(key).eventIDs.add(eventID);
      }
    }
    if (!resourceContexts.has(key)) resourceContexts.set(key, new Set());
    resourceContexts.get(key).add(ctxId);
  }
  for (const ev of events) {
    const ctxId = cooccurrenceContextId(ev);
    const ctx = context(ctxId);
    ctx.events.add(ev.eventID);
    if (ev.type === 'TransformationEvent') {
      for (const id of ev.inputEPCList || []) addResource(ctx, ctxId, 'material', id, 'inputEPCList', ev.eventID);
      for (const q of ev.inputQuantityList || []) addResource(ctx, ctxId, 'material', q.epcClass, 'inputQuantityList', ev.eventID);
    }
    if (ev.readPoint?.id) addResource(ctx, ctxId, 'equipment', ev.readPoint.id, 'readPoint', ev.eventID);
    if (ev.bizLocation?.id) addResource(ctx, ctxId, 'equipment', ev.bizLocation.id, 'bizLocation', ev.eventID);
    for (const element of ev.sensorElementList || []) {
      if (element.sensorMetadata?.deviceID) {
        addResource(ctx, ctxId, 'equipment', element.sensorMetadata.deviceID, 'sensorMetadata.deviceID', ev.eventID);
      }
      for (const r of element.sensorReport || []) {
        if (r.deviceID) addResource(ctx, ctxId, 'equipment', r.deviceID, 'sensorReport.deviceID', ev.eventID);
      }
    }
    for (const [field, key] of [['sourceList', 'source'], ['destinationList', 'destination']]) {
      for (const row of ev[field] || []) {
        const id = row[key];
        const sdt = sdTerm(row.type);
        if (!(sdt === 'owning_party' || sdt === 'possessing_party')) continue;
        addResource(ctx, ctxId, 'supplier', id, field, ev.eventID);
        const role = field === 'sourceList' ? 'source' : 'destination';
        if (!ctx.suppliersByRole.has(role)) ctx.suppliersByRole.set(role, new Map());
        if (!ctx.suppliersByRole.get(role).has(id)) ctx.suppliersByRole.get(role).set(id, new Set());
        ctx.suppliersByRole.get(role).get(id).add(ev.eventID);
      }
    }
  }
  // Drop contexts without derived resources.
  for (const [ctxId, ctx] of [...contexts]) {
    if (!ctx.resources.size) contexts.delete(ctxId);
  }
  const totalContexts = contexts.size;
  const pairMap = new Map();
  for (const [ctxId, ctx] of contexts) {
    const keys = [...ctx.resources.keys()].sort((x, y) => {
      const a = ctx.resources.get(x), b = ctx.resources.get(y);
      return compareText(a.type, b.type) || compareText(a.id, b.id);
    });
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const pk = keys[i] + '\u0001' + keys[j];
        if (!pairMap.has(pk)) {
          pairMap.set(pk, {
            a: ctx.resources.get(keys[i]), b: ctx.resources.get(keys[j]),
            contexts: new Set(), eventIDs: new Set(), basis: new Set(),
          });
        }
        const pair = pairMap.get(pk);
        pair.contexts.add(ctxId);
        for (const eid of ctx.events) pair.eventIDs.add(eid);
        for (const basis of ctx.resources.get(keys[i]).basis) pair.basis.add(basis);
        for (const basis of ctx.resources.get(keys[j]).basis) pair.basis.add(basis);
      }
    }
  }
  const pairList = [...pairMap.values()].map(pair => {
    const ctxA = resourceContexts.get(pair.a.type + '\u0000' + pair.a.id)?.size || 0;
    const ctxB = resourceContexts.get(pair.b.type + '\u0000' + pair.b.id)?.size || 0;
    const lotCount = pair.contexts.size;
    const support = totalContexts ? lotCount / totalContexts : 0;
    const lift = ctxA && ctxB ? (lotCount * totalContexts) / (ctxA * ctxB) : null;
    return {
      a: { type: pair.a.type, id: pair.a.id }, b: { type: pair.b.type, id: pair.b.id },
      cooccurCount: pair.eventIDs.size,
      lotCount,
      support: round6(support),
      lift: lift === null ? null : round6(lift),
      eventIDs: [...pair.eventIDs].sort(),
      basis: [...pair.basis].sort(),
    };
  }).sort((x, y) =>
    y.cooccurCount - x.cooccurCount || y.lotCount - x.lotCount ||
    compareText(x.a.type, y.a.type) || compareText(x.a.id, y.a.id) ||
    compareText(x.b.type, y.b.type) || compareText(x.b.id, y.b.id));

  const anomalies = [];
  for (const pair of pairList) {
    if (totalContexts > rareThreshold && pair.lotCount <= rareThreshold) {
      anomalies.push({
        pair: { a: pair.a, b: pair.b },
        reason: 'RARE_COMBINATION',
        score: round6(1 - pair.support),
        evidenceEventIDs: pair.eventIDs,
      });
    }
  }
  // Mixed supplier: a context tied to multiple distinct parties in the same role.
  const mixed = new Map();
  for (const [ctxId, ctx] of contexts) {
    for (const [role, suppliers] of ctx.suppliersByRole) {
      const ids = [...suppliers.keys()].sort();
      if (ids.length < 2) continue;
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const pk = role + '\u0000' + ids[i] + '\u0000' + ids[j];
          if (!mixed.has(pk)) mixed.set(pk, {
            role,
            pair: { a: { type: 'supplier', id: ids[i] }, b: { type: 'supplier', id: ids[j] } },
            contexts: new Set(), eventIDs: new Set(),
          });
          mixed.get(pk).contexts.add(ctxId);
          for (const eid of ctx.events) mixed.get(pk).eventIDs.add(eid);
        }
      }
    }
  }
  for (const slot of mixed.values()) {
    anomalies.push({
      pair: slot.pair,
      reason: 'MIXED_SUPPLIER',
      score: slot.contexts.size,
      role: slot.role,
      evidenceEventIDs: [...slot.eventIDs].sort(),
    });
  }
  for (const item of unmapped.values()) {
    anomalies.push({
      pair: { a: item.resource, b: null },
      reason: 'UNMAPPED_RESOURCE',
      score: null,
      evidenceEventIDs: [...item.eventIDs].sort(),
    });
  }
  anomalies.sort((x, y) =>
    compareText(x.reason, y.reason) ||
    compareText(x.pair?.a?.type || '', y.pair?.a?.type || '') ||
    compareText(x.pair?.a?.id || '', y.pair?.a?.id || '') ||
    compareText(x.pair?.b?.type || '', y.pair?.b?.type || '') ||
    compareText(x.pair?.b?.id || '', y.pair?.b?.id || ''));

  return {
    schema: 'epcis/lot-cooccurrence/1.0',
    reviewRequired: true,
    caveat: COOCCURRENCE_CAVEAT,
    stats: { events: events.length, contexts: totalContexts, resources: resourceContexts.size, pairs: pairList.length },
    pairs: pairList.filter(pair => pair.lotCount >= minCount),
    anomalies,
    disclosure: queryWindowDisclosure({
      filtersApplied: [
        ...(options.root ? [{ param: 'root', value: options.root }] : []),
        ...(options.resources ? [{ param: 'resources', value: [...resourcesWanted].sort() }] : []),
      ],
      eventWindow: window?.raw ?? null,
      effective: true,
      limits: { minCount, rareThreshold },
      truncated: false,
      appliedBy: 'cli',
      warnings: h.unresolved?.length ? [{ code: 'UNRESOLVED_CORRECTIONS', eventIDs: h.unresolved }] : [],
    }),
  };
}

// ---------------------------------------------------------------------------
// identifierRetirementChain
// ---------------------------------------------------------------------------

function termStepInput(termInput) {
  if (typeof termInput === 'string') return { group: undefined, value: termInput };
  return termInput && typeof termInput === 'object'
    ? { group: termInput.group, value: termInput.value } : null;
}

function identifierRetirementChain(input = {}, options = {}) {
  const steps = [];
  let reviewRequired = false;
  const rank = { mapped: 0, ambiguous: 1, unmapped: 2, 'fail-closed': 3 };
  function add(step) {
    steps.push(step);
    if (step.status !== 'mapped' || step.deprecated) reviewRequired = true;
  }

  if (input.identifier !== undefined) {
    const value = input.identifier;
    if (typeof value === 'string' && /^urn:epc:/i.test(value)) {
      try {
        const mapped = toDigitalLink(value);
        add({
          from: { kind: 'epc-urn', value },
          to: { kind: 'digital-link', value: mapped.digitalLink },
          scheme: mapped.scheme, level: mapped.level,
          basis: 'TDS_DIGITAL_LINK', status: 'mapped',
        });
      } catch (e) {
        add({
          from: { kind: 'epc-urn', value },
          to: null,
          basis: 'TDS_DIGITAL_LINK',
          status: e.code === 'UnsupportedScheme' ? 'unmapped' : 'fail-closed',
          reason: e.code || 'INVALID_IDENTIFIER',
        });
      }
    } else if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
      const info = inspectIdentifier(value, options);
      if (info.ok && info.gcpLengthRequired) {
        add({
          from: { kind: 'digital-link', value },
          to: { kind: 'digital-link', value },
          basis: 'TDS_DIGITAL_LINK', status: 'mapped', checkDigit: 'valid',
          note: 'ALREADY_DIGITAL_LINK', gcpLengthRequired: true,
        });
      } else if (info.ok) {
        add({
          from: { kind: 'digital-link', value },
          to: { kind: 'digital-link', value },
          basis: 'TDS_DIGITAL_LINK', status: 'mapped', checkDigit: 'valid',
          note: 'ALREADY_DIGITAL_LINK', scheme: info.scheme,
        });
      } else {
        add({
          from: { kind: 'digital-link', value },
          to: null,
          basis: 'TDS_DIGITAL_LINK',
          status: 'fail-closed',
          reason: info.code || 'INVALID_IDENTIFIER',
        });
      }
    } else {
      add({ from: { kind: 'epc-urn', value: value ?? null }, to: null,
        basis: 'TDS_DIGITAL_LINK', status: 'unmapped', reason: 'UNRECOGNISED_IDENTIFIER' });
    }
  }

  if (input.term !== undefined) {
    const t = termStepInput(input.term);
    if (!t || typeof t.value !== 'string' || !t.value) {
      add({ from: { kind: 'cbv-1.2.2-term', value: null }, to: null,
        basis: 'CBV2_CROSSWALK', status: 'fail-closed', reason: 'INVALID_TERM_INPUT' });
    } else {
      const removed = ['transforming', 'urn:epcglobal:cbv:bizstep:transforming',
        'https://ref.gs1.org/cbv/BizStep-transforming'];
      if (removed.includes(t.value)) {
        add({
          from: { kind: 'cbv-1.2.2-term', value: t.value },
          to: null,
          basis: 'CBV2_CROSSWALK',
          status: 'fail-closed',
          reason: 'REMOVED_IN_CBV_2_0',
        });
      } else {
        let candidates = entries.filter(e =>
          (!t.group || e.group === t.group) &&
          (e.term === t.value || e.web === t.value || e.urn === t.value));
        if (!t.group) candidates = entries.filter(e =>
          (e.term === t.value || e.web === t.value || e.urn === t.value));
        if (t.group && !groups.includes(t.group)) {
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: null, basis: 'CBV2_CROSSWALK', status: 'fail-closed', reason: 'UNKNOWN_GROUP',
          });
        } else if (candidates.length === 0) {
          const wrong = entries.find(e => e.term === t.value || e.web === t.value || e.urn === t.value);
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: null, basis: 'CBV2_CROSSWALK',
            status: wrong ? 'fail-closed' : 'unmapped',
            reason: wrong ? 'WRONG_VOCABULARY' : 'UNKNOWN_TERM',
          });
        } else if (candidates.length > 1) {
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: null, basis: 'CBV2_CROSSWALK', status: 'ambiguous',
            candidates: candidates.map(e => ({ group: e.group, term: e.term, web: e.web })),
          });
        } else {
          const entry = candidates[0];
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: { kind: 'cbv-2.0-term', value: entry.web, term: entry.term, group: entry.group },
            basis: 'CBV2_CROSSWALK', status: 'mapped',
            ...(entry.deprecated ? { deprecated: true } : {}),
          });
        }
      }
    }
  }

  let terminal = null;
  if (input.eventID !== undefined) {
    const docs = options.documents || input.documents || [];
    if (!docs.length) {
      add({
        from: { kind: 'event-id', value: input.eventID },
        to: null, basis: 'ERROR_DECLARATION', status: 'fail-closed', reason: 'NO_CORRECTION_HISTORY',
      });
      terminal = { kind: 'event-id', value: input.eventID, present: false, corrected: false };
    } else {
      const h = history(docs);
      const byId = new Map();
      for (const ev of h.raw) {
        if (!byId.has(ev.eventID)) byId.set(ev.eventID, { originals: [], declarations: [] });
        if (ev.errorDeclaration) byId.get(ev.eventID).declarations.push(ev);
        else byId.get(ev.eventID).originals.push(ev);
      }
      let current = input.eventID;
      const visited = new Set([current]);
      let corrected = false;
      let stop = false;
      while (!stop) {
        const row = byId.get(current);
        if (!row) {
          if (corrected) {
            terminal = { kind: 'event-id', value: current, present: false, corrected: false };
            reviewRequired = true;
          } else {
            add({ from: { kind: 'event-id', value: current }, to: null,
              basis: 'ERROR_DECLARATION', status: 'unmapped', reason: 'EVENT_NOT_FOUND' });
            terminal = { kind: 'event-id', value: current, present: false, corrected: false };
          }
          break;
        }
        if (!row.declarations.length) {
          terminal = { kind: 'event-id', value: current, present: true, corrected: false };
          break;
        }
        const declaration = row.declarations[0];
        const refs = declaration.errorDeclaration.correctiveEventIDs || [];
        if (!refs.length) {
          add({
            from: { kind: 'event-id', value: current },
            to: null, basis: 'ERROR_DECLARATION', status: 'unmapped', reason: 'NO_CORRECTIVE_EVENT',
            declarationTime: declaration.errorDeclaration.declarationTime,
          });
          terminal = { kind: 'event-id', value: current, present: true, corrected: true,
            reason: 'NO_CORRECTIVE_EVENT' };
          break;
        }
        if (refs.length > 1) {
          add({
            from: { kind: 'event-id', value: current },
            to: null, basis: 'ERROR_DECLARATION', status: 'ambiguous', candidates: [...refs].sort(),
            declarationTime: declaration.errorDeclaration.declarationTime,
          });
          terminal = { kind: 'event-id', value: current, present: true, corrected: true,
            reason: 'MULTIPLE_CORRECTIVE_EVENTS' };
          break;
        }
        const next = refs[0];
        if (visited.has(next)) {
          add({
            from: { kind: 'event-id', value: current },
            to: { kind: 'event-id', value: next }, basis: 'ERROR_DECLARATION',
            status: 'fail-closed', reason: 'CORRECTION_CYCLE',
            declarationTime: declaration.errorDeclaration.declarationTime,
          });
          terminal = { kind: 'event-id', value: current, present: true, corrected: true,
            reason: 'CORRECTION_CYCLE' };
          break;
        }
        visited.add(next);
        corrected = true;
        add({
          from: { kind: 'event-id', value: current },
          to: { kind: 'event-id', value: next,
            eventType: byId.get(next)?.originals[0]?.type ?? null },
          basis: 'ERROR_DECLARATION', status: 'mapped',
          sourceEventIDs: [current],
          declarationTime: declaration.errorDeclaration.declarationTime,
        });
        current = next;
      }
    }
  }

  const statuses = steps.map(s => s.status);
  const hasInput = input.identifier !== undefined || input.term !== undefined || input.eventID !== undefined;
  const status = statuses.length
    ? statuses.reduce((a, b) => rank[b] > rank[a] ? b : a, 'mapped')
    : (terminal && terminal.present ? 'mapped' : 'unmapped');
  if (!hasInput || (!steps.length && !terminal)) reviewRequired = true;
  return {
    schema: 'epcis/identifier-retirement-chain/1.0',
    steps,
    terminal,
    status,
    reviewRequired,
    caveat: RETIREMENT_CAVEAT,
  };
}

// ---------------------------------------------------------------------------
// sensorTraceAnomaly
// ---------------------------------------------------------------------------

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function euclidean(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
  return Math.sqrt(sum);
}

function dtw(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(Infinity));
  dp[0][0] = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = Math.abs(a[i - 1] - b[j - 1]);
      dp[i][j] = cost + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[n][m];
}

function shortMeasurement(value) {
  const hit = lookup(value);
  if (hit?.entry.group === 'MeasurementType') return hit.entry.term;
  return typeof value === 'string' ? value : String(value);
}

function shortComponent(value) {
  const hit = lookup(value);
  if (hit?.entry.group === 'Comp') return hit.entry.term;
  return typeof value === 'string' ? value : String(value);
}

function sensorTraceAnomaly(documents, options = {}) {
  const windowSize = options.windowSize === undefined ? 4 : Number(options.windowSize);
  const step = options.step === undefined ? 1 : Number(options.step);
  const k = options.k === undefined ? 2 : Number(options.k);
  const excludeOverlappingNeighbors = options.excludeOverlappingNeighbors === true;
  const distanceName = options.distance || 'euclidean';
  const normalize = options.normalize || 'zscore';
  const threshold = options.threshold === undefined ? 2.5 : Number(options.threshold);
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  check(Number.isSafeInteger(windowSize) && windowSize >= 2, 'windowSize', 'expected an integer >= 2', 'InvalidInput');
  check(Number.isSafeInteger(step) && step >= 1, 'step', 'expected an integer >= 1', 'InvalidInput');
  check(Number.isSafeInteger(k) && k >= 1, 'k', 'expected an integer >= 1', 'InvalidInput');
  check(['euclidean', 'dtw'].includes(distanceName), 'distance', 'expected euclidean or dtw', 'InvalidInput');
  check(['zscore', 'none'].includes(normalize), 'normalize', 'expected zscore or none', 'InvalidInput');
  const minPoints = options.minPoints === undefined ? windowSize + k : Number(options.minPoints);
  check(Number.isSafeInteger(minPoints) && minPoints >= windowSize + k, 'minPoints',
    'expected minPoints >= windowSize + k', 'InvalidInput');
  check(Number.isFinite(threshold) && threshold > 0, 'threshold', 'expected a positive number', 'InvalidInput');
  check(Number.isFinite(timeGapFactor) && timeGapFactor > 0, 'timeGapFactor', 'expected a positive number', 'InvalidInput');

  const h = loadHistory(documents, options);
  let events = (options.events || h.effective).slice();
  const window = normalizeWindow(options.window || options.eventWindow);
  events = events.filter(ev => inWindow(ev, window));
  if (options.root) {
    const scope = rootScope(h, options.root);
    events = events.filter(ev => eventIdentifiers(ev).some(id => scope.has(id)));
  }

  const rawGroups = new Map(); // base key -> { type, component, deviceID, reports: [] }
  for (const ev of events) {
    for (let ei = 0; ei < (ev.sensorElementList || []).length; ei++) {
      const element = ev.sensorElementList[ei];
      const meta = element.sensorMetadata || {};
      for (let ri = 0; ri < (element.sensorReport || []).length; ri++) {
        const report = element.sensorReport[ri];
        let value = null;
        if (typeof report.value === 'number') value = report.value;
        else if (typeof report.meanValue === 'number') value = report.meanValue;
        if (value === null || !Number.isFinite(value)) continue;
        const type = shortMeasurement(report.type);
        const component = report.component !== undefined ? shortComponent(report.component) : null;
        const uom = report.uom ?? null;
        const deviceID = report.deviceID || meta.deviceID || null;
        const timeRaw = report.time || meta.time || meta.endTime || meta.startTime || ev.eventTime;
        const baseKey = [type, component ?? '', deviceID ?? ''].join('\u0000');
        if (!rawGroups.has(baseKey)) rawGroups.set(baseKey, { type, component, deviceID, reports: [] });
        rawGroups.get(baseKey).reports.push({
          tRaw: timeRaw, t: instant(timeRaw, 'sensor time'), value, uom,
          eventID: ev.eventID, sensorElementIndex: ei, sensorReportIndex: ri,
        });
      }
    }
  }

  const anomalies = [];
  const unitGapKeys = new Set();
  for (const [baseKey, group] of rawGroups) {
    const uoms = [...new Set(group.reports.map(r => r.uom ?? ''))].sort();
    if (uoms.length > 1) {
      unitGapKeys.add(baseKey);
      const ts = group.reports.map(r => r.t).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      const sortedReports = [...group.reports].sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : 0);
      anomalies.push({
        key: { type: group.type, component: group.component, uom: uoms.map(u => u || null), deviceID: group.deviceID },
        interval: { start: sortedReports[0].tRaw, end: sortedReports[sortedReports.length - 1].tRaw },
        score: null, kthDistance: null, nearestEventIDs: [],
        reason: 'UNIT_GAP',
        evidenceEventIDs: [...new Set(sortedReports.map(r => r.eventID))].sort(),
      });
    }
  }

  const seriesMap = new Map();
  for (const [baseKey, group] of rawGroups) {
    const byUom = new Map();
    for (const r of group.reports) {
      const ukey = baseKey + '\u0000' + (r.uom ?? '');
      if (!byUom.has(ukey)) byUom.set(ukey, { type: group.type, component: group.component,
        deviceID: group.deviceID, uom: r.uom, points: [], baseKey });
      byUom.get(ukey).points.push(r);
    }
    for (const [ukey, series] of byUom) seriesMap.set(ukey, series);
  }

  const seriesOut = [];
  const distance = distanceName === 'dtw' ? dtw : euclidean;
  for (const [ukey, series] of [...seriesMap].sort((a, b) => compareText(a[0], b[0]))) {
    const key = {
      type: series.type,
      component: series.component,
      uom: series.uom,
      deviceID: series.deviceID,
    };
    const points = [...series.points].sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 :
      compareText(a.eventID, b.eventID) || a.sensorElementIndex - b.sensorElementIndex ||
      a.sensorReportIndex - b.sensorReportIndex);
    let status = 'ok';
    const times = new Set();
    for (const p of points) {
      if (times.has(p.t.toString())) { status = 'unordered'; break; }
      times.add(p.t.toString());
    }
    const gapAllowed = !unitGapKeys.has(series.baseKey);
    let scored = false;
    if (status === 'ok' && points.length < minPoints) status = 'insufficient';
    if (status === 'ok' && gapAllowed) {
      // Time gap anomalies are independent of the k-NN feature vectors.
      const gaps = [], iso = [];
      for (let i = 1; i < points.length; i++) {
        const diff = Number(points[i].t - points[i - 1].t) / 1e6;
        if (diff > 0) gaps.push(diff);
        iso.push(diff);
      }
      const med = median(gaps);
      if (med !== null && med > 0) {
        for (let i = 1; i < points.length; i++) {
          const diff = iso[i - 1];
          if (diff > med * timeGapFactor) {
            anomalies.push({
              key, interval: { start: points[i - 1].tRaw, end: points[i].tRaw },
              score: round6(diff / med), kthDistance: null, nearestEventIDs: [],
              reason: 'TIME_GAP',
              evidenceEventIDs: [...new Set([points[i - 1].eventID, points[i].eventID])].sort(),
            });
          }
        }
      }
      // Sliding windows and k-NN distances.
      const values = points.map(p => p.value);
      let norm = values;
      if (normalize === 'zscore') {
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
        const sd = Math.sqrt(variance);
        norm = sd > 0 ? values.map(v => (v - mean) / sd) : values.map(() => 0);
      }
      const windows = [];
      for (let start = 0; start + windowSize <= points.length; start += step) {
        windows.push({ start, end: start + windowSize - 1,
          vector: norm.slice(start, start + windowSize),
          eventIDs: [...new Set(points.slice(start, start + windowSize).map(p => p.eventID))].sort(),
          t0: points[start].tRaw, t1: points[start + windowSize - 1].tRaw });
      }
      if (windows.length < k + 1) {
        status = 'insufficient';
      } else {
        const scoredWindows = [];
        for (let i = 0; i < windows.length; i++) {
          const dists = [];
          for (let j = 0; j < windows.length; j++) {
            if (i === j) continue;
            if (excludeOverlappingNeighbors &&
                windows[i].start <= windows[j].end && windows[j].start <= windows[i].end) continue;
            dists.push({ d: distance(windows[i].vector, windows[j].vector), j });
          }
          dists.sort((a, b) => a.d - b.d || a.j - b.j);
          if (dists.length < k) continue;
          const near = dists.slice(0, k);
          scoredWindows.push({ i, kth: near[k - 1].d, neighbors: near.map(x => x.j) });
        }
        scored = scoredWindows.length > 0;
        if (!scored) status = 'insufficient';
        const med = median(scoredWindows.map(item => item.kth));
        const flagged = [];
        for (const { i, kth, neighbors } of scoredWindows) {
          const score = med !== null && med > 0 ? kth / med : kth;
          const isAnomaly = med !== null && med > 0 ? score >= threshold : kth > 1e-9;
          if (!isAnomaly) continue;
          flagged.push({
            i, score: round6(score), kthDistance: round6(kth),
            nearestEventIDs: [...new Set(neighbors.flatMap(j => windows[j].eventIDs))].sort(),
            evidenceEventIDs: windows[i].eventIDs,
            startT: windows[i].t0, endT: windows[i].t1,
            startIdx: windows[i].start, endIdx: windows[i].end,
          });
        }
        // Merge overlapping or adjacent flagged windows into intervals.
        const merged = [];
        for (const item of flagged) {
          const last = merged[merged.length - 1];
          if (last && item.startIdx <= last.endIdx + 1) {
            last.endIdx = Math.max(last.endIdx, item.endIdx);
            last.endT = item.endT;
            last.score = Math.max(last.score, item.score);
            last.kthDistance = Math.max(last.kthDistance, item.kthDistance);
            last.nearestEventIDs = [...new Set([...last.nearestEventIDs, ...item.nearestEventIDs])].sort();
            last.evidenceEventIDs = [...new Set([...last.evidenceEventIDs, ...item.evidenceEventIDs])].sort();
          } else merged.push({ ...item });
        }
        for (const item of merged) {
          anomalies.push({
            key, interval: { start: item.startT, end: item.endT },
            score: item.score, kthDistance: item.kthDistance,
            nearestEventIDs: item.nearestEventIDs,
            reason: 'KNN_DISTANCE', evidenceEventIDs: item.evidenceEventIDs,
          });
        }
      }
    }
    seriesOut.push({
      key,
      eventIDs: [...new Set(points.map(p => p.eventID))].sort(),
      points: points.map(p => ({
        t: p.tRaw, value: p.value, eventID: p.eventID,
        sensorElementIndex: p.sensorElementIndex, sensorReportIndex: p.sensorReportIndex,
      })),
      status,
      scored: status === 'ok' && gapAllowed && scored,
      ...(status === 'insufficient' ? { insufficient: true } : {}),
    });
  }

  anomalies.sort((x, y) =>
    compareText(x.key.type || '', y.key.type || '') ||
    compareText(x.key.component || '', y.key.component || '') ||
    compareText(x.reason, y.reason) ||
    compareText(x.interval.start, y.interval.start) ||
    compareText(x.interval.end, y.interval.end));

  const anyScored = seriesOut.some(s => s.scored);
  return {
    schema: 'epcis/sensor-trace-anomaly/1.0',
    caveat: SENSOR_CAVEAT,
    insufficient: !anyScored,
    parameters: { windowSize, step, k, distance: distanceName, normalize, minPoints, threshold, timeGapFactor },
    series: seriesOut,
    anomalies,
    disclosure: queryWindowDisclosure({
      filtersApplied: [
        ...(options.root ? [{ param: 'root', value: options.root }] : []),
      ],
      eventWindow: window?.raw ?? null,
      effective: true,
      limits: { windowSize, step, k, minPoints },
      truncated: false,
      appliedBy: 'cli',
      warnings: h.unresolved?.length ? [{ code: 'UNRESOLVED_CORRECTIONS', eventIDs: h.unresolved }] : [],
    }),
  };
}

module.exports = {
  queryWindowDisclosure,
  queryWindowForQuery,
  disclosureForLocalQuery,
  lotCooccurrence,
  identifierRetirementChain,
  sensorTraceAnomaly,
  normalizeWindow,
  COOCCURRENCE_CAVEAT,
  RETIREMENT_CAVEAT,
  SENSOR_CAVEAT,
};
