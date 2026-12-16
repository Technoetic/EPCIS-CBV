'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// All fixtures run before the original rework/VOID scenarios. Transaction rollback
// keeps the original demo counts and audit history available to subsequent checks.
function fixtureKit(kitSql, exec, linesOf) {
  const query = (name) => fs.readFileSync(path.join(kitSql, 'queries', name + '.sql'), 'utf8');
  function run(sql, vars = {}, fail = false) {
    const result = exec({ sql: `BEGIN;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout = '20s';
${sql}
ROLLBACK;
`, vars, expectFail: fail });
    return fail ? result.stderr : linesOf(result.stdout);
  }
  return { run, query };
}

const split = `
INSERT INTO mes.material_lots
    (lot_id, plant_id, item_id, lot_no, supplier_code, supplier_lot_no, received_qty, remaining_qty)
SELECT '11111111-1111-4111-8111-111111111111', 10, item_id, 'PARENT', 'S1', 'SPLIT', 1000, 500
FROM master.items WHERE item_code = 'RAW-SOLDER-01';
UPDATE mes.material_lots SET parent_lot_id = '11111111-1111-4111-8111-111111111111'
WHERE lot_no = 'LOT-SOLDER-001';
`;
const app = "SET LOCAL ROLE mes_app_rw; SET LOCAL app.plant_id = '10';";

function verifyFull({ kitSql, exec, linesOf, checks }) {
  const { run, query } = fixtureKit(kitSql, exec, linesOf);
  const q1 = query('q01_backward_genealogy');
  const q2 = query('q02_forward_recall');
  const q3 = query('q03_contain_in_plant_holds');
  const q8 = query('q08_shipment_membership');
  const q9 = query('q09_lot_candidates');
  const parent = { supplier_lot_no: 'SPLIT' };
  const rows = run(split + app + '\n' + q2, parent);
  assert.ok(rows.some(x => x.startsWith('FG-MOD-01|MOUNTED|2|1|1|')), rows.join('\n'));
  assert.ok(rows.includes('2|1|1|1|1'));
  assert.ok(rows.some(x => x.startsWith('CUST-A|')));
  assert.ok(run(split + q1).some(x => x.includes('|PARENT|S1|SPLIT|')));
  const holds = run(split + app + '\n' + q3 + '\n' + q3, parent);
  assert.equal(holds.length, 1);
  assert.deepEqual(run(split + `
    INSERT INTO trace.quality_holds(plant_id,hold_code,target_type,target_unit_id,reason_code,reason_detail,issued_by)
    SELECT 10,'LEGACY-1','UNIT',unit_id,'SUPPLIER_LOT_DEFECT','Contains quarantined supplier lot SPLIT','fixture'
    FROM mes.serialized_units WHERE serial_no='FG-20261215-000123';
    ` + q3, parent), []);

  assert.ok(holds[0].endsWith('|019b21c0-0001-7000-8000-000000000001'));
  assert.deepEqual(run(split + `
    UPDATE mes.material_lots SET parent_lot_id = '019b21c0-0002-7000-8000-000000000001'
      WHERE lot_no = 'PARENT';
    SELECT count(*) FROM trace.recall_nodes(10, trace.recall_root(10, 'SPLIT')) WHERE node_type = 'U';`), ['4']);
  // A serial can originate from a lot without a separate mounted edge.
  const serialLot = split + `
    UPDATE mes.serialized_units SET lot_id = '019b21c0-0002-7000-8000-000000000001'
    WHERE serial_no IN ('FG-20261215-000122','FG-20261215-000123');
  `;
  assert.ok(run(serialLot + q2, parent).includes('3|2|2|2|2'));
  assert.equal(run(serialLot + q3 + '\n' + q3, parent).length, 1);
  assert.ok(run(serialLot + q1, { serial_no: 'FG-20261215-000122' }).some(x => x.includes('|PARENT|')));
  assert.deepEqual(run(split + `
    INSERT INTO mes.material_lots(plant_id, item_id, lot_no, received_qty, remaining_qty, supplier_lot_no, lot_id)
    SELECT 10, i.item_id, 'DEEP-' || n, 1, 0, CASE WHEN n = 1 THEN 'DEEP' END, md5(n::text)::uuid
    FROM generate_series(1,64) n, master.items i WHERE i.item_code='RAW-SOLDER-01';
    UPDATE mes.material_lots SET parent_lot_id=md5((n-1)::text)::uuid
    FROM generate_series(2,64) n WHERE lot_no='DEEP-'||n;
    UPDATE mes.material_lots SET parent_lot_id=md5('64')::uuid WHERE lot_no='PARENT';
    SELECT count(*) FROM trace.recall_nodes(10, trace.recall_root(10,'DEEP')) WHERE node_type='U';`), ['4']);
  checks.push('full.13_split_descendants_ancestors_cycle_and_current_hold');

  const collision = split + `
    UPDATE mes.material_lots SET supplier_code = 'S2', supplier_lot_no = 'SPLIT'
    WHERE lot_no = 'LOT-SOLDER-002';
  `;
  assert.equal(run(collision + q9, parent).length, 2);
  for (const q of [q2, q3]) assert.match(run(collision + q, parent, true), /Ambiguous supplier lot/);
  for (const [supplier_code, count] of [['S1', 2], ['S2', 1]]) {
    const report = run(collision + q2, { ...parent, supplier_code });
    assert.ok(report.some(x => x.startsWith(`FG-MOD-01|MOUNTED|${count}|1|`)));
  }
  assert.ok(run(collision + q2, { root_lot_id: '11111111-1111-4111-8111-111111111111' })
    .some(x => x.startsWith('FG-MOD-01|MOUNTED|2|1|1|')));
  assert.match(run(collision + q2, { ...parent, item_code: 'UNKNOWN' }, true), /No matching source lot/);
  assert.deepEqual(run(split + "SET LOCAL ROLE qa_recall_ro; SET LOCAL app.plant_id = '20';\n" +
    "SELECT count(*) FROM trace.recall_nodes(10,'11111111-1111-4111-8111-111111111111');"), ['0']);
  checks.push('full.14_ambiguous_lot_scoping_and_rls');

  for (const [delta, present] of [[-1,'f'], [0,'f'], [1,'t']]) {
    // Remove a nested input, not the outermost mount, at three shipment boundaries.
    const remove = `
      UPDATE trace.unit_genealogy SET link_status='UNMOUNTED_REWORK',
             unmounted_at='2026-12-16 10:00+09'::timestamptz + interval '${delta} second'
      WHERE parent_unit_id='019b21c0-0009-7000-8000-000000000001';\n`;
    const shipment = run(remove + q8);
    assert.equal(shipment.length, 1);
    assert.ok(shipment[0].endsWith(`|t|${present}|f`), shipment[0]);
    assert.ok(run(remove + q2).some(x => x.startsWith('CUST-A|')));
    const past = run(remove + q1, { serial_no: 'FG-20261215-000121', as_of: '2026-12-16 10:00+09' });
    assert.equal(past.some(x => x.includes('SUP-LOT-99881')), present === 't');
  }
  assert.ok(run(q8).some(x => x.endsWith('|t|t|t')));
  assert.deepEqual(run(`UPDATE trace.unit_genealogy SET link_status='UNMOUNTED_REWORK',
      unmounted_at='2026-12-16 09:00+09' WHERE parent_unit_id='019b21c0-0009-7000-8000-000000000003';\n` + q3), []);
  checks.push('full.15_as_shipped_half_open_nested_paths_and_historical_exposure');

  const op = (result, start, end, prev = 10, serial = 'FG-20261215-000123') => `
    SELECT result_status, result_exec_id FROM trace.record_operation_with_interlock(
      10::smallint, '${serial}', 'SCAN', 20::smallint, ${prev}::smallint,
      (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code='ST-AOI-01'),
      'op.fixture', '${result}', NULL, '${start}', '${end}', 'CHECK-RETRY');`;
  const t1 = '2026-12-31 23:59:59+00';
  const t2 = '2027-01-01 00:00:01+00';
  const outcomes = run(app + op('PASS', t1, t2) + op('PASS', t1, t2) + op('FAIL', t1, t2) +
    op('PASS', t2, t2) + op('PASS', t1, t2, 5) + op('PASS', t1, t2, 10, 'FG-20261215-000121') +
    op('PASS', '2027-02-01T01:00Z', '2027-02-01T01:01Z'));
  assert.deepEqual(outcomes.map(x => x.split('|')[0]), ['OK', 'DUPLICATE_IGNORED', ...Array(5).fill('IDEMPOTENCY_CONFLICT')]);
  assert.equal(new Set(outcomes.map(x => x.split('|')[1])).size, 1);
  assert.match(run(app + "DELETE FROM trace.ingest_receipts;", {}, true), /permission denied/);

  for (const reset of ["unit_status='WIP'", "unit_status='WIP',shipped_at=NULL,shipment_no=NULL"]) {
    const oldShipment = `UPDATE mes.serialized_units SET ${reset}
       WHERE serial_no='FG-20261215-000121';\n`;
    const summary = run(oldShipment + q2).find(x => x.startsWith('FG-MOD-01|MOUNTED|'));
    assert.ok(summary.startsWith('FG-MOD-01|MOUNTED|2|1|1|'), summary);
    assert.ok(summary.endsWith('|{SHP-20261216-001}|1'), summary);
    assert.equal(run(oldShipment + q3).length, 1);
    const refused = run(oldShipment + app + op('PASS',t1,t2,10,'FG-20261215-000121'));
    assert.deepEqual(refused, ['INTERLOCK_SHIPPED|']);
  }
  checks.push('full.16_operation_retry_changes_and_cross_partition_receipts');

  const invalid = Array.from({ length: 10 }, (_, i) => i).filter(n => n !== 3).map(n => '010880123456789' + n);
  invalid.push('10' + 'X'.repeat(21), '21' + 'X'.repeat(21), '17270230', '11261301',
    '10A B', '21A#B', '10', '', '1727010117270102', '10OLD\x1d10NEW');
  const bad = invalid.map(raw => "'" + raw + "'").join(',');
  const valid = run(`DO $check$
  DECLARE input text;
  BEGIN
    FOREACH input IN ARRAY ARRAY[${bad}] LOOP
      BEGIN
        PERFORM mes.parse_gs1_barcode(input, DATE '2026-12-15');
        RAISE EXCEPTION 'Unexpected GS1 acceptance for %', input;
      EXCEPTION WHEN invalid_parameter_value OR datetime_field_overflow THEN NULL;
      END;
    END LOOP;
  END $check$;
  SELECT mes.parse_gs1_barcode('10' || repeat('A',20) || chr(29) || '21' || repeat('Z',20))->>'serial_no';
  SELECT mes.parse_gs1_barcode('17280229',DATE '2026-12-15')->>'exp_date_yymmdd';`);
  assert.deepEqual(valid, ['Z'.repeat(20), '280229']);
  assert.match(run("UPDATE master.items SET gtin14='08801234567891' WHERE item_code='FG-MOD-01';", {}, true),
    /ck_items_gtin14_check_digit/);
  checks.push('full.17_gs1_check_digits_charset_lengths_dates_and_duplicates');

  // Adjacent certificates cannot jointly cover one execution in the Full policy.
  const adjacent = `
    INSERT INTO master.equipment_calibrations(equip_id,valid_period,cert_no,calibrated_by,calibration_status)
    SELECT equip_id, tstzrange('2027-06-01 00:00+09','2027-12-01 00:00+09','[)'), 'NEXT','lab','VALID'
    FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01';`;
  assert.match(run(adjacent + op('PASS','2027-05-31 23:59:59+09','2027-06-01 00:00:01+09'), {}, true),
    /Calibration violation/);
  assert.ok(run(adjacent + op('PASS','2027-06-01 00:00+09','2027-06-01 00:01+09'))[0].startsWith('OK|'));

  const precise = (start, end) => op('PASS', start, end).replace('ST-AOI-01', 'ST-TRQ-02');
  for (const end of ['11:59:59.999500', '11:59:59.999900', '12:00:00.000000']) {
    const period = run(precise('2026-12-15 11:59:59.999500+09', `2026-12-15 ${end}+09`) +
      `SELECT upper(exec_period) = '2026-12-15 ${end}+09'::timestamptz
         FROM trace.operation_executions WHERE idempotency_key='CHECK-RETRY';`);
    assert.ok(period[0].startsWith('OK|') && period[1] === 't');
  }
  assert.match(run(precise('2026-12-15 11:59:59.999500+09', '2026-12-15 12:00:00.000001+09'), {}, true),
    /Calibration violation/);
  assert.match(run(precise('2026-12-15 12:00:00+09', '2026-12-15 12:00:00+09'), {}, true),
    /Calibration violation/);
  checks.push('full.18_single_certificate_policy_at_adjacent_boundary');

  const sample = name => JSON.parse(fs.readFileSync(path.join(kitSql, '..', 'examples', 'epcis', name + '.json'), 'utf8'));
  const doc = sample('transformation');
  const correction = sample('correction');
  const bindings = sample('bindings');
  const literal = value => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
  const capture = (eventDoc, mapping = bindings) =>
    `SELECT * FROM trace.capture_transformations(10, ${literal(eventDoc)}, ${literal(mapping)});\n`;
  const exportEvents = "SELECT (trace.export_transformations(10) #> '{epcisBody,eventList}')";
  const imported = app + capture(doc);
  const compare = input => `${exportEvents} = (${literal(input)} #> '{epcisBody,eventList}');`;
  const products = `SELECT count(*) FROM trace.recall_nodes(10, trace.recall_root(10,'SUP-LOT-99881')) n
    JOIN mes.serialized_units u ON n.node_type='U' AND n.node_id=u.unit_id
    JOIN master.items i ON i.item_id=u.item_id AND i.item_type='FG';`;
  const roundTrip = run(imported + compare(doc) + products + capture(doc) + `
    SELECT count(*), max(quantity) FILTER (WHERE uom='GRM'), count(*) FILTER (WHERE side='output')
    FROM trace.epcis_materials;` + capture(correction) + products + compare(correction) +
    capture(correction) + capture(doc) + compare(correction));
  assert.deepEqual(roundTrip, ['1|0|0', 't', '3', '0|1|0', '4|0.35|2', '1|0|1', '2', 't', '0|2|0', '0|1|0', 't']);
  assert.ok(run(imported + q1, { serial_no: 'FG-20261215-000122' }).some(x => x.includes('event/mix-001')));
  assert.ok(run(imported + q2).some(x => x.startsWith('FG-MOD-01|MOUNTED|3|2|1|')));
  checks.push('full.19_epcis_mixed_quantities_roundtrip_and_correction');

  const change = (source, mutate) => {
    const copy = structuredClone(source);
    mutate(...copy.epcisBody.eventList);
    return copy;
  };
  const negative = [
    [change(doc, e => { e.inputQuantityList[0].quantity = -1; }), /Invalid quantity/],
    [change(doc, e => { e.eventTime = '2026-11-13T12:00:00'; }), /Expected a timestamp/],
    [change(doc, e => { e.outputEPCList = []; delete e.outputQuantityList; }), /both input and output/],
    [change(correction, e => { e.errorDeclaration.declarationTime = '2025-01-01T00:00:00Z'; }), /Invalid error declaration/],
    [change(correction, e => { e.errorDeclaration.correctiveEventIDs = ['urn:missing:id']; }), /Missing or self/],
    [change(correction, (e, fix) => {
      fix.errorDeclaration = { ...e.errorDeclaration, correctiveEventIDs: [e.eventID] };
    }), /Cyclic corrective/],
  ];
  for (const [badDoc, error] of negative) assert.match(run(app + capture(badDoc), {}, true), error);
  const changed = change(doc, e => { e.inputQuantityList[0].quantity = 123; });
  assert.match(run(imported + capture(changed), {}, true), /different body/);
  const remap = { ...bindings, 'https://example.org/lot/paste-a': bindings['https://example.org/lot/bolt'] };
  assert.match(run(imported + capture(doc, remap), {}, true), /Cannot remap/);
  assert.match(run(app + capture(doc, {}), {}, true), /unmapped EPC/);
  assert.match(run(app + "SET LOCAL app.plant_id='20';" + capture(doc), {}, true), /plant scope mismatch/);
  assert.match(run("SET LOCAL ROLE qa_recall_ro;" + capture(doc), {}, true), /permission denied/);
  assert.match(run(imported + "UPDATE trace.epcis_events SET declaration = NULL;", {}, true), /permission denied/);
  assert.deepEqual(run(imported + "SET LOCAL app.plant_id='20';" + exportEvents + ";"), ['1|0|0', '[]']);
  checks.push('full.20_epcis_lifecycle_validation_and_scoped_access');
}

function verifyLite({ kitSql, exec, linesOf, checks }) {
  const { run, query } = fixtureKit(kitSql, exec, linesOf);
  const forward = query('q01_forward_lot');
  const backward = query('q02_backward_serial');
  const chain = (depth) => `
    INSERT INTO trace.trace_object(site_code,object_type,part_no,trace_code)
    SELECT 'LINE', CASE WHEN i = 0 THEN 'LOT' ELSE 'SERIAL' END,
      CASE WHEN i = 0 THEN 'INPUT' WHEN i = ${depth} THEN 'OTHER-FG' ELSE 'MID' END, 'N' || i
    FROM generate_series(0,${depth}) i;
    INSERT INTO trace.trace_event(site_code,source_system,source_event_id,event_type,occurred_at,location_code)
    SELECT 'LINE','TEST','MK' || i,'ASSEMBLE','2026-10-01 12:00Z','ST' FROM generate_series(1,${depth}) i;
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
    SELECT 'LINE', e.event_id, a.object_id, b.object_id, 'ASSEMBLE',1,'EA'
    FROM generate_series(1,${depth}) i
    JOIN trace.trace_event e ON e.source_event_id = 'MK' || i AND e.site_code = 'LINE'
    JOIN trace.trace_object a ON a.site_code='LINE' AND a.trace_code='N' || (i-1)
    JOIN trace.trace_object b ON b.site_code='LINE' AND b.trace_code='N' || i;
  `;
  const source = { site_code: 'LINE', part_no: 'INPUT', lot_code: 'N0' };
  for (const depth of [2, 20, 21, 64]) {
    const fg = { site_code: 'LINE', part_no: 'OTHER-FG', serial_code: 'N' + depth };
    assert.deepEqual(run(chain(depth) + forward, source), [`SERIAL|OTHER-FG|N${depth}||`]);
    const result = run(chain(depth) + backward, fg);
    assert.equal(result.length, depth + 1);
    assert.ok(result[depth].startsWith(`${depth}|LOT|INPUT|N0|`));
  }
  assert.deepEqual(run(chain(2) + forward, { ...source, finished_part_no: 'MID' }), ['SERIAL|MID|N1||']);
  checks.push('lite.07_custom_part_and_bidirectional_depth_2_20_21_64');

  const loop = chain(21) + `
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
    SELECT 'LINE', e.event_id, a.object_id, b.object_id, 'ASSEMBLE',1,'EA'
    FROM trace.trace_event e, trace.trace_object a, trace.trace_object b
    WHERE e.site_code='LINE' AND e.source_event_id='MK3'
      AND a.site_code='LINE' AND b.site_code='LINE'
      AND (a.trace_code,b.trace_code) IN (('N4','N2'),('N1','N3'));
  `;
  assert.deepEqual(run(loop + forward, source), ['SERIAL|OTHER-FG|N21||']);
  const results = run(loop + backward, { site_code: 'LINE', part_no: 'OTHER-FG', serial_code: 'N21' });
  assert.equal(results.length, 22);
  assert.ok(results.some(x => x.startsWith('20|LOT|INPUT|N0|')));
  // Adding every second shortcut creates millions of paths but just 49 nodes.
  const fanIn = chain(48) + `
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
    SELECT 'LINE', e.event_id, a.object_id, b.object_id, 'ASSEMBLE',1,'EA'
    FROM generate_series(2,48) i
    JOIN trace.trace_event e ON e.site_code='LINE' AND e.source_event_id='MK' || i
    JOIN trace.trace_object a ON a.site_code='LINE' AND a.trace_code='N' || (i-2)
    JOIN trace.trace_object b ON b.site_code='LINE' AND b.trace_code='N' || i;
  `;
  const compact = run(fanIn + backward, { site_code: 'LINE', part_no: 'OTHER-FG', serial_code: 'N48' });
  assert.equal(compact.length, 49);
  assert.ok(compact.includes('24|LOT|INPUT|N0|'));
  checks.push('lite.08_cycles_converging_paths_and_shortest_depth');
}

module.exports = { verifyFull, verifyLite };
