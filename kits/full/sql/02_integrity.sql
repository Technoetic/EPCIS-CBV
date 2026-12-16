-- Full 0.2 support tables. Apply once after partition setup. These tables are
-- separate from the 14 business tables and the two audit chain tables.
SET ROLE trace_owner;

-- A partition key is not an idempotency key. Keep one narrow lookup entry
-- per accepted event, including after its original fact leaves hot storage.
CREATE TABLE trace.ingest_receipts (
    plant_id    smallint NOT NULL REFERENCES master.plants(plant_id),
    stream      text NOT NULL CHECK (stream IN ('operation','measurement')),
    event_key   text COLLATE "C" NOT NULL CHECK (length(event_key) BETWEEN 1 AND 128),
    event_at    timestamptz NOT NULL,
    fact_id     uuid NOT NULL,
    PRIMARY KEY (plant_id, stream, event_key)
);

-- These two request fields cannot be reconstructed exactly from a rounded
-- cycle time. Older rows keep NULLs and are compared conservatively.
ALTER TABLE trace.operation_executions
    ADD COLUMN requested_prev smallint,
    ADD COLUMN requested_end timestamptz;

CREATE INDEX idx_lots_recall ON mes.material_lots (plant_id, supplier_lot_no, supplier_code, item_id);
-- A separate quarantine reason can coexist with another active hold. A repeat
-- of this particular recall on this unit must not insert twice, even in a race.
CREATE UNIQUE INDEX uq_active_recall_hold
    ON trace.quality_holds (plant_id, target_unit_id, target_lot_id)
    WHERE hold_status = 'ACTIVE' AND target_type = 'UNIT'
      AND reason_code = 'SUPPLIER_LOT_DEFECT' AND target_lot_id IS NOT NULL;

-- One transformation node per event, with independent input and output
-- quantities. No fabricated allocation between individual inputs and outputs.
CREATE TABLE trace.epcis_events (
    plant_id    smallint NOT NULL REFERENCES master.plants(plant_id),
    event_id    text COLLATE "C" NOT NULL,
    node_id     uuid NOT NULL DEFAULT trace.uuidv7(),
    event_at    timestamptz NOT NULL,
    body        jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    declaration jsonb CHECK (jsonb_typeof(declaration) = 'object'),
    PRIMARY KEY (plant_id, event_id),
    UNIQUE (plant_id, node_id)
);

CREATE TABLE trace.epcis_materials (
    plant_id    smallint NOT NULL,
    node_id     uuid NOT NULL,
    side        text NOT NULL CHECK (side IN ('input','output')),
    epc         text COLLATE "C" NOT NULL,
    lot_id      uuid REFERENCES mes.material_lots(lot_id),
    unit_id     uuid REFERENCES mes.serialized_units(unit_id),
    quantity    numeric NOT NULL CHECK (quantity > 0 AND quantity < 'Infinity'::numeric),
    uom         text NOT NULL,
    CHECK (num_nonnulls(lot_id, unit_id) = 1),
    PRIMARY KEY (plant_id, node_id, side, epc),
    FOREIGN KEY (plant_id, node_id) REFERENCES trace.epcis_events(plant_id, node_id)
);
CREATE INDEX idx_epcis_lot ON trace.epcis_materials (plant_id, lot_id) WHERE lot_id IS NOT NULL;
CREATE INDEX idx_epcis_unit ON trace.epcis_materials (plant_id, unit_id) WHERE unit_id IS NOT NULL;
CREATE INDEX idx_epcis_epc ON trace.epcis_materials (plant_id, epc);

RESET ROLE;
