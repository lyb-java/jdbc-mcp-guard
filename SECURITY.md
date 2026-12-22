# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.11.x | Yes |
| 0.10.x | Security fixes only; upgrade to 0.11.x for guard-boundary hardening (outermost WHERE, strict UDF allowlist, sequence mutations) |
| <= 0.9.x | No |

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting** for `lyb-java/jdbc-mcp-guard` (repository **Security → Report a vulnerability**). Do not open a public issue, discussion, or pull request containing exploit details, real credentials, connection files, tokens, audit logs, or screenshots of them.

Include, at a minimum:

- affected version / commit and platform (OS, Node version, Java version, database + driver version);
- a minimal reproduction using **throwaway** databases and credentials only;
- the security property you believe is violated (for example "a write guard bypass allows DML on a read-only connection", or "a password from the credential bridge appears in tool output");
- any log lines with secrets redacted.

I aim to acknowledge reports within a few days, agree on a disclosure timeline, and credit reporters unless they prefer otherwise. This is a personal open-source project; no bug bounty is offered.

## Hard rules for this repository

- **Never commit real secrets or secret-bearing artifacts.** That includes production `connections/*.json` with plaintext passwords, `.env*`, tokens, `audit.jsonl`, JDBC driver jars you did not intend to redistribute, and exported driver-cache metadata. Connection examples use placeholders only.
- **Tests use throwaway databases and temporary homes.** `test/regress.js`, `test/credential-ref.test.js` and `test/real-db.test.js` write only under a temp `JMG_HOME`; `credential-ref.test.js` uses a fake broker and synthetic secrets. CI's real-database jobs use disposable service containers with test-only passwords. Never point tests at a production database.
- **No real credentials in issues, discussions, PRs, screenshots or docs.** Use placeholders (`<host>`, `<user>`, `<password>`, `app_reader`).
- Reporters: do not attach a real connection file, dump the JVM/bridge process, or include a real JDBC URL with embedded credentials.

## Security design summary

- **Database account permissions are the first line of defense.** JMG is a guardrail, not a replacement for least-privilege database accounts.
- **No default connection.** Every query/write/tool call must name a configured connection explicitly; missing names are rejected.
- **Tiered write permissions.** Connections default to read-only; `allowWrite`, `allowDdl` and `allowDestructive` are independent opt-ins. DML/DDL require a reason, dry-run by default, WHERE enforcement on masked SQL, `maxAffected` rollback, and confirm="YES" for real commits.
- **Statement gates are lexical, not a full SQL parser.** They reject writes/DDL/multi-statements, file I/O, row-locking clauses and a denylist of known side-effecting functions (`nextval`/`pg_sleep`/`load_extension`/ClickHouse `url()`/Oracle `UTL_*` …); Oracle `q'[...]'` alternative quoting is masked. Unknown user-defined functions, procedural bodies and vendor-specific quoting not listed in `ROADMAP.md` remain outside the lexer. Treat writable connections as powerful.
- **WHERE is only accepted at the outermost level.** A `WHERE` inside a subquery/CTE parentheses (`UPDATE t SET v=(SELECT ... WHERE ...)`) does not satisfy the full-table write check; UPDATE/DELETE/MERGE still need a depth-0 WHERE.
- **Read-only strict function allowlist (opt-in).** `readonlyStrict: true` (or `JMG_READONLY_STRICT=1`) requires every `db_query` function call to be a built-in read-only function or an entry in `readonlyAllowFunctions`; unknown/UDF/schema-qualified/quoted functions are rejected before execution. The dangerous-function denylist is checked first and cannot be overridden. CTE column lists are not counted as calls. This is a lexical allowlist, not a formal proof.
- **Sequence mutation and procedural bodies.** Read-only queries reject Oracle/DM `seq.NEXTVAL` and `NEXT VALUE FOR`; `CREATE PROCEDURE`/`CREATE FUNCTION`/`DO $$...$$`/`BEGIN...END` are rejected by first-keyword/multi-statement/DDL-allowlist checks. The dangerous-function list also covers Oracle `DBMS_SQL`/`DBMS_XMLGEN`/`UTL_MAIL`, SQL Server `fn_xe_file_target_read_file`/`fn_get_audit_file`/file DMVs, PostgreSQL file/replication helpers, Hive `java_method`/`reflect`, ClickHouse external table functions, and MySQL ANSI_QUOTES quoted function names. A full AST/parser layer for writable connections is still future work.
- **Non-transactional engines fail closed on writes.** ClickHouse / Trino / Presto / Hive cannot roll back a transaction, so `dry-run` / `maxAffected` guarantees do not exist there; `db_execute` refuses writes on those dialects and only `db_query` remains available.
- **Statement-level cancellation.** MCP request cancellation and statement timeouts call `Statement.cancel()` in the resident JVM daemon (plus a Java watchdog for drivers that ignore `setQueryTimeout`); cancelled writes roll back. One-shot JVM aborts kill the child process.
- **HTTP/SSE transport is authenticated by default.** `/mcp`, `/sse` and `/messages` require `Authorization: Bearer <token>` (`JMG_HTTP_TOKEN` or an owner-readable `$JMG_HOME/http-token`, 32-byte hex). The server binds loopback unless `JMG_HTTP_ALLOW_REMOTE=1`, rejects non-allowlisted Host/Origin headers, and never logs the token value. It has no built-in TLS: terminate TLS and add per-user auth at a reverse proxy for remote/shared deployment.
- **Credential-bridge passwords never reach the model.** `passwordRef` connections resolve the secret just-in-time over loopback (`POST /secret` with the state token and unlocked vault), pass it to the Java bridge over stdin, and never write it to tool output, `audit.jsonl`, argv or temp files. The daemon keeps the JDBC connection in memory; pool keys include a truncated SHA-256 fingerprint of the password so rotation opens a fresh connection.
- **Credential bridge authorization is explicit.** The bridge requires its own release allowlist (`security.secret_release_entries`) and fails closed if its audit record cannot be written. Same-user processes are inside the trust boundary (see the bridge's `THREAT_MODEL.md`).
- **Audit log** is written under `$JMG_HOME/audit.jsonl`; SQL previews mask string literals. Audit failures are surfaced in tool output but do not block reads.
- **JDBC drivers** are resolved from `$JMG_HOME/drivers`, `~/.m2`, or auto-downloaded over HTTPS from configured Maven mirrors. Built-in driver coordinates are verified against pinned SHA-256 values by default; `drivers.json` `checksums` can override per filename, and unpinned custom jars report their downloaded SHA-256 on stderr.
- **Built-in JDBC bridge jar** is compiled from `db/DbQuery.java` in this repository; `npm run build:java` rebuilds it.

## Hardening checklist for users

- Use dedicated least-privilege database accounts (read-only replicas for `db_query`) and keep `allowWrite`/`allowDdl`/`allowDestructive` off unless needed.
- Keep `$JMG_HOME` (default `~/.jdbc-mcp-guard`) and the credential bridge state directory (`%LOCALAPPDATA%/kp-broker`) readable only by your OS user; the state token grants broker API access to anyone who can read it.
- Prefer `passwordRef` over plaintext `password` and list only the database entries JMG needs in the bridge's `security.secret_release_entries`.
- Keep the default pin verification for official driver coordinates; if you add custom coordinates, supply `drivers.json` `checksums` for those filenames.
- Review `audit.jsonl` after sensitive tasks and upgrade promptly.
- For HTTP mode, keep the token file readable only by your OS user, rotate `JMG_HTTP_TOKEN` when sharing a host, and never expose port 8787 directly to an untrusted network without TLS.
