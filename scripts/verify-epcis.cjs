'use strict';

// Restricted to the disposable Full database created by verify-postgres.cjs.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { database, parseDatabase } = require('../kits/full/epcis/postgres.cjs');
const { listen } = require('../kits/full/epcis/http.cjs');
const { compile } = require('../kits/full/epcis/query.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');

const example = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'kits/full/examples/epcis', name + '.json'), 'utf8'));
const r7 = example('r7'), fix = example('r7-correction'), links = example('links');
const list = doc => doc.epcisBody.eventList;
const results = doc => doc.epcisBody.queryResults.resultsBody.eventList;
const [first, pallet, pack, unbox, inspection, shipping] = list(r7);
const root = first.inputQuantityList[0].epcClass;
const [a, b] = first.outputEPCList;
const [p] = pallet.epcList;
const doc = (...events) => ({ ...r7, epcisBody: { eventList: events } });
const lit = value => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
const app = "SET LOCAL ROLE mes_app_rw; SET LOCAL app.plant_id='10';\n";
const capture = (d, policy = 'rollback') => `SELECT inserted,replayed,declared,rejected FROM trace.capture_epcis(10,${lit(d)},'${policy}');\n`;
const readback = query => `SELECT trace.query_epcis(10,${lit(query)}) #> '{epcisBody,queryResults,resultsBody,eventList}';\n`;

function verifyExchange({ exec, checks, linesOf }) {
  function run(sql, fail = false) {
    const r = exec({ sql: 'BEGIN;\n' + app + sql + '\nROLLBACK;', expectFail: fail });
    return fail ? r.stderr : linesOf(r.stdout);
  }
  const seed = capture(r7);
  const replay = structuredClone(r7);
  list(replay).reverse().forEach(e => { e.recordTime = '2011-01-01T00:00:00Z'; });
  const received = run(seed + capture(replay) + capture(links) + capture(example('cold-chain')) +
    "SELECT count(*),count(DISTINCT event->>'type'),bool_and(recorded_at > '2011-01-01') FROM trace.epcis_history;" +
    'SELECT trace.export_epcis(10);');
  assert.deepEqual(received.slice(0, 5), ['8|0|0|0', '0|8|0|0', '4|0|0|0', '1|0|0|0', '13|5|t']);
  const exported = JSON.parse(received[5]);
  assert.equal(exported['@context'][1].ext, example('cold-chain')['@context'][1].ext);
  const cold = list(exported).find(e => e.sensorElementList);
  const { recordTime, ...original } = cold;
  assert.ok(recordTime.endsWith('Z'));
  assert.deepEqual(original, list(example('cold-chain'))[0]);
  assert.deepEqual(trace(history([exported]), root).shipped, [a]);
  checks.push('full.26_epcis_five_types_record_clock_and_extension_roundtrip');

  const filters = [example('r7-query'), { MATCH_epcClass: [root] }, { MATCH_anyEPC: [a] }, { MATCH_anyEPC: [b] },
    { MATCH_anyEPC: [p] }, { MATCH_epc: [p] }, { MATCH_parentID: [p] }, { MATCH_outputEPC: [b] },
    { MATCH_inputEPCClass: [root] }, { EQ_action: ['ADD', 'DELETE'] }, { EQ_bizStep: ['https://ref.gs1.org/cbv/BizStep-shipping'] },
    { EQ_readPoint: [shipping.readPoint.id] }, { GE_eventTime: shipping.eventTime, LT_eventTime: list(r7)[6].eventTime }];
  const data = run(seed + filters.map(readback).join('')).slice(1).map(s => JSON.parse(s).map(e => e.eventID));
  assert.deepEqual(data.map(x => x.length), [1, 0, 3, 4, 6, 3, 3, 1, 1, 4, 1, 1, 1]);
  filters.forEach((q, i) => assert.deepEqual(data[i], compile(q)(list(r7)).map(e => e.eventID)));
  assert.match(run(readback({ MATCH_anyEpc: [p] }), true), /Unsupported query/);
  assert.deepEqual(run(seed + `WITH boundary AS (SELECT min(recorded_at) AS t FROM trace.epcis_history)
    SELECT jsonb_array_length(trace.query_epcis(10,jsonb_build_object('GE_recordTime',trace.epcis_utc(t)))
        #> '{epcisBody,queryResults,resultsBody,eventList}'),
        jsonb_array_length(trace.query_epcis(10,jsonb_build_object('LT_recordTime',trace.epcis_utc(t)))
        #> '{epcisBody,queryResults,resultsBody,eventList}') FROM boundary;`), ['8|0|0|0', '8|0']);
  checks.push('full.27_epcis_exact_match_roles_and_half_open_windows');

  const corrected = run(seed + capture(fix) + capture(fix) + seed +
    readback({ EQ_bizStep: ['shipping'] }) + 'SELECT trace.export_epcis(10,true);' +
    'SELECT count(*) FROM trace.epcis_corrections;');
  assert.deepEqual(corrected.slice(0, 4), ['8|0|0|0', '1|0|1|0', '0|2|0|0', '0|8|0|0']);
  const shippingHistory = JSON.parse(corrected[4]);
  assert.equal(shippingHistory.length, 3);
  assert.equal(shippingHistory.filter(e => e.eventID === shipping.eventID).length, 2);
  assert.equal(shippingHistory.filter(e => e.errorDeclaration).length, 1);
  assert.equal(corrected[6], '1');
  const snapshot = trace(history([JSON.parse(corrected[5])]), root);
  assert.equal(snapshot.shipments.length, 1);
  assert.equal(snapshot.shipments[0].readPoint, list(fix)[1].readPoint.id);
  const cyclic = structuredClone(list(fix)[1]);
  cyclic.errorDeclaration = { ...list(fix)[0].errorDeclaration, correctiveEventIDs: [shipping.eventID] };
  assert.match(run(seed + capture(fix) + capture(doc(cyclic)), true), /Cyclic/);
  assert.match(run(capture(fix), true), /Capture original/);
  assert.match(run(seed + capture(doc(list(fix)[0])), true), /Missing corrective/);
  assert.match(run(seed + capture(doc({ ...shipping, action: 'ADD' })), true), /different body/);
  const changed = structuredClone(fix);
  list(changed)[0].errorDeclaration.reason = 'did_not_occur';
  assert.match(run(seed + capture(fix) + capture(changed), true), /replace an error declaration/);
  checks.push('full.28_epcis_correction_assertion_and_effective_history');

  const bindings = { [root]: '019b21c0-0002-7000-8000-000000000001', [a]: '019b21c0-0009-7000-8000-000000000001',
    [b]: '019b21c0-0009-7000-8000-000000000002' };
  const bind = `SELECT * FROM trace.capture_transformations(10,${lit(doc(first))},${lit(bindings)});`;
  const legacy = "SELECT jsonb_array_length(trace.export_transformations(10) #> '{epcisBody,eventList}');";
  assert.deepEqual(run(seed + legacy + bind + bind + legacy + 'SELECT count(*) FROM trace.epcis_materials;' +
    "SET LOCAL ROLE qa_recall_ro; SELECT count(*) FROM trace.epcis_history; SET LOCAL app.plant_id='20';" +
    "SELECT count(*) FROM trace.epcis_history; SELECT count(*) FROM trace.epcis_materials;"),
  ['8|0|0|0', '0', '0|1|0', '0|1|0', '1', '3', '8', '0', '0']);
  assert.match(run("SET LOCAL app.plant_id='20';" + seed, true), /plant scope/);
  assert.match(run("SET LOCAL app.plant_id='20';" + readback({}), true), /plant scope/);
  assert.match(run('SET LOCAL ROLE qa_recall_ro;' + seed, true), /permission denied/);
  assert.match(run('UPDATE trace.epcis_events SET body=NULL;', true), /permission denied/);
  checks.push('full.29_epcis_plant_scope_and_explicit_legacy_binding');

  const partial = [{ ...first, transformationID: 'urn:example:job' }, { ...first, transformationID: 'urn:example:job', eventID: 'urn:example:output' }];
  delete partial[0].outputEPCList;
  delete partial[1].inputQuantityList;
  const bad = [ { ...shipping, epcList: [p.slice(0, -1) + '8'] }, { ...first, action: 'ADD' },
    { ...first, inputQuantityList: [{ epcClass: root, quantity: 0.1 }] }, { ...pack, childEPCs: [] },
    { ...inspection, persistentDisposition: { set: ['active'], unset: ['active'] } },
    { ...shipping, bizStep: 'manufacturing' }, { ...list(links)[0], parentID: null },
    { ...list(links)[1], bizTransactionList: [] }, { ...shipping, eventTime: '2026-02-29T00:00:00Z' } ];
  const measured = structuredClone(list(example('cold-chain'))[0]);
  delete measured['ext:laneCode'];
  const meta = measured.sensorElementList[0].sensorMetadata;
  meta.startTime = meta.endTime;
  bad.push(measured);
  const mixed = doc(...partial, ...bad, { ...unbox, childEPCs: [] });
  assert.deepEqual(run(capture(mixed, 'proceed') + 'SELECT count(*) FROM trace.epcis_events;'),
    ['3|0|0|' + bad.length, '3']);
  assert.match(run(capture(mixed), true), /check digit/);
  assert.match(run(capture(fix, 'proceed'), true), /require rollback/);
  assert.match(run(capture({ ...r7, '@context': ['https://example.org/foreign'] }), true), /envelope/);
  checks.push('full.30_epcis_partial_transformations_delete_all_and_rejections');
}

async function verifyHttp(config, checks) {
  assert.match(parseDatabase(config.db).db, /^pgtrace_full_[0-9a-f]{8}$/);
  const store = database({ ...config, plant: 10 });
  const other = database({ ...config, plant: 20 });
  const token = randomBytes(32).toString('hex'), reader = randomBytes(32).toString('hex');
  let now = Date.now();
  const server = await listen(store, { token, readToken: reader, now: () => now });
  let base = 'http://127.0.0.1:' + server.address().port;
  const request = async (path, { key = token, body, headers, method = body ? 'POST' : 'GET' } = {}) => {
    const url = new URL(path, base);
    assert.equal(url.origin, base);
    const response = await fetch(url, {
      method, body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers },
      redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    return { status: response.status, data: text && JSON.parse(text), headers: response.headers };
  };
  const submit = async (body, policy = 'rollback') => {
    const accepted = await request('/capture', { body, headers: { 'GS1-Capture-Error-Behaviour': policy } });
    assert.equal(accepted.status, 202);
    const location = accepted.headers.get('location');
    assert.ok(location.startsWith(base + '/capture/'));
    for (let i = 0; i < 200; i++) {
      const result = await request(location);
      assert.equal(result.status, 200);
      if (!result.data.running) return result.data;
      await delay(40);
    }
    throw Error('Capture job timeout');
  };
  const next = response => /<([^>]+)>; rel="next"/.exec(response.headers.get('link'))?.[1];
  const standalone = e => ({ '@context': r7['@context'], ...e });
  try {
    assert.equal((await request('/events', { key: 'invalid' })).status, 401);
    assert.equal((await request('/capture', { key: reader, body: r7 })).status, 403);
    const options = await request('/capture', { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('GS1-EPCIS-Capture-Limit'), '1000');
    assert.equal((await request('/events', { headers: { Accept: 'application/xml' } })).status, 406);
    assert.equal((await request('/events', { body: {}, headers: { 'Content-Type': 'text/xml' } })).status, 415);
    assert.equal((await request('/events?x=' + 'q'.repeat(8200))).status, 414);
    assert.equal((await request('/capture', { body: { value: 'a'.repeat(4 * 1024 * 1024) } })).status, 413);
    const concurrent = await Promise.all([submit(r7), submit(r7)]);
    assert.ok(concurrent.every(j => j.success));
    assert.deepEqual(concurrent.map(j => j.counts.inserted).sort(), [0, 8]);
    assert.deepEqual(concurrent.map(j => j.counts.replayed).sort(), [0, 8]);
    assert.equal(results(await other.query({ MATCH_anyEPC: [p] })).length, 0);
    assert.equal((await request('/events?plant=20')).status, 400);
    checks.push('full.31_epcis_http_limits_auth_and_concurrent_capture');

    const page = await request('/events?perPage=3');
    assert.equal(page.status, 200);
    const ids = r => results(r.data).map(e => e.eventID);
    const link = next(page);
    assert.ok(link && page.headers.get('GS1-Next-Page-Token-Expires'));
    assert.equal((await request(link, { key: reader })).status, 400);
    const inserted = await request('/events', { body: standalone(list(links)[0]) });
    assert.equal(inserted.status, 201);
    assert.deepEqual(ids(await request(inserted.headers.get('location'))), [list(links)[0].eventID]);
    const middle = await request(link);
    assert.deepEqual((await request(link)).data, middle.data);
    const last = await request(next(middle));
    assert.equal(next(last), undefined);
    assert.deepEqual([...ids(page), ...ids(middle), ...ids(last)], list(r7).map(e => e.eventID));
    now += 60001;
    assert.equal((await request(link)).status, 400);
    assert.equal(ids(await request('/events', { key: reader })).length, 9);
    checks.push('full.32_epcis_http_snapshot_pagination_retry_and_expiry');

    const named = { name: 'R7-transform', query: example('r7-query') };
    const created = await request('/queries', { body: named });
    assert.equal(created.status, 201);
    assert.equal((await request('/queries', { body: named })).status, 409);
    const location = created.headers.get('location');
    assert.deepEqual((await request(location)).data, named);
    assert.deepEqual(ids(await request(location + '/events')), [first.eventID]);
    const params = new URLSearchParams({ MATCH_anyEPCClass: root, GE_eventTime: first.eventTime, LT_eventTime: pallet.eventTime });
    assert.deepEqual(ids(await request('/events?' + params)), [first.eventID]);
    assert.equal((await request(location, { method: 'DELETE' })).status, 204);
    assert.equal((await request(location)).status, 404);
    assert.equal((await request('/events', { body: standalone({ ...shipping, action: 'ADD' }) })).status, 409);
    assert.deepEqual((await submit(fix)).counts, { inserted: 1, replayed: 0, declared: 1, rejected: 0 });
    const rows = results((await request('/events/' + encodeURIComponent(shipping.eventID))).data);
    assert.equal(rows.length, 2);
    assert.equal(rows.filter(e => e.errorDeclaration).length, 1);
    assert.equal((await request('/events?EXISTS_errorDeclaration=1')).data.epcisBody.queryResults.resultsBody.eventList.length, 1);
    checks.push('full.33_epcis_http_named_query_and_correction_history');

    const valid = list(links)[1];
    const mixed = doc(valid, { ...pack, childEPCs: [] }, { ...shipping, action: 'DELETE' });
    const rollback = await submit(mixed);
    assert.equal(rollback.success, false);
    assert.equal(results(await store.query({ EQ_eventID: [valid.eventID] })).length, 0);
    const dbRollback = await submit(doc(valid, { ...shipping, action: 'DELETE' }));
    assert.equal(dbRollback.success, false);
    assert.equal(results(await store.query({ EQ_eventID: [valid.eventID] })).length, 0);
    const proceed = await submit(mixed, 'proceed');
    assert.equal(proceed.success, false);
    assert.deepEqual(proceed.counts, { inserted: 1, replayed: 0, declared: 0, rejected: 2 });
    assert.match(proceed.errors[0].detail, /eventList\[1\]/);
    assert.match(proceed.errors[1].detail, /eventList\[2\]/);
    assert.equal((await submit(mixed, 'proceed')).counts.replayed, 1);
    const view = trace(history([await store.query({})]), root);
    assert.deepEqual(view.counts, { produced: 2, producedLots: 0, shipped: 1, shippedLots: 0,
      received: 1, receivedLots: 0, nonConformant: 1 });
    assert.deepEqual(view.packaging, [{ parent: p, members: [] }]);
    checks.push('full.34_epcis_http_rollback_proceed_and_recall');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  // Reuse the client against a second plant. Only this service enforces the
  // stricter vocabulary profile, including single-event POSTs and async jobs.
  const strict = await listen(other, { token, cbv: 'compliant' });
  base = 'http://127.0.0.1:' + strict.address().port;
  try {
    const fixture = key => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'kits/full/examples/cbv', key + '.json'), 'utf8'));
    const valid = list(fixture('xyz'))[0], wrong = list(fixture('temp'))[0];
    wrong.sensorElementList[0].sensorReport[0].uom = 'KGM';
    const bad = await request('/events', { body: standalone(wrong), headers: { 'X-CBV-Profile': 'off' } });
    assert.equal(bad.status, 400);
    assert.match(bad.data.detail, /UnitMismatch/);
    const mixed = doc(valid, wrong);
    assert.equal((await submit(mixed)).success, false);
    const query = { EQ_eventID: [valid.eventID, wrong.eventID] };
    assert.equal(results(await other.query(query)).length, 0);
    const partial = await submit(mixed, 'proceed');
    assert.deepEqual(partial.counts, { inserted: 1, replayed: 0, declared: 0, rejected: 1 });
    assert.match(partial.errors[0].detail, /UnitMismatch/);
    const saved = results(await other.query(query));
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].sensorElementList, valid.sensorElementList);
    assert.equal(results(await store.query(query)).length, 0);
    assert.equal((await submit(doc(valid))).counts.replayed, 1);
    checks.push('full.37_cbv_http_measurement_policy_and_isolation');
  } finally {
    await new Promise(resolve => strict.close(resolve));
  }
}

if (require.main === module) {
  const checks = [];
  const { db, pgBin } = JSON.parse(fs.readFileSync(0, 'utf8'));
  verifyHttp({ db, pgBin }, checks).then(() => console.log(JSON.stringify(checks))).catch(error => {
    console.error(error.stack);
    process.exitCode = 1;
  });
}

module.exports = { verifyExchange };
