-- ==============================================================================
-- [PG 17 Full Kit 03] Temporal Calibration Enforcement, Interlock, GS1 & PgBouncer
-- ==============================================================================

SET ROLE trace_owner;

-- ------------------------------------------------------------------------------
-- 1. PG 17 policy: a single calibration record must cover the whole operation
--    Attached to partitioned parent trace.operation_executions -> inherited by all
--    existing and future child partitions automatically in PostgreSQL 17.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trace.enforce_equipment_calibration()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.exec_period IS NULL OR isempty(NEW.exec_period) THEN
        RAISE EXCEPTION 'Calibration violation: exec_period must be a non-empty tstzrange'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_opexec_period_nonempty';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM master.equipment_calibrations c
        JOIN master.equipment_hierarchy e ON e.equip_id = c.equip_id
        WHERE c.equip_id = NEW.equip_id
          AND e.plant_id = NEW.plant_id
          AND c.valid_period @> NEW.exec_period
        FOR SHARE OF c
    ) THEN
        RAISE EXCEPTION 'Calibration violation: equipment % (plant %) has no valid calibration covering %',
            NEW.equip_id, NEW.plant_id, NEW.exec_period
            USING ERRCODE = '23503', CONSTRAINT = 'fk_op_equip_cal_period';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_opexec_calibration_period ON trace.operation_executions;
CREATE TRIGGER trg_opexec_calibration_period
    BEFORE INSERT OR UPDATE OF plant_id, equip_id, exec_period ON trace.operation_executions
    FOR EACH ROW EXECUTE FUNCTION trace.enforce_equipment_calibration();

-- Prevent deleting or shrinking a calibration window that already backs recorded operations
CREATE OR REPLACE FUNCTION trace.protect_referenced_calibration()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF EXISTS (
            SELECT 1
            FROM trace.operation_executions oe
            WHERE oe.equip_id = OLD.equip_id
              AND OLD.valid_period @> oe.exec_period
        ) THEN
            RAISE EXCEPTION 'Calibration in use: cannot delete calibration % referenced by operation_executions',
                OLD.cert_no
                USING ERRCODE = '23503', CONSTRAINT = 'fk_op_equip_cal_period';
        END IF;
        RETURN OLD;
    END IF;

    IF NEW.equip_id <> OLD.equip_id OR NOT (NEW.valid_period @> OLD.valid_period) THEN
        IF EXISTS (
            SELECT 1
            FROM trace.operation_executions oe
            WHERE oe.equip_id = OLD.equip_id
              AND OLD.valid_period @> oe.exec_period
              AND (NEW.equip_id <> OLD.equip_id OR NOT (NEW.valid_period @> oe.exec_period))
        ) THEN
            RAISE EXCEPTION 'Calibration in use: cannot narrow calibration % covering existing operation_executions',
                OLD.cert_no
                USING ERRCODE = '23503', CONSTRAINT = 'fk_op_equip_cal_period';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_referenced_calibration ON master.equipment_calibrations;
CREATE TRIGGER trg_protect_referenced_calibration
    BEFORE UPDATE OR DELETE ON master.equipment_calibrations
    FOR EACH ROW EXECUTE FUNCTION trace.protect_referenced_calibration();

-- Lock down SECURITY DEFINER trigger functions so app roles cannot invoke them on temp tables
REVOKE EXECUTE ON FUNCTION trace.enforce_equipment_calibration() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trace.protect_referenced_calibration() FROM PUBLIC;

-- A status reset alone cannot make a mapped shipment eligible for work again.
CREATE OR REPLACE FUNCTION trace.shipment_recorded(
    p_plant int, p_unit uuid, p_status text, p_shipped_at timestamptz
) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT p_status = 'SHIPPED' OR p_shipped_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM mes.shipment_units su WHERE su.plant_id = p_plant AND su.unit_id = p_unit
    )
$$;

-- One receipt per logical ID across every time partition. AFTER INSERT only:
-- a row suppressed by ON CONFLICT must never leave an orphan receipt.
CREATE OR REPLACE FUNCTION trace.register_fact()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_ARGV[0] = 'measurement' THEN
        INSERT INTO trace.ingest_receipts (plant_id, stream, event_key, event_at, fact_id)
        VALUES (NEW.plant_id, 'measurement', NEW.meas_id::text, NEW.measured_at, NEW.meas_id);
    ELSE
        INSERT INTO trace.ingest_receipts (plant_id, stream, event_key, event_at, fact_id)
        VALUES (NEW.plant_id, 'operation', NEW.idempotency_key, NEW.executed_at, NEW.exec_id);
    END IF;
    RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION trace.register_fact() FROM PUBLIC;
CREATE TRIGGER trg_measurement_receipt AFTER INSERT ON trace.test_measurements
    FOR EACH ROW EXECUTE FUNCTION trace.register_fact('measurement');
CREATE TRIGGER trg_operation_receipt AFTER INSERT ON trace.operation_executions
    FOR EACH ROW EXECUTE FUNCTION trace.register_fact('operation');

-- ------------------------------------------------------------------------------
-- 2. Process Execution + Poka-Yoke Interlock + Idempotent Duplicate Suppression
--    Call example (explicit ::smallint casts required):
--      SELECT * FROM trace.record_operation_with_interlock(
--        10::smallint, 'FG-20261215-000123', 'EOL_TEST', 20::smallint, 10::smallint,
--        <equip_id>, 'op.kim', 'PASS', NULL,
--        '2026-12-15 14:00:00+09', '2026-12-15 14:00:04+09', 'K-FG000123-20');
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trace.record_operation_with_interlock(
    p_plant_id        SMALLINT,
    p_serial_no       VARCHAR,
    p_op_code         VARCHAR,
    p_op_seq          SMALLINT,
    p_required_prev   SMALLINT,
    p_equip_id        BIGINT,
    p_operator_id     VARCHAR,
    p_exec_result     VARCHAR,
    p_defect_code     VARCHAR,
    p_started_at      TIMESTAMPTZ,
    p_ended_at        TIMESTAMPTZ,
    p_idempotency_key VARCHAR
) RETURNS TABLE (result_status TEXT, result_exec_id UUID, result_message TEXT)
LANGUAGE plpgsql
AS $$
DECLARE
    v_unit          mes.serialized_units%ROWTYPE;
    v_plant         master.plants%ROWTYPE;
    v_local_ts      TIMESTAMP;
    v_work_date     DATE;
    v_shift_code    VARCHAR(8);
    v_exec_id       UUID;
    v_has_hold      BOOLEAN;
    v_attempt_no    SMALLINT;
    v_receipt       trace.ingest_receipts%ROWTYPE;
    v_identical     BOOLEAN;
BEGIN
    IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) > 128
       OR p_started_at IS NULL OR p_ended_at IS NULL OR p_ended_at < p_started_at THEN
        RAISE EXCEPTION 'Invalid operation key or time range' USING ERRCODE = '22023';
    END IF;

    -- Serialize retries even if they disagree about the unit. The two-key
    -- advisory lock namespace is disjoint from the serial's bigint lock.
    PERFORM pg_advisory_xact_lock(p_plant_id::int, hashtext(p_idempotency_key));
    SELECT * INTO v_receipt
    FROM trace.ingest_receipts
    WHERE plant_id = p_plant_id AND stream = 'operation' AND event_key = p_idempotency_key;

    IF FOUND THEN
        SELECT (u.serial_no, oe.op_code, oe.op_seq, oe.requested_prev, oe.equip_id,
                oe.operator_id, oe.exec_result, oe.defect_code, oe.executed_at, oe.requested_end)
               IS NOT DISTINCT FROM
               (p_serial_no, p_op_code, p_op_seq, p_required_prev, p_equip_id,
                p_operator_id, p_exec_result, p_defect_code, p_started_at, p_ended_at)
        INTO v_identical
        FROM trace.operation_executions oe
        JOIN mes.serialized_units u ON u.unit_id = oe.unit_id AND u.plant_id = oe.plant_id
        WHERE oe.plant_id = p_plant_id AND oe.executed_at = v_receipt.event_at
          AND oe.exec_id = v_receipt.fact_id AND oe.idempotency_key = p_idempotency_key;
        IF v_identical THEN
            RETURN QUERY SELECT 'DUPLICATE_IGNORED', v_receipt.fact_id, 'Original result retained';
        ELSE
            RETURN QUERY SELECT 'IDEMPOTENCY_CONFLICT', v_receipt.fact_id,
                'Key already used with different or unverifiable request data';
        END IF;
        RETURN;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended(p_plant_id::text || ':' || p_serial_no, 0));

    -- 3. Lock target unit row
    SELECT * INTO v_unit
    FROM mes.serialized_units
    WHERE plant_id = p_plant_id AND serial_no = p_serial_no
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'REJECTED', NULL::UUID, 'Unknown serial_no';
        RETURN;
    END IF;

    -- 4. Guard shipped units from silent regression back to WIP
    IF trace.shipment_recorded(p_plant_id, v_unit.unit_id, v_unit.unit_status, v_unit.shipped_at) THEN
        RETURN QUERY SELECT 'INTERLOCK_SHIPPED', NULL::UUID, 'Unit is already SHIPPED; record RMA before rework';
        RETURN;
    END IF;

    -- 5. Active quality hold check (unit or direct parent lot; propagate in-plant holds via q03)
    SELECT EXISTS (
        SELECT 1 FROM trace.quality_holds qh
        WHERE qh.plant_id = p_plant_id AND qh.hold_status = 'ACTIVE'
          AND (qh.target_unit_id = v_unit.unit_id
               OR (qh.target_type = 'LOT' AND v_unit.lot_id IS NOT NULL AND qh.target_lot_id = v_unit.lot_id))
    ) INTO v_has_hold;

    IF v_has_hold OR v_unit.unit_status IN ('HOLD','SCRAPPED') THEN
        RETURN QUERY SELECT 'INTERLOCK_HOLD', NULL::UUID, 'Unit or parent lot is under active quality hold';
        RETURN;
    END IF;

    -- 6. Mandatory prior routing check
    IF p_required_prev > 0 AND v_unit.last_op_seq < p_required_prev THEN
        RETURN QUERY SELECT 'INTERLOCK_ROUTING', NULL::UUID,
            format('Previous op_seq %s not completed (current: %s)', p_required_prev, v_unit.last_op_seq);
        RETURN;
    END IF;

    -- 7. Deterministic plant-local work_date & shift_code
    SELECT * INTO v_plant FROM master.plants WHERE plant_id = p_plant_id;
    v_local_ts := p_started_at AT TIME ZONE v_plant.iana_timezone;
    v_work_date := (v_local_ts - v_plant.day_start_offset)::date;
    v_shift_code := CASE
        WHEN EXTRACT(HOUR FROM v_local_ts) BETWEEN 6 AND 13 THEN 'DAY'
        WHEN EXTRACT(HOUR FROM v_local_ts) BETWEEN 14 AND 21 THEN 'SWING'
        ELSE 'NIGHT'
    END;

    -- 8. Attempt counter & partitioned fact insert (expired calibration raises SQLSTATE 23503)
    SELECT COALESCE(MAX(attempt_no), 0) + 1 INTO v_attempt_no
    FROM trace.operation_executions
    WHERE unit_id = v_unit.unit_id AND op_seq = p_op_seq
      AND executed_at >= v_unit.created_at;

    INSERT INTO trace.operation_executions (
        plant_id, unit_id, op_code, op_seq, attempt_no, equip_id, operator_id,
        exec_result, defect_code, cycle_time_ms, exec_period, executed_at,
        work_date, shift_code, idempotency_key, requested_prev, requested_end
    ) VALUES (
        p_plant_id, v_unit.unit_id, p_op_code, p_op_seq, v_attempt_no, p_equip_id, p_operator_id,
        p_exec_result, p_defect_code,
        GREATEST(0, (EXTRACT(EPOCH FROM (p_ended_at - p_started_at)) * 1000)::int),
        -- Preserve the exact interval even below one millisecond. A single
        -- instant uses a closed point so it cannot cross a calibration boundary.
        tstzrange(p_started_at, p_ended_at, CASE WHEN p_started_at = p_ended_at THEN '[]' ELSE '[)' END),
        p_started_at, v_work_date, v_shift_code, p_idempotency_key, p_required_prev, p_ended_at
    ) RETURNING exec_id INTO v_exec_id;

    -- 9. Update unit status & highest completed op_seq
    UPDATE mes.serialized_units
    SET last_op_seq = CASE WHEN p_exec_result = 'PASS' THEN GREATEST(last_op_seq, p_op_seq) ELSE last_op_seq END,
        unit_status = CASE WHEN p_exec_result = 'FAIL' THEN 'FAIL'
                           WHEN p_exec_result = 'REWORK' THEN 'REWORK'
                           ELSE 'WIP' END,
        updated_at  = now()
    WHERE unit_id = v_unit.unit_id;

    RETURN QUERY SELECT 'OK', v_exec_id, 'Recorded successfully';
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. GS1-128 / GS1 DataMatrix Barcode Parser (AI 01, 10, 11, 17, 21)
-- ------------------------------------------------------------------------------
-- Safe GS1 YYMMDD -> DATE conversion (DD=00 resolves to end-of-month; 51/-50 century rule)
CREATE OR REPLACE FUNCTION mes.gs1_yymmdd_to_date(p_yymmdd TEXT, p_ref_date DATE DEFAULT CURRENT_DATE)
RETURNS DATE
LANGUAGE plpgsql
STABLE STRICT
AS $$
DECLARE
    v_yy   INT;
    v_mm   INT;
    v_dd   INT;
    v_diff INT;
    v_year INT;
BEGIN
    IF p_yymmdd !~ '^[0-9]{6}$' THEN
        RAISE EXCEPTION 'Invalid GS1 date, expected 6 digits YYMMDD' USING ERRCODE = '22023';
    END IF;
    v_yy := substr(p_yymmdd, 1, 2)::int;
    v_mm := substr(p_yymmdd, 3, 2)::int;
    v_dd := substr(p_yymmdd, 5, 2)::int;
    v_diff := v_yy - (EXTRACT(YEAR FROM p_ref_date)::int % 100);
    v_year := (EXTRACT(YEAR FROM p_ref_date)::int / 100) * 100 + v_yy
              + CASE WHEN v_diff >= 51 THEN -100 WHEN v_diff <= -50 THEN 100 ELSE 0 END;
    IF v_dd = 0 THEN
        RETURN (make_date(v_year, v_mm, 1) + INTERVAL '1 month' - INTERVAL '1 day')::date;
    END IF;
    RETURN make_date(v_year, v_mm, v_dd);
END;
$$;

-- Check the entire 14-digit string, including its check digit.
CREATE OR REPLACE FUNCTION mes.valid_gtin14(p_value TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
    SELECT CASE WHEN p_value COLLATE "C" ~ '^[0-9]{14}$' THEN
        (SELECT sum(substr(p_value, n, 1)::int * CASE WHEN n % 2 = 1 THEN 3 ELSE 1 END)
         FROM generate_series(1, 14) n) % 10 = 0
    ELSE false END
$$;

-- Existing deployments may contain older bad labels. Enforce all new writes and
-- validate legacy rows separately during the upgrade after reconciling them.
ALTER TABLE master.items ADD CONSTRAINT ck_items_gtin14_check_digit
    CHECK (mes.valid_gtin14(gtin14::text)) NOT VALID;

-- Parse a supported element string, including scanner prefixes. A lot-only scan
-- is allowed. Callers validating a complete trade item must also require AI 01.
CREATE OR REPLACE FUNCTION mes.parse_gs1_barcode(p_raw TEXT, p_ref_date DATE)
RETURNS JSONB
LANGUAGE plpgsql
STABLE STRICT
AS $$
DECLARE
    v_str TEXT := regexp_replace(rtrim(p_raw, E'\r\n'), '^\](C1|d2|Q3|e0)', '');
    v_gs CONSTANT TEXT := chr(29);
    v_chars CONSTANT TEXT := $chars$!"%&'()*+,-./0123456789:;<=>?ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz$chars$;
    v_pos INT := 1;
    v_ai TEXT;
    v_val TEXT;
    v_key TEXT;
    v_res JSONB := '{}'::jsonb;
BEGIN
    IF length(v_str) = 0 THEN
        RAISE EXCEPTION 'Empty GS1 element string' USING ERRCODE = '22023';
    END IF;
    WHILE v_pos <= length(v_str) LOOP
        v_ai := substr(v_str, v_pos, 2);
        v_key := CASE v_ai
            WHEN '01' THEN 'gtin14' WHEN '10' THEN 'lot_no' WHEN '21' THEN 'serial_no'
            WHEN '11' THEN 'mfg_date_yymmdd' WHEN '17' THEN 'exp_date_yymmdd' END;
        IF v_key IS NULL THEN
            RAISE EXCEPTION 'Unsupported GS1 AI or misplaced separator at position %', v_pos
                USING ERRCODE = '22023';
        END IF;
        IF v_res ? v_key THEN
            RAISE EXCEPTION 'Duplicate GS1 AI %', v_ai USING ERRCODE = '22023';
        END IF;
        v_pos := v_pos + 2;
        IF v_ai = '01' THEN
            v_val := substr(v_str, v_pos, 14);
            IF NOT mes.valid_gtin14(v_val) THEN
                RAISE EXCEPTION 'Invalid GS1 AI 01 GTIN-14 or check digit' USING ERRCODE = '22023';
            END IF;
        ELSIF v_ai IN ('11', '17') THEN
            v_val := substr(v_str, v_pos, 6);
            PERFORM mes.gs1_yymmdd_to_date(v_val, p_ref_date);
        ELSE
            v_val := split_part(substr(v_str, v_pos), v_gs, 1);
            IF length(v_val) NOT BETWEEN 1 AND 20 OR translate(v_val, v_chars, '') <> '' THEN
                RAISE EXCEPTION 'GS1 AI % requires 1..20 CSET 82 characters', v_ai
                    USING ERRCODE = '22023';
            END IF;
        END IF;
        v_res := v_res || jsonb_build_object(v_key, v_val);
        v_pos := v_pos + length(v_val);
        IF substr(v_str, v_pos, 1) = v_gs THEN
            v_pos := v_pos + 1;
        END IF;
    END LOOP;
    RETURN v_res;
END;
$$;

-- Keep the original signature. Specify a reference date for reproducible replays.
CREATE OR REPLACE FUNCTION mes.parse_gs1_barcode(p_raw TEXT)
RETURNS JSONB LANGUAGE sql STABLE STRICT
AS $$ SELECT mes.parse_gs1_barcode(p_raw, CURRENT_DATE) $$;

-- ------------------------------------------------------------------------------
-- 4. Serial Block Pre-Allocation (with p_block_size > 0 safety check)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mes.allocate_serial_block(
    p_plant_id   SMALLINT,
    p_line_code  VARCHAR,
    p_work_date  DATE,
    p_block_size INTEGER DEFAULT 500
) RETURNS TABLE (start_seq BIGINT, end_seq BIGINT)
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_block_size IS NULL OR p_block_size <= 0 THEN
        RAISE EXCEPTION 'p_block_size must be a positive integer (got %)', p_block_size
            USING ERRCODE = '22023';
    END IF;

    RETURN QUERY
    INSERT INTO mes.serial_block_counters (plant_id, line_code, work_date, last_allocated_seq)
    VALUES (p_plant_id, p_line_code, p_work_date, p_block_size)
    ON CONFLICT (plant_id, line_code, work_date)
    DO UPDATE SET last_allocated_seq = mes.serial_block_counters.last_allocated_seq + EXCLUDED.last_allocated_seq
    RETURNING (last_allocated_seq - p_block_size + 1) AS start_seq, last_allocated_seq AS end_seq;
END;
$$;

RESET ROLE;

-- Transfer PG 17 calibration RI triggers to dedicated NOLOGIN BYPASSRLS role so
-- FORCE ROW LEVEL SECURITY on business tables never blocks RI calibration checks
ALTER FUNCTION trace.register_fact() OWNER TO trace_ri_guard;
REVOKE EXECUTE ON FUNCTION trace.register_fact() FROM PUBLIC;
GRANT INSERT ON trace.ingest_receipts TO trace_ri_guard;
ALTER FUNCTION trace.enforce_equipment_calibration() OWNER TO trace_ri_guard;
ALTER FUNCTION trace.protect_referenced_calibration() OWNER TO trace_ri_guard;
REVOKE EXECUTE ON FUNCTION trace.enforce_equipment_calibration() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trace.protect_referenced_calibration() FROM PUBLIC;
GRANT USAGE ON SCHEMA master, trace TO trace_ri_guard;
GRANT SELECT ON master.equipment_hierarchy, master.equipment_calibrations, trace.operation_executions TO trace_ri_guard;
-- Row locking requires UPDATE privilege on at least one column.
GRANT UPDATE (valid_period) ON master.equipment_calibrations TO trace_ri_guard;

-- ------------------------------------------------------------------------------
-- 5. PgBouncer auth_query function (requires superuser owner to read pg_authid)
--    Blocks superusers & expired accounts (VALID UNTIL < now() -> NULL passwd)
-- ------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS pgbouncer;

CREATE OR REPLACE FUNCTION pgbouncer.user_lookup(p_username TEXT)
RETURNS TABLE (usename NAME, passwd TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT rolname,
           CASE WHEN rolvaliduntil < now() THEN NULL ELSE rolpassword END
    FROM pg_authid
    WHERE rolname = p_username
      AND rolcanlogin
      AND NOT rolsuper;
$$;

REVOKE ALL ON SCHEMA pgbouncer FROM PUBLIC;
REVOKE ALL ON FUNCTION pgbouncer.user_lookup(TEXT) FROM PUBLIC;
GRANT USAGE ON SCHEMA pgbouncer TO pgbouncer_auth;
GRANT EXECUTE ON FUNCTION pgbouncer.user_lookup(TEXT) TO pgbouncer_auth;
