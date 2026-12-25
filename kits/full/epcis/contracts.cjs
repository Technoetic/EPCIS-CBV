'use strict';

// Offline BioQ/AstroQ-style result contracts. Each function works only on
// local EPCIS documents and standard rules; no service is contacted.
const { check, instant, term } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { trace, lineageLeadTime } = require('./trace.cjs');
const { compile } = require('./query.cjs');
const { lookup, entries, groups } = require('./cbv/catalog.cjs');
const { inspectIdentifier, toDigitalLink } = require('./digitallink.cjs');
const { canonicalJson } = require('./dte.cjs');
const { contentKey } = require('./hash.cjs');
const { focusOnlineDetect, intervalWeightedStatistics } = require('./sensor-focus.cjs');

const COOCCURRENCE_CAVEAT =
  'Co-occurrence is not proof of causation or contamination; zero co-occurrences do not establish safety.';
const RETIREMENT_CAVEAT =
  'Proposed substitution with evidence only; differences between CBV 1.2.2 and 2.0 do not imply automatic conversion.';
const SENSOR_CAVEAT =
  'Anomaly scores are statistical signals from local sensor reports, not a physical non-conformance determination.';
const TRANSITIVE_CAVEAT =
  '2-hop 경유 동시 출현은 공통 로트·시설을 통한 후보 순위 제안일 뿐 인과·오염의 증거가 아니다. (2-hop co-occurrence via a shared lot or facility is a ranking proposal, not proof of causation or contamination.)';
const BUDGET_THRESHOLDS = [50, 75, 90, 95];

function round6(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? value : Number(value.toFixed(6));
}

function round4(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? value : Number(value.toFixed(4));
}

function sha256Hex(text) {
  return require('node:crypto').createHash('sha256').update(text).digest('hex');
}

function digestOf(value) {
  return 'sha256:' + sha256Hex(canonicalJson(value));
}

function envelopeWanted(options) {
  return options && (options.envelope === true || options.envelope === 'source-advisory');
}

function eventRefs(events) {
  return (events || []).map(ev => ({ eventID: ev.eventID ?? null, eventTime: ev.eventTime ?? null }));
}

// Hydra step_budget.rs-style milestones: report only; never changes results or
// truncation. Boundaries are inclusive (used/limit >= 50%).
function budgetMilestone(limit, used) {
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used) || used < 0) return null;
  const pct = (used * 100) / limit;
  const crossed = BUDGET_THRESHOLDS.filter(t => pct >= t);
  const next = BUDGET_THRESHOLDS.find(t => pct < t) ?? null;
  return { limit, used, ratio: round6(used / limit), crossed, next };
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
  if (input.budgetMilestones) {
    let budget = null;
    if (input.budget && Number.isFinite(input.budget.limit)) {
      budget = budgetMilestone(input.budget.limit, input.budget.used ?? 0);
    } else if (Number.isFinite(limits.eventCountLimit) && out.returnedCount !== null && out.returnedCount !== undefined) {
      budget = budgetMilestone(limits.eventCountLimit, out.returnedCount);
    } else if (Number.isFinite(limits.sqlScanLimit) && out.matchedCount !== null && out.matchedCount !== undefined) {
      budget = budgetMilestone(limits.sqlScanLimit, out.matchedCount);
    }
    if (budget) {
      out.budget = budget;
      if (budget.crossed.length) {
        const last = budget.crossed[budget.crossed.length - 1];
        out.warnings.push({ code: 'BUDGET_MILESTONE_' + last,
          message: 'usage crossed a budget milestone', threshold: last,
          limit: budget.limit, used: budget.used, ratio: budget.ratio });
      }
    }
  }
  if (input.envelope === true || input.envelope === 'source-advisory') {
    const { schema, ...rest } = out;
    return {
      schema: 'epcis/query-window-disclosure/2.0-source-advisory',
      source: { count: out.returnedCount ?? out.matchedCount ?? null, contract: schema },
      advisory: { kind: 'query-metadata',
        reviewRequired: out.truncated === true || out.warnings.length > 0, ...rest },
      summary: { filters: out.filtersApplied.length, warnings: out.warnings.length,
        truncated: out.truncated, matchedCount: out.matchedCount, returnedCount: out.returnedCount,
        digest: digestOf(out) },
    };
  }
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
    ...(options.budgetMilestones ? { budgetMilestones: true } : {}),
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.envelope ? { envelope: options.envelope } : {}),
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
  const contentKeyOrder = options.contentKeyOrder === true;
  const adjustRaw = options.adjust;
  const adjustEnabled = adjustRaw === true || (adjustRaw !== null && typeof adjustRaw === 'object' && adjustRaw.enabled === true);
  const adjustConfig = adjustEnabled ? {
    maxNeighbors: 16, maxWays: 16, maxRankDrop: 1, maxScoreDropRatio: 0.1, voteWeight: 0.2,
    ...(typeof adjustRaw === 'object' ? adjustRaw : {}),
  } : null;
  if (adjustConfig) {
    check(Number.isSafeInteger(adjustConfig.maxNeighbors) && adjustConfig.maxNeighbors >= 1, 'adjust.maxNeighbors', 'expected a positive integer', 'InvalidInput');
    check(Number.isSafeInteger(adjustConfig.maxWays) && adjustConfig.maxWays >= 1, 'adjust.maxWays', 'expected a positive integer', 'InvalidInput');
    check(Number.isSafeInteger(adjustConfig.maxRankDrop) && adjustConfig.maxRankDrop >= 0, 'adjust.maxRankDrop', 'expected a non-negative integer', 'InvalidInput');
    check(Number.isFinite(adjustConfig.maxScoreDropRatio) && adjustConfig.maxScoreDropRatio >= 0 && adjustConfig.maxScoreDropRatio <= 1,
      'adjust.maxScoreDropRatio', 'expected a number between 0 and 1', 'InvalidInput');
    check(Number.isFinite(adjustConfig.voteWeight) && adjustConfig.voteWeight >= 0 && adjustConfig.voteWeight <= 1,
      'adjust.voteWeight', 'expected a number between 0 and 1', 'InvalidInput');
  }
  const eventKeyById = new Map();
  if (contentKeyOrder) {
    for (const ev of h.effective || []) eventKeyById.set(ev.eventID, contentKey(ev));
    for (const ev of events) if (!eventKeyById.has(ev.eventID)) eventKeyById.set(ev.eventID, contentKey(ev));
  }
  const tailKey = ids => {
    if (!contentKeyOrder) return '';
    return (ids || []).map(id => eventKeyById.get(id) || '').sort().join('\u0000');
  };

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
    compareText(x.b.type, y.b.type) || compareText(x.b.id, y.b.id) ||
    (contentKeyOrder ? compareText(tailKey(x.eventIDs), tailKey(y.eventIDs)) : 0));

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
    compareText(x.pair?.b?.id || '', y.pair?.b?.id || '') ||
    (contentKeyOrder ? compareText(tailKey(x.evidenceEventIDs), tailKey(y.evidenceEventIDs)) : 0));

  const base = {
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
      ...(options.budgetMilestones ? { budgetMilestones: true } : {}),
      ...(options.budget ? { budget: options.budget } : {}),
    }),
  };

  if (adjustEnabled) {
    // Third-resource (A -> C -> B) cross adjustment. Link strength is the
    // Jaccard overlap of the two resources' context sets (not lift, which is
    // unbounded). Only proposals are added; pairs and anomalies are unchanged.
    const keyOf = r => r.type + '\u0000' + r.id;
    const infoByKey = new Map();
    const link = new Map(); // "keyA\u0001keyB" -> weight (keys sorted)
    for (const p of pairList) {
      const ka = keyOf(p.a), kb = keyOf(p.b);
      infoByKey.set(ka, p.a);
      infoByKey.set(kb, p.b);
    }
    for (const p of pairList) {
      const ka = keyOf(p.a), kb = keyOf(p.b);
      const ca = resourceContexts.get(ka) || new Set();
      const cb = resourceContexts.get(kb) || new Set();
      const inter = p.lotCount;
      const union = ca.size + cb.size - inter;
      if (!union) continue;
      const w = inter / union;
      if (w <= 0) continue;
      const lk = ka < kb ? ka + '\u0001' + kb : kb + '\u0001' + ka;
      if (!link.has(lk) || w > link.get(lk)) link.set(lk, w);
    }
    const neighbors = new Map();
    for (const [lk, w] of link) {
      const [ka, kb] = lk.split('\u0001');
      if (!neighbors.has(ka)) neighbors.set(ka, []);
      if (!neighbors.has(kb)) neighbors.set(kb, []);
      neighbors.get(ka).push([kb, w]);
      neighbors.get(kb).push([ka, w]);
    }
    const top = new Map();
    for (const [k, list] of neighbors) {
      list.sort((x, y) => y[1] - x[1] || compareText(x[0], y[0]));
      top.set(k, new Map(list.slice(0, adjustConfig.maxNeighbors)));
    }
    // Candidate pairs sharing a common neighbour c that is in the top list of both.
    const candidates = new Map();
    for (const ka of [...top.keys()].sort(compareText)) {
      for (const c of top.get(ka).keys()) {
        for (const kb of top.get(c).keys()) {
          if (kb === ka || kb === c) continue;
          if (!top.get(kb) || !top.get(kb).has(c)) continue;
          const [x, y] = ka < kb ? [ka, kb] : [kb, ka];
          const ck = x + '\u0001' + y;
          if (!candidates.has(ck)) candidates.set(ck, { x, y, vias: new Map() });
          const way = Math.min(link.get(ka < c ? ka + '\u0001' + c : c + '\u0001' + ka),
            link.get(kb < c ? kb + '\u0001' + c : c + '\u0001' + kb));
          if (!(way > 0)) continue;
          const slot = candidates.get(ck);
          if (!slot.vias.has(c) || way > slot.vias.get(c)) slot.vias.set(c, way);
        }
      }
    }
    const direct = new Map();
    for (const p of pairList) {
      const ka = keyOf(p.a), kb = keyOf(p.b);
      direct.set(ka + '\u0001' + kb, p);
    }
    const list = [...candidates.values()].map(slot => {
      const vias = [...slot.vias].map(([c, way]) => ({ c, way }))
        .sort((p, q) => q.way - p.way || compareText(p.c, q.c)).slice(0, adjustConfig.maxWays);
      const sumWay = vias.reduce((n, v) => n + v.way, 0);
      const pair = direct.get(slot.x + '\u0001' + slot.y) || null;
      const baseSupport = pair ? pair.support : 0;
      return { x: slot.x, y: slot.y, vias, sumWay, pair, baseSupport };
    });
    const totalWay = list.reduce((n, item) => n + item.sumWay, 0);
    let maxBase = 0;
    for (const item of list) if (item.baseSupport > maxBase) maxBase = item.baseSupport;
    for (const item of list) {
      item.voteShare = totalWay > 0 ? item.sumWay / totalWay : 0;
      item.adjustedRaw = (1 - adjustConfig.voteWeight) * item.baseSupport + adjustConfig.voteWeight * item.voteShare;
    }
    const byBase = [...list].sort((p, q) => q.baseSupport - p.baseSupport || compareText(p.x, q.x) || compareText(p.y, q.y));
    const byAdj = [...list].sort((p, q) => q.adjustedRaw - p.adjustedRaw || compareText(p.x, q.x) || compareText(p.y, q.y));
    const baseRank = new Map(), adjRank = new Map();
    byBase.forEach((item, i) => baseRank.set(item, i + 1));
    byAdj.forEach((item, i) => adjRank.set(item, i + 1));
    let adoptedCount = 0, guardBlocked = 0;
    const proposals = list.map(item => {
      let guard = null;
      let finalAdjusted = item.adjustedRaw;
      const drop = adjRank.get(item) - baseRank.get(item);
      if (drop > adjustConfig.maxRankDrop) {
        guard = { type: 'RANK_DROP', baseRank: baseRank.get(item), adjustedRank: adjRank.get(item) };
      } else if (item.adjustedRaw < item.baseSupport - adjustConfig.maxScoreDropRatio * maxBase) {
        guard = { type: 'SCORE_DROP', baseSupport: round6(item.baseSupport),
          adjusted: round6(item.adjustedRaw),
          floor: round6(item.baseSupport - adjustConfig.maxScoreDropRatio * maxBase) };
      }
      if (guard) { finalAdjusted = item.baseSupport; guardBlocked++; }
      else adoptedCount++;
      const a = infoByKey.get(item.x), b = infoByKey.get(item.y);
      const match = item.x < item.y ? [a, b] : [b, a];
      return {
        a: { type: match[0].type, id: match[0].id },
        b: { type: match[1].type, id: match[1].id },
        base: { support: round6(item.baseSupport),
          lift: item.pair ? item.pair.lift : null,
          cooccurCount: item.pair ? item.pair.cooccurCount : 0,
          lotCount: item.pair ? item.pair.lotCount : 0 },
        adjusted: round6(finalAdjusted),
        voteShare: round6(item.voteShare),
        via: item.vias.map(v => ({ c: { type: infoByKey.get(v.c).type, id: infoByKey.get(v.c).id },
          weakLink: round6(v.way) })),
        guard,
      };
    }).sort((p, q) => q.adjusted - p.adjusted ||
      compareText(p.a.type, q.a.type) || compareText(p.a.id, q.a.id) ||
      compareText(p.b.type, q.b.type) || compareText(p.b.id, q.b.id));
    base.viaProposals = proposals;
    base.adjust = {
      enabled: true, linkStrength: 'jaccard',
      applied: adoptedCount || false, guardBlocked, candidates: list.length,
      maxNeighbors: adjustConfig.maxNeighbors, maxWays: adjustConfig.maxWays,
      maxRankDrop: adjustConfig.maxRankDrop, maxScoreDropRatio: adjustConfig.maxScoreDropRatio,
      voteWeight: adjustConfig.voteWeight,
    };
    base.transitiveCaveat = TRANSITIVE_CAVEAT;
  }

  if (envelopeWanted(options)) {
    const { schema, disclosure, ...rest } = base;
    return {
      schema: 'epcis/lot-cooccurrence/2.0-source-advisory',
      source: { count: events.length, eventRefs: eventRefs(events) },
      advisory: { kind: 'statistical-signal', reviewRequired: true, ...rest },
      summary: { events: base.stats.events, contexts: base.stats.contexts,
        resources: base.stats.resources, pairs: base.stats.pairs,
        anomalies: base.anomalies.length, digest: digestOf(base) },
      disclosure,
    };
  }
  return base;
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
  const base = {
    schema: 'epcis/identifier-retirement-chain/1.0',
    steps,
    terminal,
    status,
    reviewRequired,
    caveat: RETIREMENT_CAVEAT,
  };
  if (envelopeWanted(options)) {
    const sourceInput = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'documents'));
    return {
      schema: 'epcis/identifier-retirement-chain/2.0-source-advisory',
      source: { count: Object.keys(sourceInput).length, input: structuredClone(sourceInput),
        documents: Array.isArray(options.documents || input.documents) ? (options.documents || input.documents).length : 0 },
      advisory: { kind: 'candidate-proposal', steps: base.steps, terminal: base.terminal,
        status: base.status, reviewRequired: base.reviewRequired, caveat: base.caveat },
      summary: { steps: steps.length, status, reviewRequired, digest: digestOf(base) },
    };
  }
  return base;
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
  const method = options.method === undefined ? 'knn' : options.method;
  check(['knn', 'focus-online'].includes(method), 'method', 'expected knn or focus-online', 'InvalidInput');
  const intervalWeighted = options.intervalWeighted === true;
  const windowSize = options.windowSize === undefined ? 4 : Number(options.windowSize);
  const step = options.step === undefined ? 1 : Number(options.step);
  const k = options.k === undefined ? 2 : Number(options.k);
  const excludeOverlappingNeighbors = options.excludeOverlappingNeighbors === true;
  const distanceName = options.distance || 'euclidean';
  const normalize = options.normalize || 'zscore';
  const threshold = options.threshold === undefined ? (method === 'focus-online' ? 15 : 2.5) : Number(options.threshold);
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  const warmup = options.warmup === undefined ? 6 : Number(options.warmup);
  const minShift = options.minShift === undefined ? 1.5 : Number(options.minShift);
  const scaleFloor = options.scaleFloor === undefined ? 0.25 : Number(options.scaleFloor);
  const classify = options.classify === true;
  const scoreAxes = options.scoreAxes === true;
  const contentKeyOrder = options.contentKeyOrder === true;
  const scoreBands = options.scoreBands;
  check(Number.isSafeInteger(windowSize) && windowSize >= 2, 'windowSize', 'expected an integer >= 2', 'InvalidInput');
  check(Number.isSafeInteger(step) && step >= 1, 'step', 'expected an integer >= 1', 'InvalidInput');
  check(Number.isSafeInteger(k) && k >= 1, 'k', 'expected an integer >= 1', 'InvalidInput');
  check(['euclidean', 'dtw'].includes(distanceName), 'distance', 'expected euclidean or dtw', 'InvalidInput');
  check(['zscore', 'none'].includes(normalize), 'normalize', 'expected zscore or none', 'InvalidInput');
  if (method === 'focus-online') {
    check(!scoreAxes, 'scoreAxes', 'scoreAxes is only supported with method knn', 'InvalidInput');
    check(Number.isSafeInteger(warmup) && warmup >= 3, 'warmup', 'expected an integer >= 3', 'InvalidInput');
    check(Number.isFinite(minShift) && minShift >= 0, 'minShift', 'expected a non-negative number', 'InvalidInput');
    check(Number.isFinite(scaleFloor) && scaleFloor > 0, 'scaleFloor', 'expected a positive number', 'InvalidInput');
  } else {
    check(options.warmup === undefined && options.minShift === undefined && options.scaleFloor === undefined,
      'method', 'warmup, minShift and scaleFloor require method focus-online', 'InvalidInput');
  }
  if (scoreAxes && scoreBands !== undefined) {
    check(scoreBands !== null && typeof scoreBands === 'object' && !Array.isArray(scoreBands) &&
      Number.isFinite(scoreBands.high) && Number.isFinite(scoreBands.medium) &&
      scoreBands.high >= scoreBands.medium, 'scoreBands', 'expected { high, medium } with high >= medium', 'InvalidInput');
  }
  const minPoints = options.minPoints === undefined ? windowSize + k : Number(options.minPoints);
  if (method !== 'focus-online') {
    check(Number.isSafeInteger(minPoints) && minPoints >= windowSize + k, 'minPoints',
      'expected minPoints >= windowSize + k', 'InvalidInput');
  }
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
  const eventKeyById = new Map();
  if (contentKeyOrder) {
    for (const ev of h.effective || []) eventKeyById.set(ev.eventID, contentKey(ev));
    for (const ev of events) if (!eventKeyById.has(ev.eventID)) eventKeyById.set(ev.eventID, contentKey(ev));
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
  const knnSpans = new Map();
  const axesData = [];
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
        ...(classify ? { class: 'data_gap' } : {}),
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
  // Keep the stride aligned to the original series, even when a gap falls
  // between two stride positions. Normalize and compare inside a segment.
  const countWindows = (length, offset) => Math.max(0, 1 + Math.floor((length - windowSize - offset) / step));
  function scoreSegment(points, key, offset, data) {
    const windowCount = countWindows(points.length, offset);
    data.windows = windowCount;
    if (points.length < minPoints || windowCount < k + 1) return;
    const values = points.map(p => p.value);
    let norm = values;
    if (normalize === 'zscore') {
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
      const sd = Math.sqrt(variance);
      norm = sd > 0 ? values.map(v => (v - mean) / sd) : values.map(() => 0);
    }
    const windows = [];
    for (let start = offset; start + windowSize <= points.length; start += step) {
      windows.push({ start, end: start + windowSize - 1,
        vector: norm.slice(start, start + windowSize),
        eventIDs: [...new Set(points.slice(start, start + windowSize).map(p => p.eventID))].sort(),
        t0: points[start].tRaw, t1: points[start + windowSize - 1].tRaw });
    }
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
    const med = median(scoredWindows.map(item => item.kth));
    data.windowInfo = scoredWindows.map(({ i, kth }) => ({
      i, start: windows[i].start, kth, score: med > 0 ? kth / med : kth,
    }));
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
      const anomaly = {
        key, interval: { start: item.startT, end: item.endT },
        score: item.score, kthDistance: item.kthDistance,
        nearestEventIDs: item.nearestEventIDs,
        reason: 'KNN_DISTANCE', evidenceEventIDs: item.evidenceEventIDs,
        ...(classify ? { class: 'deviation' } : {}),
      };
      anomalies.push(anomaly);
      knnSpans.set(anomaly, { data, startIdx: item.startIdx, endIdx: item.endIdx });
    }
  }

  for (const [, series] of [...seriesMap].sort((a, b) => compareText(a[0], b[0]))) {
    const key = {
      type: series.type,
      component: series.component,
      uom: series.uom,
      deviceID: series.deviceID,
    };
    const points = [...series.points].sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 :
      (contentKeyOrder ? compareText(eventKeyById.get(a.eventID) || '', eventKeyById.get(b.eventID) || '') || compareText(a.eventID, b.eventID) : compareText(a.eventID, b.eventID)) ||
      a.sensorElementIndex - b.sensorElementIndex ||
      a.sensorReportIndex - b.sensorReportIndex);
    const gapAllowed = !unitGapKeys.has(series.baseKey);
    const ordered = points.every((p, i) => !i || p.t > points[i - 1].t);
    if (method === 'focus-online') {
      let focusResult = { scored: false, baseline: null, intervals: [], causalTimeGaps: [] };
      if (ordered && gapAllowed) {
        focusResult = focusOnlineDetect(points, { warmup, threshold, minShift, scaleFloor, timeGapFactor });
        for (const gap of focusResult.causalTimeGaps) {
          anomalies.push({
            key,
            interval: { start: gap.startT, end: gap.endT },
            score: gap.ratio,
            kthDistance: null,
            nearestEventIDs: [],
            reason: 'TIME_GAP',
            evidenceEventIDs: gap.evidenceEventIDs,
            ...(classify ? { class: 'data_gap' } : {}),
          });
        }
        for (const item of focusResult.intervals) {
          anomalies.push({
            key,
            interval: { start: item.startT, end: item.endT },
            score: item.score,
            kthDistance: null,
            nearestEventIDs: [],
            direction: item.direction,
            reason: 'FOCUS_CHANGEPOINT',
            evidenceEventIDs: item.evidenceEventIDs,
            ...(classify ? { class: 'deviation' } : {}),
          });
        }
      }
      const scored = focusResult.scored;
      const status = !ordered ? 'unordered' : (!scored && (gapAllowed || points.length <= warmup)) ? 'insufficient' : 'ok';
      const output = {
        key,
        eventIDs: [...new Set(points.map(p => p.eventID))].sort(),
        points: points.map(p => ({
          t: p.tRaw, value: p.value, eventID: p.eventID,
          sensorElementIndex: p.sensorElementIndex, sensorReportIndex: p.sensorReportIndex,
        })),
        status, scored,
        ...(focusResult.baseline ? { baseline: focusResult.baseline } : {}),
        ...(intervalWeighted && ordered ? { intervalStats: intervalWeightedStatistics(points, { timeGapFactor }) } : {}),
        ...(status === 'insufficient' ? { insufficient: true } : {}),
        ...(classify ? { class: scored ? 'scored' : 'data_gap' } : {}),
      };
      seriesOut.push(output);
      continue;
    }
    const cuts = [0];
    if (ordered && gapAllowed) {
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
            cuts.push(i);
            anomalies.push({
              key, interval: { start: points[i - 1].tRaw, end: points[i].tRaw },
              score: round6(diff / med), kthDistance: null, nearestEventIDs: [],
              reason: 'TIME_GAP',
              evidenceEventIDs: [...new Set([points[i - 1].eventID, points[i].eventID])].sort(),
              ...(classify ? { class: 'data_gap' } : {}),
            });
          }
        }
      }
    }
    cuts.push(points.length);
    const split = cuts.length > 2;
    const segments = [];
    let retained = 0, scoredCount = 0;
    for (let i = 1; i < cuts.length; i++) {
      const start = cuts[i - 1], end = cuts[i];
      const part = split ? points.slice(start, end) : points;
      const offset = start % step === 0 ? 0 : step - start % step;
      const data = { L: part.length, windows: 0, windowInfo: [] };
      if (ordered && gapAllowed) scoreSegment(part, key, offset, data);
      retained += data.windows;
      scoredCount += data.windowInfo.length;
      const segment = { start: part[0].tRaw, end: part.at(-1).tRaw, points: part.length,
        windows: data.windows, scoredWindows: data.windowInfo.length,
        status: data.windowInfo.length ? 'ok' : 'insufficient',
        ...(intervalWeighted && ordered ? { intervalStats: intervalWeightedStatistics(part, { timeGapFactor }) } : {}) };
      segments.push(segment);
      data.target = segment;
      axesData.push(data);
    }
    const scored = scoredCount > 0;
    const status = !ordered ? 'unordered' : (!scored && (gapAllowed || points.length < minPoints)) ? 'insufficient' : 'ok';
    const candidate = countWindows(points.length, 0);
    const output = {
      key,
      eventIDs: [...new Set(points.map(p => p.eventID))].sort(),
      points: points.map(p => ({
        t: p.tRaw, value: p.value, eventID: p.eventID,
        sensorElementIndex: p.sensorElementIndex, sensorReportIndex: p.sensorReportIndex,
      })),
      status, scored,
      ...(intervalWeighted && ordered ? { intervalStats: intervalWeightedStatistics(points, { timeGapFactor }) } : {}),
      ...(status === 'insufficient' ? { insufficient: true } : {}),
      ...(classify ? { class: scored ? 'scored' : 'data_gap' } : {}),
    };
    if (split) {
      output.segments = segments;
      output.gapAudit = { candidateWindows: candidate, excludedCrossGap: candidate - retained,
        retainedWindows: retained, scoredWindows: scoredCount };
      if (scoreAxes) output.axes = { L: null, windows: retained, scoredWindows: scoredCount,
        m: null, calibrated: false, band: 'per-segment' };
    } else axesData.at(-1).target = output;
    seriesOut.push(output);
  }

  const tailKey = ids => (ids || []).map(id => eventKeyById.get(id) || '').sort().join('\u0000');
  anomalies.sort((x, y) => {
    let r = compareText(x.key.type || '', y.key.type || '') ||
      compareText(x.key.component || '', y.key.component || '');
    if (contentKeyOrder) {
      const ux = Array.isArray(x.key.uom) ? x.key.uom.map(u => u || '').join(',') : (x.key.uom ?? '');
      const uy = Array.isArray(y.key.uom) ? y.key.uom.map(u => u || '').join(',') : (y.key.uom ?? '');
      r = r || compareText(ux, uy) || compareText(x.key.deviceID || '', y.key.deviceID || '');
    }
    r = r || compareText(x.reason, y.reason) ||
      compareText(x.interval.start, y.interval.start) ||
      compareText(x.interval.end, y.interval.end);
    if (contentKeyOrder) r = r || compareText(tailKey(x.evidenceEventIDs), tailKey(y.evidenceEventIDs));
    return r;
  });

  // Opt-in score + z axes (via-align pattern, report-only). m(L) is estimated
  // only from at least 20 local (length, kthDistance) samples across at least
  // two distinct series lengths; otherwise z stays null (fail closed).
  let scoreAxesSummary = null;
  let axesCalibrated = false;
  let calibrationSampleCount = 0;
  if (scoreAxes) {
    const samples = [];
    for (const d of axesData) for (const w of d.windowInfo) samples.push({ L: d.L, kth: w.kth });
    for (const item of (Array.isArray(options.calibration) ? options.calibration : [])) {
      const L = Number(Array.isArray(item) ? item[0] : (item?.L ?? item?.length));
      const kth = Number(Array.isArray(item) ? item[1] : (item?.kthDistance ?? item?.kth));
      if (Number.isSafeInteger(L) && L > 0 && Number.isFinite(kth)) samples.push({ L, kth });
    }
    calibrationSampleCount = samples.length;
    const buckets = new Map();
    for (const s of samples) {
      if (!buckets.has(s.L)) buckets.set(s.L, []);
      buckets.get(s.L).push(s.kth);
    }
    const table = samples.length >= 20 && buckets.size >= 2
      ? [...buckets].map(([L, ks]) => [L, median(ks)]).sort((a, b) => a[0] - b[0]) : null;
    axesCalibrated = table !== null;
    const mLen = L => {
      if (!table) return null;
      if (L <= table[0][0]) return table[0][1];
      if (L >= table[table.length - 1][0]) return table[table.length - 1][1];
      for (let i = 1; i < table.length; i++) {
        if (L <= table[i][0]) {
          const [L0, m0] = table[i - 1], [L1, m1] = table[i];
          return m0 + (m1 - m0) * (L - L0) / (L1 - L0);
        }
      }
      return null;
    };
    const all = [];
    axesData.forEach((d, si) => {
      for (const w of d.windowInfo) {
        const m = mLen(d.L);
        const z = m === null || m === 0 ? null : (w.kth - m) / (0.5 * m);
        all.push({ si, i: w.i, score: w.score, kth: w.kth, z });
      }
    });
    const allZ = all.length > 0 && all.every(w => w.z !== null);
    const idOf = w => w.si + ':' + w.i;
    let disagreement = false, compared = 0;
    let top1Score = null, top1Z = null, top1ScoreRank = null, top1ZRank = null;
    let scoreRanks = new Map(), zRanks = new Map();
    if (allZ) {
      const byScore = [...all].sort((a, b) => b.score - a.score || a.si - b.si || a.i - b.i);
      const byZ = [...all].sort((a, b) => b.z - a.z || a.si - b.si || a.i - b.i);
      top1Score = idOf(byScore[0]);
      top1Z = idOf(byZ[0]);
      top1ScoreRank = byScore.findIndex(w => idOf(w) === top1Z) + 1;
      top1ZRank = byZ.findIndex(w => idOf(w) === top1Score) + 1;
      const topKScore = new Set(byScore.slice(0, k).map(idOf));
      const topKZ = new Set(byZ.slice(0, k).map(idOf));
      disagreement = top1Score !== top1Z ||
        [...topKScore].some(x => !topKZ.has(x)) || [...topKZ].some(x => !topKScore.has(x));
      scoreRanks = new Map(byScore.map((w, i) => [idOf(w), i + 1]));
      zRanks = new Map(byZ.map((w, i) => [idOf(w), i + 1]));
      compared = all.length;
    }
    const bandFor = (scoreValue, z) => {
      if (!table || z === null) return 'unknown';
      if (!scoreBands) return 'uncalibrated';
      const sum = scoreValue + z;
      return sum >= scoreBands.high ? 'high' : sum >= scoreBands.medium ? 'medium' : 'low';
    };
    for (const d of axesData) {
      const m = mLen(d.L);
      d.target.axes = { L: d.L, windows: d.windows, scoredWindows: d.windowInfo.length,
        m: m === null ? null : round6(m), calibrated: table !== null,
        band: table === null ? 'unknown' : (scoreBands ? 'per-anomaly' : 'uncalibrated') };
    }
    for (const a of anomalies) {
      if (a.reason !== 'KNN_DISTANCE') continue;
      const d = knnSpans.get(a)?.data;
      const L = d ? d.L : null;
      const m = L === null ? null : mLen(L);
      const z = m === null || m === 0 ? null : round6((a.kthDistance - m) / (0.5 * m));
      const axes = { score: a.score, S: a.kthDistance, L,
        m: m === null ? null : round6(m), z, band: bandFor(a.score, z) };
      if (allZ && d) {
        const span = knnSpans.get(a) || { startIdx: -1, endIdx: -1 };
        let best = null;
        for (const w of d.windowInfo) {
          if (w.start < span.startIdx || w.start > span.endIdx) continue;
          if (!best || w.score > best.score) best = w;
        }
        if (best) {
          const si = axesData.indexOf(d);
          axes.rankScore = scoreRanks.get(si + ':' + best.i) ?? null;
          axes.rankZ = zRanks.get(si + ':' + best.i) ?? null;
        }
      }
      a.axes = axes;
    }
    scoreAxesSummary = { disagreement, compared, top1Score, top1Z, top1ScoreRank, top1ZRank,
      calibrated: table !== null, calibrationSamples: calibrationSampleCount,
      lengthBuckets: buckets.size, bands: scoreBands ?? null };
  }

  let classification = null;
  if (classify) {
    classification = {
      dataGap: anomalies.filter(a => a.class === 'data_gap').length,
      deviation: anomalies.filter(a => a.class === 'deviation').length,
      series: {
        scored: seriesOut.filter(s => s.class === 'scored').length,
        dataGap: seriesOut.filter(s => s.class === 'data_gap').length,
      },
    };
  }

  const anyScored = seriesOut.some(s => s.scored);
  const focusPrefixMonotonic = method === 'focus-online'
    ? (seriesOut.length > 0 && seriesOut.every(s => s.status !== 'unordered') && unitGapKeys.size === 0)
    : undefined;
  const parameters = method === 'focus-online'
    ? { method, warmup, minShift, scaleFloor, threshold, timeGapFactor,
        ...(intervalWeighted ? { intervalWeighted: true } : {}) }
    : { windowSize, step, k, distance: distanceName, normalize, minPoints, threshold, timeGapFactor,
        ...(intervalWeighted ? { intervalWeighted: true } : {}),
        ...(scoreAxes ? { scoreAxes: { enabled: true, L: seriesOut.some(row => row.segments) ? 'contiguous segment length' : 'series.points.length',
          calibrationSamples: calibrationSampleCount, calibrated: axesCalibrated,
          scoreBands: scoreBands ?? null } } : {}) };
  const base = {
    schema: 'epcis/sensor-trace-anomaly/1.0',
    caveat: SENSOR_CAVEAT,
    insufficient: !anyScored,
    parameters,
    ...(method === 'focus-online' ? { prefixMonotonic: focusPrefixMonotonic } : {}),
    series: seriesOut,
    anomalies,
    ...(classification ? { classification } : {}),
    ...(scoreAxesSummary ? { scoreAxes: scoreAxesSummary } : {}),
    disclosure: queryWindowDisclosure({
      filtersApplied: [
        ...(options.root ? [{ param: 'root', value: options.root }] : []),
      ],
      eventWindow: window?.raw ?? null,
      effective: true,
      limits: method === 'focus-online'
        ? { warmup, minShift, scaleFloor, threshold, timeGapFactor }
        : { windowSize, step, k, minPoints },
      truncated: false,
      appliedBy: 'cli',
      warnings: h.unresolved?.length ? [{ code: 'UNRESOLVED_CORRECTIONS', eventIDs: h.unresolved }] : [],
    }),
  };
  if (envelopeWanted(options)) {
    const { schema, disclosure, ...rest } = base;
    return {
      schema: 'epcis/sensor-trace-anomaly/2.0-source-advisory',
      source: { count: events.length, eventRefs: eventRefs(events) },
      advisory: { kind: 'statistical-signal', reviewRequired: base.anomalies.length > 0 || base.insufficient, ...rest },
      summary: { events: events.length, series: base.series.length,
        anomalies: base.anomalies.length, digest: digestOf(base) },
      disclosure,
    };
  }
  return base;
}

module.exports = {
  queryWindowDisclosure,
  queryWindowForQuery,
  disclosureForLocalQuery,
  lotCooccurrence,
  identifierRetirementChain,
  sensorTraceAnomaly,
  lineageLeadTime,
  normalizeWindow,
  COOCCURRENCE_CAVEAT,
  RETIREMENT_CAVEAT,
  SENSOR_CAVEAT,
  TRANSITIVE_CAVEAT,
  BUDGET_THRESHOLDS,
};
