-- ==============================================================================
-- [PG 17 Full Kit 03] Temporal Calibration Enforcement, Interlock, GS1 & PgBouncer
-- ==============================================================================

SET ROLE trace_owner;

-- ------------------------------------------------------------------------------
-- 1. PG 17 kernel-level calibration validity triggers (equivalent to PERIOD FK)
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
    BEFORE INSERT OR UPDATE OF equip_id, exec_period ON trace.operation_executions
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
BEGIN
    -- 1. Serialize concurrent scans for the same (plant, serial) within transaction scope
    PERFORM pg_advisory_xact_lock(hashtextextended(p_plant_id::text || ':' || p_serial_no, 0));

    -- 2. Idempotency check (+/- 1 day window; retries must resend original p_started_at)
    SELECT oe.exec_id INTO v_exec_id
    FROM trace.operation_executions oe
    WHERE oe.plant_id = p_plant_id
      AND oe.idempotency_key = p_idempotency_key
      AND oe.executed_at >= p_started_at - INTERVAL '1 day'
      AND oe.executed_at <= p_started_at + INTERVAL '1 day'
    LIMIT 1;

    IF FOUND THEN
        RETURN QUERY SELECT 'DUPLICATE_IGNORED', v_exec_id, 'Already processed idempotency_key';
        RETURN;
    END IF;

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
    IF v_unit.unit_status = 'SHIPPED' THEN
        RETURN QUERY SELECT 'INTERLOCK_SHIPPED', NULL::UUID, 'Unit is already SHIPPED; record RMA before rework';
        RETURN;
    END IF;

    -- 5. Active quality hold check (unit or direct parent lot; propagate in-plant holds via q03)
    SELECT EXISTS (
        SELECT 1 FROM trace.quality_holds qh
        WHERE qh.hold_status = 'ACTIVE'
          AND (qh.target_unit_id = v_unit.unit_id
               OR (v_unit.lot_id IS NOT NULL AND qh.target_lot_id = v_unit.lot_id))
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
        work_date, shift_code, idempotency_key
    ) VALUES (
        p_plant_id, v_unit.unit_id, p_op_code, p_op_seq, v_attempt_no, p_equip_id, p_operator_id,
        p_exec_result, p_defect_code,
        GREATEST(0, (EXTRACT(EPOCH FROM (p_ended_at - p_started_at)) * 1000)::int),
        tstzrange(p_started_at, GREATEST(p_ended_at, p_started_at + INTERVAL '1 millisecond'), '[)'),
        p_started_at, v_work_date, v_shift_code, p_idempotency_key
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
CREATE OR REPLACE FUNCTION mes.parse_gs1_barcode(p_raw TEXT)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE STRICT
AS $$
DECLARE
    v_str   TEXT;
    v_gs    TEXT := chr(29); -- <GS> Group Separator (ASCII 29, 0x1D)
    v_pos   INT := 1;
    v_len   INT;
    v_ai    TEXT;
    v_val   TEXT;
    v_next  INT;
    v_res   JSONB := '{}'::jsonb;
BEGIN
    v_str := trim(BOTH E'\r\n\t ' FROM p_raw);
    v_str := regexp_replace(v_str, '^\](C1|d2|Q3|e0)', '');
    v_len := length(v_str);

    WHILE v_pos <= v_len LOOP
        IF substr(v_str, v_pos, 1) = v_gs THEN
            v_pos := v_pos + 1;
            CONTINUE;
        END IF;

        v_ai := substr(v_str, v_pos, 2);
        IF v_ai = '01' THEN
            v_val := substr(v_str, v_pos + 2, 14);
            IF v_val !~ '^[0-9]{14}$' THEN
                RAISE EXCEPTION 'Invalid GS1 AI 01 GTIN-14 "%" at position %', v_val, v_pos;
            END IF;
            v_res := v_res || jsonb_build_object('gtin14', v_val);
            v_pos := v_pos + 16;
        ELSIF v_ai IN ('11', '17') THEN
            v_val := substr(v_str, v_pos + 2, 6);
            IF v_val !~ '^[0-9]{6}$' THEN
                RAISE EXCEPTION 'Invalid GS1 AI % date "%" at position %', v_ai, v_val, v_pos;
            END IF;
            v_res := v_res || jsonb_build_object(
                CASE WHEN v_ai = '11' THEN 'mfg_date_yymmdd' ELSE 'exp_date_yymmdd' END, v_val
            );
            v_pos := v_pos + 8;
        ELSIF v_ai IN ('10', '21') THEN
            v_next := strpos(substr(v_str, v_pos + 2), v_gs);
            IF v_next = 0 THEN
                v_val := substr(v_str, v_pos + 2);
                v_pos := v_len + 1;
            ELSE
                v_val := substr(v_str, v_pos + 2, v_next - 1);
                v_pos := v_pos + 2 + v_next;
            END IF;
            IF v_val = '' THEN
                RAISE EXCEPTION 'Empty GS1 AI % value at position %', v_ai, v_pos;
            END IF;
            v_res := v_res || jsonb_build_object(
                CASE WHEN v_ai = '10' THEN 'lot_no' ELSE 'serial_no' END, v_val
            );
        ELSE
            RAISE EXCEPTION 'Unsupported GS1 AI "%" at position % in raw string "%"', v_ai, v_pos, p_raw;
        END IF;
    END LOOP;

    RETURN v_res;
END;
$$;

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
        RAISE EXCEPTION 'Invalid GS1 date "%": expected 6 digits YYMMDD', p_yymmdd;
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
ALTER FUNCTION trace.enforce_equipment_calibration() OWNER TO trace_ri_guard;
ALTER FUNCTION trace.protect_referenced_calibration() OWNER TO trace_ri_guard;
REVOKE EXECUTE ON FUNCTION trace.enforce_equipment_calibration() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trace.protect_referenced_calibration() FROM PUBLIC;
GRANT USAGE ON SCHEMA master, trace TO trace_ri_guard;
GRANT SELECT ON master.equipment_hierarchy, master.equipment_calibrations, trace.operation_executions TO trace_ri_guard;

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
