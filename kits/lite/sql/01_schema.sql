-- ==============================================================================
-- [PG 17 Lite Kit 01] 3-Table Traceability Core + Append-Only Event Correction
-- Owned cleanly by trace_owner with ALTER DEFAULT PRIVILEGES so future tables
-- and views inherit writer/reader grants automatically.
-- ==============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS trace AUTHORIZATION trace_owner;

SET LOCAL ROLE trace_owner;

CREATE TABLE trace.trace_object (
    object_id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    site_code       text NOT NULL,
    object_type     text NOT NULL CHECK (object_type IN ('LOT', 'SERIAL')),
    part_no         text NOT NULL,
    trace_code      text NOT NULL,
    supplier_code   text,
    created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT uq_trace_identity
        UNIQUE (site_code, object_type, part_no, trace_code),
    CONSTRAINT uq_trace_object_site_id
        UNIQUE (site_code, object_id),
    CONSTRAINT ck_trace_identity_nonempty
        CHECK (site_code <> '' AND part_no <> '' AND trace_code <> '')
);

CREATE TABLE trace.trace_event (
    event_id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    site_code         text NOT NULL,
    source_system     text NOT NULL,
    source_event_id   text NOT NULL,
    event_type        text NOT NULL CHECK (
        event_type IN (
            'RECEIVE', 'TRANSFORM', 'ASSEMBLE',
            'TEST', 'SHIP', 'HOLD', 'RELEASE', 'SCRAP'
        )
    ),
    subject_object_id bigint,
    occurred_at       timestamptz NOT NULL,
    received_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    location_code     text NOT NULL,
    equipment_code    text,
    operator_code     text,
    work_order        text,
    result_code       text,
    reference_no      text,
    attributes        jsonb NOT NULL DEFAULT '{}'::jsonb,

    CONSTRAINT uq_source_event
        UNIQUE (site_code, source_system, source_event_id),
    CONSTRAINT uq_trace_event_site_id
        UNIQUE (site_code, event_id),
    CONSTRAINT fk_event_subject
        FOREIGN KEY (site_code, subject_object_id)
        REFERENCES trace.trace_object (site_code, object_id),
    CONSTRAINT ck_event_source_nonempty
        CHECK (
            site_code <> '' AND source_system <> ''
            AND source_event_id <> '' AND location_code <> ''
        ),
    CONSTRAINT ck_event_attributes_object
        CHECK (jsonb_typeof(attributes) = 'object')
);

CREATE TABLE trace.genealogy_edge (
    edge_id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    site_code        text NOT NULL,
    event_id         bigint NOT NULL,
    input_object_id  bigint NOT NULL,
    output_object_id bigint NOT NULL,
    edge_type        text NOT NULL CHECK (edge_type IN ('TRANSFORM', 'ASSEMBLE')),
    quantity         numeric(18, 6) NOT NULL CHECK (quantity > 0),
    uom              text NOT NULL CHECK (uom <> ''),

    CONSTRAINT uq_genealogy_edge
        UNIQUE (event_id, input_object_id, output_object_id),
    CONSTRAINT ck_no_self_edge
        CHECK (input_object_id <> output_object_id),
    CONSTRAINT fk_edge_event
        FOREIGN KEY (site_code, event_id)
        REFERENCES trace.trace_event (site_code, event_id),
    CONSTRAINT fk_edge_input
        FOREIGN KEY (site_code, input_object_id)
        REFERENCES trace.trace_object (site_code, object_id),
    CONSTRAINT fk_edge_output
        FOREIGN KEY (site_code, output_object_id)
        REFERENCES trace.trace_object (site_code, object_id)
);

-- Append-only VOID / REPLACE event correction ledger (never UPDATE/DELETE historical events)
CREATE TABLE trace.event_correction (
    correction_id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    site_code             text NOT NULL,
    source_system         text NOT NULL,
    source_correction_id  text NOT NULL,
    target_event_id       bigint NOT NULL,
    action                text NOT NULL CHECK (action IN ('VOID', 'REPLACE')),
    replacement_event_id  bigint,
    reason                text NOT NULL CHECK (reason <> ''),
    occurred_at           timestamptz NOT NULL,
    received_at           timestamptz NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT uq_source_correction
        UNIQUE (site_code, source_system, source_correction_id),
    CONSTRAINT uq_correction_target
        UNIQUE (site_code, target_event_id),
    CONSTRAINT fk_correction_target
        FOREIGN KEY (site_code, target_event_id)
        REFERENCES trace.trace_event (site_code, event_id),
    CONSTRAINT fk_correction_replacement
        FOREIGN KEY (site_code, replacement_event_id)
        REFERENCES trace.trace_event (site_code, event_id),
    CONSTRAINT ck_correction_action
        CHECK (
            (action = 'VOID' AND replacement_event_id IS NULL)
            OR (action = 'REPLACE' AND replacement_event_id IS NOT NULL
                AND replacement_event_id <> target_event_id)
        )
);

CREATE VIEW trace.v_effective_event AS
SELECT e.*
FROM trace.trace_event e
WHERE NOT EXISTS (
    SELECT 1
    FROM trace.event_correction c
    WHERE c.site_code = e.site_code
      AND c.target_event_id = e.event_id
);

-- Explicit FK & lookup indexes (PostgreSQL does not auto-index FK referencing columns)
CREATE INDEX ix_genealogy_input
    ON trace.genealogy_edge (site_code, input_object_id);
CREATE INDEX ix_genealogy_output
    ON trace.genealogy_edge (site_code, output_object_id);
CREATE INDEX ix_event_subject_time
    ON trace.trace_event (site_code, subject_object_id, occurred_at DESC);
CREATE INDEX ix_event_type_time
    ON trace.trace_event (site_code, event_type, occurred_at DESC);
CREATE INDEX ix_event_shipment_ref
    ON trace.trace_event (site_code, reference_no)
    WHERE event_type = 'SHIP' AND reference_no IS NOT NULL;

GRANT USAGE ON SCHEMA trace TO trace_writer, trace_reader;
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA trace TO trace_writer;
GRANT SELECT ON ALL TABLES IN SCHEMA trace TO trace_reader;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA trace TO trace_writer;

ALTER DEFAULT PRIVILEGES FOR ROLE trace_owner IN SCHEMA trace
    GRANT SELECT, INSERT ON TABLES TO trace_writer;
ALTER DEFAULT PRIVILEGES FOR ROLE trace_owner IN SCHEMA trace
    GRANT SELECT ON TABLES TO trace_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE trace_owner IN SCHEMA trace
    GRANT USAGE, SELECT ON SEQUENCES TO trace_writer;

RESET ROLE;

COMMIT;
