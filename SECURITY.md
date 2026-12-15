# Security Policy

## Scope

`pg-traceability` is a local CLI, static analyzer (24 deterministic controls), PostgreSQL 17 kit scaffolder, and disposable loopback database verifier.

## Built-in Safety Boundaries

1. **Zero external runtime dependencies (Node.js):** The CLI and static analyzer use only Node.js built-in modules (`>=22.16.0`) and never download third-party packages at runtime.
2. **Untrusted workspace boundary:** `lib/workspace.cjs` rejects symlinks, refuses paths escaping the selected project root, enforces per-file (4 MiB) and total scan (64 MiB / 15,000 files) budgets, and flags hidden bidirectional/invisible Unicode control characters (`lib/unicode.cjs`).
3. **Loopback-only live verification:** `scripts/verify-postgres.cjs` strictly refuses non-loopback hosts (`127.0.0.1`, `::1`, `localhost`) and refuses passwords embedded inside DSN URLs.
4. **No hardcoded secrets in kits:** Scaffolded SQL, Python edge workers, and ops configs use explicit placeholders (`CHANGE_ME_*`) or environment variables (`PGTRACE_DB_DSN` / `PGTRACE_FIXTURE_PASSWORD`). Static control `T15` fails if hardcoded credentials appear in edge scripts.
5. **Privilege boundaries in SQL kits:** `SECURITY DEFINER` audit/calibration functions pin `SET search_path = pg_catalog, pg_temp` and revoke `EXECUTE` from `PUBLIC` (`T18`). PgBouncer `user_lookup` blocks superusers (`NOT rolsuper`) and expired accounts (`rolvaliduntil`, `T20`).

## Reporting a Vulnerability

If you discover a security bug in the analyzer, scaffolder, SQL kits, or edge worker, please avoid posting live credentials or production schemas in public issues. Open a GitHub Security Advisory on `Technoetic/pg-traceability` or report a minimal synthetic reproduction.
