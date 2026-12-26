'use strict';

// Opt-in Status Basis Decomposition contract (v0.14.0), adapted from the
// BioQ /ot_stage_basis evidence-basis decomposition pattern.
//
// Instead of presenting directly scanned items, transformation outputs,
// container-inferred items and retracted records as one undifferentiated
// status list, this contract classifies every entity reached from a root
// by the strongest EPCIS evidence class backing its state and flags
// weak-basis promotions (e.g., shipped/received/flagged purely through
// container inference or retracted records).

const { check, uri, instant } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { trace } = require('./trace.cjs');
const { keyOf } = require('./identity.cjs');
const { name, things } = require('./joins.cjs');
const { identifierKind } = require('./assurance.cjs');

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const EXAMPLES = 5;

const BASIS_LADDER = Object.freeze([
  { basis: 'direct-serial-observation', rank: 5, direct: true,
    meaning: 'Directly named in epcList of an effective ObjectEvent or TransactionEvent.' },
  { basis: 'direct-class-observation', rank: 4, direct: true,
    meaning: 'Directly named in quantityList of an effective ObjectEvent or TransactionEvent.' },
  { basis: 'transformation-output', rank: 3, direct: false,
    meaning: 'Produced as an output of an effective TransformationEvent without a direct object scan.' },
  { basis: 'aggregation-inferred', rank: 2, direct: false,
    meaning: 'Derived only from packing, attachment to an assembly or scans of what holds the item, without a direct scan of the item.' },
  { basis: 'error-retracted', rank: 1, direct: false,
    meaning: 'Referenced only by events later retracted by ErrorDeclaration; no effective backing event remains.' },
  { basis: 'unverified', rank: 0, direct: false,
    meaning: 'Referenced as a root, container or input with no direct observation or production event.' },
]);

const BASIS_BY_NAME = Object.freeze(Object.fromEntries(BASIS_LADDER.map(x => [x.basis, x])));

const STATUS_BASIS_LIMITS = Object.freeze([
  'A status basis ranks what kind of EPCIS record backs each entity state (direct scan, class observation, transformation output, container inference, retracted or unverified); it is provenance structure, not proof of physical authenticity.',
  'Direct serial observation means an ObjectEvent or TransactionEvent named the serial directly in the supplied documents; it does not verify physical sensor or scanner integrity.',
  'Weak-basis promotion flags entities appearing in shipments, receipts or persistent dispositions through container inference, retracted records or unverified status without direct confirmation.',
]);

function collectEventTargets(ev) {
  const serialDirect = [];
  const classDirect = [];
  const transformOut = [];
  const transformIn = [];
  const aggChildren = [];
  const parents = [];
  if (ev.type === 'ObjectEvent' || ev.type === 'TransactionEvent') {
    for (const x of things(ev, 'epc')) (x.serial ? serialDirect : classDirect).push(x.key);
    if (ev.parentID) {
      const parentId = keyOf(ev.parentID);
      if (ev.type === 'TransactionEvent') serialDirect.push(parentId);
      else parents.push(parentId);
    }
  } else if (ev.type === 'TransformationEvent') {
    for (const x of things(ev, 'output')) transformOut.push(x.key);
    for (const x of things(ev, 'input')) transformIn.push(x.key);
  } else if (ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') {
    if (ev.parentID) parents.push(keyOf(ev.parentID));
    for (const x of things(ev, 'child')) aggChildren.push(x.key);
  }
  return { serialDirect, classDirect, transformOut, transformIn, aggChildren, parents };
}

function statusBasis(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents', 'supply at least one EPCIS document', 'InvalidInput');
  const rootRaw = options.root;
  uri(rootRaw, 'root');
  const includeRetracted = options.includeRetracted !== false;
  const useFold = (options.at !== undefined && options.at !== null) ||
    (options.recordTime !== undefined && options.recordTime !== null);
  const h = useFold
    ? foldState(documents, {
        ...(options.at !== undefined && options.at !== null ? { eventTime: options.at } : {}),
        ...(options.recordTime !== undefined && options.recordTime !== null ? { recordTime: options.recordTime } : {}),
      })
    : history(documents);
  check(!h.unresolved.length, 'correctiveEventIDs',
    'include the missing corrective events before computing status basis', 'InvalidInput');

  const atParam = options.at === null ? undefined : options.at;
  const until = atParam === undefined ? null : instant(atParam, 'at');
  const root = keyOf(rootRaw);
  const traceResult = trace(h, rootRaw, atParam);

  // Build scope of entities reached from root.
  const scope = new Set([root]);
  for (const id of [
    ...traceResult.produced,
    ...traceResult.outputClasses,
    ...traceResult.shipped,
    ...traceResult.received,
    ...traceResult.lots.map(x => x.id),
  ]) scope.add(id);
  for (const flag of traceResult.flags) scope.add(flag.id);
  for (const pkg of [...traceResult.packaging, ...traceResult.associations]) {
    scope.add(pkg.parent);
    for (const m of pkg.members) scope.add(m);
  }

  // Track retracted eventIDs (originals cancelled by an ErrorDeclaration).
  const declaredIds = new Set(h.raw.filter(e => e.errorDeclaration).map(e => e.eventID));
  const effectiveIds = new Set(h.effective.map(e => e.eventID));

  // If includeRetracted, also include outputs/children of retracted events connected to scope.
  const retractedOriginals = h.raw.filter(e => !e.errorDeclaration && declaredIds.has(e.eventID) &&
    !effectiveIds.has(e.eventID) && (until === null || instant(e.eventTime) <= until));
  if (includeRetracted) {
    let added = true;
    while (added) {
      added = false;
      for (const ev of retractedOriginals) {
        const t = collectEventTargets(ev);
        const all = [...t.serialDirect, ...t.classDirect, ...t.transformOut, ...t.transformIn, ...t.aggChildren, ...t.parents];
        if (all.some(id => scope.has(id))) {
          for (const id of [...t.serialDirect, ...t.classDirect, ...t.transformOut, ...t.aggChildren]) {
            if (!scope.has(id)) { scope.add(id); added = true; }
          }
        }
      }
    }
  }

  const slots = new Map();
  const slotOf = id => {
    if (!slots.has(id)) {
      slots.set(id, {
        id,
        'direct-serial-observation': new Set(),
        'direct-class-observation': new Set(),
        'transformation-output': new Set(),
        'aggregation-inferred': new Set(),
        'error-retracted': new Set(),
        dispositions: [],
        shipmentEvents: new Set(),
        receiptEvents: new Set(),
        shipmentDirect: false,
        shipmentClass: false,
        shipmentInferred: false,
        receiptDirect: false,
        receiptClass: false,
        receiptInferred: false,
      });
    }
    return slots.get(id);
  };
  for (const id of scope) slotOf(id);

  // Collect effective evidence.
  const effectiveInWindow = h.effective.filter(e => until === null || instant(e.eventTime) <= until);
  const effectiveById = new Map(effectiveInWindow.map(e => [e.eventID, e]));
  // A void can take back part of a scan: the rest of it still stands.
  const voided = (eventID, id) => traceResult.voided.some(v => v.prior.eventID === eventID && (!v.partial || v.cancelled.includes(id)));
  for (const ev of effectiveInWindow) {
    const t = collectEventTargets(ev);
    for (const id of t.serialDirect) if (scope.has(id)) slotOf(id)['direct-serial-observation'].add(ev.eventID);
    for (const id of t.classDirect) if (scope.has(id)) slotOf(id)['direct-class-observation'].add(ev.eventID);
    for (const id of t.transformOut) if (scope.has(id)) slotOf(id)['transformation-output'].add(ev.eventID);
    if ((ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') && ev.action !== 'OBSERVE') {
      for (const id of t.aggChildren) if (scope.has(id)) slotOf(id)['aggregation-inferred'].add(ev.eventID);
    }
    if (ev.disposition) {
      const dispTerm = name('Disp', ev.disposition);
      const dispTargets = ev.type === 'TransformationEvent' ? t.transformOut
        : [...t.serialDirect, ...t.classDirect];
      for (const id of dispTargets) {
        if (!scope.has(id)) continue;
        const evBasis = ev.type === 'TransformationEvent' ? 'transformation-output'
          : (t.serialDirect.includes(id) ? 'direct-serial-observation' : 'direct-class-observation');
        slotOf(id).dispositions.push({
          disposition: dispTerm, kind: 'event', eventID: ev.eventID, eventTime: ev.eventTime, basis: evBasis,
          ...(voided(ev.eventID, id) ? { voided: true } : {}),
        });
      }
    }
  }

  // Record direct vs container-inferred shipments and receipts from trace. An
  // event about packing names its children as contents, not as a direct scan.
  for (const [scans, way] of [[traceResult.shipments, 'shipment'], [traceResult.receipts, 'receipt']]) {
    for (const scan of scans) {
      const packing = ['AggregationEvent', 'AssociationEvent'].includes(scan.eventType);
      const infer = (id, events = []) => {
        const slot = slotOf(id);
        slot[way + 'Events'].add(scan.eventID);
        slot[way + 'Inferred'] = true;
        for (const e of [scan.eventID, ...events]) slot['aggregation-inferred'].add(e);
      };
      const direct = (id, kind) => {
        if (packing) return infer(id);
        slotOf(id)[way + 'Events'].add(scan.eventID);
        slotOf(id)[way + kind] = true;
        return undefined;
      };
      for (const id of scan.direct) direct(id, 'Direct');
      for (const x of scan.inferred) infer(x.id, x.packingEvents);
      for (const q of scan.lots) {
        if (q.inferred) infer(q.epcClass, q.packingEvents);
        else direct(q.epcClass, 'Class');
      }
    }
  }
  for (const flag of traceResult.flags) {
    if (!scope.has(flag.id)) continue;
    let bestFlagBasis = BASIS_BY_NAME.unverified;
    for (const evId of flag.events) {
      const ev = effectiveById.get(evId);
      if (!ev) continue;
      const t = collectEventTargets(ev);
      const b = t.serialDirect.includes(flag.id) ? BASIS_BY_NAME['direct-serial-observation']
        : t.classDirect.includes(flag.id) ? BASIS_BY_NAME['direct-class-observation']
        : t.transformOut.includes(flag.id) ? BASIS_BY_NAME['transformation-output']
        : BASIS_BY_NAME.unverified;
      if (b.rank > bestFlagBasis.rank) bestFlagBasis = b;
    }
    for (const d of flag.set) {
      slotOf(flag.id).dispositions.push({
        disposition: d, kind: 'persistent', eventIDs: [...flag.events].sort(),
        basis: bestFlagBasis.basis,
      });
    }
  }

  // Record retracted evidence only when includeRetracted is enabled.
  if (includeRetracted) {
    for (const ev of retractedOriginals) {
      const t = collectEventTargets(ev);
      const touched = new Set([...t.serialDirect, ...t.classDirect, ...t.transformOut, ...t.aggChildren]);
      for (const id of touched) {
        if (scope.has(id)) slotOf(id)['error-retracted'].add(ev.eventID);
      }
    }
  }

  const shippedSet = new Set(traceResult.shipped);
  const receivedSet = new Set(traceResult.received);
  const flaggedSet = new Set(traceResult.flags.map(f => f.id));

  const countsByBasis = Object.fromEntries(BASIS_LADDER.map(b => [b.basis, 0]));
  const entities = [...slots.values()]
    .sort((a, b) => compareText(a.id, b.id))
    .map(slot => {
      const evidenceBreakdown = {};
      let strongest = BASIS_BY_NAME.unverified;
      for (const entry of BASIS_LADDER) {
        if (entry.basis === 'unverified') continue;
        const ids = [...slot[entry.basis]].sort(compareText);
        if (ids.length > 0) {
          evidenceBreakdown[entry.basis] = { count: ids.length, eventIDs: ids };
          if (entry.rank > strongest.rank) strongest = entry;
        }
      }
      countsByBasis[strongest.basis]++;
      const directConfirmed = strongest.rank >= 4;
      const inferredOnly = strongest.basis === 'aggregation-inferred';
      const retractedOnly = strongest.basis === 'error-retracted';
      const shipmentBasis = slot.shipmentDirect ? 'direct-serial-observation'
        : slot.shipmentClass ? 'direct-class-observation'
        : slot.shipmentInferred ? 'aggregation-inferred'
        : null;
      const receiptBasis = slot.receiptDirect ? 'direct-serial-observation'
        : slot.receiptClass ? 'direct-class-observation'
        : slot.receiptInferred ? 'aggregation-inferred'
        : null;
      const inOperationalState = shippedSet.has(slot.id) || receivedSet.has(slot.id) || flaggedSet.has(slot.id) ||
        shipmentBasis !== null || receiptBasis !== null;
      const weakBasisPromotion = inOperationalState && (
        strongest.rank <= 2 ||
        shipmentBasis === 'aggregation-inferred' ||
        receiptBasis === 'aggregation-inferred'
      );

      return {
        id: slot.id,
        kind: identifierKind(slot.id),
        isRoot: slot.id === root,
        strongestBasis: strongest.basis,
        basisRank: strongest.rank,
        directConfirmed,
        inferredOnly,
        retractedOnly,
        weakBasisPromotion,
        operationalRoles: {
          shipped: shippedSet.has(slot.id) || shipmentBasis !== null,
          received: receivedSet.has(slot.id) || receiptBasis !== null,
          persistentFlagged: flaggedSet.has(slot.id),
          shipmentBasis,
          receiptBasis,
          shipmentEventIDs: [...slot.shipmentEvents].sort(compareText),
          receiptEventIDs: [...slot.receiptEvents].sort(compareText),
        },
        dispositions: slot.dispositions,
        evidenceBreakdown,
      };
    });

  const weakBasisEntities = entities.filter(e => e.weakBasisPromotion).map(e => e.id);
  const retractedEntities = entities.filter(e => e.retractedOnly).map(e => e.id);
  const summary = {
    totalEntities: entities.length,
    directConfirmed: entities.filter(e => e.directConfirmed).length,
    inferredOnly: entities.filter(e => e.inferredOnly).length,
    retractedOnly: retractedEntities.length,
    weakBasisPromotions: weakBasisEntities.length,
  };

  // trace says what may be missing from its answer, and that holds for the states below as well. Two things are
  // added here: records declared wrong are all there is about something, or a state comes from what held the item.
  const entry = (reason, ids) => ({ reason, count: ids.length, examples: ids.slice(0, EXAMPLES) });
  const alerts = [...traceResult.alerts, ...(retractedEntities.length ? [entry('ONLY_RETRACTED_EVIDENCE', retractedEntities)] : [])];
  const notices = [...traceResult.notices, ...(weakBasisEntities.length ? [entry('STATE_WITHOUT_DIRECT_SCAN', weakBasisEntities)] : [])];

  return {
    schema: 'epcis/status-basis/2.0',
    root,
    at: options.at ?? null,
    asOfRecordTime: options.recordTime ?? null,
    observed: traceResult.observed,
    reviewRequired: alerts.length > 0,
    alerts,
    notices,
    ladder: BASIS_LADDER.map(({ basis, rank, direct, meaning }) => ({ basis, rank, direct, meaning })),
    countsByBasis,
    summary,
    weakBasisEntities,
    retractedEntities,
    entities,
    limits: [...STATUS_BASIS_LIMITS],
  };
}

module.exports = {
  statusBasis,
  BASIS_LADDER,
  STATUS_BASIS_LIMITS,
};
