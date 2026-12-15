-- ==============================================================================
-- [PG 17 Full Kit 07] Deterministic Synthetic Demo Dataset (Hand-Verifiable)
-- Run as: postgres superuser after 00..06.
-- Lineage:
--   FG-20261215-000121 (SHIPPED SHP-20261216-001 -> CUST-A) <- PCB-0001 <- LOT-SOLDER-001 (SUP-LOT-99881 DEFECT)
--   FG-20261215-000122 (SHIPPED SHP-20261216-002 -> CUST-B) <- PCB-0002 <- LOT-SOLDER-002 (SUP-LOT-99882 CLEAN)
--   FG-20261215-000123 (WIP, in-plant)                      <- PCB-0003 <- LOT-SOLDER-001 (SUP-LOT-99881 DEFECT)
--   All 3 FG units                                          <- LOT-BOLT-001 (SUP-LOT-55001) 4 EA
--   PCB-20261215-0099 (spare for rework replacement)        <- LOT-SOLDER-002
-- ==============================================================================

BEGIN;

INSERT INTO master.plants (plant_id, plant_code, plant_name, created_at)
VALUES (10, 'P10', 'Demo Plant 10', '2026-12-01 09:00+09');

INSERT INTO master.equipment_hierarchy (plant_id, parent_equip_id, equip_code, equip_name, equip_level, equip_class, created_at)
VALUES (10, NULL, 'LINE-A', 'Assembly Line A', 'LINE', 'ASSEMBLY_LINE', '2026-12-01 09:00+09');

INSERT INTO master.equipment_hierarchy (plant_id, parent_equip_id, equip_code, equip_name, equip_level, equip_class, created_at)
SELECT 10, e.equip_id, v.code, v.name, 'STATION', v.cls, '2026-12-01 09:00+09'
FROM master.equipment_hierarchy e,
     (VALUES ('ST-AOI-01', 'AOI Final Tester 01', 'VISION_AOI'),
             ('ST-TRQ-02', 'Torque Driver 02',    'TORQUE_DRIVER')) AS v(code, name, cls)
WHERE e.plant_id = 10 AND e.equip_code = 'LINE-A';

-- ST-AOI-01 valid until 2027-06-01; ST-TRQ-02 expires 2026-12-15 12:00+09 (for negative test)
INSERT INTO master.equipment_calibrations (equip_id, valid_period, cert_no, calibrated_by, calibration_status, created_at)
SELECT e.equip_id, v.per::tstzrange, v.cert, 'cal.lab', 'VALID', '2026-12-01 09:00+09'
FROM master.equipment_hierarchy e
JOIN (VALUES ('ST-AOI-01', '[2026-06-01 00:00+09,2027-06-01 00:00+09)', 'CAL-AOI-2026-01'),
             ('ST-TRQ-02', '[2026-06-15 12:00+09,2026-12-15 12:00+09)', 'CAL-TRQ-2026-01')) AS v(code, per, cert)
  ON v.code = e.equip_code
WHERE e.plant_id = 10;

INSERT INTO master.items (item_code, gtin14, item_name, item_type, tracking_mode, risk_class, created_at) VALUES
  ('RAW-SOLDER-01', NULL,             'Solder Paste SAC305',     'RAW',  'LOT',    'STANDARD', '2026-12-01 09:00+09'),
  ('RAW-BOLT-01',   NULL,             'Flange Bolt M6',          'RAW',  'LOT',    'SAFETY_D', '2026-12-01 09:00+09'),
  ('SEMI-PCB-01',   NULL,             'Main PCB Sub-Assembly',   'SEMI', 'SERIAL', 'STANDARD', '2026-12-01 09:00+09'),
  ('FG-MOD-01',     '08801234567893', 'Control Module Finished', 'FG',   'SERIAL', 'SAFETY_D', '2026-12-01 09:00+09');

INSERT INTO mes.work_orders (work_order_id, plant_id, wo_no, item_id, line_equip_id, target_qty, wo_status,
                             planned_start_at, actual_start_at, created_at)
SELECT '019b21c0-0003-7000-8000-000000000001', 10, 'WO-20261215-001', i.item_id, e.equip_id, 3, 'IN_PROGRESS',
       '2026-12-15 08:00+09', '2026-12-15 08:00+09', '2026-12-14 17:00+09'
FROM master.items i, master.equipment_hierarchy e
WHERE i.item_code = 'FG-MOD-01' AND e.plant_id = 10 AND e.equip_code = 'LINE-A';

INSERT INTO mes.material_lots (lot_id, plant_id, item_id, lot_no, supplier_code, supplier_lot_no,
                               received_qty, remaining_qty, uom, qc_status, mfg_date, expiration_date, gs1_raw, created_at)
SELECT v.lot_id::uuid, 10, i.item_id, v.lot_no, v.sup, v.sup_lot, v.rq, v.rem, v.uom, v.qc, v.mfg::date, v.exp::date, v.raw,
       '2026-12-01 10:00+09'
FROM (VALUES
  ('019b21c0-0002-7000-8000-000000000001', 'RAW-SOLDER-01', 'LOT-SOLDER-001', 'SUPA', 'SUP-LOT-99881', 500.0, 499.30, 'G',  'HOLD',
   '2026-11-20', '2027-05-20', '10SUP-LOT-99881' || chr(29) || '1126112017270520'),
  ('019b21c0-0002-7000-8000-000000000002', 'RAW-SOLDER-01', 'LOT-SOLDER-002', 'SUPA', 'SUP-LOT-99882', 500.0, 499.30, 'G',  'RELEASED',
   '2026-11-27', '2027-05-27', NULL),
  ('019b21c0-0002-7000-8000-000000000003', 'RAW-BOLT-01',   'LOT-BOLT-001',   'SUPB', 'SUP-LOT-55001', 1000.0, 988.0, 'EA', 'RELEASED',
   '2026-11-10', NULL, NULL)
) AS v(lot_id, item_code, lot_no, sup, sup_lot, rq, rem, uom, qc, mfg, exp, raw)
JOIN master.items i ON i.item_code = v.item_code;

INSERT INTO mes.serialized_units (unit_id, plant_id, item_id, lot_id, work_order_id, serial_no, unit_status, last_op_seq,
                                  work_date, shift_code, created_at, updated_at)
SELECT v.unit_id::uuid, 10, i.item_id, NULL, NULL, v.serial_no, 'PASS', 10, DATE '2026-12-14', 'DAY', v.ts::timestamptz, v.ts::timestamptz
FROM (VALUES
  ('019b21c0-0009-7000-8000-000000000001', 'PCB-20261215-0001', '2026-12-14 10:00+09'),
  ('019b21c0-0009-7000-8000-000000000002', 'PCB-20261215-0002', '2026-12-14 10:10+09'),
  ('019b21c0-0009-7000-8000-000000000003', 'PCB-20261215-0003', '2026-12-14 10:20+09'),
  ('019b21c0-0009-7000-8000-000000000099', 'PCB-20261215-0099', '2026-12-14 10:30+09')
) AS v(unit_id, serial_no, ts)
JOIN master.items i ON i.item_code = 'SEMI-PCB-01';

INSERT INTO mes.serialized_units (unit_id, plant_id, item_id, lot_id, work_order_id, serial_no, gs1_raw, unit_status, last_op_seq,
                                  work_date, shift_code, shipped_at, shipment_no, created_at, updated_at)
SELECT v.unit_id::uuid, 10, i.item_id, NULL, '019b21c0-0003-7000-8000-000000000001', v.serial_no,
       ']d20108801234567893' || '11261215' || '21' || v.serial_no,
       v.st, v.seq, DATE '2026-12-15', 'DAY', v.shipped::timestamptz, v.ship_no, v.ts::timestamptz, v.ts::timestamptz
FROM (VALUES
  ('019b21c0-0001-7000-8000-000000000121', 'FG-20261215-000121', 'SHIPPED', 20, '2026-12-16 10:00+09', 'SHP-20261216-001', '2026-12-15 08:00+09'),
  ('019b21c0-0001-7000-8000-000000000122', 'FG-20261215-000122', 'SHIPPED', 20, '2026-12-16 10:00+09', 'SHP-20261216-002', '2026-12-15 08:30+09'),
  ('019b21c0-0001-7000-8000-000000000001', 'FG-20261215-000123', 'WIP',     10, NULL,                  NULL,               '2026-12-15 09:00+09')
) AS v(unit_id, serial_no, st, seq, shipped, ship_no, ts)
JOIN master.items i ON i.item_code = 'FG-MOD-01';

INSERT INTO mes.shipments (plant_id, shipment_no, customer_code, customer_name, ship_to_code, ship_to_name, shipped_at, created_at) VALUES
  (10, 'SHP-20261216-001', 'CUST-A', 'Demo Customer A', 'A-P1', 'Customer A Plant 1', '2026-12-16 10:00+09', '2026-12-16 09:00+09'),
  (10, 'SHP-20261216-002', 'CUST-B', 'Demo Customer B', 'B-DC', 'Customer B DC',      '2026-12-16 10:00+09', '2026-12-16 09:00+09');

INSERT INTO mes.shipment_units (shipment_id, unit_id, plant_id, handling_unit_no, packed_at)
SELECT s.shipment_id, u.unit_id, u.plant_id, 'BOX-' || right(s.shipment_no, 3), '2026-12-16 09:30+09'
FROM mes.serialized_units u
JOIN mes.shipments s ON s.plant_id = u.plant_id AND s.shipment_no = u.shipment_no;

INSERT INTO trace.unit_genealogy (plant_id, parent_unit_id, child_unit_id, child_lot_id, bom_position, consumed_qty, link_status, mounted_at)
VALUES
  (10, '019b21c0-0009-7000-8000-000000000001', NULL, '019b21c0-0002-7000-8000-000000000001', 'SOLDER_PASTE', 0.35, 'MOUNTED', '2026-12-14 10:00+09'),
  (10, '019b21c0-0009-7000-8000-000000000002', NULL, '019b21c0-0002-7000-8000-000000000002', 'SOLDER_PASTE', 0.35, 'MOUNTED', '2026-12-14 10:10+09'),
  (10, '019b21c0-0009-7000-8000-000000000003', NULL, '019b21c0-0002-7000-8000-000000000001', 'SOLDER_PASTE', 0.35, 'MOUNTED', '2026-12-14 10:20+09'),
  (10, '019b21c0-0009-7000-8000-000000000099', NULL, '019b21c0-0002-7000-8000-000000000002', 'SOLDER_PASTE', 0.35, 'MOUNTED', '2026-12-14 10:30+09'),
  (10, '019b21c0-0001-7000-8000-000000000121', '019b21c0-0009-7000-8000-000000000001', NULL, 'PCB_MAIN', 1, 'MOUNTED', '2026-12-15 08:05+09'),
  (10, '019b21c0-0001-7000-8000-000000000122', '019b21c0-0009-7000-8000-000000000002', NULL, 'PCB_MAIN', 1, 'MOUNTED', '2026-12-15 08:35+09'),
  (10, '019b21c0-0001-7000-8000-000000000001', '019b21c0-0009-7000-8000-000000000003', NULL, 'PCB_MAIN', 1, 'MOUNTED', '2026-12-15 09:05+09'),
  (10, '019b21c0-0001-7000-8000-000000000121', NULL, '019b21c0-0002-7000-8000-000000000003', 'BOLT_FL', 4, 'MOUNTED', '2026-12-15 08:10+09'),
  (10, '019b21c0-0001-7000-8000-000000000122', NULL, '019b21c0-0002-7000-8000-000000000003', 'BOLT_FL', 4, 'MOUNTED', '2026-12-15 08:40+09'),
  (10, '019b21c0-0001-7000-8000-000000000001', NULL, '019b21c0-0002-7000-8000-000000000003', 'BOLT_FL', 4, 'MOUNTED', '2026-12-15 09:10+09');

INSERT INTO trace.operation_executions (exec_id, plant_id, unit_id, op_code, op_seq, attempt_no, equip_id, operator_id,
                                        exec_result, cycle_time_ms, exec_period, executed_at, work_date, shift_code, idempotency_key)
SELECT v.exec_id::uuid, 10, v.unit_id::uuid, v.op_code, v.op_seq, 1, e.equip_id, 'op.demo', 'PASS', 5000,
       tstzrange(v.ts::timestamptz, v.ts::timestamptz + INTERVAL '5 seconds', '[)'), v.ts::timestamptz,
       ((v.ts::timestamptz AT TIME ZONE 'Asia/Seoul') - INTERVAL '6 hours')::date, 'DAY', v.idem
FROM (VALUES
  ('019b21c0-0004-7000-8000-000000000001', '019b21c0-0009-7000-8000-000000000001', 'SMT_AOI',     10, 'ST-AOI-01', '2026-12-14 10:00+09', 'DEMO-PCB0001-10'),
  ('019b21c0-0004-7000-8000-000000000002', '019b21c0-0009-7000-8000-000000000002', 'SMT_AOI',     10, 'ST-AOI-01', '2026-12-14 10:10+09', 'DEMO-PCB0002-10'),
  ('019b21c0-0004-7000-8000-000000000003', '019b21c0-0009-7000-8000-000000000003', 'SMT_AOI',     10, 'ST-AOI-01', '2026-12-14 10:20+09', 'DEMO-PCB0003-10'),
  ('019b21c0-0004-7000-8000-000000000004', '019b21c0-0009-7000-8000-000000000099', 'SMT_AOI',     10, 'ST-AOI-01', '2026-12-14 10:30+09', 'DEMO-PCB0099-10'),
  ('019b21c0-0004-7000-8000-000000000011', '019b21c0-0001-7000-8000-000000000121', 'ASSY_TORQUE', 10, 'ST-TRQ-02', '2026-12-15 08:10+09', 'DEMO-FG000121-10'),
  ('019b21c0-0004-7000-8000-000000000012', '019b21c0-0001-7000-8000-000000000122', 'ASSY_TORQUE', 10, 'ST-TRQ-02', '2026-12-15 08:40+09', 'DEMO-FG000122-10'),
  ('019b21c0-0004-7000-8000-000000000013', '019b21c0-0001-7000-8000-000000000001', 'ASSY_TORQUE', 10, 'ST-TRQ-02', '2026-12-15 09:10+09', 'DEMO-FG000123-10'),
  ('019b21c0-0004-7000-8000-000000000021', '019b21c0-0001-7000-8000-000000000121', 'EOL_TEST',    20, 'ST-AOI-01', '2026-12-15 08:20+09', 'DEMO-FG000121-20'),
  ('019b21c0-0004-7000-8000-000000000022', '019b21c0-0001-7000-8000-000000000122', 'EOL_TEST',    20, 'ST-AOI-01', '2026-12-15 08:50+09', 'DEMO-FG000122-20')
) AS v(exec_id, unit_id, op_code, op_seq, equip_code, ts, idem)
JOIN master.equipment_hierarchy e ON e.plant_id = 10 AND e.equip_code = v.equip_code;

INSERT INTO trace.test_measurements (plant_id, exec_id, unit_id, test_step_code, spec_version, overall_pass, measurements, measured_at)
VALUES
  (10, '019b21c0-0004-7000-8000-000000000011', '019b21c0-0001-7000-8000-000000000121', 'TORQUE_FL', '1.0', true,
   '{"torque_nm": 12.4, "angle_deg": 91.2, "spec_min": 11.5, "spec_max": 13.0}', '2026-12-15 08:10:05+09'),
  (10, '019b21c0-0004-7000-8000-000000000012', '019b21c0-0001-7000-8000-000000000122', 'TORQUE_FL', '1.0', true,
   '{"torque_nm": 12.1, "angle_deg": 90.4, "spec_min": 11.5, "spec_max": 13.0}', '2026-12-15 08:40:05+09'),
  (10, '019b21c0-0004-7000-8000-000000000013', '019b21c0-0001-7000-8000-000000000001', 'TORQUE_FL', '1.0', true,
   '{"torque_nm": 12.9, "angle_deg": 92.0, "spec_min": 11.5, "spec_max": 13.0}', '2026-12-15 09:10:05+09'),
  (10, '019b21c0-0004-7000-8000-000000000021', '019b21c0-0001-7000-8000-000000000121', 'EOL_FUNC',  '1.0', true,
   '{"leak_ma": 0.8, "spec_max": 2.0}', '2026-12-15 08:20:05+09'),
  (10, '019b21c0-0004-7000-8000-000000000022', '019b21c0-0001-7000-8000-000000000122', 'EOL_FUNC',  '1.0', true,
   '{"leak_ma": 1.1, "spec_max": 2.0}', '2026-12-15 08:50:05+09');

INSERT INTO trace.quality_holds (plant_id, hold_code, target_type, target_lot_id, suspect_start_at, suspect_stop_at,
                                 reason_code, reason_detail, hold_status, issued_by, issued_at)
VALUES (10, 'QH-20261215-001', 'LOT', '019b21c0-0002-7000-8000-000000000001',
        '2026-12-15 08:00+09', '2026-12-15 09:00+09',
        'SUPPLIER_DEFECT', 'Supplier notice: SUP-LOT-99881 flux content out-of-spec', 'ACTIVE', 'qa.demo', '2026-12-15 13:00+09');

COMMIT;
