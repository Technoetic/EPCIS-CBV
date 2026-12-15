-- ==============================================================================
-- [PG 17 Full Kit 01] Core Manufacturing Traceability Schema (14 Tables)
-- Standards mapping: ISA-95 / IEC 62264, IATF 16949 (8.5.2.1, 8.7.1.3),
--                    ISO 13485 (4.2.5, 7.5.8, 7.5.9), GS1-128 / DataMatrix
-- Note: Technical recordkeeping blueprint; QMS procedures determine audit compliance.
-- ==============================================================================

SET ROLE trace_owner;

-- ------------------------------------------------------------------------------
-- 1. MASTER schema: plants, ISA-95 equipment hierarchy (+ STATION/TOOL extensions),
--    non-overlapping calibration windows (GiST EXCLUDE), items
-- ------------------------------------------------------------------------------
CREATE TABLE master.plants (
    plant_id            SMALLINT PRIMARY KEY,
    plant_code          VARCHAR(16) NOT NULL UNIQUE,
    plant_name          TEXT NOT NULL,
    iana_timezone       TEXT NOT NULL DEFAULT 'Asia/Seoul',
    day_start_offset    INTERVAL NOT NULL DEFAULT INTERVAL '6 hours',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE master.equipment_hierarchy (
    equip_id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    parent_equip_id     BIGINT REFERENCES master.equipment_hierarchy(equip_id),
    equip_code          VARCHAR(64) NOT NULL,
    equip_name          TEXT NOT NULL,
    equip_level         VARCHAR(20) NOT NULL
                        CHECK (equip_level IN ('SITE','AREA','LINE','CELL','STATION','TOOL')),
    equip_class         VARCHAR(40) NOT NULL,
    is_active           BOOLEAN NOT NULL DEFAULT true,
    attributes          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (plant_id, equip_code)
);
CREATE INDEX idx_equip_parent ON master.equipment_hierarchy (parent_equip_id);

-- PostgreSQL 17 non-overlapping calibration validity using btree_gist EXCLUDE constraint
CREATE TABLE master.equipment_calibrations (
    calibration_id      UUID PRIMARY KEY DEFAULT trace.uuidv7(),
    equip_id            BIGINT NOT NULL REFERENCES master.equipment_hierarchy(equip_id),
    valid_period        TSTZRANGE NOT NULL CHECK (NOT isempty(valid_period)),
    cert_no             VARCHAR(64) NOT NULL,
    calibrated_by       TEXT NOT NULL,
    calibration_status  VARCHAR(16) NOT NULL CHECK (calibration_status IN ('VALID','CONDITIONAL')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ex_equip_cal_no_overlap
      EXCLUDE USING gist (equip_id WITH =, valid_period WITH &&)
);
CREATE INDEX idx_equip_cal_equip_period
  ON master.equipment_calibrations USING gist (equip_id, valid_period);

CREATE TABLE master.items (
    item_id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    item_code           VARCHAR(64) NOT NULL UNIQUE,
    gtin14              CHAR(14) UNIQUE CHECK (gtin14 ~ '^[0-9]{14}$'),
    item_name           TEXT NOT NULL,
    item_type           VARCHAR(16) NOT NULL CHECK (item_type IN ('RAW','SEMI','FG','CONSUMABLE')),
    tracking_mode       VARCHAR(16) NOT NULL CHECK (tracking_mode IN ('SERIAL','LOT','BATCH_MIX')),
    risk_class          VARCHAR(16) NOT NULL CHECK (risk_class IN ('SAFETY_D','REGULATORY','STANDARD')),
    retention_years     SMALLINT NOT NULL DEFAULT 15 CHECK (retention_years BETWEEN 2 AND 30),
    spec_version        VARCHAR(32) NOT NULL DEFAULT '1.0',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------------------
-- 2. MES schema: work orders, material lots, serialized units, serial blocks,
--    shipments & shipment-unit mappings (for recall customer notification)
-- ------------------------------------------------------------------------------
CREATE TABLE mes.work_orders (
    work_order_id       UUID PRIMARY KEY DEFAULT trace.uuidv7(),
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    wo_no               VARCHAR(64) NOT NULL,
    item_id             BIGINT NOT NULL REFERENCES master.items(item_id),
    line_equip_id       BIGINT NOT NULL REFERENCES master.equipment_hierarchy(equip_id),
    target_qty          NUMERIC(14,3) NOT NULL CHECK (target_qty > 0),
    wo_status           VARCHAR(16) NOT NULL CHECK (wo_status IN ('PLANNED','RELEASED','IN_PROGRESS','COMPLETED','CLOSED','HOLD')),
    planned_start_at    TIMESTAMPTZ,
    actual_start_at     TIMESTAMPTZ,
    actual_end_at       TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (plant_id, wo_no)
);
CREATE INDEX idx_wo_plant_status ON mes.work_orders (plant_id, wo_status)
  WHERE wo_status IN ('RELEASED','IN_PROGRESS');

CREATE TABLE mes.material_lots (
    lot_id              UUID PRIMARY KEY DEFAULT trace.uuidv7(),
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    item_id             BIGINT NOT NULL REFERENCES master.items(item_id),
    parent_lot_id       UUID REFERENCES mes.material_lots(lot_id),
    lot_no              VARCHAR(64) NOT NULL,
    supplier_code       VARCHAR(32),
    supplier_lot_no     VARCHAR(64),
    received_qty        NUMERIC(14,4) NOT NULL CHECK (received_qty >= 0),
    remaining_qty       NUMERIC(14,4) NOT NULL CHECK (remaining_qty >= 0),
    uom                 VARCHAR(12) NOT NULL DEFAULT 'EA',
    qc_status           VARCHAR(16) NOT NULL DEFAULT 'QUARANTINE'
                        CHECK (qc_status IN ('QUARANTINE','RELEASED','HOLD','EXPIRED','SCRAPPED')),
    mfg_date            DATE,
    expiration_date     DATE,
    gs1_raw             TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (plant_id, item_id, lot_no)
);
CREATE INDEX idx_lots_supplier ON mes.material_lots (plant_id, supplier_code, supplier_lot_no);
CREATE INDEX idx_lots_parent   ON mes.material_lots (parent_lot_id) WHERE parent_lot_id IS NOT NULL;

CREATE TABLE mes.serialized_units (
    unit_id             UUID PRIMARY KEY DEFAULT trace.uuidv7(),
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    item_id             BIGINT NOT NULL REFERENCES master.items(item_id),
    lot_id              UUID REFERENCES mes.material_lots(lot_id),
    work_order_id       UUID REFERENCES mes.work_orders(work_order_id),
    serial_no           VARCHAR(80) NOT NULL,
    gs1_raw             TEXT,
    unit_status         VARCHAR(16) NOT NULL DEFAULT 'WIP'
                        CHECK (unit_status IN ('WIP','PASS','FAIL','REWORK','HOLD','SCRAPPED','SHIPPED')),
    last_op_seq         SMALLINT NOT NULL DEFAULT 0,
    work_date           DATE NOT NULL,
    shift_code          VARCHAR(8) NOT NULL,
    shipped_at          TIMESTAMPTZ,
    shipment_no         VARCHAR(64),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (plant_id, serial_no)
) WITH (fillfactor = 85);

CREATE INDEX idx_units_plant_lot      ON mes.serialized_units (plant_id, lot_id) WHERE lot_id IS NOT NULL;
CREATE INDEX idx_units_plant_wo       ON mes.serialized_units (plant_id, work_order_id) WHERE work_order_id IS NOT NULL;
CREATE INDEX idx_units_plant_ship     ON mes.serialized_units (plant_id, shipment_no) WHERE shipment_no IS NOT NULL;
CREATE INDEX idx_units_plant_workdate ON mes.serialized_units (plant_id, work_date, shift_code);

CREATE TABLE mes.serial_block_counters (
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    line_code           VARCHAR(32) NOT NULL,
    work_date           DATE NOT NULL,
    last_allocated_seq  BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (plant_id, line_code, work_date)
);

-- Customer shipment header & unit mapping (resolves customer & ship-to during recall drills)
CREATE TABLE mes.shipments (
    shipment_id         UUID PRIMARY KEY DEFAULT trace.uuidv7(),
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    shipment_no         VARCHAR(64) NOT NULL,
    customer_code       VARCHAR(32) NOT NULL,
    customer_name       TEXT NOT NULL,
    ship_to_code        VARCHAR(32),
    ship_to_name        TEXT,
    shipped_at          TIMESTAMPTZ NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (plant_id, shipment_no)
);
CREATE INDEX idx_shipments_customer ON mes.shipments (plant_id, customer_code, shipped_at DESC);

CREATE TABLE mes.shipment_units (
    shipment_id         UUID NOT NULL REFERENCES mes.shipments(shipment_id),
    unit_id             UUID NOT NULL REFERENCES mes.serialized_units(unit_id),
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    handling_unit_no    VARCHAR(32),
    packed_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (shipment_id, unit_id)
);
CREATE INDEX idx_shipunits_unit ON mes.shipment_units (unit_id) INCLUDE (shipment_id);

-- ------------------------------------------------------------------------------
-- 3. TRACE schema: genealogy DAG, partitioned operation executions & measurements,
--    and quality holds (IATF 16949 8.7.1.3 / 8.5.2.1 containment)
-- ------------------------------------------------------------------------------
CREATE TABLE trace.unit_genealogy (
    edge_id             UUID PRIMARY KEY DEFAULT trace.uuidv7(),
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    parent_unit_id      UUID NOT NULL REFERENCES mes.serialized_units(unit_id),
    child_unit_id       UUID REFERENCES mes.serialized_units(unit_id),
    child_lot_id        UUID REFERENCES mes.material_lots(lot_id),
    bom_position        VARCHAR(32) NOT NULL,
    consumed_qty        NUMERIC(12,4) NOT NULL DEFAULT 1 CHECK (consumed_qty > 0),
    link_status         VARCHAR(20) NOT NULL DEFAULT 'MOUNTED'
                        CHECK (link_status IN ('MOUNTED','UNMOUNTED_REWORK','SCRAPPED')),
    mounted_exec_id     UUID,
    mounted_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    unmounted_at        TIMESTAMPTZ,
    unmount_reason      TEXT,
    CHECK (child_unit_id IS NOT NULL OR child_lot_id IS NOT NULL),
    CHECK (parent_unit_id <> child_unit_id)
) WITH (fillfactor = 90);

CREATE INDEX idx_gen_backward ON trace.unit_genealogy (parent_unit_id, link_status)
  INCLUDE (child_unit_id, child_lot_id, bom_position, consumed_qty, mounted_at);
CREATE INDEX idx_gen_forward_unit ON trace.unit_genealogy (child_unit_id, link_status)
  INCLUDE (parent_unit_id, bom_position, mounted_at) WHERE child_unit_id IS NOT NULL;
CREATE INDEX idx_gen_forward_lot ON trace.unit_genealogy (child_lot_id, link_status)
  INCLUDE (parent_unit_id, bom_position, consumed_qty, mounted_at) WHERE child_lot_id IS NOT NULL;
CREATE UNIQUE INDEX uq_gen_single_mounted_child
  ON trace.unit_genealogy (child_unit_id)
  WHERE child_unit_id IS NOT NULL AND link_status = 'MOUNTED';

-- Monthly RANGE partitioned fact table: operation executions
-- Calibration validity enforced across all partitions via BEFORE INSERT/UPDATE trigger (03_functions.sql)
CREATE TABLE trace.operation_executions (
    exec_id             UUID NOT NULL DEFAULT trace.uuidv7(),
    plant_id            SMALLINT NOT NULL,
    unit_id             UUID NOT NULL,
    op_code             VARCHAR(32) NOT NULL,
    op_seq              SMALLINT NOT NULL,
    attempt_no          SMALLINT NOT NULL DEFAULT 1,
    equip_id            BIGINT NOT NULL,
    operator_id         VARCHAR(32) NOT NULL,
    exec_result         VARCHAR(12) NOT NULL CHECK (exec_result IN ('PASS','FAIL','ABORTED','REWORK')),
    defect_code         VARCHAR(32),
    cycle_time_ms       INTEGER CHECK (cycle_time_ms >= 0),
    exec_period         TSTZRANGE NOT NULL CHECK (NOT isempty(exec_period)),
    executed_at         TIMESTAMPTZ NOT NULL,
    work_date           DATE NOT NULL,
    shift_code          VARCHAR(8) NOT NULL,
    idempotency_key     VARCHAR(128) NOT NULL,
    PRIMARY KEY (executed_at, exec_id),
    UNIQUE (plant_id, idempotency_key, executed_at)
) PARTITION BY RANGE (executed_at);

CREATE INDEX idx_opexec_unit_seq   ON trace.operation_executions (unit_id, op_seq, executed_at DESC);
CREATE INDEX idx_opexec_equip_time ON trace.operation_executions (equip_id, executed_at DESC);
CREATE INDEX idx_opexec_brin_time  ON trace.operation_executions USING brin (executed_at)
  WITH (pages_per_range = 64, autosummarize = on);

-- Monthly RANGE partitioned fact table: test measurements (JSONB + LZ4 + jsonb_path_ops GIN)
CREATE TABLE trace.test_measurements (
    meas_id             UUID NOT NULL DEFAULT trace.uuidv7(),
    plant_id            SMALLINT NOT NULL,
    exec_id             UUID NOT NULL,
    unit_id             UUID NOT NULL,
    test_step_code      VARCHAR(48) NOT NULL,
    spec_version        VARCHAR(32) NOT NULL,
    overall_pass        BOOLEAN NOT NULL,
    measurements        JSONB COMPRESSION lz4 NOT NULL,
    measured_at         TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (measured_at, meas_id)
) PARTITION BY RANGE (measured_at);

CREATE INDEX idx_test_unit_time  ON trace.test_measurements (unit_id, measured_at DESC);
CREATE INDEX idx_test_exec_id    ON trace.test_measurements (exec_id);
CREATE INDEX idx_test_meas_gin   ON trace.test_measurements USING gin (measurements jsonb_path_ops)
  WITH (fastupdate = on, gin_pending_list_limit = 2048);
CREATE INDEX idx_test_brin_time  ON trace.test_measurements USING brin (measured_at)
  WITH (pages_per_range = 64, autosummarize = on);

-- Quality holds (IATF 16949 8.7.1.3 suspect material containment / 8.5.2.1)
-- Note: For 21 CFR Part 11 §11.50 electronic signatures, capture signer name, timestamp, and meaning.
CREATE TABLE trace.quality_holds (
    hold_id              UUID PRIMARY KEY DEFAULT trace.uuidv7(),
    plant_id             SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    hold_code            VARCHAR(32) NOT NULL UNIQUE,
    target_type          VARCHAR(16) NOT NULL CHECK (target_type IN ('UNIT','LOT','WORK_ORDER','EQUIP_WINDOW')),
    target_unit_id       UUID REFERENCES mes.serialized_units(unit_id),
    target_lot_id        UUID REFERENCES mes.material_lots(lot_id),
    suspect_start_at     TIMESTAMPTZ,
    suspect_stop_at      TIMESTAMPTZ,
    reason_code          VARCHAR(32) NOT NULL,
    reason_detail        TEXT NOT NULL,
    hold_status          VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK (hold_status IN ('ACTIVE','RELEASED','SCRAPPED')),
    issued_by            VARCHAR(64) NOT NULL,
    issued_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    released_by          VARCHAR(64),
    released_at          TIMESTAMPTZ,
    release_signature    TEXT,
    release_signer_name  TEXT,
    release_sign_meaning TEXT
);
CREATE INDEX idx_qholds_active_unit ON trace.quality_holds (target_unit_id)
  WHERE hold_status = 'ACTIVE' AND target_unit_id IS NOT NULL;
CREATE INDEX idx_qholds_active_lot  ON trace.quality_holds (target_lot_id)
  WHERE hold_status = 'ACTIVE' AND target_lot_id IS NOT NULL;

RESET ROLE;
