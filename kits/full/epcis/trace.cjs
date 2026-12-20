'use strict';

const { check, uri, term, instant, byTime } = require('./profile.cjs');

const { identity, contentKey } = require('./hash.cjs');
const { foldState, excludedAtCutoff } = require('./fold.cjs');

function sides(ev, name) {
  const serials = ev[name + 'EPCList'] || [];
  const lots = ev[name + 'QuantityList'] || [];
  return { serials, lots, all: serials.concat(lots.map(x => x.epcClass)) };
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A transformation group is a node in its own right. Parts that arrive in
// separate events with one transformationID contribute to the same group.
// Propagate each newly reachable node once, even through rework cycles.
function graph(root) {
  const next = new Map(), previous = new Map(), reached = new Set([root]), groups = new Map();
  const products = new Set(), inputs = new Set(), classes = new Set();
  function add(map, key, value) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  }
  function expand(edges, seen, start) {
    if (seen.has(start)) return;
    seen.add(start);
    const queue = [start];
    for (const node of queue) {
      for (const dest of edges.get(node) || []) {
        if (!seen.has(dest)) {
          seen.add(dest);
          queue.push(dest);
        }
      }
    }
  }
  function link(src, dst) {
    add(next, src, dst);
    add(previous, dst, src);
    if (reached.has(src)) expand(next, reached, dst);
  }
  function consume(ev) {
    const id = ev.transformationID ? 'process:' + ev.transformationID : 'event:' + ev.eventID;
    if (!groups.has(id)) groups.set(id, { events: [], input: [], output: [], serials: false });
    const node = groups.get(id);
    node.events.push(ev.eventID);
    const input = sides(ev, 'input'), output = sides(ev, 'output');
    for (const x of input.all) {
      inputs.add(x);
      link(x, node);
    }
    for (const x of output.all) link(node, x);
    for (const x of output.serials) products.add(x);
    for (const x of output.lots) classes.add(x.epcClass);
    node.input.push(...input.lots);
    node.output.push(...output.lots);
    if (input.serials.length || output.serials.length) node.serials = true;
  }
  function summary() {
    const trace = new Set();
    expand(previous, trace, root);
    const ids = (values, within) => [...values].filter(x => within.has(x) && x !== root).sort();
    const transformations = [...groups.values()].filter(g => reached.has(g) || trace.has(g));
    return {
      produced: ids(products, reached), outputClasses: ids(classes, reached),
      contributingInputs: ids(inputs, trace),
      transformations: transformations.map(g => ({ events: g.events, balance: balance(g) })),
    };
  }
  return { consume, reached, summary };
}

// Work in equal decimal units without binary rounding. Never infer a share
// for an individual serial, or compare kilograms to pieces.
function decimal(value) {
  const [mantissa, exponent = 0] = String(value).split('e');
  const [digits, frac = ''] = mantissa.split('.');
  return [BigInt(digits + frac), Number(exponent) - frac.length];
}

function balance(g) {
  const both = [...g.input, ...g.output];
  if (g.serials || !g.input.length || !g.output.length || both.some(q => q.quantity === undefined) ||
    new Set(both.map(q => q.uom)).size !== 1) return null;
  const scale = both.reduce((n, q) => Math.min(n, decimal(q.quantity)[1]), 0);
  const sum = items => items.reduce((n, q) => {
    const [v, power] = decimal(q.quantity);
    return n + v * 10n ** BigInt(power - scale);
  }, 0n);
  const input = sum(g.input), output = sum(g.output);
  function text(value) {
    if (!scale) return String(value);
    const s = String(value).padStart(1 - scale, '0');
    return (s.slice(0, scale) + '.' + s.slice(scale)).replace(/0+$/, '').replace(/\.$/, '');
  }
  return { uom: both[0].uom ?? null, input: text(input), output: text(output), equal: input === output };
}

// Only explicit ADD/DELETE alters membership. Objects can be observed in
// containers without sufficient evidence of their actual time of packing.
function relations() {
  const map = new Map(), parents = new Map(), active = new Map();
  function apply(parent, action, children, eventID, clear, alerts) {
    if (action === 'OBSERVE') return;
    if (!map.has(parent)) map.set(parent, new Map());
    const members = map.get(parent);
    if (clear) {
      if (!members.size) alerts.push({ eventID, reason: 'UNMATCHED_DELETE_ALL' });
      for (const id of members.keys()) active.get(id).delete(parent);
      members.clear();
    }
    for (const id of children) {
      if (!parents.has(id)) parents.set(id, new Set());
      parents.get(id).add(parent);
      if (action === 'ADD') {
        members.set(id, eventID);
        if (!active.has(id)) active.set(id, new Set());
        active.get(id).add(parent);
      } else if (members.delete(id)) active.get(id).delete(parent);
      else alerts.push({ eventID, reason: 'UNMATCHED_DELETE', id });
    }
  }
  function contents(id) {
    const seen = new Map([[id, null]]);
    const queue = [id];
    for (const from of queue) {
      for (const [child, cause] of [...(map.get(from) || [])].sort(([a], [b]) => compareText(a, b))) {
        if (seen.has(child)) continue;
        seen.set(child, { from, cause });
        queue.push(child);
      }
    }
    return seen;
  }
  // Keep relevant empty containers after removal. Do not return every
  // unrelated transaction and machine in the supplied history.
  function entries(scope) {
    const relevant = new Set(scope);
    for (const id of relevant) for (const parent of parents.get(id) || []) relevant.add(parent);
    return [...map].filter(([id]) => relevant.has(id)).sort(([a], [b]) => compareText(a, b))
      .map(([parent, children]) => ({ parent, members: [...children.keys()].sort() }));
  }
  // Snapshot the ancestor graph once per scan. Parents can be unscanned.
  // Count paths over a DAG without materializing exponentially many routes.
  function explain(items, observed) {
    const nodes = new Set(items), edges = [], conflicts = [], pending = new Map();
    for (const child of nodes) {
      const live = [...(active.get(child) || [])].sort();
      if (live.length > 1) conflicts.push({ child, parents: live });
      pending.set(child, live.length);
      for (const parent of live) {
        nodes.add(parent);
        edges.push({ parent, child, eventID: map.get(parent).get(child) });
      }
    }
    const ready = [...nodes].filter(id => pending.get(id) === 0);
    const paths = new Map();
    for (const id of ready) {
      const n = (paths.get(id) || 0) + Number(observed.has(id));
      paths.set(id, n);
      for (const child of map.get(id)?.keys() || []) {
        if (!nodes.has(child)) continue;
        // Saturate before losing precision. Never report a rounded path count.
        paths.set(child, Math.min(Number.MAX_SAFE_INTEGER + 1, (paths.get(child) || 0) + n));
        pending.set(child, pending.get(child) - 1);
        if (!pending.get(child)) ready.push(child);
      }
    }
    return {
      cyclic: ready.length !== nodes.size,
      conflicts: conflicts.sort((a, b) => compareText(a.child, b.child)),
      edges: edges.sort((a, b) => compareText(a.child, b.child) || compareText(a.parent, b.parent)),
      routes: items.map(id => ({ id, scannedPaths: pending.get(id) || !Number.isSafeInteger(paths.get(id))
        ? null : paths.get(id) })),
    };
  }
  return { apply, contents, entries, explain };
}

// Canonicalize supported EPC URNs for the application projection only.
// SimpleEventQuery and the original event retain exact string identity.
function projection(aliases, alerts) {
  const cache = new Map();
  function key(id) {
    if (!/^urn:epc:(id|class):/i.test(id)) return id;
    if (!cache.has(id)) {
      try {
        const normalized = identity(id);
        aliases.push({ from: id, to: normalized });
        cache.set(id, normalized);
      } catch {
        alerts.push({ id, reason: 'UNRESOLVED_EPC_SCHEME' });
        cache.set(id, id);
      }
    }
    return cache.get(id);
  }
  function normalize(ev) {
    const event = { ...ev };
    if (event.parentID) event.parentID = key(event.parentID);
    for (const field of ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList']) {
      if (event[field]) event[field] = [...new Set(event[field].map(key))];
    }
    for (const field of ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList']) {
      if (event[field]) event[field] = event[field].map(q => ({ ...q, epcClass: key(q.epcClass) }));
    }
    return event;
  }
  return { key, normalize };
}

function evidence(nodes, target) {
  const path = [];
  let link = nodes.get(target);
  while (link) {
    path.push(link.cause);
    link = nodes.get(link.from);
  }
  return path.reverse();
}

function statusTargets(ev) {
  if (ev.type === 'TransformationEvent') return sides(ev, 'output').all;
  return (ev.epcList || []).concat((ev.quantityList || []).map(q => q.epcClass));
}

// Review only evidence touching this root, a contributing transformation,
// or a container holding a related object at the event in question.
// The diagnostic pass never mutates the effective packing graph.
function recordReview(h, until, scope, events, transformations) {
  const absent = h.absentOriginals;
  const hidden = h.asOf?.recordTime ? h.bitemporal.ignored.filter(x => x.reason !== 'AFTER_EVENT_TIME') : [];
  if (!absent.length && !hidden.length) return { alerts: [], history: h, unknown: 0, later: 0 };
  const known = new Set(scope), ids = projection([], []);
  const groupEvents = new Set(transformations.flatMap(group => group.events));
  const groups = new Set(events.filter(e => e.transformationID && groupEvents.has(e.eventID)).map(e => e.transformationID));
  const declarations = new Map(h.raw.filter(e => e.errorDeclaration).map(e => [e.eventID, e]));
  const wanted = new Set([...absent, ...hidden.map(x => x.eventID)]);
  const checks = [], related = new Map();
  for (const id of wanted) {
    const source = declarations.get(id) || excludedAtCutoff(h, id);
    if (!source) {
      // A rehydrated fold has no private index. Retain a conservative warning.
      related.set(id, null);
      continue;
    }
    const time = instant(source.eventTime);
    if (until === null || time <= until) checks.push({ id, time, event: ids.normalize(source) });
  }
  // Tie order matches the main trace. A missing clear inspects membership
  // after same-time ADDs and before same-time removals.
  const priority = e => e.action === 'ADD' ? 1 : e.action === 'DELETE' ? 2 : 3;
  checks.sort((a, b) => a.time === b.time ? priority(a.event) - priority(b.event) : a.time < b.time ? -1 : 1);
  const packs = events.filter(e => e.type === 'AggregationEvent' && e.action !== 'OBSERVE');
  const active = relations();
  let index = 0;
  for (const { id, time, event: e } of checks) {
    while (index < packs.length) {
      const pack = packs[index], t = instant(pack.eventTime);
      if (t > time || (t === time && priority(pack) >= priority(e))) break;
      const children = pack.childEPCs || [];
      active.apply(pack.parentID, pack.action, children, pack.eventID,
        pack.action === 'DELETE' && !children.length && !pack.childQuantityList?.length, []);
      index++;
    }
    const targets = [...statusTargets(e), ...sides(e, 'input').all, ...(e.childEPCs || []),
      ...(e.childQuantityList || []).map(q => q.epcClass)];
    // A named unrelated child does not affect a previous shipment on the same pallet.
    if (e.parentID && (!targets.length || known.has(e.parentID))) targets.push(e.parentID);
    if (groups.has(e.transformationID) || targets.some(x =>
      known.has(x) || [...active.contents(x).keys()].some(child => known.has(child)))) related.set(id, e);
  }
  const alerts = [], counts = new Map();
  const missing = absent.filter(id => related.has(id));
  if (missing.length) alerts.push({ reason: 'MISSING_ORIGINALS', ids: missing });
  const ignored = hidden.filter(x => related.has(x.eventID) && !declarations.has(x.eventID));
  const unknown = ignored.filter(x => x.reason === 'UNKNOWN_RECORD_TIME');
  for (const { eventID } of unknown) {
    const e = related.get(eventID);
    const impacts = new Set();
    if (e) {
      if (e.type === 'TransformationEvent') impacts.add('lineage');
      if (e.type === 'AggregationEvent' && e.action !== 'OBSERVE') impacts.add('packing');
      if (e.type === 'AssociationEvent') impacts.add('associations');
      if (e.type === 'TransactionEvent') impacts.add('transactions');
      if (e.persistentDisposition) impacts.add('disposition');
      const step = e.bizStep && term('BizStep', e.bizStep);
      if (step === 'shipping' || step === 'void_shipping') impacts.add('shipping');
      if (step === 'receiving') impacts.add('receiving');
    }
    if (!impacts.size) impacts.add(e ? 'observation' : 'scope_unavailable');
    for (const impact of impacts) counts.set(impact, (counts.get(impact) || 0) + 1);
  }
  for (const impact of [...counts.keys()].sort()) {
    alerts.push({ reason: 'UNKNOWN_RECORD_TIME', impact, count: counts.get(impact) });
  }
  const history = { ...h, absentOriginals: missing };
  if (h.bitemporal) history.bitemporal = { ...h.bitemporal, ignored, unknownRecordTime: unknown,
    absentOriginalDetails: h.bitemporal.absentOriginalDetails.filter(x => related.has(x.eventID)) };
  return { alerts, history, unknown: unknown.length, later: ignored.filter(x => x.reason === 'NOT_YET_RECORDED').length };
}

function trace(h, root, at, options = {}) {
  uri(root, 'root');
  check(!h.unresolved.length, 'correctiveEventIDs', 'include the missing corrective events before a recall');
  const until = at === undefined ? null : instant(at, 'at');
  const alerts = [], aliases = [];
  const ids = projection(aliases, alerts);
  const originalRoot = root;
  root = ids.key(root);
  const flow = graph(root), chronological = graph(root), outputs = new Set([root]);
  const packing = relations(), associations = relations(), transactions = relations();
  const status = new Map(), outbound = new Map(), receipts = [], voided = [];
  const priorScan = new Map();
  const encountered = new Set();
  // At a tie, apply transformations, then adds, then removals, then scans.
  // This is the explicit [mounted, removed) rule of this recall exercise.
  const priority = ev => {
    if (ev.type === 'TransformationEvent') return 0;
    if (ev.action === 'ADD') return 1;
    if (ev.action === 'DELETE') return 2;
    return ev.bizStep && term('BizStep', ev.bizStep) === 'void_shipping' ? 4 : 3;
  };
  const events = h.effective.filter(e => until === null || instant(e.eventTime) <= until).map(ids.normalize)
    .sort((a, b) => {
      const ta = instant(a.eventTime), tb = instant(b.eventTime);
      if (ta !== tb) return ta < tb ? -1 : 1;
      const pr = priority(a) - priority(b);
      if (pr) return pr;
      if (options.contentKeyOrder === true) {
        const ka = contentKey(a), kb = contentKey(b);
        if (ka !== kb) return ka < kb ? -1 : 1;
      }
      return byTime(a, b);
    });
  // An input in a later part of the same transformation can have contributed
  // to a previously recorded output. Report this as a candidate for review.
  for (const ev of events) if (ev.type === 'TransformationEvent') flow.consume(ev);
  for (const ev of events) {
    const { type, eventTime, eventID, action, parentID } = ev;
    if (type === 'TransformationEvent') {
      chronological.consume(ev);
      for (const id of sides(ev, 'input').all) encountered.add(id);
      for (const id of sides(ev, 'output').all) outputs.add(id);
    }
    for (const id of [...statusTargets(ev), ...(ev.childEPCs || []), ...(ev.childQuantityList || []).map(q => q.epcClass)]) encountered.add(id);
    if (parentID) encountered.add(parentID);
    if (type === 'AggregationEvent' || type === 'AssociationEvent') {
      const children = ev.childEPCs || [];
      const clear = action === 'DELETE' && !children.length && !ev.childQuantityList?.length;
      if (ev.childQuantityList?.length) alerts.push({ eventID, reason: 'CLASS_MEMBERSHIP_NOT_SERIALIZED' });
      if (clear) alerts.push({ eventID, reason: 'DELETE_ALL' });
      if (action === 'OBSERVE') alerts.push({ eventID, reason: 'OBSERVATION_ONLY' });
      (type === 'AggregationEvent' ? packing : associations).apply(parentID, action, children, eventID, clear, alerts);
    }
    if (type === 'TransactionEvent') {
      const children = new Set(statusTargets(ev));
      if (parentID) children.add(parentID);
      for (const item of ev.bizTransactionList) {
        transactions.apply(item.bizTransaction, action, children, eventID, !children.size && action === 'DELETE', alerts);
      }
    }
    if (ev.persistentDisposition) {
      for (const id of statusTargets(ev)) {
        if (!status.has(id)) status.set(id, new Map());
        for (const x of ev.persistentDisposition.set || []) status.get(id).set(term('Disp', x), eventID);
        for (const x of ev.persistentDisposition.unset || []) status.get(id).delete(term('Disp', x));
      }
    }
    const step = ev.bizStep && term('BizStep', ev.bizStep);
    const scanned = ev.epcList || [];
    if (step === 'shipping') {
      // Keep *all* prior scans, including reuse for cargo outside this recall.
      // A null entry means ambiguous, or already cancelled. Never guess.
      for (const id of scanned) priorScan.set(id, priorScan.has(id) ? null : ev);
    }
    if (step === 'void_shipping') {
      const prior = priorScan.get(scanned[0]);
      if (type === 'ObjectEvent' && action === 'OBSERVE' && prior?.type === 'ObjectEvent' &&
          prior.action === 'OBSERVE' && instant(prior.eventTime) < instant(eventTime) &&
          prior.epcList.length === scanned.length && scanned.every(id => priorScan.get(id) === prior) &&
          !ev.quantityList?.length && !prior.quantityList?.length) {
        for (const id of scanned) priorScan.set(id, null);
        if (outbound.has(prior.eventID)) {
          voided.push({ eventID, prior: outbound.get(prior.eventID) });
          outbound.delete(prior.eventID);
        }
      } else alerts.push({ eventID, reason: 'REVIEW_VOID_SHIPPING' });
      continue;
    }
    if (!['shipping', 'receiving'].includes(step)) continue;
    if (type !== 'ObjectEvent' || action !== 'OBSERVE') {
      alerts.push({ eventID, reason: 'UNSUPPORTED_SHIPMENT_OBSERVATION' });
      continue;
    }
    function affectedAtScan(id) {
      if (!flow.reached.has(id)) return false;
      if (!chronological.reached.has(id)) {
        alerts.push({ eventID, id, reason: outputs.has(id) ? 'LATE_TRANSFORMATION_INPUT' : 'OUTPUT_AFTER_SCAN' });
      }
      return outputs.has(id);
    }
    const direct = scanned.filter(affectedAtScan).sort();
    const inferred = new Map();
    const observed = new Set(scanned);
    for (const container of [...scanned].sort()) {
      const nodes = packing.contents(container);
      if (nodes.size === 1 && !flow.reached.has(container) && container.startsWith('https://id.gs1.org/00/')) {
        alerts.push({ eventID, reason: 'NO_KNOWN_CONTENTS', id: container });
      }
      for (const id of nodes.keys()) {
        if (observed.has(id) || inferred.has(id) || !affectedAtScan(id)) continue;
        inferred.set(id, { id, container, packingEvents: evidence(nodes, id) });
      }
    }
    const affected = [...direct, ...inferred.keys()].sort();
    const lots = (ev.quantityList || []).filter(q => affectedAtScan(q.epcClass));
    if (!affected.length && !lots.length) continue;
    const scan = { eventID, eventTime, readPoint: ev.readPoint?.id ?? null,
      scanned, direct, inferred: [...inferred.values()], affected, lots };
    const support = packing.explain(affected, observed);
    if (support.cyclic) alerts.push({ eventID, reason: 'PACKING_CYCLE' });
    if (options.singleParent === true && support.conflicts.length) {
      alerts.push({ eventID, reason: 'PACKING_PARENT_CONFLICT', count: support.conflicts.length });
    }
    if (options.disclosure === true || options.packingEvidence === true || support.cyclic || support.conflicts.length) {
      scan.packingEvidence = support;
    }
    if (step === 'shipping') outbound.set(eventID, scan);
    else receipts.push(scan);
  }
  const shipments = [...outbound.values()];
  const shipped = new Set(shipments.flatMap(s => s.affected));
  const received = new Set(receipts.flatMap(s => s.affected));
  const flags = [...status].filter(([id, ds]) => flow.reached.has(id) && ds.size)
    .map(([id, ds]) => ({ id, set: [...ds.keys()].sort(), events: [...new Set(ds.values())] }));
  if (!encountered.has(root)) alerts.push({ reason: 'ROOT_NOT_OBSERVED' });
  const result = flow.summary();
  const scope = encountered.has(root) ? [root, ...result.produced, ...result.outputClasses, ...result.contributingInputs] : [];
  const packaging = packing.entries(scope);
  const relevant = [...scope, ...packaging.map(x => x.parent)];
  const review = recordReview(h, until, [root, ...scope], events, result.transformations);
  alerts.push(...review.alerts);
  const out = {
    root, at: at ?? null, observed: encountered.has(root), reviewRequired: alerts.length > 0,
    counts: { produced: result.produced.length, shipped: shipped.size, received: received.size,
      nonConformant: flags.filter(f => f.set.includes('non_conformant')).length },
    ...result, shipped: [...shipped].sort(), received: [...received].sort(), shipments, receipts, voided, flags,
    packaging, associations: associations.entries(relevant), transactions: transactions.entries(relevant), aliases, alerts,
  };
  if (options.disclosure === true) {
    out.evidencePolicy = { schema: 'epcis/trace-review/1.0', singleParent: options.singleParent === true,
      recordWindow: h.asOf?.recordTime ? { at: h.asOf.recordTime, unknown: review.unknown, later: review.later } : null };
  }
  if (options.leadTime === true) {
    out.leadTime = lineageLeadTime(review.history, originalRoot, { ...options, at });
    if (h.asOf?.recordTime) {
      // The lower-level fold diagnostic keeps IDs for local reconciliation.
      // The trace surface discloses a reason only, even with --lead-time.
      const reasons = new Set(out.leadTime.missing.map(m => m.reason));
      out.leadTime.missing = [...reasons].sort().map(reason => ({ node: null, reason }));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// lineageLeadTime (opt-in): critical-path lead time over transformation groups
// ---------------------------------------------------------------------------

function minBig(a, b) { return a < b ? a : b; }
function maxBig(a, b) { return a > b ? a : b; }
function roundMinutes(diff) { return Number((Number(diff) / 60000000).toFixed(6)); }

function lineageLeadTime(input, root, options = {}) {
  uri(root, 'root');
  const h = Array.isArray(input) ? foldState(input, options.fold || {}) : input;
  const until = options.at === undefined || options.at === null ? null : instant(options.at, 'at');

  // Fail closed: any record hidden by the fold (other than a deliberate
  // event-time cutoff) or unresolved correction leaves the lead time unknown.
  const missingKeys = new Map();
  const addMissing = (node, reason) => {
    const key = String(node) + '\u0000' + reason;
    if (!missingKeys.has(key)) missingKeys.set(key, { node: node ?? null, reason });
  };
  if (h.bitemporal) {
    for (const item of h.bitemporal.ignored || []) {
      if (item.reason === 'AFTER_EVENT_TIME') continue;
      addMissing(item.eventID, item.reason);
    }
    for (const item of h.bitemporal.unknownRecordTime || []) addMissing(item.eventID, item.reason);
    for (const item of h.bitemporal.absentOriginalDetails || []) addMissing(item.eventID, item.reason);
    for (const item of h.bitemporal.unresolvedDetails || []) addMissing(item.correctiveEventID, item.reason);
  }
  for (const id of h.unresolved || []) addMissing(id, 'UNRESOLVED_CORRECTION');
  const missing = [...missingKeys.values()].sort((a, b) =>
    compareText(String(a.node ?? ''), String(b.node ?? '')) || compareText(a.reason, b.reason));
  const incomplete = entries => ({
    schema: 'epcis/lineage-lead-time/1.0', root, complete: false,
    leadTimeMinutes: null, criticalPath: [],
    parallel: { branches: 0, slowestBranch: null }, missing: entries,
  });
  if (missing.length) return incomplete(missing);

  const events = (h.effective || []).filter(e => until === null || instant(e.eventTime) <= until);
  const groups = new Map();
  for (const ev of events) {
    if (ev.type !== 'TransformationEvent') continue;
    const id = ev.transformationID ? 'process:' + ev.transformationID : 'event:' + ev.eventID;
    if (!groups.has(id)) {
      groups.set(id, { id, events: [], input: new Set(), output: new Set(), times: [] });
    }
    const g = groups.get(id);
    g.events.push(ev.eventID);
    g.times.push(instant(ev.eventTime));
    for (const x of ev.inputEPCList || []) g.input.add(x);
    for (const q of ev.inputQuantityList || []) g.input.add(q.epcClass);
    for (const x of ev.outputEPCList || []) g.output.add(x);
    for (const q of ev.outputQuantityList || []) g.output.add(q.epcClass);
  }
  for (const g of groups.values()) {
    g.events.sort();
    g.start = g.times.reduce(minBig);
    g.end = g.times.reduce(maxBig);
  }
  const producerOf = new Map(), consumerOf = new Map();
  const push = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  };
  for (const g of groups.values()) {
    for (const r of g.input) push(consumerOf, r, g.id);
    for (const r of g.output) push(producerOf, r, g.id);
  }
  // Reachable transformation groups from the root resource.
  const reachable = new Set();
  const seenResources = new Set([root]);
  const queue = [root];
  for (let qi = 0; qi < queue.length; qi++) {
    for (const gid of consumerOf.get(queue[qi]) || []) {
      if (reachable.has(gid)) continue;
      reachable.add(gid);
      for (const out of groups.get(gid).output) {
        if (!seenResources.has(out)) { seenResources.add(out); queue.push(out); }
      }
    }
  }
  if (!reachable.size) return incomplete([{ node: root, reason: 'NO_TRANSFORMATION_PATH' }]);
  const reachList = [...reachable].sort(compareText).map(id => groups.get(id));
  // Root availability: earliest start among reachable groups consuming it.
  const rootConsumers = reachList.filter(g => g.input.has(root));
  const rootReady = rootConsumers.reduce((t, g) => t === null || g.start < t ? g.start : t, null);
  if (rootReady === null) return incomplete([{ node: root, reason: 'NO_TRANSFORMATION_PATH' }]);
  // A resource is ready when the last reachable producer finishes; raw inputs
  // without a producer are available when the consuming group starts.
  const readyOf = resource => {
    if (resource === root) return rootReady;
    const producers = [...(producerOf.get(resource) || [])].filter(id => reachable.has(id));
    if (!producers.length) return null;
    return producers.reduce((t, id) => t === null || groups.get(id).end > t ? groups.get(id).end : t, null);
  };
  const criticalInput = g => {
    let best = null, bestT = null;
    for (const r of [...g.input].sort(compareText)) {
      const t = readyOf(r);
      const at = t === null ? g.start : t;
      if (best === null || at > bestT) { best = r; bestT = at; }
    }
    return { resource: best, ready: bestT === null ? g.start : bestT };
  };
  let terminal = null;
  for (const g of reachList) {
    if (terminal === null || g.end > terminal.end || (g.end === terminal.end && g.id < terminal.id)) terminal = g;
  }
  const leadTimeMinutes = roundMinutes(terminal.end - rootReady);
  // Critical path chain: follow the slowest producing branch back to the root.
  const chain = [];
  const visited = new Set();
  let current = terminal;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    const crit = criticalInput(current);
    const from = crit.resource;
    const to = [...current.output].sort(compareText)[0] ?? null;
    chain.push({ node: current.id, from, to,
      minutes: roundMinutes(current.end - crit.ready),
      durationMinutes: roundMinutes(current.end - current.start) });
    if (from === null) break;
    const producers = [...(producerOf.get(from) || [])].filter(id => reachable.has(id) && !visited.has(id));
    if (!producers.length) break;
    current = producers.map(id => groups.get(id))
      .sort((a, b) => (a.end > b.end ? -1 : a.end < b.end ? 1 : compareText(a.id, b.id)))[0];
  }
  chain.reverse();
  // Latest downstream finish for each reachable group (memo, cycle-safe).
  const downstreamEnd = new Map();
  const finishMemo = new Map();
  const downstreamOf = g => {
    if (downstreamEnd.has(g.id)) return downstreamEnd.get(g.id);
    if (finishMemo.has(g.id)) return finishMemo.get(g.id); // cycle guard
    finishMemo.set(g.id, g.end);
    let latest = g.end;
    for (const out of g.output) {
      for (const next of consumerOf.get(out) || []) {
        if (!reachable.has(next)) continue;
        const ng = groups.get(next);
        if (ng.id === g.id) continue;
        const d = downstreamOf(ng);
        if (d > latest) latest = d;
      }
    }
    downstreamEnd.set(g.id, latest);
    return latest;
  };
  // Parallel branches: the resource consumed by the most reachable groups.
  let branches = 1, slowestBranch = null, branchResource = null;
  for (const [resource, consumers] of [...consumerOf].sort((a, b) => compareText(a[0], b[0]))) {
    const list = [...consumers].filter(id => reachable.has(id));
    if (list.length > branches) {
      branches = list.length;
      branchResource = resource;
      slowestBranch = list.map(id => groups.get(id))
        .sort((a, b) => {
          const da = downstreamOf(a), db = downstreamOf(b);
          return da > db ? -1 : da < db ? 1 : compareText(a.id, b.id);
        })[0].id;
    }
  }
  return {
    schema: 'epcis/lineage-lead-time/1.0', root, complete: true,
    leadTimeMinutes, criticalPath: chain,
    parallel: { branches, slowestBranch, ...(branchResource !== null ? { resource: branchResource } : {}) },
    missing: [],
  };
}

module.exports = { trace, lineageLeadTime };
