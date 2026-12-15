-- ==============================================================================
-- [Full Query 05] Serial Unit Inspection & Process Certificate Report
-- ==============================================================================
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?serial_no}
\else
\set serial_no 'FG-20261215-000121'
\endif

SELECT u.serial_no,
       e.op_seq,
       e.op_code,
       e.exec_result,
       e.defect_code,
       e.executed_at,
       eq.equip_code,
       e.operator_id,
       m.test_step_code,
       m.spec_version,
       m.overall_pass,
       m.measurements
FROM mes.serialized_units u
JOIN trace.operation_executions e
  ON e.unit_id = u.unit_id AND e.plant_id = u.plant_id
LEFT JOIN master.equipment_hierarchy eq
  ON eq.equip_id = e.equip_id
LEFT JOIN trace.test_measurements m
  ON m.exec_id = e.exec_id AND m.plant_id = e.plant_id
WHERE u.plant_id = :plant_id
  AND u.serial_no = :'serial_no'
ORDER BY e.executed_at, e.op_seq, m.measured_at;
