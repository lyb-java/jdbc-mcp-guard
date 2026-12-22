# Roadmap

## 0.11.0 (current)

- Lexical guard boundary hardening: outermost-only `WHERE` for `UPDATE`/`DELETE`/`MERGE` (subquery `WHERE` no longer satisfies), read-only strict function allowlist (`readonlyStrict` + `readonlyAllowFunctions`, built-in read functions + explicit entries, dangerous denylist precedence), sequence mutation rejection (`.NEXTVAL` on Oracle/DM, `NEXT VALUE FOR`), expanded dangerous-function/package denylist, MySQL ANSI_QUOTES quoted function names, explicit procedural-body rejection tests. 30 read-only + 98 write-guard assertions.
- Still lexical, not a full SQL parser; strict mode is an opt-in allowlist and unknown/new vendor functions or procedural bodies need an AST/parser layer or database-side privileges for a formal guarantee.

## 0.10.0

- Runtime i18n: `JMG_LANG=en` (default zh) with `locale/messages.en.json` covering tool descriptions, guard/daemon/CLI/credential-bridge errors, HTTP/SSE errors and Java bridge messages; 253 catalog entries.
- Transports: stdio (default) + stateless Streamable HTTP (`POST /mcp`) + legacy SSE (`GET /sse`, `POST /messages`) with mandatory Bearer token, loopback-by-default bind, Host/Origin allowlists and DNS-rebinding protection.
- Statement-level timeout/cancel: MCP cancellation and per-statement timeout watchdog call JDBC `Statement.cancel()` in the resident Java daemon; cancelled writes roll back. One-shot JVM aborts terminate the child.
- Write safety for non-transactional engines: `db_execute` refuses ClickHouse/Trino/Presto/Hive writes (no rollback possible); `db_query` stays available.
- Real-database CI matrix adds Oracle Free 23, DB2 11.5, Dameng DM8 transactional flows and ClickHouse 24.8 / Trino 451 read-only suites.

## 0.9.0

- Dialect-aware comment/identifier masking hardening: `#` is only a MySQL-family line comment (PostgreSQL `#` is XOR, so it cannot hide `pg_sleep`/`nextval`); quoted identifiers (MySQL backticks, SQL Server brackets, PostgreSQL double quotes) cannot forge `WHERE` or hide denylisted functions (`"nextval"('s')`, `` `SLEEP`(5) ``, `[OPENROWSET](...)`). 25 read-only guard assertions, 95 write-guard and 31 credential-reference assertions.

## 0.8.1

- Nested block comments (PostgreSQL / SQL Server) are masked by depth, closing `/* /* */ WHERE 1=1 */` as comment content; PostgreSQL `U&'...'` Unicode escape strings honor backslash-escaped quotes. 20 read-only guard assertions now.

## 0.8.0

- Read-only guard denylist for side-effecting/high-risk functions (`nextval`, `set_config`, `pg_sleep`, `load_extension`, `SLEEP`, ClickHouse `url()`, Oracle `UTL_*`/`DBMS_*`, …) and row-locking clauses (`FOR UPDATE`/`FOR SHARE`/`WITH (UPDLOCK)`), with literal/comment masking (incl. Oracle `q'[...]'` alternative quoting) so false positives stay low; fixes the q-quote `WHERE` bypass in the write guard.
- Built-in JDBC driver coordinates pinned to official SHA-256 values by default; `drivers.json.checksums` overrides per filename.
- 18 new read-only guard assertions in 0.8.0 (`test/readonly-guard.test.js`), 20 in 0.8.1; `npm test` now runs read-only guard + 91 write-guard + 31 credential-reference assertions.

## 0.7.x (2026-12-22)

- Docker image fix (`credential-bridge.js` was missing from the image) plus `npm run test:dockerfile` dependency-walk guard.
- Real-database CI matrix: MySQL 8.4, PostgreSQL 16, SQL Server 2022 (`test/real-db.test.js`, `npm run test:realdb`).
- Credential-bridge hardening compatibility: old-broker 404 upgrade hint, output-cap fail-loud (`JMG_MAX_OUTPUT_BYTES`), rotation pool-key tests, SECURITY.md + bilingual quickstart.

## 0.6.0

- Optional `passwordRef` integration with dsh-credential-bridge (password stays in the vault; JMG receives it over loopback and passes it to the Java bridge on stdin).
- Configuration-only DSH plugin bundle (`dsh.bundle` + `@deepseek-ai/dsh-mcp-client`), marketplace-ready metadata and icon.
- Password-reference regression suite (daemon + one-shot), all eight tools checked by the packaged-install smoke test.

## 0.5.0

- No implicit default connection (breaking safety change); SQL Server schema/index metadata fixes.
- Guard hardening: MySQL-family alias escape rules, PostgreSQL dollar-quoted strings, executable-comment handling, read-only `SELECT ... INTO` rejection.
- Daemon/CLI reliability: boot fail-fast, single-query `isError`, write rollback, safe JSON escaping, resident-JVM fast path for dialect aliases.
- Automated suites: **91 assertions** (`npm test`, SQLite + H2) and **9 CLI assertions** (`npm run test:cli`).
- Docker image, packaged-install smoke test (`npm run test:pack`) and release automation remain in the repo.

## Next (production-grade gates)

- Optional AST/parser layer for writable connections and default-deny vendor function inventories; the current strict allowlist is lexical and opt-in.
- npm / MCP Registry publishing once an npm publishing credential is available (the release workflow already skips npm when `NPM_TOKEN` is absent).
- TLS termination and per-client tokens/OIDC in front of the HTTP transport for shared team deployments (the built-in HTTP server is stateless with one shared Bearer token and no TLS).

## Non-goals

- Becoming a full SQL parser / query planner.
- Replacing database-side permissions — the account is always the first line of defense.
