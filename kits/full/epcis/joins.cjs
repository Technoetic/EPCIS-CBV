'use strict';

// The reading that the reports share before they answer different questions.
//
// trace, blastRadius, weightedBlastRadius, lineageLeadTime and statusBasis all
// need to know which identifiers name one thing, which transformation events
// are parts of one process, what was inside a container at a given moment, and
// which serials belong to a lot. Each used to decide this alone, and they
// disagreed. They read it here instead.
const { instant, term } = require('./profile.cjs');
const { describe, flaw, keyOf } = require('./identity.cjs');

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// CBV 2.0 section 7.1. "shipping" is the overall process; departing and
// consigning are the points inside it at which goods leave. "receiving" is the
// overall process; arriving and accepting are points inside it. loading and
// staging_outbound come before the goods leave, so on their own they do not
// show that anything was shipped.
const LEAVES = new Set(['shipping', 'departing', 'consigning']);
const ARRIVES = new Set(['receiving', 'arriving', 'accepting']);
const BEFORE_LEAVING = new Set(['loading', 'staging_outbound']);
// Goods also get away without a shipment: over the counter, or past a gate that
// may be scanned on the way in as well.
const SOLD = new Set(['retail_selling', 'dispensing']);
const GATES = new Set(['entering_exiting', 'collecting']);
// Somebody has the goods at hand. What is reworked had been finished before.
const REWORK = new Set(['repairing', 'replacing', 'removing', 'disassembling', 'repackaging']);
const AT_HAND = new Set([...REWORK, 'assembling', 'commissioning', 'creating_class_instance', 'cycle_counting', 'encoding', 'holding', 'inspecting',
  'installing', 'packing', 'picking', 'sampling', 'stock_taking', 'stocking', 'storing', 'unloading', 'unpacking']);

// The GS1 context maps "cbv:" to the CBV web vocabulary, so the prefixed form
// of a standard term means the same as its short form.
const name = (kind, value) => term(kind, value.startsWith('cbv:' + kind + '-') ? value.slice(kind.length + 5) : value);
const step = ev => (ev.bizStep ? name('BizStep', ev.bizStep) : null);

// One entry per thing. A serial is one unit; a quantity entry keeps the amount
// and unit that the document states, or null when it states none. Two lines of
// one lot in one unit, for example from two pallets, are one amount.
const FIELDS = { epc: ['epcList', 'quantityList'], child: ['childEPCs', 'childQuantityList'],
  input: ['inputEPCList', 'inputQuantityList'], output: ['outputEPCList', 'outputQuantityList'] };

function things(ev, role) {
  const [serials, quantities] = FIELDS[role];
  const seen = new Set(), out = [];
  for (const id of ev[serials] || []) {
    const key = keyOf(id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, id, serial: true, quantity: 1, uom: null });
  }
  const lines = new Map();
  for (const q of ev[quantities] || []) {
    const x = { key: keyOf(q.epcClass), id: q.epcClass, serial: false,
      quantity: typeof q.quantity === 'number' ? q.quantity : null, uom: q.uom ?? null };
    const line = x.key + ' ' + x.uom + (x.quantity === null ? ' unknown' : ''), same = lines.get(line);
    if (same) {
      if (x.quantity !== null) same.quantity = Number(addUp([same.quantity, x.quantity]));
      continue;
    }
    lines.set(line, x);
    out.push(x);
  }
  return out;
}

// Transformation events that carry one transformationID are parts of one
// process: an input recorded in the first event contributes to an output
// recorded in the last. Without an ID each event is its own process.
const processID = ev => (ev.transformationID ? 'process:' + keyOf(ev.transformationID) : 'event:' + ev.eventID);

// Lot numbers written as master data on the event that created the serials.
function lotNumbers(ev) {
  return Object.entries(ev.ilmd || {})
    .filter(([k, v]) => /^[^:]+:(?:lotNumber|hasBatchLotNumber)$/.test(k) && typeof v === 'string' && v.trim())
    .map(([, v]) => v.trim());
}

// Work in equal decimal units without binary rounding: 0.1 and 0.2 make 0.3.
function decimal(value) {
  const [mantissa, exponent = 0] = String(value).split('e');
  const [digits, frac = ''] = mantissa.split('.');
  return [BigInt(digits + frac), Number(exponent) - frac.length];
}

// The exact sum as text. A caller that takes an amount away passes it negative
// and has checked that enough is there.
function addUp(values) {
  const parts = values.map(decimal);
  const scale = parts.reduce((n, [, power]) => Math.min(n, power), 0);
  const total = parts.reduce((n, [v, power]) => n + v * 10n ** BigInt(power - scale), 0n);
  if (!scale) return String(total);
  const s = String(total).padStart(1 - scale, '0');
  return (s.slice(0, scale) + '.' + s.slice(scale)).replace(/0+$/, '').replace(/\.$/, '');
}

// One key for the parts of a site: everything below one location number, and
// the door and the hall that an event names together.
function sitesOf(events) {
  const up = new Map(), one = new Map();
  const top = x => { const path = []; while (up.has(x)) { path.push(x); x = up.get(x); } for (const y of path) up.set(y, x); return x; };
  for (const ev of events) {
    const [a, b] = [ev.readPoint?.id, ev.bizLocation?.id].filter(Boolean).map(x => keyOf(x).replace(/\/254\/.*$/, ''));
    if (a !== undefined) one.set(ev.eventID, a);
    if (b !== undefined && top(a) !== top(b)) up.set(top(a), top(b));
  }
  return new Map([...one].map(([id, a]) => [id, top(a)]));
}

/**
 * Read effective events once, in time order. At one instant, what was inside
 * before it comes out first, then additions, then transformations, then the
 * other removals: a crate that is emptied and filled within one minute holds
 * the new load, and a container used as an input brings what was put into it
 * at that same moment. A container that already held something is used first
 * and filled afterwards. options.tie orders events of the same kind at the
 * same instant; without it their IDs do.
 *
 * processes   Map id -> { id, transformationID, events, inputs, outputs, contents, back, late }
 *             contents: things that went in only because their container did;
 *             container is the input, membership says where they were in it,
 *             again is true when the same contents had already been used once;
 *             back: Map key -> time at which a thing went in that came out
 *             again; late: such keys that had left before and were not seen back
 * memberships [{ container, member, kind, serial, quantity, uom, from, to, addedBy, removedBy, amounts }]
 *             kind is packed (AggregationEvent) or attached (AssociationEvent);
 *             the period is [from, to) in microseconds, to is null while open;
 *             a process that uses the container ends it, and removedBy names it;
 *             quantity is null once it can no longer be known; it is the last
 *             one, amounts keeps [{ time, quantity, eventID }] for each change
 * inside      Map container -> memberships; holding: Map member -> memberships
 * gaps        [{ eventID, time, kind, container, member }] removals of something that
 *             was not known to be inside; member is null when everything was removed
 * ties        [{ eventID, time, container, members }] things of which the order within
 *             one instant decides whether they are still in the container
 * lots        Map lot key -> Map serial key -> eventID
 * lotOf       Map serial key -> Set of lot keys
 * seen        every key that any event names
 * aliases     [{ from, to }] texts that differ from their key
 * problems    [{ id, reason, own }] texts that look like GS1 identifiers but cannot be read
 *             own is true when a company put names of its own behind a valid key
 * siteOf      eventID -> one key for the site at which it happened, or null
 */
function read(events, options = {}) {
  const until = options.until ?? null;
  const processes = new Map(), memberships = [], inside = new Map(), holding = new Map();
  const lots = new Map(), lotOf = new Map(), seen = new Set(), named = new Set(), gaps = [], ties = [];
  const live = new Map(); // container -> Map "kind member" -> membership
  const poured = new Map(); // container -> the same, for what a process used since it was last filled
  const returns = new Map(); // process -> keys that come out of it
  const tie = options.tie || ((a, b) => compareText(a.eventID, b.eventID));
  const rank = ev => (ev.type === 'TransformationEvent' ? 1 : ev.action === 'ADD' ? 0 : 2);
  const list = events.map(ev => ({ ev, time: instant(ev.eventTime) }))
    .filter(x => until === null || x.time <= until)
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : rank(a.ev) - rank(b.ev) || tie(a.ev, b.ev)));

  const note = id => { if (id) { named.add(id); seen.add(keyOf(id)); } };
  const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  for (const { ev } of list) {
    if (ev.type !== 'TransformationEvent') continue;
    const id = processID(ev);
    if (!returns.has(id)) returns.set(id, new Set());
    for (const x of things(ev, 'output')) returns.get(id).add(x.key);
  }

  // Everything inside a container right now, through any depth. A serial is one
  // thing, but two cases on one pallet can each hold an amount of the same lot.
  function contents(container, from = live) {
    const visited = new Set([container]), found = [], queue = [container];
    for (const at of queue) {
      for (const m of from.get(at)?.values() || []) {
        if (m.serial && visited.has(m.member)) continue;
        found.push(m);
        if (!m.serial) continue;
        visited.add(m.member);
        queue.push(m.member);
      }
    }
    return found;
  }

  const kindOf = ev => (ev.type === 'AssociationEvent' ? 'attached' : 'packed');
  const packs = ev => (ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') && !!ev.parentID && ev.action !== 'OBSERVE';

  // Many systems store times to the minute, so one container can be emptied,
  // used and filled at the same instant. Put these events in the only order
  // that makes sense, and note it when there is more than one.
  function inOrder(group) {
    const loads = new Map(), used = new Map();
    for (const { ev } of group) {
      if (packs(ev) && ev.action === 'ADD') for (const x of things(ev, 'child')) push(loads, kindOf(ev) + ' ' + keyOf(ev.parentID), x);
    }
    if (!loads.size || group.length < 2) return group;
    for (const { ev } of group) {
      if (ev.type !== 'TransformationEvent') continue;
      for (const x of things(ev, 'input')) for (const key of [x.key, ...contents(x.key).map(m => m.member)]) used.set(key, ev.eventID);
    }
    const place = new Map(), tied = new Set();
    for (const { ev, time } of group) {
      if (!packs(ev)) continue;
      const container = keyOf(ev.parentID), kind = kindOf(ev), load = loads.get(kind + ' ' + container), children = things(ev, 'child');
      if (!load) continue;
      const old = [...(live.get(container)?.values() || [])].filter(m => m.kind === kind), all = ev.action === 'DELETE' && !children.length;
      const tie = (eventID, members) => {
        if (tied.has(kind + ' ' + container)) return;
        tied.add(kind + ' ' + container);
        ties.push({ eventID, time, container, members: members.map(({ key, serial, quantity, uom }) => ({ key, serial, quantity, uom })) });
      };
      if (used.has(container)) {
        if (!old.length) continue; // filled, used, and emptied on paper
        place.set(ev, ev.action === 'ADD' ? 1.2 : 1.1);
        const emptied = group.some(x => packs(x.ev) && x.ev.action === 'DELETE' && kindOf(x.ev) === kind && keyOf(x.ev.parentID) === container);
        tie(used.get(container), [...load, ...(emptied ? old.map(m => ({ ...m, key: m.member })) : [])]);
      } else if (all) {
        place.set(ev, -1);
        // Nothing was known inside. Was the new load put in, or taken out again?
        if (!old.length && !poured.get(container)?.size) tie(ev.eventID, load);
      } else if (ev.action === 'DELETE' && children.every(x => poured.get(container)?.has(kind + ' ' + x.key) || old.some(m => m.member === x.key &&
        (x.serial || (x.quantity !== null && x.uom === m.uom && x.quantity <= m.quantity))))) place.set(ev, -1);
    }
    return group.map(x => [place.get(x.ev) ?? rank(x.ev), x]).sort(([a], [b]) => a - b).map(([, x]) => x);
  }

  function change(ev, time) {
    const container = keyOf(ev.parentID), kind = kindOf(ev);
    if (!live.has(container)) live.set(container, new Map());
    const now = live.get(container), children = things(ev, 'child');
    const close = (slot, m) => { m.to = time; m.removedBy = ev.eventID; now.delete(slot); };
    const amount = (m, quantity) => { m.quantity = quantity; m.amounts.push({ time, quantity, eventID: ev.eventID }); };
    const spent = poured.get(container);
    const gap = member => {
      // Emptying a crate on paper after its contents went into a process.
      if (member === null ? spent?.size : spent?.has(kind + ' ' + member)) return;
      gaps.push({ eventID: ev.eventID, time, kind, container, member });
    };
    if (ev.action === 'ADD') {
      for (const child of children) {
        const slot = kind + ' ' + child.key, present = now.get(slot);
        spent?.clear();
        if (present) {
          // More of a lot joins what is already there.
          if (!child.serial) {
            amount(present, present.quantity === null || child.quantity === null || present.uom !== child.uom
              ? null : Number(addUp([present.quantity, child.quantity])));
          }
          continue;
        }
        const m = { container, member: child.key, kind, serial: child.serial, quantity: child.quantity, uom: child.uom,
          from: time, to: null, addedBy: ev.eventID, removedBy: null, amounts: [] };
        amount(m, child.quantity);
        now.set(slot, m);
        memberships.push(m);
        push(inside, container, m);
        push(holding, child.key, m);
      }
    } else if (ev.action === 'DELETE') {
      if (!children.length) {
        const all = [...now].filter(([, m]) => m.kind === kind);
        if (!all.length) gap(null);
        for (const [slot, m] of all) close(slot, m);
        // Emptied on record: used again, it no longer brings the old load.
        for (const [slot, m] of spent || []) if (m.kind === kind) spent.delete(slot);
      }
      for (const child of children) {
        const slot = kind + ' ' + child.key, m = now.get(slot);
        if (!m) {
          gap(child.key);
          const old = spent?.get(slot);
          if (old && !(child.quantity !== null && child.uom === old.uom && child.quantity < old.quantity)) spent.delete(slot);
          continue;
        }
        // Part of a lot leaves. Without both amounts nobody can say how much
        // stays, so the lot stays and its amount becomes unknown.
        if (!child.serial && (child.quantity === null || m.quantity === null || child.uom !== m.uom)) amount(m, null);
        else if (!child.serial && child.quantity < m.quantity) amount(m, Number(addUp([m.quantity, -child.quantity])));
        else {
          if (!child.serial && child.quantity > m.quantity) gap(child.key);
          close(slot, m);
        }
      }
    }
  }

  function lot(key, serial, eventID) {
    if (!lots.has(key)) lots.set(key, new Map());
    if (!lots.get(key).has(serial)) lots.get(key).set(serial, eventID);
    if (!lotOf.has(serial)) lotOf.set(serial, new Set());
    lotOf.get(serial).add(key);
  }

  const ordered = [];
  for (const x of list) {
    if (ordered.at(-1)?.[0].time === x.time) ordered.at(-1).push(x); else ordered.push([x]);
  }
  for (const group of ordered) for (const { ev, time } of inOrder(group)) {
    note(ev.parentID);
    for (const role of Object.keys(FIELDS)) for (const x of things(ev, role)) note(x.id);
    const made = ev.type === 'TransformationEvent' ? 'output' : ev.type === 'ObjectEvent' && ev.action === 'ADD' ? 'epc' : null;
    for (const role of ['epc', 'child', 'input', 'output']) {
      for (const x of things(ev, role)) {
        if (!x.serial) continue;
        const d = describe(x.id);
        if (d.lot) lot(d.lot, x.key, ev.eventID);
        if (role === made && d.item) {
          for (const number of lotNumbers(ev)) lot(keyOf(d.item + '/10/' + encodeURIComponent(number)), x.key, ev.eventID);
        }
      }
    }
    if (ev.type === 'TransformationEvent') {
      const id = processID(ev);
      if (!processes.has(id)) {
        processes.set(id, { id, transformationID: ev.transformationID ?? null, events: [], inputs: [], outputs: [], contents: [], back: new Map(), late: new Set() });
      }
      const p = processes.get(id), stamp = x => ({ ...x, eventID: ev.eventID, time });
      p.events.push({ eventID: ev.eventID, time });
      const inputs = things(ev, 'input');
      p.inputs.push(...inputs.map(stamp));
      p.outputs.push(...things(ev, 'output').map(stamp));
      for (const input of inputs) {
        // A drum can feed several batches: a container that is used again and
        // was not filled in between still brings what it brought before.
        let brought = contents(input.key);
        const again = !brought.length && (brought = contents(input.key, poured)).length > 0;
        for (const m of brought) {
          p.contents.push({ key: m.member, id: m.member, serial: m.serial, quantity: m.quantity, uom: m.uom,
            eventID: ev.eventID, time, container: input.key, addedBy: m.addedBy, membership: m, ...(again ? { again } : {}) });
          // What was used is no longer in the crate when the crate is filled
          // again. A container that comes out of the process keeps its contents.
          if (again || returns.get(id).has(input.key)) continue;
          const slot = m.kind + ' ' + m.member;
          m.to = time;
          m.removedBy = ev.eventID;
          live.get(m.container).delete(slot);
          if (!poured.has(m.container)) poured.set(m.container, new Map());
          poured.get(m.container).set(slot, m);
        }
      }
    } else if (packs(ev)) change(ev, time);
  }
  // What went into a process before it came out of it had been there before, for
  // example a product that came back for a repair. It is not a repair when the
  // process made it first and used some of it later. Nor is it one when the
  // goods had left and nothing shows them back: that process was written down
  // late, often at the end of the shift, and what left had the input in it.
  let sites = null, atHand = null;
  const siteOf = eventID => (sites ||= sitesOf(list.map(x => x.ev))).get(eventID) ?? null;
  for (const p of processes.values()) {
    const first = all => { const at = new Map(); for (const x of all) if (!(at.get(x.key)?.time <= x.time)) at.set(x.key, x); return at; };
    const used = first([...p.inputs, ...p.contents]);
    for (const [key, out] of first(p.outputs)) {
      const x = used.get(key);
      if (!(x?.time <= out.time)) continue;
      atHand ||= presence(list, { processes, holding, siteOf });
      if (carrier({ inside }, key) || atHand(p, x, out.time)) p.back.set(key, x.time); else p.late.add(key);
    }
  }

  const aliases = [], problems = [];
  for (const id of [...named].sort(compareText)) {
    const d = describe(id), near = d.problem || d.gs1 ? null : flaw(id);
    if (d.problem) problems.push({ id, reason: d.problem });
    // An address of a company that was meant to be a GS1 Digital Link.
    else if (near && !near.sure) problems.push({ id, reason: near.reason, own: near.own });
    else if (d.key !== id) aliases.push({ from: id, to: d.key });
  }
  return { processes, memberships, inside, holding, gaps, ties, lots, lotOf, seen, aliases, problems, siteOf };
}

// Could this thing, or this much of a lot, have been at hand when it went into
// the process? It could unless it had been used up or had left before. After a
// departure something has to show it back: a void, an arrival for the process
// or at its place, or another scan at that place. An arrival at another place
// shows it there, and what was sold, sent on or used of it there was theirs.
// What goes in after the first output may be the output, so only what went in
// up to then has to be there.
function presence(list, { processes, holding, siteOf }) {
  const trips = new Map(), taken = new Map(), made = new Map();
  const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  for (const p of processes.values()) {
    for (const x of [...p.inputs, ...p.contents]) if (!x.again) push(taken, x.key, { ...x, p });
    for (const x of p.outputs) push(made, x.key, { ...x, p });
  }
  const steps = new Map(list.map(({ ev }) => [ev.eventID, step(ev)]));
  for (const { ev, time } of list) {
    if (ev.type === 'TransformationEvent' || (ev.type === 'TransactionEvent' && ev.action === 'DELETE')) continue;
    const kind = steps.get(ev.eventID), { eventID } = ev;
    if (ev.type === 'ObjectEvent' && ev.action === 'ADD') for (const x of things(ev, 'epc')) push(made, x.key, { ...x, time, eventID, p: null });
    const way = LEAVES.has(kind) || SOLD.has(kind) ? 'out' : ARRIVES.has(kind) ? 'in' : kind === 'void_shipping' ? 'void' : AT_HAND.has(kind) ? 'here' : null;
    if (!way) continue;
    const trip = { eventID, time, way, kind, returned: ev.disposition !== undefined && name('Disp', ev.disposition) === 'returned' };
    for (const x of [...things(ev, 'epc'), ...things(ev, 'child')]) push(trips, x.key, { ...trip, quantity: x.quantity, uom: x.uom });
    if (ev.parentID) push(trips, keyOf(ev.parentID), { ...trip, quantity: 1, uom: null });
  }
  // The trips of a thing itself, and of every container that it was in.
  function tripsOf(key) {
    const own = trips.get(key) || [], named = new Set(own.map(x => x.eventID)), out = [...own], seen = new Set();
    const up = (m, from, to, line) => {
      for (const x of trips.get(m.container) || []) {
        if (named.has(x.eventID) || x.time < from || (to !== null && (x.way === 'in' ? x.time > to : x.time >= to))) continue;
        out.push({ ...x, quantity: quantityAt(line, x.time, x.way === 'in'), uom: line.uom });
      }
      for (const above of holding.get(m.container) || []) climb(above, from, to, line);
    };
    const climb = (m, from, to, line) => {
      const start = m.from > from ? m.from : from, end = m.to === null || (to !== null && to < m.to) ? to : m.to;
      if (end !== null && end < start) return;
      const slot = [m.container, m.member, m.addedBy, start, end, line.addedBy, line.container].join(' ');
      if (seen.has(slot)) return;
      seen.add(slot);
      up(m, start, end, line);
    };
    for (const m of holding.get(key) || []) climb(m, m.from, m.to, m);
    return out;
  }
  // Amounts of one unit, or null when one of them is not known in it.
  const sum = (all, uom) => (all.some(x => x.quantity === null || x.uom !== uom) ? null : Number(addUp([0, ...all.map(x => x.quantity)])));
  // Two steps can see the same goods, so the largest step counts.
  const most = (all, uom) => {
    const kinds = new Map();
    for (const x of all) push(kinds, x.kind, x);
    const sums = [...kinds.values()].map(one => sum(one, uom));
    return sums.includes(null) ? null : Math.max(0, ...sums);
  };
  // Added as decimals: 0.1 and 0.2 cover 0.3.
  const covers = (have, want) => Number(addUp([0, ...have])) >= Number(addUp([0, ...want]));
  return (p, x, first) => {
    const { key, time, serial, uom } = x, before = (taken.get(key) || []).filter(u => u.p !== p && u.time < time);
    const way = tripsOf(key), place = siteOf(x.eventID), rework = REWORK.has(steps.get(x.eventID));
    const away = t => t.way === 'in' && !t.returned && !rework && place !== null && ![null, place].includes(siteOf(t.eventID));
    if (serial) {
      if (before.some(u => !(made.get(key) || []).some(o => o.p !== p && o.time >= u.time && o.time <= time))) return false;
      const gone = way.filter(t => (t.way === 'out' && t.time < time) || (away(t) && t.time <= time));
      const back = t => t.way === 'void' || (t.way === 'in' && !away(t));
      const shown = t => back(t) || (t.way === 'here' && place !== null && siteOf(t.eventID) === place);
      // Out and back at one instant leaves it where it had been before.
      for (let end = null; ;) {
        const left = gone.filter(t => end === null || t.time < end).map(t => t.time);
        if (!left.length) return true;
        const last = left.reduce((a, b) => (a > b ? a : b));
        if (way.some(t => t.time > last && (end === null ? t.time <= time : t.time < end) && shown(t))) return true;
        if (!way.some(t => t.time === last && back(t))) return false;
        end = last;
      }
    }
    const outs = way.filter(t => t.way === 'out' && t.time < time), came = way.filter(t => t.way === 'in' && t.time <= time);
    if (!outs.length && !before.length && !came.some(away)) return true;
    const source = (made.get(key) || []).filter(o => o.p !== p && o.time <= time);
    const start = outs.length ? outs.map(t => t.time).reduce((a, b) => (a < b ? a : b)) : time;
    const later = came.filter(t => (source.length ? t.time >= start || away(t) : t.time > start));
    // Place -> what others received there, and with it what went on from there.
    const theirs = new Map();
    for (const t of later) if (away(t)) push(theirs, siteOf(t.eventID), t);
    const at = t => (theirs.get(siteOf(t.eventID))?.some(got => got.time <= t.time) ? siteOf(t.eventID) : null);
    const amounts = where => {
      const [some, uses] = [outs, before].map(list => list.filter(t => at(t) === where));
      return [most(some.filter(t => !SOLD.has(t.kind)), uom), most(some.filter(t => SOLD.has(t.kind)), uom), sum(uses, uom)];
    };
    const had = source.length ? sum(source, uom) : most(came.filter(t => t.time <= start), uom);
    const undone = sum(way.filter(t => t.way === 'void' && t.time <= time && at(t) === null), uom), back = most(later.filter(t => !away(t)), uom);
    const needed = sum([...p.inputs, ...p.contents].filter(y => y.key === key && y.time <= first && !y.again), uom);
    const [sent, ...ended] = amounts(null), others = [...theirs].map(([where, all]) => [most(all, uom), ...amounts(where)]);
    if ([had, undone, back, needed, sent, ...ended, ...others.flat()].includes(null)) return false;
    // What others received went out from here, even if nobody wrote that down.
    const truck = Math.max(sent, ...others.map(([got]) => got), others.reduce((n, [got, on]) => n + Math.max(0, got - on), 0));
    const still = Math.min(undone, truck), more = others.filter(([got, ...on]) => !covers([got], on));
    return covers([had, ...(covers([back, still], [truck]) ? [truck] : [still, back]), ...more.map(([got]) => got)],
      [truck, ...ended, needed, ...more.flatMap(([, ...on]) => on)]);
  };
}

// A pallet or a crate, as opposed to a product that parts were packed with. It
// goes round, and few people record that it came back empty.
function carrier({ inside }, key) {
  const { holds, scheme, item } = describe(key);
  return !item && holds !== 'no' && (holds === 'always' || scheme === 'grai' || (inside.get(key) || []).some(m => m.kind === 'packed'));
}

// What goes into a process at such a step is meant to end there. After
// decommissioning only the number is gone; the goods may get another one.
const scraps = ev => step(ev) === 'destroying' ||
  (ev.disposition !== undefined && ['destroyed', 'disposed'].includes(name('Disp', ev.disposition)));
const destroys = ev => step(ev) === 'decommissioning' || scraps(ev);

/**
 * What the root reaches, and from when on. A product that came back, went into
 * a process together with the root and came out of it again was not affected
 * before that process: neither its earlier scans nor what was made from it
 * earlier. Everything else counts from the start (EVER), because an input that
 * was written down late may have gone in before. follow(key) says whether to go
 * on from a thing, and follow(key, x) whether to count one of its uses.
 * from       Map key -> time; processes: Set of the processes that it went into
 */
const EVER = -(10n ** 30n);
function reaches(reading, root, follow = () => true) {
  const uses = new Map(), from = new Map([[root, EVER]]), processes = new Set(), queue = [root];
  for (const p of reading.processes.values()) {
    for (const x of [...p.inputs, ...p.contents]) if (follow(x.key, x)) { if (!uses.has(x.key)) uses.set(x.key, []); uses.get(x.key).push([p, x.time]); }
  }
  const lower = (key, time) => { if (!from.has(key) || time < from.get(key)) { from.set(key, time); queue.push(key); } };
  for (const key of queue) {
    if (!follow(key)) continue;
    const since = from.get(key);
    for (const serial of reading.lots.get(key)?.keys() || []) lower(serial, since);
    for (const [p, time] of uses.get(key) || []) {
      if (time < since || processes.has(p)) continue;
      processes.add(p);
      for (const out of p.outputs) lower(out.key, p.back.get(out.key) ?? EVER);
    }
  }
  return { from, processes };
}

// Two memberships met if their periods share a moment.
const met = (a, b) => (a.to === null || b.from < a.to) && (b.to === null || a.from < b.to);

// A scan at the instant of a removal no longer finds the thing inside.
const present = (m, time) => m.from <= time && (m.to === null || m.to > time);

// What was inside until that instant: goods arrive before they are unpacked. A
// container that the documents knew before arrived before it was filled again.
const wasInside = (reading, m, time) => (m.to === null || m.to >= time) &&
  (reading.inside.get(m.container)[0].from < time ? m.from < time : m.from <= time);
function quantityAt(m, time, arriving = false) {
  const now = m.amounts.findLast(x => x.time <= time)?.quantity ?? null, before = arriving && m.amounts.findLast(x => x.time < time);
  return before ? before.quantity : now;
}

module.exports = { LEAVES, ARRIVES, BEFORE_LEAVING, SOLD, GATES, AT_HAND, EVER, name, step, scraps, destroys, things, processID, lotNumbers, read, reaches, carrier, met, present, wasInside, quantityAt, addUp };
