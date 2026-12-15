-- ==============================================================================
-- [Full Query 06] Daily Audit Hash-Chain + Tail-Truncation Integrity Verification
-- Run as: postgres superuser or trace_owner (cross-plant verification).
-- Expected result: 0 rows from BOTH checks = 100% internal chain integrity.
-- ==============================================================================

-- Check A: Payload tampering & mid-chain deletion / broken prev_hash link
WITH verified AS (
    SELECT
        audit_id,
        plant_id,
        stream_key,
        chain_seq,
        prev_hash,
        row_hash,
        LAG(row_hash, 1, repeat('0', 64)) OVER (
            PARTITION BY plant_id, stream_key ORDER BY chain_seq
        ) AS expected_prev_hash,
        encode(sha256(convert_to(concat_ws('|',
            plant_id::text, stream_key, chain_seq::text,
            to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            db_user, app_user_id, reason_text, table_name, entity_id, action_type,
            COALESCE(before_data::text, ''), COALESCE(after_data::text, ''), prev_hash
        ), 'UTF8')), 'hex') AS recomputed_hash
    FROM audit.trace_events
)
SELECT audit_id,
       plant_id,
       stream_key,
       chain_seq,
       (prev_hash <> expected_prev_hash) AS broken_link,
       (row_hash  <> recomputed_hash)    AS tampered_payload
FROM verified
WHERE prev_hash <> expected_prev_hash
   OR row_hash  <> recomputed_hash
ORDER BY plant_id, stream_key, chain_seq;

-- Check B: Tail truncation, missing stream, head hash mismatch, or sequence gaps
SELECT COALESCE(h.plant_id, t.plant_id)     AS plant_id,
       COALESCE(h.stream_key, t.stream_key) AS stream_key,
       h.last_seq                           AS head_seq,
       t.max_seq                            AS ledger_max_seq,
       t.cnt                                AS ledger_rows,
       (COALESCE(t.max_seq, 0) <> COALESCE(h.last_seq, -1)) AS tail_seq_mismatch,
       (COALESCE(t.last_row_hash, repeat('0', 64)) <> COALESCE(h.last_hash, 'no-head')) AS tail_hash_mismatch,
       (COALESCE(t.cnt, 0) <> COALESCE(t.max_seq, 0) OR COALESCE(t.min_seq, 1) <> 1) AS seq_gap
FROM audit.chain_heads h
FULL JOIN (
    SELECT plant_id,
           stream_key,
           min(chain_seq) AS min_seq,
           max(chain_seq) AS max_seq,
           count(*)       AS cnt,
           (array_agg(row_hash ORDER BY chain_seq DESC))[1] AS last_row_hash
    FROM audit.trace_events
    GROUP BY plant_id, stream_key
) t USING (plant_id, stream_key)
WHERE COALESCE(t.max_seq, 0) <> COALESCE(h.last_seq, -1)
   OR COALESCE(t.last_row_hash, repeat('0', 64)) <> COALESCE(h.last_hash, 'no-head')
   OR COALESCE(t.cnt, 0) <> COALESCE(t.max_seq, 0)
   OR COALESCE(t.min_seq, 1) <> 1
ORDER BY 1, 2;
