-- ==============================================================================
-- [PG 17 Full Kit 04] ALCOA+ / 21 CFR Part 11 Tamper-Evident SHA-256 Audit Ledger
-- Hardened:
--   - Safe SECURITY DEFINER search_path = pg_catalog, pg_temp (built-in sha256())
--   - REVOKE EXECUTE FROM PUBLIC prevents temp-table trigger injection by app roles
--   - Strict append-only BEFORE UPDATE / DELETE / TRUNCATE triggers
-- Note: For full protection against rogue superusers, periodically export
--       audit.chain_heads hashes to external WORM storage or RFC 3161 TSA.
-- ==============================================================================

SET ROLE trace_owner;

CREATE TABLE audit.trace_events (
    audit_id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    plant_id        SMALLINT NOT NULL,
    stream_key      VARCHAR(64) NOT NULL,
    chain_seq       BIGINT NOT NULL,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    db_user         TEXT NOT NULL DEFAULT session_user,
    app_user_id     TEXT NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.user_id', true), ''), 'SYSTEM'),
    reason_text     TEXT NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.change_reason', true), ''), 'SYSTEM_OP'),
    table_name      TEXT NOT NULL,
    entity_id       TEXT NOT NULL,
    action_type     CHAR(1) NOT NULL CHECK (action_type IN ('I','U','D')),
    before_data     JSONB,
    after_data      JSONB,
    prev_hash       CHAR(64) NOT NULL,
    row_hash        CHAR(64) NOT NULL,
    UNIQUE (plant_id, stream_key, chain_seq)
);

CREATE TABLE audit.chain_heads (
    plant_id        SMALLINT NOT NULL,
    stream_key      VARCHAR(64) NOT NULL,
    last_seq        BIGINT NOT NULL DEFAULT 0,
    last_hash       CHAR(64) NOT NULL DEFAULT repeat('0', 64),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (plant_id, stream_key)
);

CREATE OR REPLACE FUNCTION audit.block_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'ALCOA+ Violation: audit.trace_events is strictly append-only (% blocked)', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_audit_ud ON audit.trace_events;
CREATE TRIGGER trg_block_audit_ud
    BEFORE UPDATE OR DELETE ON audit.trace_events
    FOR EACH ROW EXECUTE FUNCTION audit.block_audit_mutation();

DROP TRIGGER IF EXISTS trg_block_audit_trunc ON audit.trace_events;
CREATE TRIGGER trg_block_audit_trunc
    BEFORE TRUNCATE ON audit.trace_events
    FOR EACH STATEMENT EXECUTE FUNCTION audit.block_audit_mutation();

CREATE OR REPLACE FUNCTION audit.capture_tamper_evident_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_plant_id   SMALLINT;
    v_stream_key VARCHAR(64);
    v_entity_id  TEXT;
    v_before     JSONB;
    v_after      JSONB;
    v_prev_seq   BIGINT;
    v_prev_hash  CHAR(64);
    v_next_seq   BIGINT;
    v_now        TIMESTAMPTZ := now();
    v_canonical  TEXT;
    v_row_hash   CHAR(64);
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_plant_id  := NEW.plant_id;
        v_after     := to_jsonb(NEW);
        v_before    := NULL;
        v_entity_id := COALESCE(v_after->>'unit_id', v_after->>'hold_id', v_after->>'lot_id', v_after->>'edge_id', 'UNKNOWN');
    ELSIF TG_OP = 'UPDATE' THEN
        v_plant_id  := NEW.plant_id;
        v_before    := to_jsonb(OLD);
        v_after     := to_jsonb(NEW);
        IF v_before = v_after THEN RETURN NEW; END IF;
        v_entity_id := COALESCE(v_after->>'unit_id', v_after->>'hold_id', v_after->>'lot_id', v_after->>'edge_id', 'UNKNOWN');
    ELSE
        v_plant_id  := OLD.plant_id;
        v_before    := to_jsonb(OLD);
        v_after     := NULL;
        v_entity_id := COALESCE(v_before->>'unit_id', v_before->>'hold_id', v_before->>'lot_id', v_before->>'edge_id', 'UNKNOWN');
    END IF;

    v_stream_key := TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;

    INSERT INTO audit.chain_heads (plant_id, stream_key)
    VALUES (v_plant_id, v_stream_key)
    ON CONFLICT (plant_id, stream_key) DO NOTHING;

    SELECT last_seq, last_hash INTO v_prev_seq, v_prev_hash
    FROM audit.chain_heads
    WHERE plant_id = v_plant_id AND stream_key = v_stream_key
    FOR UPDATE;

    v_next_seq := v_prev_seq + 1;

    v_canonical := concat_ws('|',
        v_plant_id::text, v_stream_key, v_next_seq::text,
        to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        session_user,
        COALESCE(NULLIF(current_setting('app.user_id', true), ''), 'SYSTEM'),
        COALESCE(NULLIF(current_setting('app.change_reason', true), ''), 'SYSTEM_OP'),
        TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME,
        v_entity_id,
        substr(TG_OP, 1, 1),
        COALESCE(v_before::text, ''),
        COALESCE(v_after::text, ''),
        v_prev_hash
    );

    v_row_hash := encode(sha256(convert_to(v_canonical, 'UTF8')), 'hex');

    INSERT INTO audit.trace_events (
        plant_id, stream_key, chain_seq, occurred_at, table_name,
        entity_id, action_type, before_data, after_data, prev_hash, row_hash
    ) VALUES (
        v_plant_id, v_stream_key, v_next_seq, v_now, TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME,
        v_entity_id, substr(TG_OP, 1, 1), v_before, v_after, v_prev_hash, v_row_hash
    );

    UPDATE audit.chain_heads
    SET last_seq = v_next_seq, last_hash = v_row_hash, updated_at = v_now
    WHERE plant_id = v_plant_id AND stream_key = v_stream_key;

    RETURN COALESCE(NEW, OLD);
END;
$$;

-- Hardening: prevent app roles from attaching audit triggers onto their own pg_temp tables
REVOKE EXECUTE ON FUNCTION audit.capture_tamper_evident_change() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION audit.block_audit_mutation() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_audit_quality_holds ON trace.quality_holds;
CREATE TRIGGER trg_audit_quality_holds
    AFTER INSERT OR UPDATE OR DELETE ON trace.quality_holds
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

DROP TRIGGER IF EXISTS trg_audit_genealogy_rework ON trace.unit_genealogy;
CREATE TRIGGER trg_audit_genealogy_rework
    AFTER UPDATE OR DELETE ON trace.unit_genealogy
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

DROP TRIGGER IF EXISTS trg_audit_lots_qc ON mes.material_lots;
CREATE TRIGGER trg_audit_lots_qc
    AFTER UPDATE OF qc_status, expiration_date ON mes.material_lots
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

RESET ROLE;
