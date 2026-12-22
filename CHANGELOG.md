# Changelog

## 0.11.0 — 2026-12-22

- **Write guard: WHERE must be at the outermost level.** `UPDATE t SET v = (SELECT max(v) FROM u WHERE id = 1)` previously passed the mandatory-WHERE check because the subquery contained `WHERE`, even though the outer UPDATE was a full-table update. `hasTopLevelWhere(masked)` now tracks parenthesis depth and only a depth-0 `WHERE` counts (`DELETE ... USING (SELECT ... WHERE ...)` is fixed the same way). Real `WHERE` clauses and subquery filters on an already-filtered statement still pass.
- **Read-only strict function allowlist (opt-in).** New connection fields `readonlyStrict: true` (or env `JMG_READONLY_STRICT=1`) and `readonlyAllowFunctions: ["my_safe_fn", "app.safe_fn"]`. In strict mode every detected function call must be in the built-in read-only allowlist or the explicit list; unknown/UDF/quoted/schema-qualified functions are rejected before execution; the dangerous-function denylist still runs first and cannot be overridden by the allowlist. CTE column lists (`WITH x(a) AS ...`) are not mistaken for calls. Function scanner keeps names from quoted identifiers and ANSI_QUOTES `"SLEEP"(5)` (MySQL).
- **Read-only guard rejects sequence mutations**: Oracle/DM `seq.NEXTVAL` pseudo-column and SQL Server/H2/etc `NEXT VALUE FOR seq` are rejected (PG `t.nextval` column reference is not mis-killed).
- **Expanded dangerous-function denylist**: Oracle `DBMS_SQL`, `DBMS_XMLGEN`, `DBMS_XDB`, `DBMS_JOB`, `DBMS_STATS`, `DBMS_ADVISOR`, `DBMS_SESSION`, `DBMS_APPLICATION_INFO`, `UTL_MAIL` (while `DBMS_XPLAN.DISPLAY` remains allowed); SQL Server `fn_xe_file_target_read_file`, `fn_trace_gettable`, `fn_get_audit_file`, `fn_dump_dblog`, `dm_os_enumerate_filesystem`, `dm_os_file_exists`, `dm_os_directory_exists`; PostgreSQL `pg_ls_logdir/waldir/tmpdir/archive_statusdir`, `pg_logdir_ls`, replication slot/promote/backup functions; Hive `java_method`/`reflect`; ClickHouse external table functions (`mysql`, `postgresql`, `mongodb`, `redis`, `gcs`, `oss`, `cos`, `s3Cluster`, `azureBlobStorageCluster`, `deltaLake`, `iceberg`, `hudi`, `external`, `input`).
- **Procedural bodies**: `CREATE PROCEDURE` / `CREATE FUNCTION` / `DO $$ ... $$` / `BEGIN ... END` remain structurally unreachable from both `db_query` and `db_execute` (rejected as first-keyword/multi-statement/unsupported type); added explicit regressions. A real AST parser / default-deny mode for writable connections is still future work — strict mode is an opt-in lexical allowlist, not a formal proof.
- **Tests**: `test/readonly-guard.test.js` **30** assertions (new: top-level WHERE, strict UDF allowlist, sequence mutation, procedural definitions, expanded denylist + ANSI_QUOTES); `test/regress.js` **98** (strict-mode UDF rejection via connection JSON, builtin allowed, nested-WHERE block); `npm test` total **206** (30 read-only + 98 write-guard + 31 credential-reference + 18 HTTP/SSE + 10 timeout/cancel + 19 i18n). Credential-ref cleanup now retries temp deletion on Windows to avoid a transient EPERM from the just-killed daemon JVM.

## 0.10.0 — 2026-12-22

- **Runtime i18n (`JMG_LANG`)**: every user-facing runtime message — tool descriptions/schemas, guard errors, daemon/CLI/credential-bridge errors, HTTP transport errors, and the Java bridge's user-facing output — now goes through a message catalog. Default stays Chinese (backward compatible); `JMG_LANG=en` switches the whole runtime to English via `locale/messages.en.json` (253 entries). Missing translations fall back to the source text.
- **HTTP / SSE transport with Bearer auth**: `server.js --transport http` / `--http` / `JMG_TRANSPORT=http` serves a stateless **Streamable HTTP** endpoint at `POST /mcp` plus legacy **SSE** (`GET /sse`, `POST /messages?sessionId=…`). Every endpoint requires `Authorization: Bearer <token>` (`JMG_HTTP_TOKEN` or an auto-generated `$JMG_HOME/http-token`, 32-byte hex, chmod 600; token values never logged). Binds loopback by default; non-loopback requires `JMG_HTTP_ALLOW_REMOTE=1`; Host/Origin allowlists (`JMG_HTTP_ALLOWED_HOSTS` / `JMG_HTTP_ALLOWED_ORIGINS`), DNS-rebinding checks, `GET /healthz` for liveness. CLI `jdbc-mcp-guard --http --port 8787` works too.
- **Statement-level timeout / cancellation**: MCP request cancellation (`AbortSignal` / `notifications/cancelled`) now propagates to the resident JVM: Node sends `{"op":"cancel","target":<id>}`, the Java daemon calls `Statement.cancel()` on that statement (not just dropping the MCP request). A Java-side per-statement timeout watchdog calls `cancel()` as well for drivers that ignore `setQueryTimeout`; cancelled writes roll back and release the connection lock. One-shot JVM paths kill the child on abort. New `test/timeout-cancel.test.js` (10 assertions: MCP abort on a recursive query, `timeout=1s`, write cancel + rollback).
- **Non-transactional dialects fail closed on writes**: ClickHouse / Trino / Presto / Hive cannot roll back transactions, so `dry-run` and `maxAffected` guarantees cannot hold. `db_execute` now refuses all writes on those dialects with a clear error; `db_query` still works. New unit/integration expectations cover this.
- **Real-database CI matrix expanded**: `test/real-db.test.js` now also drives **Oracle Free 23, DB2 11.5, Dameng DM8** (transactional CRUD/rollback/schema/index/explain limits) and read-only **ClickHouse 24.8, Trino 451** (schema/index/explain/guard/non-transactional write refusal), each as its own GitHub Actions job with a service container. Oracle/DB2/DM connection URLs can be supplied explicitly via `JMG_TEST_<DIALECT>_URL`; Oracle service-name URLs (`database` starting with `/` or explicit URL) are handled.
- **Tests**: `npm test` now runs 25 read-only guard + 95 write-guard + 31 credential-reference + 18 HTTP/SSE + 10 timeout/cancel + 19 i18n assertions. New `test/http-transport.test.js` covers 401/403/405, Host header, token auto-generation, Streamable HTTP and SSE client roundtrips, and non-loopback refusal. `test/i18n.test.js` checks tools/list contains no CJK under `JMG_LANG=en`, representative error paths, CLI/Java help, and catalog completeness. `test:pack`, `test:dockerfile` updated for `i18n.js` + `locale/messages.en.json`.

## 0.9.0 — 2026-12-22

- **Fix (write guard / WHERE bypass)**: quoted identifiers are now masked as identifiers instead of passing their contents into keyword checks. Previously MySQL backtick `` UPDATE t SET `where` = 1 `` (and SQL Server bracket `UPDATE t SET [where] = 1`) satisfied the mandatory-WHERE check on an all-row update; PostgreSQL double-quoted `"where"` is masked too. Real `WHERE` clauses and quoted column names in ordinary statements keep working.
- **Fix (read-only guard / `#` comment scope)**: `#` is now a line comment only for MySQL-family dialects. PostgreSQL's `#` is the bitwise-XOR operator, so `SELECT 1 # pg_sleep(10)` / `SELECT 1 # nextval('s')` used to hide the function call behind a fake comment; it is now rejected. Write guard `DELETE FROM t # WHERE id=1` is still rejected on MySQL while PostgreSQL treats the `WHERE` as real syntax.
- **Fix (read-only guard / quoted function names)**: the side-effect/row-lock function denylist now also scans quoted identifiers — `"nextval"('s')`, `"pg_catalog"."setval"(...)`, `` `SLEEP`(5) ``, `[OPENROWSET](...)` are rejected. Plain quoted column names/aliases that merely share those words are still allowed. Nested dialect flags (`hashComments`, `bracketIdentifiers`, `doubleQuotesAreIdentifiers`) are wired through `assertReadOnly` / `assertWriteSafe` / audit preview.
- **Tests**: `test/readonly-guard.test.js` grows to **25** assertions (5 new: dialect-specific `#`, quoted functions, no false positives, quoted-identifier WHERE bypasses, MySQL `#` WHERE); `test/regress.js` adds MCP-level regressions for backtick/bracket/double-quote `where` and `` `SLEEP`(5) ``. `npm test` = 25 read-only + 95 write-guard + 31 credential-reference.

## 0.8.1 — 2026-12-22

- **Fix (write guard)**: block comments are now masked by nesting depth for PostgreSQL and SQL Server. Previously `UPDATE t SET x=1 /* /* */ WHERE 1=1 */` closed at the first `*/`, exposed a fake `WHERE`, and passed the mandatory-WHERE check against PostgreSQL/SQL Server where the database treats the rest as (nested) comment content. Non-nesting dialects (MySQL/SQLite/Oracle/DB2) keep first-`*/` semantics.
- **Fix (PG escape strings)**: PostgreSQL `U&'...'` Unicode escape strings now honor backslash-escaped quotes in the masker, like `E'...'`, so an escaped apostrophe cannot expose literal content as fake SQL.
- **Tests**: `test/readonly-guard.test.js` grows to 20 assertions (nested comments, U& strings); docs/security-model/ROADMAP updated.

## 0.8.0 — 2026-12-22

- **Read-only guard hardening**: `db_query` now rejects side-effecting / high-risk function calls on the masked SQL body — PostgreSQL `nextval`/`setval`/`pg_sleep`/`pg_advisory_*`/`pg_terminate_backend`/`dblink`/`lo_import`/…, MySQL `SLEEP`/`BENCHMARK`/`GET_LOCK`, SQLite `load_extension`/`writefile`/`readfile`, H2 `CSVREAD`/`CSVWRITE`/`FILE_READ`/`LINK_SCHEMA`/`RUNSCRIPT`, ClickHouse `url()`/`file()`/`s3()`/… table functions, Oracle `UTL_*`/`DBMS_*` package calls, SQL Server `OPENROWSET`/`OPENQUERY`/`xp_cmdshell`. Column names, string literals and comments that merely contain those words stay allowed. Named denylist, not a proof; read-only DB accounts remain the hard boundary.
- **Read-only guard rejects row-locking clauses**: `FOR UPDATE` / `FOR SHARE` / `FOR NO KEY UPDATE` / `FOR KEY SHARE`, MySQL `LOCK IN SHARE MODE`, SQL Server `WITH (UPDLOCK|HOLDLOCK|TABLOCKX|…)`; SQL Server `WITH (NOLOCK)` and `FOR JSON` stay allowed.
- **Oracle alternative quoting (`q'[...]'` / `q'{...}'` / `nq'...'`) is now masked as a literal** using its real closing delimiter. Previously `UPDATE t SET c = q'[it's WHERE 1=1]'` closed the mask at the baked-in apostrophe and the fake `WHERE` passed the full-table write check.
- **Supply-chain pinning**: all built-in JDBC driver coordinates are verified against official SHA-256 values during auto-download by default (`DEFAULT_DRIVER_SHA256`, covering DM/MySQL/PostgreSQL/SQL Server/Oracle/SQLite/DB2/ClickHouse/Trino/Presto/H2 + slf4j); `drivers.json.checksums` overrides per filename; unpinned custom jars still print their hash on stderr.
- **Tests/docs**: new `test/readonly-guard.test.js` (18 assertions: side-effect functions, row locks, Oracle q-quote masking, no false positives on literals/comments/columns, pin sanity), `npm test` now includes it; README/zh, SECURITY, docs/security-model, ROADMAP updated. Public behavior without `passwordRef` is otherwise unchanged (overly broad read-only queries using those functions are intentionally rejected).

## 0.7.1 — 2026-12-22

- **Fix (Docker image)**: the 0.6.0/0.7.0 image build copied `server.js` but omitted `credential-bridge.js`, so containers failed at startup with `Cannot find module './credential-bridge.js'`. The Dockerfile now copies it.
- **Guard**: new `npm run test:dockerfile` (`scripts/check-dockerfile.js`, no Docker daemon needed) walks every local module reachable from `server.js` and fails when the Dockerfile does not copy it; wired into the `Packaged-install smoke` CI job and the release verify job.
- Docs/tarball links bumped to 0.7.1.

## 0.7.0 — 2026-12-22

- **Credential-bridge hardening compatibility**: requires dsh-credential-bridge 0.5.0+ (0.6.0+ recommended for per-entry allowlists). A 404 from an older broker (`未知路径 /secret`) now reports `凭证桥版本过旧...升级` instead of the misleading "entry missing". 403 allowlist denials from 0.6.0 surface the broker's explanation.
- **No silent truncation on the passwordRef one-shot path**: exceeding the Java stdout cap now kills the child and returns an explicit error instead of dropping chunks; cap configurable via `JMG_MAX_OUTPUT_BYTES` (default 64 MiB for queries, 16 MiB for writes).
- **Tests**: `test/credential-ref.test.js` grows to 31 assertions — pool-key rotation fingerprint, password rotation re-fetch, old-broker 404 hint, output-cap rejection, plus existing daemon/one-shot/lock/redaction coverage.
- **Real-database CI matrix**: new `test/real-db.test.js` (`npm run test:realdb`, opt-in via `JMG_TEST_<DIALECT>_*` env) runs read-only guard, DDL/DML, dry-run/commit, WHERE enforcement, maxAffected rollback, schema/index/column/explain and cleanup against MySQL 8.4, PostgreSQL 16 and SQL Server 2022 service containers in CI.
- **Docs / process**: added `SECURITY.md` (private vulnerability reporting, design summary, hardening checklist), [docs/credential-bridge-quickstart.md](docs/credential-bridge-quickstart.md) (bilingual joint setup + troubleshooting), README links and environment-variable docs.

## 0.6.0 — 2026-12-21

- **Optional dsh-credential-bridge integration**: connection files can use `passwordRef` (entry string or `{ provider, entry, stateDir? }`) instead of a plaintext `password`. JMG resolves it just-in-time over the broker's loopback `POST /secret` endpoint (bearer token + unlocked vault), forwards it to the Java bridge on stdin (`--password-stdin`), and never returns it through MCP tool output, writes it to `audit.jsonl`, or puts it in argv. `db_connections` shows only the source label; the resident-JVM pool key includes a password fingerprint so rotation reconnects; a locked broker blocks new operations. Plaintext connections are unchanged.
- **DSH plugin bundle**: package.json declares `dsh.bundle`; `cordis.patch.yml` mounts `@deepseek-ai/dsh-mcp-client` with the bundled stdio server, so the package installs with `dsh plugin add` / the DSH plugin market while remaining a normal MCP server for other clients. Adds `locale/en.json`, `locale/zh.json`, `icon.svg` and `assets/icon-180.png`.
- **Tests/packaging**: new `test/credential-ref.test.js` (25 assertions) covers daemon and one-shot password paths, lock/404/500 handling, secret-free tool output/audit, and legacy fallback; `test/pack-smoke.js` now checks all eight tools plus plugin manifest/locales/icon/bridge jar; `package-lock.json` synced to 0.6.0.

## 0.5.0 — 2026-12-19

- **Breaking (safety)**: there is **no default connection** any more. `db_query` / `db_execute` / `db_schema` / `db_indexes` / `db_explain` / `db_search_columns` require an explicit `connection`; a missing name and the literal name `default` are both rejected with the list of available connections. Previously a forgotten `connection` silently resolved to `default.json`, i.e. an unrelated database got queried (and, if writable, written).
- **CLI**: `query` / `exec` now require `--conn` / `--connection` (exit code 2) instead of falling back to `default`.
- **Fix (live-tested against SQL Server 1433 / weldjoin_hd_dev)**: `db_schema`, `db_search_columns` and `db_indexes` returned 0 rows on SQL Server because the connection's database name was used as `TABLE_SCHEMA` (and `OBJECT_ID('db.table')` is always NULL). They now default to the login's schema (`SCHEMA_NAME()`, usually `dbo`) unless `schema` is given, and `MS_Description` is joined through the real schema-qualified object id.
- **Cache**: schema cache key version bumped to `v2`, so the empty SQL Server results cached by 0.4.0 are not reused.
- **Security hardening (2026-12-19)**: MySQL-family aliases (`tidb` / `oceanbase` / `starrocks` / `doris` / `goldendb`) now use the same backslash-escape masking as `mysql` (fixes a WHERE-check bypass). PostgreSQL dollar-quoted strings (`$$...$$`, Unicode `$tag$`), PostgreSQL `E'...'` backslash escape strings, MySQL/MariaDB executable comments (`/*! ... */`, `/*M! ... */`) and MySQL's `--` whitespace/control rule are handled by the masker. Read-only paths now reject generic `SELECT ... INTO` and executable-comment file I/O.
- **Fix (config)**: `drivers.json` is read from `$JMG_HOME/drivers.json` as documented (legacy `$JMG_HOME/connections/drivers.json` is accepted as a fallback). Previously `aliases`, `repos`, `autoDownload:false` and `checksums` configured at the documented path were silently ignored.
- **Fix (daemon/CLI)**: a JVM that exits during boot now rejects immediately instead of waiting 60 s; single-query SQL errors from the daemon path return `isError:true` like the one-shot path; **a failed daemon write is returned directly and is never retried via a one-shot JVM** (prevents duplicate writes); daemon write exceptions roll back explicitly; Java request unescaping / JSON escaping preserve backslashes and control characters; `--timeout` is forwarded on the one-shot write path and exposed in `db_execute` schema; the PostgreSQL schema-comment join now includes the schema name; `CLI` with `JMG_NO_DAEMON=0` shuts down its JVM and exits (including error results).
- **Performance**: daemon URL selection now normalizes documented dialect aliases (`sqlserver`, `sqlite3`, `tidb`, `kingbase`, `hive2`, ...) so they keep the resident-JVM fast path instead of falling back to a one-shot JVM every query; added Presto/Hive templates.
- **Tests**: regression suite **91 assertions** (was 61), CLI **9** (was 7).

## 0.4.0 — 2026-11-20

- **Fix (live-tested against DM8 / MySQL / SQL Server)**: DM rejected the `REF` alias (renamed to `REF_TABLE`); SQL Server `db_schema` failed on `sql_variant` (`MS_Description` is now cast to `nvarchar(4000)`); dialect errors are no longer cached for 10 minutes; DM `db_explain` returns an explicit explanation instead of an empty plan.
- **New**: `db_indexes` — primary / unique / foreign keys and indexes, one row per column (SQLite, MySQL, PG, DM, Oracle, MSSQL, DB2, ClickHouse).
- **New**: `db_explain` — dialect-aware execution plan for a read-only statement; refuses DML/DDL and never adds `ANALYZE`.
- **Security**: the audit `sqlPreview` now masks string literals (`'?'`), so phone numbers / IDs / passwords written in SQL values no longer land in `audit.jsonl`.
- **UX**: connection files accept `description`, surfaced by `db_connections` so an agent can pick a database by meaning.
- Regression suite: **61 assertions** (was 55), CLI 7.

## 0.3.2 — 2026-11-20

- **Fix**: first-run logs no longer print `[db-query]` — the rebrand is complete in driver, audit and fatal-error messages.
- **Fix**: the commit message points at the real `$JMG_HOME/audit.jsonl` instead of a non-existent `db/_audit.jsonl`.
- **Fix**: `JAVA_HOME` is no longer assumed to be a Windows layout — Linux/macOS now spawn `bin/java` (and `bin/javac`) instead of `bin/java.exe`, unbreaking the ubuntu CI job.
- **Release automation**: `.github/workflows/release.yml` — on a `v*` tag: tests → GitHub Release (npm tarball) → `npm publish --provenance` → `ghcr.io/lyb-java/jdbc-mcp-guard`.
- **MCP Registry**: `server.json` plus `mcpName` in `package.json`, with the publish/verify flow in `docs/publishing.md`.
- Docs: README gains a 30-second demo, badges and a release section.

## 0.3.1 — 2026-11-17

- **Fix**: `serverInfo` now reports `jdbc-mcp-guard` and the real package version (was `db-query` / `2.1.0`, leaking the old DSH incarnation).
- **Fix**: CLI accepts `--connection` as an alias of `--conn`; unknown flags are now rejected (exit code 2) instead of being silently ignored and falling back to `default`.
- **Fix**: the DSH-side shim must call `run()` explicitly since 0.3.0 added a `require.main` guard — the shim is updated accordingly; `db-query` MCP no longer exits silently.
- Offline CLI regression extended to 7 assertions.

## 0.3.0 — 2026-11-16

- **CLI**: `jdbc-mcp-guard query|exec|connections` reuses the exact same guards, permission tiers and audit as the MCP server — for agents without MCP support and for humans. Writes still require `--reason` and default to dry-run.
- `JMG_NO_DAEMON=1` runs everything through the one-shot JVM path (clean exit, no background daemon).
- Offline CLI regression (`npm run test:cli`, 5 assertions).

## 0.2.1 — 2026-11-14

- `npm run migrate:from-dsh` — idempotent migration of connections and driver cache from the old DSH-bundled layout.
- `npm run docker:smoke` — verifies the image over stdio (`docker run -i`) with a full MCP handshake.
- Dockerfile: `ARG NODE_IMAGE` for registry mirrors; Debian apt mirror is configurable.
- `docs/github-access.md`: per-machine SSH deploy key setup for networks that block github.com:443.

## 0.2.0 — 2026-11-14

- **Schema coverage**: `db_schema` / `db_search_columns` now support **DB2** (`SYSCAT.COLUMNS`), **ClickHouse** (`system.columns`), **Trino/Presto** (`information_schema.columns`) and **H2** (`INFORMATION_SCHEMA`), bringing the total to 10 dialect families.
- **Docker**: `Dockerfile` + `.dockerignore` + `docs/docker.md` (Node 20 + JRE 17 image, stdio over `docker run -i`).
- **Packaged-install smoke test**: `npm run test:pack` — packs the tarball, installs it into a temp dir and verifies the MCP handshake and the six tools.
- `npm pack` file list fixed (java-bridge.js was missing from the published package).
- Regression suite: **55 assertions**.

## 0.1.1 — 2026-11-14

- **Prebuilt JDBC bridge jar** (`db/jdbc-mcp-guard-bridge.jar`): runtime needs only a JRE — `javac` is no longer required unless you rebuild the bridge yourself.
- Added `npm run build:java` (JDK 17+) and shared `java-bridge.js` helper.
- Docs: clarified JRE/JDK requirements; added Claude Code CLI setup.

## 0.1.0 — 2026-11-14

Initial public release.

- MCP server over stdio with six tools: `db_query`, `db_execute`, `db_connections`, `db_dialects`, `db_schema`, `db_search_columns`.
- Tiered write permissions: read-only / DML / DDL / destructive, all off by default.
- Masked-SQL write guard: comment- and literal-aware WHERE enforcement (including MySQL backslash escapes), multi-statement and file-I/O rejection.
- Dry-run by default for DML (execute + rollback + affected-row report); static-only preview for DDL.
- `maxAffected` automatic rollback guard.
- Audit log with rejected/dry-run/failed writes and size-based rotation.
- JDBC driver auto-resolution: config → cache → `~/.m2` → Maven mirrors.
- Pooled long-lived JVM fast path with one-shot fallback.
- 11 driver families / 26 dialect aliases + arbitrary JDBC.
- 50-assertion offline regression suite (SQLite + H2).
