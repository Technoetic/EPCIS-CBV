-- ==============================================================================
-- [Full Query 04] PG 17 Atomic Rework Component Replacement
-- Guards remount INSERT with WHERE EXISTS (SELECT 1 FROM unmounted) so an invalid
-- parent/position or already-unmounted slot never creates a duplicate MOUNTED row.
-- ==============================================================================
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?parent_unit_id}
\else
\set parent_unit_id '019b21c0-0001-7000-8000-000000000001'
\endif
\if :{?new_child_unit_id}
\else
\set new_child_unit_id '019b21c0-0009-7000-8000-000000000099'
\endif
\if :{?bom_position}
\else
\set bom_position 'PCB_MAIN'
\endif
\if :{?unmount_reason}
\else
\set unmount_reason 'AOI Solder Bridge Defect - Rework #RW-2026-881'
\endif

WITH unmounted AS (
    UPDATE trace.unit_genealogy
    SET link_status    = 'UNMOUNTED_REWORK',
        unmounted_at   = now(),
        unmount_reason = :'unmount_reason'
    WHERE plant_id       = :plant_id
      AND parent_unit_id = :'parent_unit_id'::uuid
      AND bom_position   = :'bom_position'
      AND link_status    = 'MOUNTED'
    RETURNING
        edge_id,
        child_unit_id          AS old_child_unit_id,
        'MOUNTED'::varchar(20) AS prev_status,
        link_status            AS curr_status,
        unmounted_at
),
remounted AS (
    INSERT INTO trace.unit_genealogy (
        plant_id, parent_unit_id, child_unit_id, bom_position, consumed_qty, link_status
    )
    SELECT
        :plant_id,
        :'parent_unit_id'::uuid,
        :'new_child_unit_id'::uuid,
        :'bom_position',
        1,
        'MOUNTED'
    WHERE EXISTS (SELECT 1 FROM unmounted)
    RETURNING edge_id AS new_edge_id, child_unit_id AS new_child_unit_id, mounted_at
)
SELECT u.*, r.* FROM unmounted u CROSS JOIN remounted r;
