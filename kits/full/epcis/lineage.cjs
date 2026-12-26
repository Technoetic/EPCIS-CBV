'use strict';

// Opt-in quantity-weighted lineage and judgment profiles (v0.12.0). Nothing
// here runs unless a caller asks: the default validate/trace/blastRadius
// output stays byte-identical to v0.11.0.
//
// Two patterns, reimplemented locally:
//  1. Quantity-weighted lineage: blast radius says what is reachable; this
//     layer also says how much of each node the root can account for, when
//     the documents carry quantities. A commingling transformation mixes
//     its inputs, so an output inherits each input's share of the input
//     quantity. Where a quantity or a whole supply tier is missing, the
//     share is unknown and containment collapses to the whole population
//     instead of pretending to a number.
//  2. Judgment profiles: the choices behind a judgment (tolerance, masking,
//     graph depth, sensor threshold) are declared as named profiles, the
//     judgment records the profile, input and receipt digests, and a later
//     change to the inputs or the ruleset marks the judgment stale. This
//     complements withdrawalImpact, which searches by withdrawn rule; here
//     the trigger is changed input or rules, not a withdrawn rule.

const { check, object, uri } = require('./profile.cjs');
const { history } = require('./history.cjs');
const {
  identifierKind, digestOf, validationReceipt, rulesetCommitment,
} = require('./assurance.cjs');
const { signDataIntegrity, verifyDataIntegrity, loadPublicKey, SIGNING_LIMITS } = require('./signing.cjs');
const { canonicalJson } = require('./dte.cjs');
const { createMasker, secretIdOf, KEYED } = require('./masking.cjs');
const {
  convertUnit, extensiveGroupForCodes, auditUnitCode,
} = require('./cbv/unit-convert.cjs');

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round = x => Math.round(x * 1e12) / 1e12;

// ---------------------------------------------------------------------------
// 1. Quantity-weighted lineage
// ---------------------------------------------------------------------------

// A serialised EPC is one unit. A quantity entry carries its own amount and
// unit; a missing unit means a plain count, a missing amount means the
// share cannot be computed.
function entries(serials, quantities) {
  const out = (serials || []).map(id => ({ id, quantity: 1, uom: null }));
  for (const q of quantities || []) {
    out.push({ id: q.epcClass,
      quantity: typeof q.quantity === 'number' && Number.isFinite(q.quantity) && q.quantity > 0
        ? q.quantity : null,
      uom: typeof q.uom === 'string' && q.uom ? q.uom : null });
  }
  return out;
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

const LINEAGE_CALCULATION = 'transformation-only/1';

function weightedBlastRadius(documents, options = {}) {
  const root = options.root;
  uri(root, 'root');
  const budget = options.budget === undefined ? 1000 : options.budget;
  check(Number.isSafeInteger(budget) && budget >= 1, 'budget', 'expected a positive integer output budget');
  const tolerance = options.tolerance === undefined ? 0 : options.tolerance;
  check(typeof tolerance === 'number' && Number.isFinite(tolerance) && tolerance >= 0 && tolerance <= 1,
    'tolerance', 'expected a relative tolerance between 0 and 1');
  const maxDepth = options.maxDepth === undefined ? null : options.maxDepth;
  check(maxDepth === null || (Number.isSafeInteger(maxDepth) && maxDepth >= 1),
    'maxDepth', 'expected a positive integer graph depth or none');
  const exclude = options.exclude || [];
  check(Array.isArray(exclude) && exclude.every(x => typeof x === 'string' && x),
    'exclude', 'expected an array of identifier prefixes to exclude from the census');
  const convertUnits = options.convertUnits === true;
  const excluded = id => exclude.some(prefix => id.startsWith(prefix));
  check(!excluded(root), 'root', 'the root identifier is excluded from the census');

  const h = history(documents);
  check(!h.unresolved.length, 'correctiveEventIDs',
    'include the missing corrective events before computing a weighted lineage');

  // Captured identifiers are seen somewhere other than as a transformation
  // input: produced, observed, packed or counted. A transformation input
  // that is never captured is a supply tier the documents do not cover.
  const captured = new Set();
  const adjacency = new Map();
  const censusExcluded = new Set();
  const massBalance = [];
  const commingling = [];
  const uncapturedInputs = [];
  const unitConversions = [];
  const deprecatedUnits = [];
  function link(from, to, eventID, via, coefficient) {
    if (from === to) return;
    for (const id of [from, to]) if (excluded(id)) censusExcluded.add(id);
    if (excluded(from) || excluded(to)) return;
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from).push({ to, eventID, via, coefficient,
      exact: identifierKind(from) === 'serial' && identifierKind(to) === 'serial' });
  }

  for (const ev of h.effective) {
    if (ev.type === 'TransformationEvent') {
      let inputs = entries(ev.inputEPCList, ev.inputQuantityList);
      let outputs = entries(ev.outputEPCList, ev.outputQuantityList);
      for (const o of outputs) captured.add(o.id);
      if (convertUnits) {
        // Audit any deprecated/deleted Rec 20 units and normalize same-measurement
        // extensive non-affine units (e.g. KGM/GRM/TNE/LBR -> KGM, LTR/MLT -> MTQ).
        for (const [role, list] of [['input', inputs], ['output', outputs]]) {
          for (const item of list) {
            if (!item.uom) continue;
            const audited = auditUnitCode(item.uom);
            if (audited.status === 'deprecated' || audited.status === 'marked-for-deletion') {
              deprecatedUnits.push({ eventID: ev.eventID, id: item.id, role, uom: item.uom, status: audited.status });
            }
          }
        }
        const normalizeList = (list, role, group) => list.map(item => {
          if (!item.uom || item.quantity === null || item.uom === group.siCode) return item;
          const res = convertUnit(item.quantity, item.uom, group.siCode, {
            measurement: group.measurement, allowAffine: false,
          });
          unitConversions.push({
            eventID: ev.eventID, id: item.id, role,
            fromUom: item.uom, toUom: group.siCode,
            originalQuantity: item.quantity, convertedQuantity: round(res.value),
            dimension: group.dimension, measurement: group.measurement,
          });
          return { ...item, quantity: res.value, uom: group.siCode };
        });
        const inUoms = inputs.map(e => e.uom).filter(Boolean);
        const outUoms = outputs.map(e => e.uom).filter(Boolean);
        const inHasPlain = inputs.some(e => e.uom === null);
        const outHasPlain = outputs.some(e => e.uom === null);
        const inGroup = !inHasPlain && inUoms.length > 0 ? extensiveGroupForCodes(inUoms) : null;
        const outGroup = !outHasPlain && outUoms.length > 0 ? extensiveGroupForCodes(outUoms) : null;
        const combinedGroup = !inHasPlain && !outHasPlain && inUoms.length > 0 && outUoms.length > 0
          ? extensiveGroupForCodes([...inUoms, ...outUoms]) : null;
        if (combinedGroup) {
          inputs = normalizeList(inputs, 'input', combinedGroup);
          outputs = normalizeList(outputs, 'output', combinedGroup);
        } else {
          if (inGroup) inputs = normalizeList(inputs, 'input', inGroup);
          if (outGroup) outputs = normalizeList(outputs, 'output', outGroup);
        }
      }
      const inTotals = totalsByUom(inputs);
      const outTotals = totalsByUom(outputs);
      const uoms = [...new Set([...inTotals.keys(), ...outTotals.keys()])].sort();
      for (const key of uoms) {
        const inn = inTotals.get(key), out = outTotals.get(key);
        let status;
        if (!inn || !out || inn.unknown || out.unknown) status = 'unknown';
        else {
          const scale = Math.max(inn.total, out.total);
          status = scale === 0 || Math.abs(inn.total - out.total) <= tolerance * scale
            ? 'balanced' : 'imbalanced';
        }
        massBalance.push({ eventID: ev.eventID, uom: key || null,
          input: inn && !inn.unknown ? round(inn.total) : null,
          output: out && !out.unknown ? round(out.total) : null, status });
      }
      if (inputs.length > 1) {
        commingling.push({ eventID: ev.eventID,
          inputs: inputs.map(e => e.id).sort(compareText),
          outputs: outputs.map(e => e.id).sort(compareText) });
      }
      for (const input of inputs) {
        const group = inTotals.get(input.uom || '');
        // Homogeneous mixing: the output carries each input's share of the
        // input quantity. Shares are only computed when every input is in
        // one unit group; kilograms and plain counts are never converted,
        // so a mixed-unit transformation leaves every share unknown.
        const coefficient = inTotals.size !== 1 || input.quantity === null ||
            group.unknown || group.total === 0
          ? null : input.quantity / group.total;
        for (const output of outputs) link(input.id, output.id, ev.eventID, 'transformation', coefficient);
      }
    } else if (ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') {
      if (!ev.parentID || ev.action === 'OBSERVE') continue;
      captured.add(ev.parentID);
      const children = entries(ev.childEPCs, ev.childQuantityList);
      for (const child of children) {
        captured.add(child.id);
        link(ev.parentID, child.id, ev.eventID, 'aggregation', null);
        link(child.id, ev.parentID, ev.eventID, 'aggregation', null);
      }
    } else {
      for (const e of entries(ev.epcList, ev.quantityList)) captured.add(e.id);
      if (ev.parentID) captured.add(ev.parentID);
    }
  }
  for (const ev of h.effective) {
    if (ev.type !== 'TransformationEvent') continue;
    for (const input of entries(ev.inputEPCList, ev.inputQuantityList)) {
      if (!captured.has(input.id) && input.id !== root && !excluded(input.id)) {
        uncapturedInputs.push({ eventID: ev.eventID, input: input.id });
      }
    }
  }
  for (const edges of adjacency.values()) {
    edges.sort((a, b) => compareText(a.to, b.to) || compareText(a.eventID, b.eventID));
  }

  // Reachability first, with the same budget discipline as blastRadius.
  const rootKind = identifierKind(root);
  const seen = new Map([[root, { id: root, depth: 0,
    tier: rootKind === 'serial' ? 'exact' : 'estimated', via: null, eventID: null, from: null }]]);
  const queue = [root];
  let truncated = false;
  for (let qi = 0; qi < queue.length; qi++) {
    const from = queue[qi];
    const here = seen.get(from);
    if (maxDepth !== null && here.depth >= maxDepth) continue;
    for (const edge of adjacency.get(from) || []) {
      if (seen.has(edge.to)) continue;
      if (seen.size - 1 >= budget) { truncated = true; continue; }
      seen.set(edge.to, { id: edge.to, depth: here.depth + 1,
        tier: here.tier === 'exact' && edge.exact ? 'exact' : 'estimated',
        via: edge.via, eventID: edge.eventID, from });
      queue.push(edge.to);
    }
  }

  // Contribution fractions. A node's known share is the sum over incoming
  // material edges of the source share times the edge coefficient, capped at 1.
  // Aggregation and association are historical reachability, not mass transfer.
  // An unknown coefficient or an unknown source share leaves a lower bound
  // and marks the node unknown: the true share can be anything up to 1.
  const share = new Map([[root, { known: 1, unknown: false }]]);
  const order = [...seen.values()].sort((a, b) => a.depth - b.depth || compareText(a.id, b.id));
  for (let pass = 0; pass <= order.length; pass++) {
    let changed = false;
    for (const node of order) {
      if (node.id === root) continue;
      let known = 0, unknown = false, reached = false;
      for (const [from, edges] of adjacency) {
        if (!seen.has(from)) continue;
        for (const edge of edges) {
          if (edge.via !== 'transformation' || edge.to !== node.id) continue;
          const source = share.get(from);
          if (!source) continue;
          reached = true;
          if (edge.coefficient === null || source.unknown) unknown = true;
          else known += source.known * edge.coefficient;
        }
      }
      if (!reached) continue;
      const next = { known: Math.min(1, known), unknown };
      const before = share.get(node.id);
      if (!before || Math.abs(before.known - next.known) > 1e-12 || before.unknown !== next.unknown) {
        share.set(node.id, next);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Population collapse: a transformation on a reached path whose other
  // inputs are uncaptured means the documents cannot bound containment;
  // every downstream share is then unknown, whatever the arithmetic says.
  const collapseEvents = new Set(uncapturedInputs.map(x => x.eventID));
  const collapsed = new Set();
  for (const node of order) {
    if (node.id === root) continue;
    const viaCollapse = node.eventID !== null && collapseEvents.has(node.eventID);
    if (viaCollapse || (node.from && collapsed.has(node.from))) collapsed.add(node.id);
  }

  const affected = order.filter(x => x.id !== root).map(node => {
    const s = share.get(node.id) || { known: 0, unknown: true };
    const unknown = s.unknown || collapsed.has(node.id);
    return { ...node,
      tier: unknown ? 'unknown' : node.tier,
      fraction: unknown ? null : round(s.known),
      fractionLowerBound: round(s.known),
      fractionUpperBound: unknown ? 1 : round(s.known),
      ...(collapsed.has(node.id) ? { populationCollapse: true } : {}) };
  });
  const knownFractions = affected.filter(x => x.fraction !== null).length;
  const model = affected.some(x => x.tier === 'unknown') ? 'unknown'
    : commingling.some(c => c.outputs.some(id => seen.has(id))) ? 'mass-balance'
    : affected.some(x => x.tier === 'estimated') ? 'segregation'
    : 'identity-preservation';
  return {
    schema: 'epcis/weighted-blast-radius/1.0',
    root, rootKind, tolerance, maxDepth,
    counts: {
      affected: affected.length,
      exact: affected.filter(x => x.tier === 'exact').length,
      estimated: affected.filter(x => x.tier === 'estimated').length,
      unknown: affected.filter(x => x.tier === 'unknown').length,
      censusExcluded: censusExcluded.size,
    },
    budget, truncated,
    custody: { model,
      provenanceCoverage: affected.length ? round(knownFractions / affected.length) : 1 },
    commingling,
    uncapturedInputs,
    massBalance,
    ...(convertUnits ? { convertUnits: true, unitConversions, deprecatedUnits } : {}),
    affected,
    limits: [
      'A fraction assumes homogeneous mixing inside a transformation and the quantities the documents state; it is an accounting share, not a measurement of any single unit.',
      'Physical links can establish historical reachability, not material contribution or current containment. Without a material path the fraction is unknown, not zero.',
      'Missing quantities or supply tiers can also leave the contribution unbounded below the whole population.',
      convertUnits
        ? 'Same-measurement extensive physical units were normalized to coherent SI units via pinned QUDT factors; cross-dimension, dimensionless and affine units are never converted.'
        : 'Mass balance compares stated input and output quantities per unit; different units are never converted.',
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
// declare its own decisions under its own name.
const UNIVERSES = {
  baseline: { tolerance: 0.01, masking: 'none', graphDepth: null, sensorThreshold: null },
  strict: { tolerance: 0, masking: 'identifiers', graphDepth: null, sensorThreshold: 3 },
  recall: { tolerance: 0.05, masking: 'none', graphDepth: null, sensorThreshold: null },
};

function declareProfile(input = 'baseline') {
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

// The masking decision covers the whole judgment: the root, the event IDs and
// the digests of the inputs, not only the receipt behind it. options.maskOptions
// holds the secret, or allowGuessable.
const plainNames = { hash: value => value, digest: digestOf, alerts: [] };
function maskedNames(maskOptions) {
  const masker = createMasker(maskOptions);
  return { ...masker, digest: value => masker.digest(canonicalJson(value)) };
}

function judge(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents', 'supply at least one document');
  const profile = declareProfile(options.profile === undefined ? 'baseline' : options.profile);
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
  const judgment = {
    schema: 'epcis/judgment/1.0',
    profile,
    root: names.hash(options.root),
    ...(masked ? { masking: { scheme: names.scheme, hashTag: names.tag, ...(names.secretId ? { secretId: names.secretId } : {}) } } : {}),
    inputs,
    inputDigest: digestOf(inputs),
    rulesetDigest: receipt.ruleset.digest,
    receiptDigest: receipt.digest,
    verdict: { valid, errors, warnings },
    lineage: { calculation: LINEAGE_CALCULATION, counts: lineage.counts, custody: lineage.custody,
      massBalance: lineage.massBalance.map(({ eventID, uom, status }) => ({ eventID: names.hash(eventID), uom, status })) },
    limits: [
      'A judgment records the profile, inputs and ruleset it was made under; it does not prove the recorded movement happened.',
      'Stale means the inputs, ruleset or lineage calculation changed since the judgment. Judge again on the current inputs.',
      willSign
        ? SIGNING_LIMITS[0]
        : 'The judgment is not signed. Anyone who edits it can recompute its digest.',
      ...names.alerts.map(a => a.detail),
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

// Stale propagation: the same judgment checked against current inputs and
// the current ruleset. A withdrawn rule is withdrawalImpact's trigger;
// changed input or rules are this one's.
function checkJudgment(judgment, options = {}) {
  const pubKey = (options.verifyKey !== undefined || options.publicKey !== undefined)
    ? loadPublicKey(options.publicKey ?? options.verifyKey) : null;
  object(judgment, 'judgment');
  check(judgment.schema === 'epcis/judgment/1.0', 'judgment.schema', 'unsupported judgment version');
  const { digest, proof, ...content } = judgment;
  const reasons = [];
  if (digest !== digestOf(content)) reasons.push('seal-mismatch');
  let profile = null;
  try {
    profile = declareProfile({ name: judgment.profile?.name, decisions: judgment.profile?.decisions });
    if (profile.digest !== judgment.profile.digest) reasons.push('profile-changed');
  } catch {
    reasons.push('profile-changed');
  }
  const lineageChanged = judgment.lineage?.calculation !== LINEAGE_CALCULATION;
  if (lineageChanged) reasons.push('lineage-calculation-changed');
  const checks = { lineageCalculation: lineageChanged ? 'changed' : 'match', seal: reasons.includes('seal-mismatch') ? 'mismatch' : 'match',
    profile: reasons.includes('profile-changed') ? 'mismatch' : 'match',
    inputs: 'not-checked', ruleset: 'not-checked' };
  if (options.documents !== undefined) {
    check(Array.isArray(options.documents) && options.documents.length > 0,
      'documents', 'supply at least one document');
    const keyed = judgment.masking?.scheme === KEYED, secret = options.maskOptions?.secret;
    check(!keyed || secret !== undefined, 'secret', 'the judgment was masked with a secret; supply it with --secret-file to compare the documents');
    check(!keyed || judgment.masking.secretId === secretIdOf(secret), 'secret', 'this is not the secret that the judgment was masked with');
    const same = digestOf(options.documents.map(keyed ? maskedNames({ secret }).digest : digestOf)) === judgment.inputDigest;
    checks.inputs = same ? 'match' : 'changed';
    if (!same) reasons.push('inputs-changed');
  }
  const currentRuleset = rulesetCommitment(options.rulesetOverrides || {}).digest;
  checks.ruleset = currentRuleset === judgment.rulesetDigest ? 'match' : 'changed';
  if (checks.ruleset === 'changed') reasons.push('ruleset-changed');
  if (pubKey !== null || proof !== undefined) {
    if (pubKey !== null) {
      if (proof === undefined) {
        checks.signature = 'absent';
        reasons.push('signature-missing');
      } else {
        const sigRes = verifyDataIntegrity(judgment, {
          publicKey: pubKey,
          expectedProofPurpose: options.expectedProofPurpose,
          expectedVerificationMethod: options.expectedVerificationMethod,
        });
        checks.signature = sigRes.verified ? 'verified' : 'invalid';
        if (!sigRes.verified) reasons.push('signature-invalid');
      }
    } else if (proof !== null && typeof proof === 'object' && !Array.isArray(proof) &&
        proof.type === 'DataIntegrityProof') {
      checks.signature = 'unverified';
    } else {
      checks.signature = 'invalid';
      reasons.push('signature-invalid');
    }
  }
  return {
    schema: 'epcis/judgment-staleness/1.0',
    status: reasons.length ? 'stale' : 'current',
    reasons, checks,
    judgmentDigest: digest ?? null,
    profile: profile ? { name: profile.name, digest: profile.digest } : null,
    claimedRulesetDigest: judgment.rulesetDigest ?? null,
    currentRulesetDigest: currentRuleset,
    limits: [
      'Current means the supplied inputs, installed ruleset and lineage calculation are the ones the judgment records.',
      'Without the original documents only the seal, profile and ruleset can be checked.',
    ],
  };
}

module.exports = { weightedBlastRadius, declareProfile, judge, checkJudgment, UNIVERSES };
