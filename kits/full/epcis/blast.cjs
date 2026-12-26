'use strict';

// Blast radius: what a lot, a serial or a container could have affected.
//
// Every thing that is reached gets the strongest relation that reaches it:
//   material   made from the root
//   contents   was inside the root, inside something made from it, or made from such a thing
//   container  held an affected thing
//   co-packed  only shared a container with an affected thing at the same time,
//              or was made from goods that did
// Containers do not leak. A pallet that was emptied and loaded again does not
// connect the old load with the new one, and co-packed goods are not followed
// into further containers.
//
// reach() is the search. blastRadius() reports it, and weightedBlastRadius()
// in lineage.cjs adds amounts to it, so the two cannot disagree about what is
// affected.
const { check, uri, instant } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { describe, keyOf } = require('./identity.cjs');
const { LEAVES, ARRIVES, EVER, step, destroys, read, reaches, carrier, things, met } = require('./joins.cjs');

const RELATIONS = ['material', 'contents', 'container', 'co-packed'];
const EXAMPLES = 5;

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };

function identifierKind(id) {
  const { level } = describe(id);
  return level === 'instance' ? 'serial' : level === 'lot' ? 'lot' : 'other';
}

// A process that uses a container ends the stay of what was in it. At that
// moment everything was still together, so the stay includes it.
const lasting = (map, steps) => new Map([...map].map(([key, list]) => [key, list.map(m =>
  (steps.has(m.removedBy) ? { ...m, to: m.to + 1n, used: m.to } : m))]));

// The time that two stays share, or null. Two things packed at one instant were
// together even if they were taken out again at that same instant.
function meet(a, b) {
  if (a.from !== b.from && !met(a, b)) return null;
  return { from: a.from > b.from ? a.from : b.from, to: a.to === null || (b.to !== null && b.to < a.to) ? b.to : a.to };
}
const during = (stay, time) => stay.from <= time && (stay.to === null || time <= stay.to);
const covers = (a, b) => a.from <= b.from && (a.to === null || (b.to !== null && b.to <= a.to));

// Breadth first over (thing, stay). A thing is visited again only for a time
// that no shorter path has covered, so reuse and rework cycles both end.
function spread(seeds, next) {
  const levels = [], done = new Map(), visited = [];
  const add = label => { (levels[label.depth] ||= []).push(label); };
  seeds.forEach(add);
  for (let depth = 0; depth < levels.length; depth++) {
    const labels = (levels[depth] || []).sort((a, b) => compareText(a.slot, b.slot) ||
      (a.stay.from < b.stay.from ? -1 : a.stay.from > b.stay.from ? 1 : compareText(a.from || '', b.from || '')));
    // Overlapping stays of one thing are one stay: a dock that saw a thousand
    // cases a minute apart is searched once, not a thousand times.
    const joined = [];
    for (const label of labels) {
      const last = joined.at(-1);
      if (last?.slot === label.slot && meet(last.stay, label.stay)) {
        if (!covers(last.stay, label.stay)) last.stay = { from: last.stay.from, to: label.stay.to };
      } else joined.push({ ...label });
    }
    for (const label of joined) {
      const known = done.get(label.slot) || [];
      if (known.some(stay => covers(stay, label.stay))) continue;
      done.set(label.slot, known);
      known.push(label.stay);
      visited.push(label);
      next(label, add);
    }
    levels[depth] = undefined;
  }
  return visited;
}

/**
 * Everything the root reaches, strongest relation first and never cut short:
 * the callers apply the budget, so they can say how much they left out.
 */
function reach(documents, options, report) {
  uri(options.root, 'root');
  const budget = options.budget === undefined ? 1000 : options.budget;
  check(Number.isSafeInteger(budget) && budget >= 1, 'budget', 'expected a positive integer output budget');
  const maxDepth = options.maxDepth ?? null;
  const exclude = options.exclude || [];
  check(Array.isArray(exclude) && exclude.every(x => typeof x === 'string' && x),
    'exclude', 'expected an array of identifier prefixes to exclude from the census');

  const h = history(documents);
  check(!h.unresolved.length, 'correctiveEventIDs', 'include the missing corrective events before computing a ' + report);
  const J = read(h.effective), steps = new Set();
  for (const p of J.processes.values()) for (const e of p.events) steps.add(e.eventID);
  J.inside = lasting(J.inside, steps);
  J.holding = lasting(J.holding, steps);
  const root = keyOf(options.root);

  // An exclusion prefix may be written in any spelling that the documents use.
  const spellings = new Map(), matched = new Set(), verdicts = new Map();
  for (const a of J.aliases) push(spellings, a.to, a.from);
  function excluded(key) {
    if (!exclude.length) return false;
    if (!verdicts.has(key)) {
      const texts = [key, ...(spellings.get(key) || [])];
      const hits = exclude.filter(prefix => texts.some(text => text.startsWith(prefix)) ||
        (describe(prefix).gs1 && keyOf(prefix) === key));
      hits.forEach(prefix => matched.add(prefix));
      verdicts.set(key, hits.length > 0);
    }
    return verdicts.get(key);
  }
  check(!excluded(root) && !exclude.some(prefix => options.root.startsWith(prefix)),
    'root', 'the root identifier is excluded from the census');

  // What a pallet or a crate carries later is another load. A product that
  // became a parent because parts were fitted to it stays the same product.
  function reusable(key) {
    const { holds, scheme } = describe(key);
    return holds === 'always' || scheme === 'grai' ||
      (holds === 'maybe' && (J.inside.get(key) || []).some(m => m.kind === 'packed'));
  }
  // Once reached, a product carries the effect wherever it goes. A reusable
  // container carries it only while it was where it was reached.
  const open = label => (reusable(label.key) ? label.stay : { from: label.stay.from, to: null });

  // From when on a product of a process counts: from the start of the process, or
  // from the moment at which the product itself went into it to come out again.
  // One that had left before was written down late and counts from the start.
  const start = (p, key) => (p.late.has(key) ? EVER : p.back.get(key) ?? p.events[0].time);
  const serial = key => identifierKind(key) === 'serial';
  // Thing -> where it went into a process, itself or inside a container. The
  // path is serial only if every container around it has a serial identifier.
  const uses = new Map(), serialUses = new Set();
  for (const p of J.processes.values()) {
    for (const x of p.inputs) { serialUses.add(x); push(uses, x.key, { p, eventID: x.eventID, time: x.time, container: null, serial: true }); }
    const around = new Map(p.contents.map(x => [x.eventID + ' ' + x.key, x.membership.container]));
    for (const x of p.contents) {
      let c = x.membership.container, all = serial(c);
      while (all && c !== x.container) { c = around.get(x.eventID + ' ' + c); all = serial(c); }
      if (all && !x.again) serialUses.add(x);
      push(uses, x.key, { p, eventID: x.eventID, time: x.time, container: x.container, serial: all && !x.again, again: x.again });
    }
  }
  const made = (from, use, out) => ({ via: 'transformation', eventID: out.eventID, from,
    ...(use.eventID !== out.eventID ? { inputEventID: use.eventID } : {}),
    ...(use.container ? { through: use.container } : {}) });
  const packed = (m, from) => ({ via: m.kind === 'attached' ? 'association' : 'aggregation', eventID: m.addedBy, from });

  // Made from the root. Time order is not used here: any input of a process may
  // have contributed to any of its outputs, and trace reads it the same way.
  // Only a product that came back for rework was not affected before that; the
  // rule is in reaches(). strict follows serial identifiers only.
  function material(strict) {
    const { from: affectedFrom } = reaches(J, root, strict ? (key, x) => serial(key) && (!x || serialUses.has(x)) : undefined);
    const rows = new Map(), queue = [], opened = new Set(), since = new Map([[root, EVER]]), past = [];
    const put = (key, depth, link) => {
      if (rows.has(key) || excluded(key) || (strict && !serial(key))) return;
      rows.set(key, { key, depth, ...link });
      queue.push(key);
    };
    put(root, 0, { via: null, eventID: null, from: null });
    for (const key of queue) {
      const { depth } = rows.get(key);
      for (const [member, eventID] of J.lots.get(key) || []) put(member, depth + 1, { via: 'lot', eventID, from: key });
      for (const use of uses.get(key) || []) {
        if (opened.has(use.p) || (strict && !use.serial)) continue;
        if (use.time < affectedFrom.get(key)) { if (!carrier(J, key)) past.push({ eventID: use.eventID, id: key, p: use.p }); continue; }
        opened.add(use.p);
        for (const out of use.p.outputs) put(out.key, depth + 1, made(key, use, out));
      }
    }
    // What was inside a product before it was made, or came back, was not affected.
    const lower = (key, time) => { if (rows.has(key) && (!since.has(key) || time < since.get(key))) since.set(key, time); };
    for (const p of opened) for (const out of p.outputs) lower(out.key, start(p, out.key));
    for (const [key, members] of J.lots) if (rows.has(key)) for (const member of members.keys()) lower(member, since.get(key));
    return { rows, opened, since, past };
  }

  // Inside the root, or inside something made from it, at that time.
  function contents(M, strict) {
    const seeds = [...M.rows.values()].map(row => ({ slot: row.key, key: row.key, depth: row.depth, seed: true,
      stay: { from: M.since.get(row.key), to: null } }));
    return spread(seeds, (label, add) => {
      const put = (key, stay, link) => {
        if (key !== root && !excluded(key) && !(strict && !serial(key))) add({ slot: key, key, stay, depth: label.depth + 1, ...link });
      };
      const stay = open(label);
      for (const m of J.inside.get(label.key) || []) {
        const shared = meet(m, stay);
        if (shared) put(m.member, shared, packed(m, label.key));
      }
      if (label.seed) return; // what was made from it is material already
      for (const [member, eventID] of J.lots.get(label.key) || []) put(member, label.stay, { via: 'lot', eventID, from: label.key });
      for (const use of uses.get(label.key) || []) {
        if (!during(stay, use.time) || (strict && !use.serial)) continue;
        for (const out of use.p.outputs) put(out.key, { from: start(use.p, out.key), to: null }, made(label.key, use, out));
      }
    });
  }

  // Containers that held an affected thing, and what held those containers.
  function holdersOf(inner) {
    const seeds = [];
    const up = (label, stay, add) => {
      for (const m of J.holding.get(label.key) || []) {
        const shared = meet(m, stay);
        if (shared && !excluded(m.container)) add({ slot: m.container, key: m.container, stay: shared, depth: label.depth + 1, ...packed(m, label.key) });
      }
    };
    for (const label of inner) up(label, open(label), x => seeds.push(x));
    return spread(seeds, (label, add) => up(label, label.stay, add));
  }

  // Goods that were in one of those containers at that time, through any depth,
  // and what was made from them. Those are not followed into other containers.
  function besideOf(holders) {
    const seeds = [];
    const down = (label, add) => {
      for (const m of J.inside.get(label.key) || []) {
        const stay = meet(m, label.stay);
        if (stay && !excluded(m.member)) add({ slot: m.member, key: m.member, stay, depth: label.depth + 1, ...packed(m, label.key) });
      }
    };
    for (const label of holders) down(label, x => seeds.push(x));
    return spread(seeds, (label, add) => {
      if (!label.product) down(label, add);
      const put = (key, stay, link) => {
        if (key !== root && !excluded(key)) add({ slot: 'made ' + key, key, stay, product: true, depth: label.depth + 1, ...link });
      };
      for (const [member, eventID] of J.lots.get(label.key) || []) put(member, label.stay, { via: 'lot', eventID, from: label.key });
      const stay = open(label);
      for (const use of uses.get(label.key) || []) {
        if (!during(stay, use.time)) continue;
        for (const out of use.p.outputs) put(out.key, { from: start(use.p, out.key), to: null }, made(label.key, use, out));
      }
    });
  }

  const M = material(false), inner = contents(M, false);
  const holders = holdersOf(inner), beside = besideOf(holders);
  // The same search again over serial identifiers only: what it still reaches
  // is exact, whichever path the first search happened to find.
  const strictM = serial(root) ? material(true) : { rows: new Map(), since: new Map() };
  const strictInner = contents(strictM, true);

  const nearest = labels => { const rows = new Map(); for (const x of labels) if (!rows.has(x.key)) rows.set(x.key, x); return rows; };
  const none = new Map(), rows = new Map();
  const within = row => row !== undefined && (maxDepth === null || row.depth <= maxDepth);
  let depthLimited = false;
  [[M.rows, strictM.rows], [nearest(inner), nearest(strictInner)], [nearest(holders), none], [nearest(beside), none]].forEach(([any, strict], i) => {
    for (const [key, found] of any) {
      if (key === root || rows.has(key)) continue;
      const exact = strict.get(key);
      if (!within(found) || (exact && !within(exact))) depthLimited = true;
      if (!within(found)) continue;
      const row = within(exact) ? exact : found;
      rows.set(key, { id: key, relation: RELATIONS[i], tier: within(exact) ? 'exact' : 'estimated',
        depth: row.depth, via: row.via, eventID: row.eventID, from: row.from,
        ...(row.inputEventID ? { inputEventID: row.inputEventID } : {}), ...(row.through ? { through: row.through } : {}) });
    }
  });
  const affected = [...rows.values()].sort((a, b) => RELATIONS.indexOf(a.relation) - RELATIONS.indexOf(b.relation) ||
    Number(a.tier !== 'exact') - Number(b.tier !== 'exact') || a.depth - b.depth || compareText(a.id, b.id));

  const taking = new Set();
  for (const p of J.processes.values()) for (const x of [...p.inputs, ...p.outputs, ...p.contents]) taking.add(x.key);
  for (const m of J.memberships) taking.add(m.container).add(m.member);

  return { h, J, root, asked: options.root, observed: J.seen.has(root) || J.lots.has(root),
    budget, maxDepth, depthLimited, exclude, matched, excluded, censusExcluded: exclude.length ? [...taking].filter(excluded).length : 0,
    reusable, open, uses, opened: M.opened, past: M.past.filter(x => !M.opened.has(x.p)), material: M.rows, inner, holders, beside, affected };
}

// Names in the documents that the asker may have meant.
function candidates(root, J) {
  const flat = text => {
    try { text = decodeURIComponent(text); } catch { /* compare the text as it is */ }
    return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  };
  const alike = (a, b) => {
    const short = Math.min(a.length, b.length);
    let head = 0, tail = 0;
    while (head < short && a[head] === b[head]) head++;
    while (tail < short - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
    return (head + tail) / Math.max(a.length, b.length, 1);
  };
  const me = describe(root), last = d => flat(d.parts ? d.parts.at(-1)[1] : ''), found = [];
  for (const id of new Set([...J.seen, ...J.lots.keys()])) {
    const d = describe(id);
    if (flat(id) === flat(root)) found.push({ id, why: 'other-spelling', score: 4 });
    else if (me.item && d.item === me.item) found.push({ id, why: 'same-item', score: 2 + (d.level === me.level ? alike(last(d), last(me)) : 0) });
    else if (me.item && d.item && d.level === me.level && last(d) === last(me)) found.push({ id, why: 'same-number', score: 1.5 });
    else if (d.scheme === me.scheme && alike(id, root) > 0.9) found.push({ id, why: 'similar', score: alike(id, root) });
  }
  return found.sort((a, b) => b.score - a.score || compareText(a.id, b.id)).slice(0, 3).map(({ id, why }) => ({ id, why }));
}

// Containers that went into a process with nothing known to be packed in them.
// One that was emptied on record and then lay in another container is empty.
function unknownInputs({ J, reusable }) {
  const found = [];
  for (const p of J.processes.values()) {
    const filled = new Set(p.contents.filter(x => x.membership.kind === 'packed').map(x => x.eventID + ' ' + x.membership.container));
    const emptied = x => (J.inside.get(x.key) || []).some(m => m.from <= x.time);
    for (const x of [...p.inputs, ...p.contents.filter(x => !emptied(x))]) {
      if (reusable(x.key) && !filled.has(x.eventID + ' ' + x.key)) found.push({ p, eventID: x.eventID, id: x.key });
    }
  }
  return found;
}

// What became of each serial, as far as its own number or its container tells:
// left, back (the last scan was an arrival), or used and ended for good. The
// report does not follow shipments, but goods with a known way are not hidden
// in an amount that is recorded somewhere else. `first` and `latest` are when a
// key was named for the first and the last time, and `came` holds what has an
// origin of its own on record: a first scan or an arrival.
function fates({ h, J, uses }) {
  const last = new Map(), first = new Map(), latest = new Map(), came = new Set();
  const events = h.effective.map(ev => ({ ev, time: instant(ev.eventTime), kind: step(ev) })).sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  for (const { ev, time, kind } of events) {
    const named = ['epc', 'child', 'input', 'output'].flatMap(role => things(ev, role)), leaves = LEAVES.has(kind), arrives = ARRIVES.has(kind);
    for (const x of named) { latest.set(x.key, time); if (!first.has(x.key)) first.set(x.key, time); }
    if (ev.type === 'ObjectEvent' && ev.action === 'DELETE' && !leaves && !arrives) for (const x of named) if (x.serial) last.set(x.key, 'ended');
    if (ev.type === 'ObjectEvent' && (ev.action === 'ADD' || arrives)) for (const x of named) came.add(x.key);
    if (ev.type === 'TransformationEvent' || (ev.type === 'TransactionEvent' && ev.action === 'DELETE') || !(leaves || arrives || kind === 'void_shipping')) continue;
    const seen = new Set([...(ev.parentID ? [keyOf(ev.parentID)] : []), ...named.filter(x => x.serial).map(x => x.key)]);
    for (const at of seen) {
      for (const m of J.inside.get(at) || []) {
        if (m.from > time || (m.to !== null && m.to <= time)) continue;
        if (m.serial) seen.add(m.member);
        if (arrives) came.add(m.member);
      }
      if (leaves) last.set(at, 'left');
      else if (arrives) last.set(at, 'back');
      else last.delete(at);
    }
  }
  for (const [key, list] of uses) if (list.some(use => !use.p.outputs.some(x => x.key === key))) last.set(key, 'used');
  return { last, first, latest, came };
}

// Many findings of one kind become one entry with a count and a few examples.
function entry(reason, detail, found, more = {}) {
  return { reason, count: found.length, ...(found.length === 1 ? found[0] : { examples: found.slice(0, EXAMPLES) }), ...more, detail };
}

// Say what the search could not know.
function review(r) {
  const { h, J, root, observed, uses, excluded } = r;
  const alerts = [], notices = [];
  const alert = (reason, detail, found, more) => { if (found.length) alerts.push(entry(reason, detail, found, more)); };
  const notice = (reason, detail, found) => { if (found.length) notices.push(entry(reason, detail, found)); };
  const each = keys => [...new Set(keys)].map(id => ({ id }));

  const affected = new Set([root, ...r.inner.map(x => x.key)]), listed = new Set([...affected, ...r.holders.map(x => x.key)]);
  const stays = new Map();
  for (const x of r.inner) push(stays, x.key, r.open(x));
  for (const x of r.holders) push(stays, x.key, x.stay);
  const near = (key, time) => (stays.get(key) || []).some(stay => during(stay, time));
  // If this key stood for the affected thing x, would something be missing from
  // the list? What is made of a product of the root is listed as material, so
  // it is not enough there that the output is listed as contents.
  const answers = new Map();
  const leaks = (key, x) => {
    const reached = r.material.has(x) || x === root ? r.material : affected, asked = key + (reached === affected ? ' contents' : ' material');
    if (!answers.has(asked)) {
      answers.set(asked, (uses.get(key) || []).some(use => use.p.outputs.some(o => !reached.has(o.key) && o.key !== root && !excluded(o.key))) ||
        (J.holding.get(key) || []).some(m => !listed.has(m.container) && !excluded(m.container)));
    }
    return answers.get(asked);
  };

  if (!observed) {
    const withdrawn = h.raw.filter(ev => ev.errorDeclaration && ((ev.parentID && keyOf(ev.parentID) === root) ||
      ['epc', 'child', 'input', 'output'].some(role => things(ev, role).some(x => x.key === root)))).map(ev => ev.eventID);
    alert('ROOT_NOT_OBSERVED', withdrawn.length
      ? 'Only events that were declared wrong name the root. An empty list does not show that nothing is affected.'
      : 'No event names the root. An empty list does not show that nothing is affected: check the identifier and whether the documents are complete.',
    [{ id: root }], { candidates: candidates(root, J), ...(withdrawn.length ? { withdrawnEvents: withdrawn.slice(0, EXAMPLES) } : {}) });
  }

  const parents = new Set(h.effective.filter(ev => ['AggregationEvent', 'AssociationEvent'].includes(ev.type) && ev.parentID).map(ev => keyOf(ev.parentID)));
  const unpacked = key => J.seen.has(key) && !J.inside.has(key);
  const empty = key => unpacked(key) && (describe(key).holds === 'always' || describe(key).scheme === 'grai' || parents.has(key));
  // A case is often traced as one unit and nobody records what is in it. That
  // matters when somebody asks about the case itself.
  const grouping = key => unpacked(key) && !empty(key) && describe(key).item !== null && describe(key).holds === 'maybe';
  const made = new Set([...J.processes.values()].flatMap(p => p.outputs.map(x => x.key)));
  const ownOrigin = key => made.has(key) || [...(J.lotOf.get(key) || [])].some(lot => made.has(lot));
  const { last, first, latest, came } = fates(r), from = new Map();
  for (const x of r.inner) if (!from.has(x.key) || x.stay.from < from.get(x.key)) from.set(x.key, x.stay.from);
  // Affected things that an amount of this key can stand for: not recorded only
  // before they were there, and not with a known way of their own. What came
  // back or arrived can still have gone into a process under another name.
  const mayBe = (key, x) => latest.get(key) >= (from.get(x) ?? EVER) &&
    !['left', 'used', 'ended'].includes(last.get(x)) && (last.get(x) !== 'back' || uses.has(key));
  // Cases by amount: the digits after the indicator of a case GTIN are those of
  // the item inside. A case of a lot that was made from something else is fine.
  const inner = key => describe(key).parts[0][1].slice(1, 13), number = key => (describe(key).level === 'lot' ? describe(key).parts[1][1] : null);
  const twins = new Set([...made].filter(key => !affected.has(key) && number(key) !== null).map(key => inner(key) + ' ' + number(key)));
  const units = new Map(), cases = [];
  for (const key of affected) if (describe(key).item) push(units, inner(key), key);
  for (const id of J.seen) {
    const { holds, item, level } = describe(id);
    if (!item || holds !== 'maybe' || level === 'instance' || affected.has(id) || excluded(id) || made.has(id) || J.inside.has(id)) continue;
    const same = number(id) === null ? [] : (units.get(inner(id)) || []).filter(x => number(x) === number(id));
    if (!same.length && twins.has(inner(id) + ' ' + number(id))) continue;
    // Other cases that were there before the goods hold something else.
    const found = (same.length ? same : (units.get(inner(id)) || []).filter(x => first.get(id) >= (from.get(x) ?? EVER))).filter(x => mayBe(id, x)).sort();
    if (found.length) cases.push({ id, candidates: found.slice(0, 3).map(x => ({ id: x, why: same.length ? 'same item inside, same lot number' : 'same item inside' })) });
  }
  // The other way round: an affected case, and the item in it by itself. With
  // the lot number of the case it came out of it. Other units did not when they
  // have an origin of their own or when nothing is known to be left of the case.
  const sealed = new Map(), split = new Map(), numbersOf = key => (number(key) !== null ? [number(key)] : [...(J.lotOf.get(key) || [])].map(number).filter(x => x !== null));
  for (const key of affected) if (describe(key).item && describe(key).holds === 'maybe' && !J.inside.has(key)) push(sealed, inner(key), key);
  for (const id of sealed.size ? J.seen : []) {
    const { holds, item } = describe(id);
    if (!item || holds !== 'no' || affected.has(id) || excluded(id) || ownOrigin(id) || !sealed.has(inner(id))) continue;
    const all = sealed.get(inner(id)), mine = numbersOf(id), twin = all.find(x => numbersOf(x).some(y => mine.includes(y)));
    const key = twin ?? (came.has(id) ? undefined : all.find(x => mayBe(id, x)));
    if (key !== undefined && !split.has(key)) split.set(key, { id: key, other: id, why: twin ? 'same item inside, same lot number' : 'same item inside' });
  }
  // Asked about a case itself, its contents matter unless it was used as a case.
  const asked = key => key === root && grouping(key) && !uses.has(key) && !split.has(key);
  alert('NO_KNOWN_CONTENTS', 'The documents never say what was inside this container or case, so goods may be missing from the list.',
    [...each(r.inner.map(x => x.key).filter(key => empty(key) || asked(key))), ...split.values(), ...cases]);

  // Even if every output is listed, its neighbours in that container are not.
  const unknown = new Map(unknownInputs(r).filter(x => !excluded(x.id) && !(x.p.outputs.length && x.p.outputs.every(o => excluded(o.key))))
    .map(({ eventID, id }) => [eventID + ' ' + id, { eventID, id }]));
  alert('UNKNOWN_INPUT_CONTENTS', 'A container went into a process and nothing is known to be packed in it. Affected goods may have gone in with it.', [...unknown.values()]);

  // Only one half of a process is on record. The other one may be there under
  // another number, or somebody has still to write it down.
  const lost = new Map(), ends = new Set(h.effective.filter(destroys).map(ev => ev.eventID)), nowhere = new Map();
  for (const x of [...r.inner, ...r.beside]) for (const use of uses.get(x.key) || []) {
    if (!use.p.outputs.length && !lost.has(use.p) && !ends.has(use.eventID) && during(r.open(x), use.time)) lost.set(use.p, { eventID: use.eventID, id: x.key });
  }
  alert('PROCESS_WITHOUT_OUTPUT', 'These goods went into a process, and no event says what came out of it. What was made there is missing from the list.', [...lost.values()]);
  // Affected goods that can have been at hand: of a lot there may always be a rest.
  const starts = [...affected].filter(key => identifierKind(key) !== 'serial' || !['left', 'used', 'ended'].includes(last.get(key)))
    .map(key => [first.get(key) ?? EVER, from.get(key) ?? EVER].reduce((a, b) => (a > b ? a : b)));
  const since = starts.reduce((a, b) => (a !== null && a < b ? a : b), null);
  for (const p of J.processes.values()) {
    const x = p.inputs.length || since === null ? undefined : p.outputs.find(y => y.time >= since && !excluded(y.key));
    if (x) nowhere.set(p, { eventID: x.eventID, id: x.key });
  }
  alert('PROCESS_WITHOUT_INPUT', 'No event says what this was made of. Affected goods may have gone into it.', [...nowhere.values()]);

  const twice = [];
  for (const key of affected) for (const x of uses.get(key) || []) {
    if (x.again && identifierKind(key) === 'serial') twice.push({ eventID: x.eventID, id: key, container: x.container });
  }
  alert('CONTENTS_USED_TWICE', 'This serial went into a process inside the container, and the container was used again without being filled in between. It can have been used only once.', twice);

  alert('ORDER_AT_SAME_TIME_UNKNOWN', 'A container was emptied or used and filled at one and the same instant. The documents do not say which came first, so nobody can tell where these goods went.',
    J.ties.filter(t => !excluded(t.container) && t.members.some(x => affected.has(x.key))).map(t => ({ eventID: t.eventID, id: t.container, things: t.members.map(x => x.key).filter(key => affected.has(key)).slice(0, 3) })));

  // Seen or removed together, although no event put them together. A lot and
  // its serials count as the same goods here.
  const same = (a, b) => a === b || J.lotOf.get(a)?.has(b) || J.lotOf.get(b)?.has(a) ||
    (describe(a).item !== null && describe(a).item === describe(b).item && (describe(a).level === 'class' || describe(b).level === 'class'));
  const unrecorded = [], emptied = new Map(); // container -> when it was emptied, and of what
  for (const ev of h.effective) {
    if (['AggregationEvent', 'AssociationEvent'].includes(ev.type) && ev.parentID && ev.action === 'DELETE') {
      push(emptied, keyOf(ev.parentID), { time: instant(ev.eventTime), keys: things(ev, 'child').map(x => x.key) });
    }
  }
  for (const ev of h.effective) {
    if (!['AggregationEvent', 'AssociationEvent'].includes(ev.type) || !ev.parentID || ev.action === 'ADD') continue;
    const id = keyOf(ev.parentID), time = instant(ev.eventTime), children = things(ev, 'child').map(x => x.key).filter(key => !excluded(key));
    if (excluded(id) || !(near(id, time) || children.some(key => near(key, time)))) continue;
    // What a process used may still be scanned in the drum, or taken out on paper, but only once.
    const all = (J.inside.get(id) || []).filter(m => m.from <= time);
    const gone = m => (emptied.get(id) || []).some(x => x.time > m.used && x.time < time && (!x.keys.length || x.keys.some(key => same(key, m.member))));
    const here = all.filter(m => during(m, time) || (m.used !== undefined && !all.some(x => x.from > m.used && x.from < time) && !gone(m)));
    const missing = children.filter(key => !here.some(m => same(key, m.member)));
    if (missing.length && (near(id, time) || missing.some(key => near(key, time)))) {
      unrecorded.push({ eventID: ev.eventID, id, things: missing.slice(0, 3) });
    }
  }
  alert('PACKING_NOT_RECORDED', 'An event shows these things in the container, but no event put them there. What shared the container with them is not followed.', unrecorded);

  const beside = new Set(r.beside.map(x => x.key).filter(key => !affected.has(key)));
  // A lot on the list speaks for its serials. One that is only listed as contents
  // does not speak for a serial that was made from the root.
  const told = (id, serial) => (r.material.has(serial) || serial === root ? r.material.has(id) || id === root : affected.has(id));
  const lotsOf = serials => {
    const lots = new Map();
    for (const serial of serials) for (const id of J.lotOf.get(serial) || []) {
      if (!told(id, serial) && !(serials === beside && beside.has(id)) && !lots.has(id) && leaks(id, serial)) lots.set(id, { id, serial });
    }
    return [...lots.values()];
  };
  // A lot that no process on record made may be the lot of an affected serial
  // for which the documents name none.
  const bare = new Map(), nameless = [];
  for (const key of affected) if (describe(key).level === 'instance' && describe(key).item && !J.lotOf.has(key)) push(bare, describe(key).item, key);
  for (const id of bare.size ? J.seen : []) {
    if (describe(id).level !== 'lot' || affected.has(id) || excluded(id) || made.has(id)) continue;
    const serial = (bare.get(describe(id).item) || []).find(x => mayBe(id, x));
    if (serial) nameless.push({ id, serial });
  }
  alert('LOT_MAY_INCLUDE_SERIAL', 'An affected serial belongs to this lot, or its own lot is not recorded, and the lot is recorded by amount. The amount may include the serial.',
    [...new Map([...lotsOf(affected), ...nameless].map(x => [x.id, x])).values()]);
  notice('LOT_MAY_INCLUDE_SERIAL', 'A serial that only shared a container with affected goods belongs to this lot, and the lot was used or packed by amount.', lotsOf(beside));

  const items = new Map(), classes = new Map();
  for (const key of new Set([...J.seen, ...J.lots.keys()])) if (describe(key).item) push(items, describe(key).item, key);
  for (const key of affected) {
    const { item, level } = describe(key);
    if (!item) continue;
    if (level === 'class') {
      const other = (items.get(item) || []).find(x => !affected.has(x) && !ownOrigin(x));
      if (other) classes.set(item, { id: item, other });
    } else if (J.seen.has(item) && !affected.has(item) && (leaks(item, key) || (key === root && !observed))) classes.set(item, { id: item, other: key });
  }
  alert('CLASS_WITHOUT_LOT', 'The same item is recorded with a lot or serial number in one place and without one in another. Nobody can tell whether those are the affected goods.', [...classes.values()]);
  notice('CLASS_WITHOUT_LOT', 'The item of goods that only shared a container with affected goods was also used or packed without a lot or serial number.',
    each([...beside].filter(key => { const { item } = describe(key); return item && J.seen.has(item) && !classes.has(item) && !affected.has(item) && !beside.has(item) && leaks(item, key); }).map(key => describe(key).item)));

  const broken = J.problems.map(x => ({ id: x.id, problem: x.reason }));
  // Names that a company put below a GTIN are followed as they are written.
  const own = new Set(J.problems.filter(x => x.own).map(x => x.id)), asks = x => listed.has(x.id) && !own.has(x.id);
  if (describe(root).problem && !J.seen.has(root)) broken.push({ id: root, problem: describe(root).problem });
  const unreadable = 'It looks like a GS1 identifier but cannot be read, so other spellings of the same thing are not matched with it.';
  alert('UNREADABLE_IDENTIFIER', unreadable, broken.filter(asks));
  notice('UNREADABLE_IDENTIFIER', unreadable, broken.filter(x => !asks(x)));

  notice('MISSING_ORIGINALS', 'These events were declared wrong, and the documents hold the declaration but not the original.', h.absentOriginals.map(eventID => ({ eventID })));
  notice('EXCLUDE_MATCHED_NOTHING', 'No identifier that took part in a process or a container starts with this prefix.', each(r.exclude.filter(x => !r.matched.has(x))));
  notice('NO_KNOWN_CONTENTS', 'The GTIN names a grouping of items, and the documents do not say which items were in it.',
    each(r.inner.map(x => x.key).filter(key => grouping(key) && !asked(key) && !split.has(key))));
  notice('EARLIER_THAN_REWORK', 'The goods went into this process before they came back and went into one together with affected goods. What was made of them earlier is not listed.',
    r.past.map(({ eventID, id }) => ({ eventID, id })));
  notice('LATE_TRANSFORMATION_INPUT', 'These goods had left or were used up before this process, and nothing shows them back. It is read as written down late, so what was made of them earlier is listed.',
    [...r.opened].flatMap(p => [...p.late].filter(key => !excluded(key)).map(id => ({ eventID: p.outputs.find(x => x.key === id).eventID, id }))));
  notice('CO_PACKED_CONTENTS_UNKNOWN', 'This container only shared a larger one with affected goods, and the documents do not say what was inside it.',
    each(r.beside.map(x => x.key).filter(key => !listed.has(key) && empty(key))));
  if (r.depthLimited) notices.push({ reason: 'DEPTH_LIMITED', maxDepth: r.maxDepth, detail: 'Paths go on beyond the graph depth that was asked for.' });
  if (observed && !r.affected.length && !alerts.length && !r.depthLimited) {
    notices.push({ reason: 'NOTHING_LINKED', id: root, detail: 'The documents name the root, but no process, container or part links it to anything else.' });
  }

  const omitted = Math.max(0, r.affected.length - r.budget);
  if (omitted) alerts.push({ reason: 'TRUNCATED', budget: r.budget, omitted,
    detail: 'The list stops at the budget, strongest relations first. A budget of ' + r.affected.length + ' shows everything.' });
  return { alerts, notices, omitted };
}

function count(rows, tiers = ['exact', 'estimated']) {
  const by = list => Object.fromEntries(tiers.map(tier => [tier, list.filter(x => x.tier === tier).length]));
  return { affected: rows.length, ...by(rows),
    byRelation: Object.fromEntries(RELATIONS.map(relation => [relation, by(rows.filter(x => x.relation === relation))])) };
}

// Other spellings of the root and of the things that the report lists.
function aliases(r, rows) {
  const shown = new Set([r.root, ...rows.map(x => x.id)]);
  const list = r.J.aliases.filter(x => shown.has(x.to));
  return r.asked === r.root || list.some(x => x.from === r.asked) ? list : [{ from: r.asked, to: r.root }, ...list];
}

function blastRadius(documents, options = {}) {
  const r = reach(documents, { ...options, maxDepth: null }, 'blast radius');
  const { alerts, notices, omitted } = review(r);
  const affected = r.affected.slice(0, r.budget);
  return {
    schema: 'epcis/blast-radius/2.0',
    root: r.root, rootKind: identifierKind(r.root), observed: r.observed, reviewRequired: alerts.length > 0,
    counts: { ...count(affected), censusExcluded: r.censusExcluded },
    budget: r.budget, truncated: omitted > 0, omitted,
    affected, aliases: aliases(r, affected), alerts, notices,
    limits: [
      'Exact means that every hop joined serialised identifiers and the thing was made from the root or was inside it. The rest is estimated: paths across a lot or class boundary name candidates, and containers and co-packed goods are listed for what they held or shared, not for what they are made of.',
      'Reachability covers the processes, containers and attached parts in the supplied documents only. Shipments and business transactions are not followed.',
      'A container connects goods only while both were in it. A path through processes does not depend on the order of their times.',
    ],
  };
}

module.exports = { blastRadius, identifierKind, reach, review, unknownInputs, count, aliases, entry };
