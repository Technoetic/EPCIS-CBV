-- [Full Query 09] Inspect candidate source lots before resolving an ambiguous number.
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?supplier_lot_no}
\else
\if :{?root_lot_id}
\set supplier_lot_no ''
\else
\set supplier_lot_no 'SUP-LOT-99881'
\endif
\endif
\if :{?supplier_code}
\else
\set supplier_code ''
\endif
\if :{?item_code}
\else
\set item_code ''
\endif
\if :{?root_lot_id}
\else
\set root_lot_id ''
\endif

SELECT ml.lot_id AS root_lot_id, ml.supplier_code, ml.supplier_lot_no, i.item_code,
       ml.lot_no AS internal_lot_no, ml.parent_lot_id, ml.received_qty, ml.uom
FROM mes.material_lots ml JOIN master.items i ON i.item_id = ml.item_id
WHERE ml.plant_id = :'plant_id'::int
  AND (:'supplier_lot_no' = '' OR ml.supplier_lot_no = :'supplier_lot_no')
  AND (:'supplier_code' = '' OR ml.supplier_code = :'supplier_code')
  AND (:'item_code' = '' OR i.item_code = :'item_code')
  AND (:'root_lot_id' = '' OR ml.lot_id = nullif(:'root_lot_id','')::uuid)
ORDER BY ml.supplier_code, i.item_code, ml.lot_no;
