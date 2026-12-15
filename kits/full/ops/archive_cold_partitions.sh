#!/usr/bin/env bash
# ==============================================================================
# Cold Partition Archive to S3 Object Lock WORM (monthly non-peak cron)
# Only processes detached traceability partitions matching _pYYYYMMDD in archive.
# Restoring into a blank DB:
#   psql -d restore_db -c "CREATE SCHEMA archive"
#   pg_restore -l <file>.dump.zst | grep -Ev "FK CONSTRAINT|POLICY|ROW SECURITY" > restore.list
#   pg_restore --no-owner --no-privileges -L restore.list -d restore_db <file>.dump.zst
# ==============================================================================
set -euo pipefail

DB="${PG_TRACE_DB:-mes_traceability}"
ARCHIVE_DIR="${PG_ARCHIVE_SPOOL:-/pgarchive_spool/cold_dumps}"
S3_BUCKET="${PG_ARCHIVE_BUCKET:?Set PG_ARCHIVE_BUCKET (e.g. s3://plant-traceability-worm-archive/pg17)}"
BUCKET_NAME="${S3_BUCKET#s3://}"
BUCKET_HOST="${BUCKET_NAME%%/*}"
BUCKET_PREFIX="${BUCKET_NAME#*/}"

mkdir -p "$ARCHIVE_DIR"

TABLES=$(psql -d "$DB" -Atc "
  SELECT tablename
  FROM pg_tables
  WHERE schemaname = 'archive'
    AND tablename ~ '^(operation_executions|test_measurements)_p[0-9]{8}$'
  ORDER BY tablename;
")

for TBL in $TABLES; do
  DUMP_FILE="${ARCHIVE_DIR}/${TBL}.dump.zst"
  SHA_FILE="${DUMP_FILE}.sha256"

  echo "[INFO] Exporting archive.${TBL} -> ${DUMP_FILE}"
  # Drop PG 17 trace.uuidv7() column default so the standalone WORM archive restores into any blank DB
  psql -d "$DB" -v ON_ERROR_STOP=1 -c "
    DO \$\$
    DECLARE col text;
    BEGIN
      FOR col IN
        SELECT a.attname
        FROM pg_attribute a
        JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = format('archive.%I', '${TBL}')::regclass
          AND pg_get_expr(d.adbin, d.adrelid) LIKE '%trace.uuidv7%'
      LOOP
        EXECUTE format('ALTER TABLE archive.%I ALTER COLUMN %I DROP DEFAULT', '${TBL}', col);
      END LOOP;
    END \$\$;
  "
  pg_dump -d "$DB" -t "archive.\"${TBL}\"" --format=custom --compress=zstd:3 -f "$DUMP_FILE"
  sha256sum "$DUMP_FILE" > "$SHA_FILE"

  aws s3 cp "$DUMP_FILE" "${S3_BUCKET}/${TBL}.dump.zst" --checksum-algorithm SHA256
  aws s3 cp "$SHA_FILE"  "${S3_BUCKET}/${TBL}.dump.zst.sha256"

  aws s3api head-object --bucket "$BUCKET_HOST" --key "${BUCKET_PREFIX}/${TBL}.dump.zst" >/dev/null
  psql -d "$DB" -v ON_ERROR_STOP=1 -c "DROP TABLE archive.\"${TBL}\";"
  rm -f "$DUMP_FILE" "$SHA_FILE"
  echo "[OK] Archived and purged archive.${TBL}"
done
