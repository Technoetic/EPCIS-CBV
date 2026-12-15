-- ==============================================================================
-- [Lite Query 03] Effective Shipment Lookup (by shipment_no or all shipments)
-- ==============================================================================
\if :{?site_code}
\else
\set site_code 'P1'
\endif
\if :{?shipment_no}
\else
\set shipment_no ''
\endif

SELECT e.reference_no              AS shipment_no,
       o.part_no                   AS finished_part_no,
       o.trace_code                AS finished_serial,
       e.occurred_at               AS shipped_at,
       e.location_code             AS dock,
       e.attributes ->> 'customer' AS customer,
       e.source_event_id
FROM trace.v_effective_event e
JOIN trace.trace_object o
  ON o.site_code = e.site_code
 AND o.object_id = e.subject_object_id
WHERE e.site_code = :'site_code'
  AND e.event_type = 'SHIP'
  AND (:'shipment_no' = '' OR e.reference_no = :'shipment_no')
ORDER BY e.reference_no, o.trace_code;
