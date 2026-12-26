'use strict';

// Opt-in quantity-weighted lineage and judgment profiles (v0.12.0). Nothing
// here runs unless a caller asks.
//
// Two patterns, reimplemented locally:
//  1. Quantity-weighted lineage: blast radius says what is reachable; this
//     layer also says how much of each node the root can account for, when
//     the documents carry quantities. A commingling process mixes its inputs,
//     so an output inherits each input's share of the input quantity. Where a
//     quantity or a whole supply tier is missing, the share is unknown and
//     containment collapses to the whole population instead of pretending to
//     a number.
//  2. Judgment profiles: the choices behind a judgment (tolerance, masking,
//     graph depth, sensor threshold) are declared as named profiles, the
//     judgment records the profile, input and receipt digests, and a later
//     change to the inputs or the ruleset marks the judgment stale. This
//     complements withdrawalImpact, which searches by withdrawn rule; here
//     the trigger is changed input or rules, not a withdrawn rule.

const { check, object, ProfileError } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { keyOf } = require('./identity.cjs');
const { things, read } = require('./joins.cjs');
const { digestOf, validationReceipt, rulesetCommitment } = require('./assurance.cjs');
const { identifierKind, reach, review, unknownInputs, count, aliases, entry } = require('./blast.cjs');
const { signDataIntegrity, assessTrust, alertsFrom, SIGNING_LIMITS } = require('./signing.cjs');
const { canonicalJson } = require('./dte.cjs');
const { createMasker, secretIdOf, hiddenValues, KEYED } = require('./masking.cjs');
const {
  convertUnit, extensiveGroupForCodes, auditUnitCode,
} = require('./cbv/unit-convert.cjs');

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round = x => Math.round(x * 1e12) / 1e12;
const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };

// ---------------------------------------------------------------------------
// 1. Quantity-weighted lineage
// ---------------------------------------------------------------------------

// A serialised EPC is one unit. A quantity entry carries its own amount and
// unit; a missing unit means a plain count, a missing amount means the
// share cannot be computed.
const amount = q => (typeof q === 'number' && Number.isFinite(q) && q > 0 ? q : null);

/**
 * What a process took in, as amounts. Goods that went in inside a container
 * count with their own amounts, and the container itself carries none. Parts
 * that are fitted to an input are inside it: their amount is part of it.
 *
 * entries [{ key, quantity, uom, eventID, inside }] inside names the containers
 * parts   keys that went in as part of a listed product
 * open    whether a container went in with nothing known to be inside it
 *
 * A drum that feeds several batches gives each of them a part that nobody
 * recorded: shared holds the stays that more than one process drew on.
 */
function intake(p, reusable, unknown, shared) {
  const entries = [], parts = new Set(), serials = new Map(), loads = new Map(), containers = [];
  const inner = new Map(); // event and container -> what was directly in it
  for (const x of p.contents) push(inner, x.eventID + ' ' + x.membership.container, x);
  function add(x, inside) {
    const known = x.serial ? serials.get(x.key) : loads.get(x.membership);
    if (known) {
      // Listed by itself and in its container, or in two events of one process.
      known.inside.push(...inside);
      if (!x.serial && known.quantity !== amount(x.quantity)) known.quantity = null;
      return;
    }
    const row = { key: x.key, quantity: shared.has(x.membership) ? null : amount(x.quantity), uom: x.uom || null, eventID: x.eventID, inside: [...inside] };
    // A lot that is listed by itself and also lies in a container that went in:
    // the same amount is the same goods, anything else is not known.
    const listed = !x.serial && x.membership && entries.find(e => e.key === x.key && !e.inside.length);
    if (listed && listed.quantity !== null && listed.quantity === row.quantity && listed.uom === row.uom) { listed.inside = row.inside; return; }
    if (listed) row.quantity = null;
    if (x.serial) serials.set(x.key, row);
    else if (x.membership) loads.set(x.membership, row);
    entries.push(row);
  }
  function unpack(x, inside, fitted) {
    for (const c of inner.get(x.eventID + ' ' + x.key) || []) {
      const attached = fitted || c.membership.kind === 'attached';
      if (attached) parts.add(c.key);
      else if (!reusable(c.key)) add(c, [...inside, x.key]);
      // Whatever is fitted to a product, or lies in one, is part of it.
      if (c.serial) unpack(c, [...inside, x.key], attached || !reusable(c.key));
    }
  }
  for (const x of p.inputs) { if (reusable(x.key)) containers.push(x); else add(x, []); }
  for (const x of p.inputs) if (!reusable(x.key)) unpack(x, [], true);
  for (const x of containers) unpack(x, [], false);
  for (const e of entries) parts.delete(e.key);
  return { entries, parts, open: unknown.has(p), containers: containers.map(x => x.key) };
}

// Audit any deprecated/deleted Rec 20 units and normalize same-measurement
// extensive non-affine units (e.g. KGM/GRM/TNE/LBR -> KGM, LTR/MLT -> MTQ).
function convertProcess(inputs, outputs, unitConversions, deprecatedUnits) {
  for (const [role, list] of [['input', inputs], ['output', outputs]]) {
    for (const item of list) {
      if (!item.uom) continue;
      const audited = auditUnitCode(item.uom);
      if (audited.status === 'deprecated' || audited.status === 'marked-for-deletion') {
        deprecatedUnits.push({ eventID: item.eventID, id: item.key, role, uom: item.uom, status: audited.status });
      }
    }
  }
  const normalizeList = (list, role, group) => list.map(item => {
    if (!item.uom || item.quantity === null || item.uom === group.siCode) return item;
    const res = convertUnit(item.quantity, item.uom, group.siCode, {
      measurement: group.measurement, allowAffine: false,
    });
    unitConversions.push({
      eventID: item.eventID, id: item.key, role,
      fromUom: item.uom, toUom: group.siCode,
      originalQuantity: item.quantity, convertedQuantity: round(res.value),
      dimension: group.dimension, measurement: group.measurement,
    });
    return { ...item, quantity: res.value, uom: group.siCode };
  });
  const groupOf = list => (list.length && list.every(e => e.uom !== null) ? extensiveGroupForCodes(list.map(e => e.uom)) : null);
  const both = inputs.length && outputs.length ? groupOf([...inputs, ...outputs]) : null;
  const inGroup = both || groupOf(inputs), outGroup = both || groupOf(outputs);
  return [inGroup ? normalizeList(inputs, 'input', inGroup) : inputs, outGroup ? normalizeList(outputs, 'output', outGroup) : outputs];
}

function totalsByUom(list) {
  const totals = new Map();
  for (const e of list) {
    const key = e.uom || '';
    if (!totals.has(key)) totals.set(key, { uom: e.uom, total: 0, unknown: false });
    const row = totals.get(key);
    if (e.quantity === null) row.unknown = true;
    else row.total += e.quantity;
  }
  return totals;
}

// 2: shares and balances per process instead of per event, contents of
// containers as inputs, and supply gaps that spread over every path.
const LINEAGE_CALCULATION = 'process-lineage/2';

/**
 * The root's share in every material thing: { low, unknown }. The true share
 * is low when unknown is false, and anything from low to 1 otherwise.
 */
function sharesOf(r, flows) {
  const { root, material, opened, J, excluded } = r;
  const share = new Map([[root, { low: 1, unknown: false }]]);
  const rootLot = J.lots.get(root) || new Map();
  for (const key of rootLot.keys()) if (material.has(key)) share.set(key, { low: 1, unknown: false });
  const producers = new Map();
  for (const f of flows.values()) for (const out of f.outputs) if (material.has(out.key)) push(producers, out.key, { f, out });
  const lotsOf = key => [...(J.lotOf.get(key) || [])].filter(lot => material.has(lot));

  const none = { low: 0, unknown: false };
  const sourceOf = key => (share.get(key) || (material.has(key) ? { low: 0, unknown: true } : none));
  // An input that was excluded from the census can still have carried the root.
  const dropped = key => excluded(key) && (rootLot.has(key) || [...opened].some(p => p.outputs.some(x => x.key === key)));

  function into(f) {
    if (!opened.has(f.p)) return none;
    if (f.into) return f.into;
    let low = 0, unknown = f.total === null;
    for (const e of f.entries) {
      // What lay in the root container is the root's own load. What lay in any
      // other affected container has a share that the documents do not state.
      const s = e.inside.includes(root) ? { low: 1, unknown: false } : sourceOf(e.key);
      if (s.unknown || dropped(e.key) || (s === none && e.inside.some(key => material.has(key)))) unknown = true;
      if (f.total !== null) low += s.low * (e.quantity / f.total);
    }
    if ([...f.parts].some(key => material.has(key) || dropped(key))) unknown = true;
    return { low: Math.min(1, low), unknown };
  }
  function outOf(key) {
    const from = producers.get(key);
    if (!from) {
      const list = lotsOf(key).map(sourceOf);
      const low = Math.min(...list.map(s => s.low));
      return { low, unknown: list.some(s => s.unknown || s.low !== low) };
    }
    const parts = new Map();
    for (const { f, out } of from) parts.set(f, [...(parts.get(f) || []), out]);
    const list = [...parts].map(([f, outs]) => ({ ...into(f), outs }));
    const low = Math.min(...list.map(s => s.low)), unknown = list.some(s => s.unknown);
    if (list.every(s => Math.abs(s.low - low) < 1e-12)) return { low, unknown };
    // A lot that several processes made is a mixture of what each one put in.
    const outs = list.flatMap(s => s.outs), units = new Set(outs.map(x => x.uom));
    if (identifierKind(key) === 'serial' || units.size !== 1 || outs.some(x => x.quantity === null)) return { low, unknown: true };
    const total = outs.reduce((n, x) => n + x.quantity, 0);
    return { low: list.reduce((n, s) => n + s.low * (s.outs.reduce((m, x) => m + x.quantity, 0) / total), 0), unknown };
  }

  // Inputs before outputs. What is left over takes part in a rework cycle or
  // comes after one: a lower bound is all that can be said about it.
  const waiting = new Map(), next = new Map(), ready = [];
  const need = (node, sources) => {
    const list = [...new Set(sources)].filter(x => !share.has(x));
    waiting.set(node, list.length);
    for (const x of list) push(next, x, node);
    if (!list.length) ready.push(node);
  };
  for (const key of material.keys()) {
    if (share.has(key)) continue;
    const from = (producers.get(key) || []).filter(x => opened.has(x.f.p)).map(x => x.f);
    need(key, from.length ? from : lotsOf(key));
  }
  for (const p of opened) {
    const f = flows.get(p);
    need(f, [...f.entries.map(e => e.key), ...f.parts, ...f.containers].filter(key => material.has(key)));
  }
  for (const node of ready) {
    if (typeof node === 'string') share.set(node, outOf(node));
    else node.into = into(node);
    for (const x of next.get(node) || []) {
      waiting.set(x, waiting.get(x) - 1);
      if (!waiting.get(x)) ready.push(x);
    }
  }
  const rest = [...material.keys()].filter(key => !share.has(key));
  for (const key of rest) share.set(key, { low: 0, unknown: true });
  // Every round gives a valid lower bound, so it is safe to stop early.
  for (let pass = 0, changed = true; changed && pass < 50; pass++) {
    changed = false;
    for (const key of rest) {
      const { low } = outOf(key);
      if (low > share.get(key).low + 1e-12) changed = true;
      share.set(key, { low: Math.max(low, share.get(key).low), unknown: true });
    }
  }
  return share;
}

function weightedBlastRadius(documents, options = {}) {
  const tolerance = options.tolerance === undefined ? 0 : options.tolerance;
  check(typeof tolerance === 'number' && Number.isFinite(tolerance) && tolerance >= 0 && tolerance <= 1,
    'tolerance', 'expected a relative tolerance between 0 and 1');
  const maxDepth = options.maxDepth === undefined ? null : options.maxDepth;
  check(maxDepth === null || (Number.isSafeInteger(maxDepth) && maxDepth >= 1),
    'maxDepth', 'expected a positive integer graph depth or none');
  const convertUnits = options.convertUnits === true;
  const r = reach(documents, { ...options, maxDepth }, 'weighted lineage');
  const { h, J, root, material, excluded, reusable } = r;

  // Captured identifiers are seen somewhere other than as a transformation
  // input: produced, observed, packed or counted. A transformation input
  // that is never captured is a supply tier the documents do not cover.
  const captured = new Set();
  for (const p of J.processes.values()) for (const x of p.outputs) captured.add(x.key);
  for (const ev of h.effective) {
    if (ev.type === 'TransformationEvent') continue;
    if (ev.parentID) captured.add(keyOf(ev.parentID));
    for (const role of ['epc', 'child']) for (const x of things(ev, role)) captured.add(x.key);
  }

  const flows = new Map(), massBalance = [], commingling = [], uncapturedInputs = [], unitConversions = [], deprecatedUnits = [];
  const unknown = new Set(unknownInputs(r).map(x => x.p));
  const drawn = new Map(), shared = new Set();
  for (const p of J.processes.values()) for (const { membership } of p.contents) {
    if (drawn.has(membership) && drawn.get(membership) !== p) shared.add(membership);
    drawn.set(membership, p);
  }
  for (const p of J.processes.values()) {
    const taken = intake(p, reusable, unknown, shared);
    const serials = new Set(), sealed = p.outputs.some(x => reusable(x.key));
    let entries = taken.entries;
    let outputs = p.outputs.filter(x => !reusable(x.key) && (!x.serial || (!serials.has(x.key) && serials.add(x.key))))
      .map(x => ({ key: x.key, quantity: amount(x.quantity), uom: x.uom || null, eventID: x.eventID }));
    if (convertUnits) [entries, outputs] = convertProcess(entries, outputs, unitConversions, deprecatedUnits);
    const inTotals = totalsByUom(entries), outTotals = totalsByUom(outputs);
    const which = { transformationID: p.transformationID, eventIDs: p.events.map(e => e.eventID) };
    for (const key of [...new Set([...inTotals.keys(), ...outTotals.keys()])].sort()) {
      const inn = inTotals.get(key), out = outTotals.get(key);
      const inKnown = inn && !inn.unknown && !taken.open, outKnown = out && !out.unknown && !sealed;
      // 0.1 and 0.2 make 0.3 here: a difference that small is binary rounding.
      const scale = inKnown && outKnown ? Math.max(inn.total, out.total) : 0, slack = (tolerance + 1e-12) * scale;
      massBalance.push({ ...which, uom: key || null, input: inKnown ? round(inn.total) : null, output: outKnown ? round(out.total) : null,
        status: !inKnown || !outKnown ? 'unknown' : Math.abs(inn.total - out.total) <= slack ? 'balanced' : 'imbalanced' });
    }
    const inputs = [...new Set(entries.map(e => e.key))].sort(compareText);
    if (inputs.length > 1) commingling.push({ ...which, inputs, outputs: [...new Set(p.outputs.map(x => x.key))].sort(compareText) });
    const gaps = p.inputs.filter(x => !captured.has(x.key) && !material.has(x.key) && !excluded(x.key));
    for (const x of gaps) uncapturedInputs.push({ eventID: x.eventID, input: x.key });
    // Homogeneous mixing: the output carries each input's share of the input
    // quantity. Shares are only computed when every input is in one unit
    // group; kilograms and plain counts are never converted, so a mixed-unit
    // process leaves every share unknown.
    const [group] = inTotals.values();
    flows.set(p, { p, entries, outputs: [...outputs, ...p.outputs.filter(x => reusable(x.key)).map(x => ({ key: x.key, quantity: null, uom: null }))],
      parts: taken.parts, containers: taken.containers, gap: gaps.length > 0,
      total: inTotals.size === 1 && !group.unknown && group.total > 0 && !taken.open ? group.total : null });
  }
  const share = sharesOf(r, flows);

  // Population collapse: when an input of a process was never captured, the
  // documents cannot bound containment. That holds for everything made from its
  // outputs, whichever path a search happens to find first.
  const collapsed = new Set(), sinks = [...flows.values()].filter(f => f.gap).map(f => f.p), sunk = new Set(sinks);
  const produced = new Set([...J.processes.values()].flatMap(p => p.outputs.map(x => x.key)));
  for (const p of sinks) for (const out of p.outputs) {
    // Serials of a lot share its gap unless a process of their own made them.
    for (const key of [out.key, ...[...(J.lots.get(out.key)?.keys() || [])].filter(x => !produced.has(x))]) {
      if (key === root || collapsed.has(key)) continue;
      collapsed.add(key);
      for (const use of r.uses.get(key) || []) if (!sunk.has(use.p)) { sunk.add(use.p); sinks.push(use.p); }
    }
  }

  const all = r.affected.map(node => {
    const s = node.relation === 'material' ? share.get(node.id) : { low: 0, unknown: true };
    const collapse = node.relation === 'material' && collapsed.has(node.id);
    const open = s.unknown || collapse;
    return { ...node,
      tier: open ? 'unknown' : node.tier,
      fraction: open ? null : round(s.low),
      fractionLowerBound: round(s.low),
      fractionUpperBound: open ? 1 : round(s.low),
      ...(collapse ? { populationCollapse: true } : {}) };
  });
  const { alerts, notices, omitted } = review(r);
  if (all.some(x => x.populationCollapse)) {
    notices.push(entry('UNCAPTURED_INPUTS', 'These inputs appear nowhere else in the documents. What was made from them has no known share.',
      uncapturedInputs.map(({ eventID, input }) => ({ eventID, id: input }))));
  }
  const affected = all.slice(0, r.budget), reached = new Set([root, ...all.map(x => x.id)]);
  // Nothing was reached, so there is nothing to grade: not a perfect record.
  const model = !all.length ? null
    : all.some(x => x.tier === 'unknown') ? 'unknown'
    : commingling.some(c => c.outputs.some(id => reached.has(id))) ? 'mass-balance'
    : all.some(x => x.tier === 'estimated') ? 'segregation'
    : 'identity-preservation';
  return {
    schema: 'epcis/weighted-blast-radius/2.0',
    root, rootKind: identifierKind(root), observed: r.observed, reviewRequired: alerts.length > 0, tolerance, maxDepth,
    counts: { ...count(affected, ['exact', 'estimated', 'unknown']), censusExcluded: r.censusExcluded },
    budget: r.budget, truncated: omitted > 0, omitted, depthLimited: r.depthLimited,
    custody: { model,
      provenanceCoverage: all.length ? round(all.filter(x => x.fraction !== null).length / all.length) : null },
    commingling,
    uncapturedInputs,
    massBalance,
    ...(convertUnits ? { convertUnits: true, unitConversions, deprecatedUnits } : {}),
    affected, aliases: aliases(r, affected), alerts, notices,
    limits: [
      'A fraction assumes homogeneous mixing inside a process and the quantities the documents state; it is an accounting share, not a measurement of any single unit.',
      'Physical links can establish historical reachability, not material contribution or current containment. Without a material path the fraction is unknown, not zero.',
      'Missing quantities or supply tiers can also leave the contribution unbounded below the whole population.',
      convertUnits
        ? 'Same-measurement extensive physical units were normalized to coherent SI units via pinned QUDT factors; cross-dimension, dimensionless and affine units are never converted.'
        : 'Mass balance compares stated input and output quantities per process and unit; different units are never converted.',
      'Goods that went into a process inside a container count with their own amounts, and the container carries none. Custody covers everything that was reached, also what the budget left out.',
    ],
  };
}

// ---------------------------------------------------------------------------
// 2. Judgment profiles and stale propagation
// ---------------------------------------------------------------------------

const DECISIONS = {
  tolerance: { ok: v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1,
    why: 'expected a relative tolerance between 0 and 1' },
  masking: { ok: v => v === 'none' || v === 'identifiers',
    why: "expected 'none' or 'identifiers'" },
  graphDepth: { ok: v => v === null || (Number.isSafeInteger(v) && v >= 1),
    why: 'expected a positive integer graph depth or null' },
  sensorThreshold: { ok: v => v === null ||
      (typeof v === 'number' && Number.isFinite(v) && v >= 0),
    why: 'expected a non-negative sensor threshold or null' },
};

// Named profiles are local presets, not a standard. A caller may also
// declare its own decisions under its own name. None of them sets a sensor
// threshold, because a judgment does not evaluate sensor reports: strict
// carried a 3 until v0.14.1 that nothing ever used.
const UNIVERSES = {
  baseline: { tolerance: 0.01, masking: 'none', graphDepth: null, sensorThreshold: null },
  strict: { tolerance: 0, masking: 'identifiers', graphDepth: null, sensorThreshold: null },
  recall: { tolerance: 0.05, masking: 'none', graphDepth: null, sensorThreshold: null },
};

// The built-in name that a profile carries although it decides something else.
// A strict profile as v0.14.1 wrote it did not borrow its name.
const takenName = ({ name, decisions }) => {
  const own = Object.keys(UNIVERSES).find(k => k === name.toLowerCase());
  const is = built => canonicalJson(built) === canonicalJson(decisions);
  return own && !is(UNIVERSES[own]) && !(own === 'strict' && is({ ...UNIVERSES.strict, sensorThreshold: 3 })) ? own : null;
};

function declareProfile(input) {
  const profile = readProfile(input), own = takenName(profile);
  check(!own, 'profile.name', JSON.stringify(profile.name) + ' is the name of a built-in profile with other decisions (' +
    JSON.stringify(UNIVERSES[own]) + '); give your own decisions a name of their own');
  return profile;
}

function readProfile(input = 'baseline') {
  const declared = typeof input === 'string' ? { name: input, decisions: UNIVERSES[input] } : input;
  object(declared, 'profile');
  check(typeof declared.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(declared.name),
    'profile.name', 'supply a stable profile name');
  check(declared.decisions && typeof declared.decisions === 'object',
    'profile', 'unknown profile ' + JSON.stringify(declared.name) +
      '; known profiles are ' + Object.keys(UNIVERSES).join(', ') + ', or declare decisions');
  for (const key of Object.keys(declared.decisions)) {
    check(Object.hasOwn(DECISIONS, key), 'profile.decisions', 'unsupported decision ' + JSON.stringify(key));
  }
  const decisions = {};
  for (const [key, spec] of Object.entries(DECISIONS)) {
    check(key in declared.decisions, 'profile.decisions.' + key, 'declare every decision');
    check(spec.ok(declared.decisions[key]), 'profile.decisions.' + key, spec.why);
    decisions[key] = declared.decisions[key];
  }
  const profile = { schema: 'epcis/judgment-profile/1.0', name: declared.name, decisions };
  return { ...profile, digest: digestOf(profile) };
}

// A bare number says neither what was measured nor in which unit, so no sensor
// report can be compared with it. Say that instead of recording it in silence.
const SENSOR_NOTICE = { reason: 'SENSOR_THRESHOLD_NOT_EVALUATED',
  detail: 'The profile declares a sensor threshold, and a judgment does not evaluate sensor reports. Use contracts sensorTraceAnomaly for them.' };

// A masked judgment keeps what kind of gap there is and how many, without the
// identifiers it is about.
const withoutIdentifiers = ({ reason, count, budget, omitted, maxDepth, detail }) => Object.fromEntries(
  Object.entries({ reason, count, budget, omitted, maxDepth, detail }).filter(([, v]) => v !== undefined));

// The masking decision covers the whole judgment: the root, the event IDs and
// the digests of the inputs, not only the receipt behind it. options.maskOptions
// holds the secret, or allowGuessable.
const plainNames = { hash: value => value, digest: digestOf, alerts: [] };
function maskedNames(maskOptions) {
  const masker = createMasker(maskOptions);
  return { ...masker, digest: value => masker.digest(canonicalJson(value)) };
}

function judge(documents, options = {}) {
  return judgeWith(declareProfile(options.profile), documents, options);
}

function judgeWith(profile, documents, options) {
  check(Array.isArray(documents) && documents.length > 0, 'documents', 'supply at least one document');
  const masked = profile.decisions.masking === 'identifiers';
  const names = masked ? maskedNames(options.maskOptions) : plainNames;
  const inputs = documents.map(names.digest);
  const lineage = weightedBlastRadius(documents, { root: options.root,
    budget: options.budget, exclude: options.exclude,
    tolerance: profile.decisions.tolerance, maxDepth: profile.decisions.graphDepth });
  const { receipt, valid, errors, warnings } = validationReceipt(documents,
    options.mode || 'compliant',
    { ...(masked ? { mask: true, maskOptions: options.maskOptions } : {}),
      ...(options.rulesetOverrides ? { rulesetOverrides: options.rulesetOverrides } : {}) });
  const willSign = options.signKey !== undefined || options.privateKey !== undefined;
  const threshold = profile.decisions.sensorThreshold !== null;
  const shown = list => (masked ? list.map(withoutIdentifiers) : list);
  const alerts = [...shown(lineage.alerts), ...names.alerts];
  const judgment = {
    schema: 'epcis/judgment/2.0',
    profile,
    root: names.hash(lineage.root),
    ...(masked ? { masking: { scheme: names.scheme, hashTag: names.tag, ...(names.secretId ? { secretId: names.secretId } : {}) } } : {}),
    reviewRequired: alerts.length > 0,
    inputs,
    inputDigest: digestOf(inputs),
    rulesetDigest: receipt.ruleset.digest,
    receiptDigest: receipt.digest,
    // Everything that was chosen is written down, so that checkJudgment can
    // calculate the same judgment again.
    verdict: { profile: receipt.profile, valid, errors, warnings },
    lineage: { calculation: LINEAGE_CALCULATION, observed: lineage.observed, counts: lineage.counts,
      exclude: (options.exclude || []).map(names.hash), budget: lineage.budget,
      truncated: lineage.truncated, omitted: lineage.omitted, depthLimited: lineage.depthLimited,
      custody: lineage.custody,
      massBalance: lineage.massBalance.map(({ eventIDs, uom, status }) => ({ eventIDs: eventIDs.map(id => names.hash(id)), uom, status })) },
    notEvaluated: threshold ? ['sensorThreshold'] : [],
    alerts,
    notices: shown([...lineage.notices, ...(threshold ? [SENSOR_NOTICE] : [])]),
    limits: [
      'A judgment records the profile, inputs and ruleset it was made under; it does not prove the recorded movement happened.',
      'Stale means the inputs, ruleset or lineage calculation changed since the judgment. Judge again on the current inputs.',
      willSign
        ? SIGNING_LIMITS[0]
        : 'The judgment is not signed. Anyone who edits it can recompute its digest.',
    ],
  };
  const sealed = { ...judgment, digest: digestOf(judgment) };
  if (willSign) {
    return signDataIntegrity(sealed, {
      privateKey: options.privateKey ?? options.signKey,
      verificationMethod: options.verificationMethod,
      created: options.created,
      proofPurpose: options.proofPurpose,
    });
  }
  return sealed;
}

// The digest of a judgment protects nothing by itself: whoever edits the
// numbers can compute it again. With the same documents and the same choices
// the numbers can be calculated again, and that settles it.
//
// { judgment } the same judgment made again, { why } it cannot be made again,
// { wrong } no judgment of these documents can look like the given one.
function judgeAgain(judgment, profile, documents, maskOptions, sameRules) {
  const { lineage, verdict } = judgment;
  let { root } = judgment, { exclude } = lineage;
  try {
    if (profile.decisions.masking === 'identifiers') {
      if (exclude?.length) return { why: 'it left identifiers out, and they are masked in it' };
      // The root is masked too. The documents are here, so look for it there.
      const { hash } = maskedNames(maskOptions), { raw, effective } = history(documents), { seen, lots } = read(effective);
      const named = new Set([...seen, ...lots.keys(), ...raw.flatMap(ev => hiddenValues(ev).map(x => keyOf(x.value)))]);
      root = [...named].find(key => hash(key) === judgment.root);
      if (root === undefined) {
        return lineage.observed === false ? { why: 'its root is masked and does not occur in these documents' }
          : { wrong: [{ field: 'root', detail: 'the documents do not name the masked root, and the judgment says that they do' }] };
      }
    }
    // The recorded decisions, also when they carry the name of other ones.
    return { judgment: judgeWith(profile, documents, { root, budget: lineage.budget, exclude, maskOptions,
      mode: /^epcis\/cbv\/2\.0\/(compliant|compatible)$/.exec(verdict?.profile)?.[1] }) };
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    if (!sameRules) return { why: 'the present ruleset refuses these documents (' + e.message + ')' };
    return { wrong: [{ field: e.path, detail: 'these documents and choices give no judgment: ' + e.message }] };
  }
}

// Which fields of two judgments differ. The seal, the ruleset and the signature
// are compared by themselves, the receipt follows from the documents and the
// ruleset, and limits and detail are guidance text.
function differences(judgment, again, sameRules) {
  const flat = ({ digest, proof, limits, rulesetDigest, receiptDigest, lineage, alerts, notices, ...rest }) => {
    const bare = list => (Array.isArray(list) ? list.map(x => (x && typeof x === 'object' ? { ...x, detail: undefined } : x)) : list);
    return { ...rest, alerts: bare(alerts), notices: bare(notices), ...Object.fromEntries(Object.entries(lineage).map(([k, v]) => ['lineage.' + k, v])) };
  };
  const text = value => (value === undefined ? undefined : canonicalJson(JSON.parse(JSON.stringify(value))));
  const a = flat(judgment), b = flat(again), found = [];
  for (const field of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (text(a[field]) === text(b[field]) || (field === 'verdict' && !sameRules)) continue;
    // Long lists are named and not repeated.
    const short = [a[field], b[field]].every(v => (text(v) || '').length <= 400);
    found.push({ field, ...(short ? { recorded: a[field] ?? null, recalculated: b[field] ?? null } : {}) });
  }
  return found;
}

// Stale propagation: the same judgment checked against current inputs and
// the current ruleset. A withdrawn rule is withdrawalImpact's trigger;
// changed input or rules are this one's. With the documents the judgment is
// also made again, and other numbers mean that it was edited.
// verifyKey, keyOwner and at are explained at assessTrust in signing.cjs.
function checkJudgment(judgment, options = {}) {
  object(judgment, 'judgment');
  check(['epcis/judgment/1.0', 'epcis/judgment/2.0'].includes(judgment.schema), 'judgment.schema', 'unsupported judgment version');
  const { digest, proof, ...content } = judgment;
  const reasons = [];
  if (digest !== digestOf(content)) reasons.push('seal-mismatch');
  let profile = null;
  try {
    profile = readProfile({ name: judgment.profile?.name, decisions: judgment.profile?.decisions });
    if (profile.digest !== judgment.profile.digest) reasons.push('profile-changed');
  } catch {
    reasons.push('profile-changed');
  }
  const lineageChanged = judgment.lineage?.calculation !== LINEAGE_CALCULATION;
  if (lineageChanged) reasons.push('lineage-calculation-changed');
  const checks = { lineageCalculation: lineageChanged ? 'changed' : 'match', seal: reasons.includes('seal-mismatch') ? 'mismatch' : 'match',
    profile: reasons.includes('profile-changed') ? 'mismatch' : 'match',
    inputs: 'not-checked', ruleset: 'not-checked', contents: 'not-checked' };
  let maskOptions;
  if (options.documents !== undefined) {
    check(Array.isArray(options.documents) && options.documents.length > 0,
      'documents', 'supply at least one document');
    const keyed = judgment.masking?.scheme === KEYED, secret = options.maskOptions?.secret;
    check(!keyed || secret !== undefined, 'secret', 'the judgment was masked with a secret; supply it with --secret-file to compare the documents');
    check(!keyed || judgment.masking.secretId === secretIdOf(secret), 'secret', 'this is not the secret that the judgment was masked with');
    const tag = judgment.masking?.hashTag;
    maskOptions = { ...(keyed ? { secret } : { allowGuessable: true }), ...(typeof tag === 'string' ? { tag } : {}) };
    const same = digestOf(options.documents.map(keyed ? maskedNames({ secret }).digest : digestOf)) === judgment.inputDigest;
    checks.inputs = same ? 'match' : 'changed';
    if (!same) reasons.push('inputs-changed');
  }
  const currentRuleset = rulesetCommitment(options.rulesetOverrides || {}).digest;
  checks.ruleset = currentRuleset === judgment.rulesetDigest ? 'match' : 'changed';
  if (checks.ruleset === 'changed') reasons.push('ruleset-changed');
  const again = options.documents === undefined ? { why: 'no documents were supplied' }
    : checks.inputs !== 'match' ? { why: 'these are not the documents it was made from' }
    : lineageChanged ? { why: 'it was made by another version of the calculation' }
    : checks.profile !== 'match' ? { why: 'its profile was changed' }
    : judgeAgain(judgment, profile, options.documents, maskOptions, checks.ruleset === 'match');
  const wrong = again.wrong || (again.judgment ? differences(judgment, again.judgment, checks.ruleset === 'match') : []);
  if (!again.why) checks.contents = wrong.length ? 'mismatch' : 'match';
  if (wrong.length) reasons.push('contents-differ');
  const withKey = options.verifyKey !== undefined || options.publicKey !== undefined;
  const trust = assessTrust(judgment, options);
  if (withKey || proof !== undefined) {
    checks.signature = trust.signature;
    if (withKey && proof === undefined) reasons.push('signature-missing');
    else if (trust.signature === 'invalid' || (withKey && trust.signature !== 'verified')) reasons.push('signature-invalid');
    if (trust.errors.some(e => e.code === 'SIGNER_NOT_ISSUER')) reasons.push('signer-mismatch');
    if (trust.errors.some(e => ['PROOF_EXPIRED', 'PROOF_FROM_FUTURE', 'EXPIRED', 'NOT_YET_VALID'].includes(e.code))) reasons.push('signature-out-of-date');
  }
  // Current is not the same as complete: repeat what the judgment said about itself.
  const looked = withKey || proof !== undefined;
  const alerts = looked ? alertsFrom(trust.errors, trust.alerts) : [], notices = looked ? [...trust.notices] : [];
  if (wrong.length) {
    alerts.push({ reason: 'JUDGMENT_CONTENTS_DIFFER', count: wrong.length, differences: wrong,
      detail: 'The same documents and choices give another result: the judgment was edited, or another version of this tool made it. Do not use its numbers, judge again.' });
  }
  if (again.why) {
    // A signature that holds says who wrote the numbers. Otherwise nothing does.
    const signed = trust.signature === 'verified';
    (signed ? notices : alerts).push({ reason: 'JUDGMENT_NOT_RECALCULATED', why: again.why,
      detail: 'The numbers in the judgment were not calculated again: ' + again.why + '.' +
        (signed ? '' : ' No key has confirmed who wrote them either, and anybody who edits a judgment can compute its digest again.') });
  }
  const own = profile && takenName(profile);
  if (own) {
    alerts.push({ reason: 'PROFILE_NAME_TAKEN', name: profile.name, decisions: profile.decisions, builtIn: UNIVERSES[own],
      detail: 'The judgment calls its profile ' + profile.name + ', and its decisions are not those of the built-in profile ' + own + ' of this version. Read them before you rely on the numbers.' });
  }
  if (judgment.lineage?.depthLimited === true) {
    notices.push({ reason: 'JUDGMENT_DEPTH_LIMITED', maxDepth: profile?.decisions.graphDepth ?? null,
      detail: 'The judgment stops at the graph depth that its author chose, and the paths go on. What lies beyond is not among the affected things.' });
  }
  if (Array.isArray(judgment.lineage?.exclude) && judgment.lineage.exclude.length) {
    notices.push({ reason: 'JUDGMENT_LEFT_THINGS_OUT', count: judgment.lineage.exclude.length, examples: judgment.lineage.exclude.slice(0, 5),
      detail: 'The judgment was made without these identifiers, by the choice of its author. They are not among the affected things.' });
  }
  if (Array.isArray(judgment.alerts) && judgment.alerts.length) {
    alerts.push({ reason: 'JUDGMENT_HAS_ALERTS', alerts: [...new Set(judgment.alerts.map(x => x?.reason))].sort(),
      detail: 'The judgment itself says that its lineage may be incomplete.' });
  }
  if ((profile?.decisions.sensorThreshold ?? null) !== null) notices.push(SENSOR_NOTICE);
  return {
    schema: 'epcis/judgment-staleness/1.1',
    // Stale asks for a new judgment. Differs says that this one is not what
    // the documents give.
    status: wrong.length ? 'differs' : reasons.length ? 'stale' : 'current',
    authenticated: !reasons.length && trust.authenticated,
    reviewRequired: alerts.length > 0,
    reasons, checks,
    signature: trust.signature, validity: trust.validity, signer: trust.signer, keyOwner: trust.keyOwner,
    alerts, notices,
    judgmentDigest: digest ?? null,
    root: typeof judgment.root === 'string' ? judgment.root : null,
    profile: profile ? { name: profile.name, decisions: profile.decisions, digest: profile.digest } : null,
    claimedRulesetDigest: judgment.rulesetDigest ?? null,
    currentRulesetDigest: currentRuleset,
    limits: [
      'Current means the supplied inputs, installed ruleset and lineage calculation are the ones the judgment records. The numbers were calculated again only if checks.contents says match; its receiptDigest and limits were not compared.',
      'Without the original documents only the seal, profile and ruleset can be checked.',
    ],
  };
}

module.exports = { weightedBlastRadius, declareProfile, judge, checkJudgment, UNIVERSES };
