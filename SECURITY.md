# Security Policy

## Scope

EPCIS is a local CLI, static analyzer (24 deterministic controls), PostgreSQL 17 kit scaffolder, EPCIS 2.0 event toolkit, and disposable loopback database verifier.

## Built-in Safety Boundaries

1. **Zero external runtime dependencies (Node.js):** The CLI and static analyzer use only Node.js built-in modules (`>=22.16.0`) and never download third-party packages at runtime.
2. **Untrusted workspace boundary:** `lib/workspace.cjs` rejects symlinks and junctions, also when scaffolding with `--force`, refuses paths escaping the selected project root, enforces per-file (4 MiB) and total scan (64 MiB / 10,000 files) budgets, and flags hidden bidirectional/invisible Unicode control characters (`lib/unicode.cjs`).
3. **Loopback-only live verification:** `scripts/verify-postgres.cjs` strictly refuses non-loopback hosts (`127.0.0.1`, `::1`, `localhost`) and refuses passwords embedded inside DSN URLs. A private cluster initialized by the verifier uses a random password and SCRAM authentication.
4. **No hardcoded secrets in kits:** Scaffolded SQL, Python edge workers, and ops configs use explicit placeholders (`REPLACE_WITH_*`) or environment variables (`PGTRACE_DB_DSN` / `PGTRACE_FIXTURE_PASSWORD`). Static control `T15` fails if hardcoded credentials appear in scripts, code, settings or SQL (the forms it looks for are listed in `docs/controls.md`).
5. **Privilege boundaries in SQL kits:** `SECURITY DEFINER` audit/calibration functions pin `SET search_path = pg_catalog, pg_temp` and revoke `EXECUTE` from `PUBLIC` (`T18`). PgBouncer `user_lookup` blocks superusers (`NOT rolsuper`) and expired accounts (`rolvaliduntil`, `T20`).

## EPCIS & CBV lab

Check externally supplied vocabulary with `cbv validate` before capture. Enable the chosen policy on the server with `--cbv`. Direct SQL calls do not execute that application policy. A normalized document and the party comparison can contain identifying data. Keep the originals, treat approval tables as access-controlled input, and share only reviewed outputs.

- Use synthetic inputs. The event and query commands can return full identifiers, sensor readings and business transactions. The demo HTML uses only bundled examples. The offline engine fetches no external context or event URL. The optional standards verifier downloads only fixed reference files and checks their SHA-256 digests.
- `epcis serve` listens on IPv4 loopback with a fixed plant and requires a random writer token in `PGTRACE_EPCIS_TOKEN`. An optional `PGTRACE_EPCIS_READ_TOKEN` can read every event in that plant. Keep both secrets and `PGPASSWORD` out of command lines and logs. Run the process locally with an isolated lab PostgreSQL role. Do not forward its port, share its tokens with partners or rely on it for TLS, tenant identity, field filtering, durable jobs or delivery guarantees.
- The adapter restricts DSNs to explicit loopback names and ports, strips ambient libpq routing variables and scopes each transaction to the application role and plant. Direct SQL clients can set custom PostgreSQL parameters. Trust only a service that binds the plant to an authenticated caller before applying RLS. Never give a trading partner the service account.
- Keep source bytes and signatures separately. The database stores event JSONB. Hash matching, append-only corrections and event ID checks cannot authenticate a sender. Validate input against the agreed GS1 schema and local partner policy before exchange.

## Reporting a Vulnerability

If you discover a security bug in the analyzer, scaffolder, SQL kits, or edge worker, please avoid posting live credentials or production schemas in public issues. Open a GitHub Security Advisory on `Technoetic/EPCIS-CBV` or report a minimal synthetic reproduction.
