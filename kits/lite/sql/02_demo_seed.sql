-- ==============================================================================
-- [PG 17 Lite Kit 02] Synthetic Demo Dataset (8 objects, 12 events, 6 edges)
-- R1 -> C1 -> F1 (SHIP-001), R1 -> C2 -> F2 (SHIP-001); R2 -> C3 -> F3 (SHIP-002)
-- ==============================================================================

BEGIN;

INSERT INTO trace.trace_object
    (site_code, object_type, part_no, trace_code, supplier_code)
VALUES
    ('P1', 'LOT',    'RAW-100',  'R1', 'SUP-A'),
    ('P1', 'LOT',    'RAW-100',  'R2', 'SUP-B'),
    ('P1', 'SERIAL', 'COMP-200', 'C1', NULL),
    ('P1', 'SERIAL', 'COMP-200', 'C2', NULL),
    ('P1', 'SERIAL', 'COMP-200', 'C3', NULL),
    ('P1', 'SERIAL', 'FIN-300',  'F1', NULL),
    ('P1', 'SERIAL', 'FIN-300',  'F2', NULL),
    ('P1', 'SERIAL', 'FIN-300',  'F3', NULL);

WITH source_rows (
    source_event_id, event_type, subject_code, occurred_at,
    location_code, work_order, result_code, reference_no, attributes
) AS (
    VALUES
    ('receive-R1',  'RECEIVE',   'R1', '2026-12-15 09:00+09', 'WH-01',  NULL,   NULL,   'PO-001',   '{}'::jsonb),
    ('receive-R2',  'RECEIVE',   'R2', '2026-12-15 09:10+09', 'WH-01',  NULL,   NULL,   'PO-002',   '{}'::jsonb),
    ('make-C1',     'TRANSFORM', 'C1', '2026-12-15 10:00+09', 'LINE-1', 'WO-1', NULL,   NULL,       '{}'::jsonb),
    ('make-C2',     'TRANSFORM', 'C2', '2026-12-15 10:05+09', 'LINE-1', 'WO-1', NULL,   NULL,       '{}'::jsonb),
    ('make-C3',     'TRANSFORM', 'C3', '2026-12-15 10:10+09', 'LINE-2', 'WO-2', NULL,   NULL,       '{}'::jsonb),
    ('assemble-F1', 'ASSEMBLE',  'F1', '2026-12-15 11:00+09', 'ASSY-1', 'WO-3', NULL,   NULL,       '{}'::jsonb),
    ('assemble-F2', 'ASSEMBLE',  'F2', '2026-12-15 11:05+09', 'ASSY-1', 'WO-3', NULL,   NULL,       '{}'::jsonb),
    ('assemble-F3', 'ASSEMBLE',  'F3', '2026-12-15 11:10+09', 'ASSY-2', 'WO-4', NULL,   NULL,       '{}'::jsonb),
    ('test-F1',     'TEST',      'F1', '2026-12-15 12:00+09', 'QA-1',   NULL,   'PASS', NULL,       '{}'::jsonb),
    ('ship-F1',     'SHIP',      'F1', '2026-12-15 15:00+09', 'DOCK-1', NULL,   NULL,   'SHIP-001', '{"customer":"CUST-A"}'::jsonb),
    ('ship-F2',     'SHIP',      'F2', '2026-12-15 15:05+09', 'DOCK-1', NULL,   NULL,   'SHIP-001', '{"customer":"CUST-A"}'::jsonb),
    ('ship-F3',     'SHIP',      'F3', '2026-12-15 15:10+09', 'DOCK-2', NULL,   NULL,   'SHIP-002', '{"customer":"CUST-B"}'::jsonb)
)
INSERT INTO trace.trace_event (
    site_code, source_system, source_event_id, event_type,
    subject_object_id, occurred_at, location_code,
    work_order, result_code, reference_no, attributes
)
SELECT
    'P1', 'DEMO', s.source_event_id, s.event_type,
    o.object_id, s.occurred_at::timestamptz, s.location_code,
    s.work_order, s.result_code, s.reference_no, s.attributes
FROM source_rows s
JOIN trace.trace_object o
  ON o.site_code = 'P1' AND o.trace_code = s.subject_code;

WITH links (source_event_id, input_code, output_code, edge_type) AS (
    VALUES
    ('make-C1',     'R1', 'C1', 'TRANSFORM'),
    ('make-C2',     'R1', 'C2', 'TRANSFORM'),
    ('make-C3',     'R2', 'C3', 'TRANSFORM'),
    ('assemble-F1', 'C1', 'F1', 'ASSEMBLE'),
    ('assemble-F2', 'C2', 'F2', 'ASSEMBLE'),
    ('assemble-F3', 'C3', 'F3', 'ASSEMBLE')
)
INSERT INTO trace.genealogy_edge (
    site_code, event_id, input_object_id, output_object_id,
    edge_type, quantity, uom
)
SELECT
    'P1', e.event_id, i.object_id, o.object_id,
    l.edge_type, 1, 'EA'
FROM links l
JOIN trace.trace_event e
  ON e.site_code = 'P1'
 AND e.source_system = 'DEMO'
 AND e.source_event_id = l.source_event_id
JOIN trace.trace_object i
  ON i.site_code = 'P1' AND i.trace_code = l.input_code
JOIN trace.trace_object o
  ON o.site_code = 'P1' AND o.trace_code = l.output_code;

COMMIT;
