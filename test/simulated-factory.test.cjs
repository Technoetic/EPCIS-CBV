'use strict';

// A small simulated factory. It keeps the true state of every product, lot and box, and separately writes down
// the EPCIS events that its scanners would have recorded. The reports see only the events and have to find the
// truth again. No module of this repository is used to work out the expected answers or to write identifiers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { blastRadius } = require('../kits/full/epcis/assurance.cjs');

// ---------- identifiers ----------

const PREFIX = '9521234';
function withCheckDigit(digits) {
  let sum = 0;
  for (let i = digits.length - 1, weight = 3; i >= 0; i--, weight = 4 - weight) sum += Number(digits[i]) * weight;
  return digits + (10 - sum % 10) % 10;
}
const gtin = item => withCheckDigit('0' + PREFIX + item);
const serialName = (item, serial) => ({ path: `/01/${gtin(item)}/21/${serial}`, urn: `urn:epc:id:sgtin:${PREFIX}.0${item}.${serial}` });
const lotName = (item, lot) => ({ path: `/01/${gtin(item)}/10/${lot}`, urn: `urn:epc:class:lgtin:${PREFIX}.0${item}.${lot}` });
const crateName = n => ({ path: `/8003/0${withCheckDigit(PREFIX + '00077')}C${n}`, urn: `urn:epc:id:grai:${PREFIX}.00077.C${n}` });
function boxName(n) {
  const serial = '0' + String(n).padStart(9, '0');
  return { path: '/00/' + withCheckDigit('0' + PREFIX + serial.slice(1)), urn: `urn:epc:id:sscc:${PREFIX}.${serial}` };
}
const web = name => 'https://id.gs1.org' + name.path;
const SPELLINGS = [web, web, name => name.urn, name => 'https://id.example.com' + name.path, name => web(name) + '?linkType=gs1:pip'];
const DOCK = 'https://id.gs1.org/414/' + withCheckDigit(PREFIX + '00010');

// The same seed gives the same factory on every machine (mulberry32).
function randomFrom(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// ---------- the factory ----------

// An amount that was loaded, left, and nobody wrote that down. Whoever reads the record takes it for one of the later
// departures if that is as much, or for the next ones if they are as much together. Several such loads, one after the
// other, read as one later departure of as much as they are together. Loose goods that were scanned twice read as double.
function readsAsOne(dock) {
  return dock.some((x, i) => {
    if (!x.lost) return false;
    const after = k => dock.slice(k + 1).filter(y => !y.lost).map(y => y.n);
    let sum = 0, loads = 0;
    const amounts = new Set([...after(i), ...after(i).map(n => (sum += n))]);
    return amounts.has(x.n) || amounts.has(x.n * x.scans) ||
      dock.some((y, k) => k >= i && y.lost && after(k).includes(loads += y.n * y.scans));
  });
}

class Factory {
  // A careless factory writes some departures in a way that only it can read, or not at all.
  constructor(seed, { careless = false } = {}) {
    this.seed = seed;
    this.random = randomFrom(seed);
    this.careless = careless;
    this.unreadable = 0;
    this.clock = Date.UTC(2026, 9, 1);
    this.events = [];
    this.count = 0;
    this.mixed = this.chance(0.6); // several spellings of one identifier in one document
    this.raws = [];
    this.serials = []; // { name, madeFrom, semi, where: 'here' | 'used' | 'left', box, holder, parts }
    this.lots = []; //    { name, madeFrom, semi, stock, left, sent, scannedTwice, dock }; dock: what the dock wrote down, in order
    this.crates = [0, 1, 2].map(n => this.container(crateName(n)));
    this.boxes = [...this.crates];
    this.newRaw();
    this.newRaw();
  }

  between(a, b) { return a + Math.floor(this.random() * (b - a + 1)); }
  pick(list) { return list[Math.floor(this.random() * list.length)]; }
  chance(p) { return this.random() < p; }
  spell(name) { return (this.mixed ? this.pick(SPELLINGS) : web)(name); }

  // ---------- what the scanners write ----------

  time() {
    this.clock += this.between(2, 40) * 60000;
    return new Date(this.clock).toISOString();
  }
  write(type, body) {
    const id = `urn:uuid:${this.seed.toString(16).padStart(8, '0')}-0000-4000-8000-${String(this.events.length).padStart(12, '0')}`;
    const event = { type, eventID: id, eventTime: this.time(), eventTimeZoneOffset: '+00:00', ...body };
    this.events.push(event);
    return event;
  }
  step(name) {
    if (!this.mixed || this.chance(0.7)) return name;
    return this.chance(0.7) ? 'https://ref.gs1.org/cbv/BizStep-' + name : 'cbv:BizStep-' + name;
  }
  amount(name, quantity, uom) { return { epcClass: this.spell(name), quantity, ...(uom ? { uom } : {}) }; }
  list(things, key) { return things.length ? { [key]: things.map(x => this.spell(x.name)) } : {}; }

  // ---------- what the people do ----------

  container(name) { return { name, serials: [], lots: [], boxes: [], outer: null, gone: false }; }
  newBox() {
    const box = this.container(boxName(this.boxes.length));
    this.boxes.push(box);
    return box;
  }
  newRaw() {
    const raw = { name: lotName('90' + this.pick(['1', '2', '3']) + '01', 'R' + ++this.count), used: false };
    this.raws.push(raw);
    if (this.chance(0.5)) this.write('ObjectEvent', { action: 'OBSERVE', bizStep: this.step('receiving'), quantityList: [this.amount(raw.name, 500, 'KGM')] });
    return raw;
  }

  isLoose(s) { return s.where === 'here' && !s.box && !s.holder; }
  isEmpty(box) { return !box.serials.length && !box.lots.length && !box.boxes.length; }
  outerBoxes() { return this.boxes.filter(b => !b.outer && !b.gone && !this.isEmpty(b)); }
  serialsIn(box) { return [...box.serials, ...box.boxes.flatMap(b => this.serialsIn(b))]; }
  lotsIn(box) { return [...box.lots, ...box.boxes.flatMap(b => this.lotsIn(b))]; }
  withParts(s) { return [s, ...s.parts.flatMap(p => this.withParts(p))]; }

  make() {
    const semi = this.chance(0.35);
    const madeFrom = new Set();
    const used = { epcs: [], amounts: [] };
    for (let i = this.between(1, 3); i--;) {
      const raw = this.chance(0.8) ? this.pick(this.raws) : this.newRaw();
      if (madeFrom.has(raw)) continue;
      raw.used = true;
      madeFrom.add(raw);
      used.amounts.push(this.amount(raw.name, this.between(1, 50), 'KGM'));
    }
    const useUp = part => {
      part.where = 'used';
      part.madeFrom.forEach(raw => madeFrom.add(raw));
    };
    if (!semi) {
      // A whole crate of parts is poured in: only the crate is scanned.
      const crate = this.outerBoxes().find(b => !b.lots.length && !b.boxes.length && b.serials.every(s => s.semi));
      if (crate && this.chance(0.6)) {
        used.epcs.push(this.spell(crate.name));
        for (const part of crate.serials.splice(0)) { useUp(part); part.box = null; }
      }
      for (const part of this.serials.filter(s => s.semi && this.isLoose(s)).slice(0, this.between(0, 2))) {
        useUp(part);
        used.epcs.push(this.spell(part.name));
      }
      const lot = this.lots.find(l => l.semi && l.stock > 0);
      if (lot && this.chance(0.5)) {
        const n = this.between(1, lot.stock);
        lot.stock -= n;
        lot.madeFrom.forEach(raw => madeFrom.add(raw));
        used.amounts.push(this.amount(lot.name, n));
      }
    }

    const item = (semi ? '20' : '10') + this.between(100, 102);
    const made = {};
    if (this.chance(0.35)) {
      const lot = { name: lotName(item, 'L' + ++this.count), madeFrom, semi, stock: this.between(5, 200), left: 0, sent: [], scannedTwice: false, dock: [] };
      this.lots.push(lot);
      made.outputQuantityList = [this.amount(lot.name, lot.stock)];
    } else {
      const serials = Array.from({ length: this.between(1, 6) }, () => ({
        name: serialName(item, 'S' + ++this.count), madeFrom, semi, where: 'here', box: null, holder: null, parts: [],
      }));
      this.serials.push(...serials);
      made.outputEPCList = serials.map(s => this.spell(s.name));
    }
    const input = {
      ...(used.epcs.length ? { inputEPCList: used.epcs } : {}),
      ...(used.amounts.length ? { inputQuantityList: used.amounts } : {}),
    };
    const bizStep = this.step('commissioning');
    if (this.chance(0.3)) { // the start and the end of one process, recorded separately
      const transformationID = `https://example.com/process/${this.seed}-${++this.count}`;
      this.write('TransformationEvent', { transformationID, ...input, bizStep });
      if (this.chance(0.3)) this.inspect();
      this.write('TransformationEvent', { transformationID, ...made, bizStep });
    } else {
      this.write('TransformationEvent', { ...input, ...made, bizStep });
    }
  }

  inspect() {
    this.write('ObjectEvent', { action: 'OBSERVE', bizStep: this.step('inspecting'), quantityList: [this.amount(this.pick(this.raws).name, 1, 'KGM')] });
  }

  assemble() {
    const product = this.serials.find(s => !s.semi && this.isLoose(s));
    const part = this.serials.find(s => s.semi && this.isLoose(s));
    if (!product || !part) return;
    product.parts.push(part);
    part.holder = product;
    this.write('AssociationEvent', { action: 'ADD', parentID: this.spell(product.name), ...this.list([part], 'childEPCs'), bizStep: this.step('assembling') });
  }

  pack() {
    const semi = this.chance(0.3);
    const serials = this.serials.filter(s => s.semi === semi && this.isLoose(s)).slice(0, this.between(1, 6));
    const lot = !semi && this.chance(0.4) ? this.lots.find(l => !l.semi && l.stock > 0) : null;
    if (!serials.length && !lot) return;
    const crate = this.crates.find(c => this.isEmpty(c) && !c.outer && !c.gone); // used again and again
    const box = crate && this.chance(semi ? 0.9 : 0.4) ? crate : this.newBox();
    for (const s of serials) { s.box = box; box.serials.push(s); }
    const amounts = {};
    if (lot) {
      const n = this.between(1, lot.stock);
      lot.stock -= n;
      box.lots.push({ lot, n });
      amounts.childQuantityList = [this.amount(lot.name, n)];
    }
    this.write('AggregationEvent', { action: 'ADD', parentID: this.spell(box.name), ...this.list(serials, 'childEPCs'), ...amounts, bizStep: this.step('packing') });
  }

  palletize() {
    const boxes = this.outerBoxes().filter(b => !b.boxes.length && !b.serials.some(s => s.semi)).slice(0, this.between(1, 3));
    if (!boxes.length) return;
    const pallet = this.newBox();
    for (const b of boxes) { b.outer = pallet; pallet.boxes.push(b); }
    this.write('AggregationEvent', { action: 'ADD', parentID: this.spell(pallet.name), ...this.list(boxes, 'childEPCs'), bizStep: this.step('packing') });
  }

  unpack() {
    const candidates = this.outerBoxes();
    if (!candidates.length) return;
    const box = this.pick(candidates);
    let children = {};
    if (box.lots.length || this.chance(0.5)) { // everything out, and nobody lists what it was
      box.serials.splice(0).forEach(s => { s.box = null; });
      box.boxes.splice(0).forEach(b => { b.outer = null; });
      box.lots.splice(0).forEach(({ lot, n }) => { lot.stock += n; });
    } else {
      const serials = box.serials.splice(0, this.between(1, 2));
      const boxes = serials.length ? [] : box.boxes.splice(0, 1);
      serials.forEach(s => { s.box = null; });
      boxes.forEach(b => { b.outer = null; });
      children = this.list([...serials, ...boxes], 'childEPCs');
    }
    this.write('AggregationEvent', { action: 'DELETE', parentID: this.spell(box.name), ...children, bizStep: this.step('unpacking') });
  }

  ship() {
    const boxes = this.outerBoxes().filter(b => !this.serialsIn(b).some(s => s.semi)).slice(0, this.between(1, 2));
    const loose = this.serials.filter(s => !s.semi && this.isLoose(s)).slice(0, this.between(1, 4));
    const lot = this.lots.find(l => !l.semi && l.stock > 0);
    const how = this.random();
    let scanned = [], goods = [], amounts = [], byAmount = null;
    if (how < 0.55 && boxes.length) {
      scanned = boxes;
      goods = boxes.flatMap(b => this.serialsIn(b));
      amounts = boxes.flatMap(b => this.lotsIn(b));
    } else if (how < 0.8 && loose.length) {
      scanned = goods = loose;
    } else if (lot) {
      byAmount = { lot, n: this.between(1, lot.stock) };
      lot.stock -= byAmount.n;
      amounts = [byAmount];
    } else return;

    const what = () => ({ ...this.list(scanned, 'epcList'), ...(byAmount ? { quantityList: [this.amount(lot.name, byAmount.n)] } : {}) });
    const scan = more => this.write('ObjectEvent', { action: 'OBSERVE', ...more, ...what(), readPoint: { id: DOCK } });
    const leave = list => {
      list.flatMap(s => this.withParts(s)).forEach(s => { s.where = 'left'; });
      amounts.forEach(({ lot: l, n }) => { l.left += n; });
      boxes.forEach(b => { b.gone ||= scanned.includes(b); });
    };
    const stay = () => { if (byAmount) lot.stock += byAmount.n; };

    const noted = more => amounts.forEach(({ lot: l, n }) => { l.dock.push({ n, ...more }); });
    const loaded = this.chance(0.25);
    if (loaded) scan({ bizStep: this.step('loading') });
    if (this.careless && this.chance(0.25)) {
      this.unreadable++;
      const kind = this.between(1, 3);
      if (kind === 1) scan({ bizStep: 'https://example.com/steps/truck-out' }); // a private word for shipping
      if (kind === 2) scan({}); // no business step at all
      if (kind === 3) { // loaded, and nobody scanned the departure
        scan({ bizStep: this.step('loading') });
        noted({ lost: true, scans: loaded && byAmount ? 2 : 1 }); // the same box twice is one load
      }
      leave(goods);
      return;
    }

    const step = this.pick(['shipping', 'shipping', 'departing', 'consigning']);
    const event = scan({ bizStep: this.step(step), disposition: 'in_transit' });
    noted({});
    const next = this.random();
    if (next < 0.08) { // the whole shipment is taken back
      scan({ bizStep: this.step('void_shipping') });
      return stay();
    }
    if (next < 0.16 && scanned === loose && goods.length > 1) { // some of it stayed after all
      const back = goods.slice(0, this.between(1, goods.length - 1));
      this.write('ObjectEvent', { action: 'OBSERVE', bizStep: this.step('void_shipping'), ...this.list(back, 'epcList'), readPoint: { id: DOCK } });
      return leave(goods.slice(back.length));
    }
    if (next < 0.24) { // the scan itself was a mistake
      this.events.push({ ...event, errorDeclaration: { declarationTime: this.time(), reason: 'https://ref.gs1.org/cbv/ER-did_not_occur' } });
      return stay();
    }
    leave(goods);
    if (byAmount) lot.sent.push(byAmount.n);
    if (this.chance(0.2)) { // the gate scans what the dock has already scanned
      scan({ bizStep: this.step(step === 'shipping' ? 'departing' : 'shipping') });
      if (byAmount) lot.scannedTwice = true; // nobody can say whether that is the same amount or a second one
    }
    if (scanned === boxes && this.chance(0.4)) {
      this.write('ObjectEvent', { action: 'OBSERVE', bizStep: this.step(this.pick(['receiving', 'arriving', 'accepting'])), ...this.list(boxes, 'epcList') });
      for (const b of this.chance(0.5) ? boxes : []) {
        this.write('AggregationEvent', { action: 'DELETE', parentID: this.spell(b.name), bizStep: this.step('unpacking') });
      }
    }
  }

  run(size) {
    const day = [['make', 5], ['pack', 4], ['ship', 3], ['palletize', 1.5], ['unpack', 1.2], ['assemble', 1], ['inspect', 1]];
    const total = day.reduce((sum, [, weight]) => sum + weight, 0);
    while (this.events.length < size) {
      let x = this.random() * total;
      this[day.find(([, weight]) => (x -= weight) <= 0)[0]]();
    }
    return this;
  }

  // ---------- what the reports get, and what is true ----------

  document() {
    const eventList = [...this.events]; // the order in a file says nothing
    for (let i = eventList.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [eventList[i], eventList[j]] = [eventList[j], eventList[i]];
    }
    return {
      '@context': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld'], type: 'EPCISDocument', schemaVersion: '2.0',
      creationDate: '2026-12-01T00:00:00.000Z', epcisBody: { eventList },
    };
  }
  truth(root) {
    const affected = list => list.filter(x => x.madeFrom.has(root));
    return {
      produced: affected(this.serials).map(s => web(s.name)).sort(),
      shipped: affected(this.serials).filter(s => s.where === 'left').map(s => web(s.name)).sort(),
      lotsMade: affected(this.lots).map(l => web(l.name)).sort(),
      // Two scans of the same amount of a lot: nobody can say from the record whether that is one load or two.
      lots: affected(this.lots).filter(l => l.left).map(l => ({ id: web(l.name), n: l.left,
        unclear: l.scannedTwice || new Set(l.sent).size < l.sent.length, readsAsOne: readsAsOne(l.dock) }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
  }
  names() { return [...this.raws, ...this.serials, ...this.lots, ...this.boxes].map(x => x.name); }
}

// ---------- the comparison ----------

function simulate(seed, options) {
  const factory = new Factory(seed, options).run(12 + seed % 6 * 14);
  const used = factory.raws.filter(r => r.used);
  const root = factory.pick(used.length ? used : factory.raws);
  const byUrn = new Map(factory.names().map(name => [name.urn, web(name)]));
  const plain = id => byUrn.get(id) || id.replace(/^https?:\/\/[^/]+/, 'https://id.gs1.org').replace(/\?.*$/, '');
  const documents = [factory.document()];
  return { factory, root, truth: factory.truth(root), plain, documents, start: factory.pick([web(root.name), root.name.urn]) };
}

// Null when the answer is the truth, otherwise what differs.
function difference({ truth, plain }, report) {
  const list = ids => [...new Set(ids.map(plain))].sort();
  const lots = report.lots.filter(l => l.shipped.length)
    .map(l => ({ id: plain(l.id), n: l.shipped.reduce((sum, q) => sum + q.quantity, 0) })).sort((a, b) => (a.id < b.id ? -1 : 1));
  const expected = truth.lots.map(({ id, n, unclear }, i) => ({ id, n: unclear && lots[i]?.id === id ? lots[i].n : n }));
  const said = JSON.stringify({ produced: list(report.produced), shipped: list(report.shipped), lots });
  const real = JSON.stringify({ produced: truth.produced, shipped: truth.shipped, lots: expected });
  return said === real ? null : `\n said ${said}\n true ${real}`;
}

test('careful records: trace finds exactly what left, and asks only about amounts that were scanned twice', () => {
  let shipped = 0, lots = 0, asked = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const run = simulate(seed);
    const report = trace(history(run.documents), run.start, undefined, {});
    assert.equal(difference(run, report), null, 'seed ' + seed);
    const unclear = new Set(run.truth.lots.filter(l => l.unclear).map(l => l.id));
    for (const alert of report.alerts) {
      assert.equal(alert.reason, 'LOT_MAY_BE_COUNTED_TWICE', 'seed ' + seed);
      for (const id of [alert.id, ...(alert.examples || []).map(x => x.id)]) if (id) assert.ok(unclear.has(run.plain(id)), `seed ${seed}: ${id}`);
    }
    assert.equal(report.reviewRequired, report.alerts.length > 0);
    asked += report.reviewRequired;
    shipped += run.truth.shipped.length;
    lots += run.truth.lots.length;
  }
  assert.ok(shipped > 300 && lots > 60, `too little to compare: ${shipped} products, ${lots} lots`);
  assert.ok(asked < 30, `asked in ${asked} of 300 histories`);
});

test('records that only their author can read: the answer is right or it says why it may not be', () => {
  let unreadable = 0, incomplete = 0, silent = 0;
  for (let seed = 1001; seed <= 1200; seed++) {
    const run = simulate(seed, { careless: true });
    const report = trace(history(run.documents), run.start, undefined, {});
    const wrong = difference(run, report);
    // One gap stays silent, and docs/results.md says so: 8 loaded without a departure, and 8 others that did depart,
    // in one piece or in the next departures together.
    const same = run.truth.lots.some(l => l.readsAsOne);
    if (wrong && !same) assert.ok(report.reviewRequired && report.alerts.length, `seed ${seed}: a silent gap${wrong}`);
    silent += wrong !== null && !report.reviewRequired;
    if (!run.factory.unreadable) assert.equal(wrong, null, 'seed ' + seed);
    unreadable += run.factory.unreadable > 0;
    incomplete += wrong !== null;
  }
  assert.ok(unreadable > 60 && incomplete > 20, `too little to compare: ${unreadable} unreadable, ${incomplete} incomplete`);
  assert.ok(silent < 3, `${silent} silent`);
});

test('blast radius: everything made from the lot is found, and nothing else is called made from it', () => {
  for (let seed = 2001; seed <= 2150; seed++) {
    const run = simulate(seed);
    const report = blastRadius(run.documents, { root: run.start, budget: 5000 });
    const material = [...new Set(report.affected.filter(x => x.relation === 'material').map(x => run.plain(x.id)))].sort();
    assert.deepEqual(material, [...run.truth.produced, ...run.truth.lotsMade].sort(), 'seed ' + seed);
  }
});
