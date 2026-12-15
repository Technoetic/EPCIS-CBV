-- ==============================================================================
-- [Full Query 07] PostgreSQL 17 Day-2 DBA Diagnostics (4 Queries)
-- Verified against PostgreSQL 17 system views (pg_stat_io, pg_stat_checkpointer).
-- ==============================================================================

-- [Diag 1] Live lock blocking chains & stale idle-in-transaction sessions
SELECT a.pid,
       a.usename,
       a.application_name,
       a.state,
       now() - a.xact_start AS xact_age,
       pg_blocking_pids(a.pid) AS blocked_by_pids,
       left(a.query, 120) AS query_snippet
FROM pg_stat_activity a
WHERE cardinality(pg_blocking_pids(a.pid)) > 0
   OR (a.state = 'idle in transaction' AND now() - a.state_change > INTERVAL '10 seconds')
ORDER BY xact_age DESC;

-- [Diag 2] PostgreSQL 17 pg_stat_io backend I/O profile (uses op_bytes on PG 17, read_bytes if upgraded to PG 18)
SELECT io.backend_type,
       io.object,
       io.context,
       io.reads,
       COALESCE((to_jsonb(io)->>'read_bytes')::bigint,  io.reads  * (to_jsonb(io)->>'op_bytes')::bigint) AS read_bytes,
       io.writes,
       COALESCE((to_jsonb(io)->>'write_bytes')::bigint, io.writes * (to_jsonb(io)->>'op_bytes')::bigint) AS write_bytes,
       io.hits,
       io.evictions,
       io.fsyncs,
       round(io.read_time::numeric, 1) AS read_ms
FROM pg_stat_io io
WHERE io.reads > 0 OR io.writes > 0 OR io.evictions > 0
ORDER BY io.writes DESC, io.reads DESC;

-- [Diag 3] PostgreSQL 17 pg_stat_checkpointer (high num_requested -> increase max_wal_size)
SELECT num_timed,
       num_requested,
       restartpoints_timed,
       restartpoints_req,
       restartpoints_done,
       round(write_time::numeric / 1000, 1) AS write_sec,
       round(sync_time::numeric / 1000, 1)  AS sync_sec,
       buffers_written
FROM pg_stat_checkpointer;

-- [Diag 4] Low-overhead index bloat heuristic (bytes_per_row)
-- For exact off-peak checks use pgstattuple: pgstatindex() for B-tree, pgstatginindex() for GIN.
SELECT i.schemaname,
       c.relname AS table_name,
       i.indexrelname AS index_name,
       pg_size_pretty(pg_relation_size(i.indexrelid)) AS index_size,
       c.reltuples::bigint AS est_rows,
       CASE WHEN c.reltuples > 0
            THEN round((pg_relation_size(i.indexrelid) / c.reltuples)::numeric, 1)
       END AS bytes_per_row
FROM pg_stat_user_indexes i
JOIN pg_class c ON c.oid = i.relid
WHERE pg_relation_size(i.indexrelid) > 100 * 1024 * 1024
ORDER BY pg_relation_size(i.indexrelid) DESC
LIMIT 15;
