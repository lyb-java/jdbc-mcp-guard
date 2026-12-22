# Security model

jdbc-mcp-guard assumes the model is **untrusted**: it may be wrong, may be prompt-injected, or may simply be over-eager. The goal is not to make the model correct — it is to make wrong statements fail loudly and cheaply.

## Defense in depth

| Layer | What it does | Where |
|---|---|---|
| 1. Database account | The account's own privileges are the real boundary. Use a read-only account where possible. | database |
| 2. Statement gate | Rejects writes before they are sent: permission tier, missing `WHERE`, multi-statement, forbidden keywords/file I/O; read-only queries also reject named side-effecting functions and row-locking clauses | `write-guard.js` / `server.js` |
| 3. Execution guards | DML dry-run (execute + rollback + row count), DDL static-only preview, `maxAffected` rollback, explicit `confirm: "YES"` | `server.js` / `db/DbQuery.java` |
| 4. Audit | Every write attempt — committed, rolled back, rejected — appended to `audit.jsonl` | `server.js` |

## The statement gate

All checks run on a **masked** copy of the SQL: block comments, string literals and line comments are blanked first (quotes preserved). This prevents the classic bypasses:

| Input | Result |
|---|---|
| `DELETE FROM t # WHERE id=1` (MySQL `#` comment) | rejected — no real `WHERE` |
| `UPDATE t SET note='where'` | rejected — the word is inside a literal |
| `UPDATE t SET note='x\\' WHERE 1=1 #'` | rejected — MySQL backslash escape is handled per dialect |
| `DELETE FROM t WHERE id=1; DROP TABLE t` | rejected — multi-statement |
| `SELECT load_file('/etc/passwd')` | rejected — file I/O, read path included |
| `SELECT nextval('s')` / `SELECT pg_sleep(10)` | rejected on `db_query` — side-effecting / high-risk function |
| `SELECT * FROM t FOR UPDATE` / `WITH (UPDLOCK)` | rejected on `db_query` — row/table locking clause |
| `GRANT ...` / `CALL proc()` | always rejected |

Allowed only when the connection has the matching tier and the statement is a single, well-formed statement.

## Permission tiers

```json
"allowWrite": true        // DML: INSERT / UPDATE / DELETE / MERGE / REPLACE
"allowDdl": true          // DDL: CREATE TABLE|INDEX, ALTER TABLE ADD|MODIFY|ALTER, COMMENT ON, DROP INDEX
"allowDestructive": true  // DROP TABLE, TRUNCATE, DROP COLUMN, DROP VIEW|SCHEMA|DATABASE
```

All default to `false`. Keep `allowDestructive` off in production — destructive DDL cannot be rolled back on MySQL/DM.

## Dry-run semantics

| Kind | Without `confirm` | Why |
|---|---|---|
| DML | executes inside a transaction, then **rolls back**, reports affected rows | rollback is safe and gives a real row count |
| DDL / destructive | **static validation only** — never executed | DDL implicitly commits on MySQL/DM |

To commit: call `db_execute` again with `confirm: "YES"`.

## `maxAffected`

Any write affecting more than `maxAffected` rows (default `1000`, caller-settable) is rolled back automatically:

```
影响行数超过上限 1000，已自动回滚，未落库。
```

This catches the "`WHERE 1=1`" class of mistakes even when a `WHERE` is present.

## Audit

`$JMG_HOME/audit.jsonl` — one JSON object per line:

```json
{"at":"2026-11-14T01:16:24Z","connection":"app","dialect":"mysql","target":"db:3306/app",
 "actor":"ai@host","sqlSha256":"…","sqlPreview":"DELETE FROM t # WHERE id=1",
 "reason":"cleanup","kind":"rejected","ok":false}
```

- rejected writes are audited (`kind:"rejected"`, `ok:false`);
- dry-runs are audited with `committed:false`;
- the file rotates at `JMG_AUDIT_MAX_BYTES` (5 MB default) to `audit.1.jsonl`.

## Known limitations

- The gate is a **lexer-level** checker, not a SQL parser. It is deliberately conservative: false rejections are acceptable, false accepts are not. Do not treat it as a replacement for database permissions or a read-only replica.
- Quoted identifiers (MySQL/ClickHouse/SQLite backticks `` `x` ``, SQL Server/SQLite `[x]`, and PostgreSQL/Oracle/SQL Server/ClickHouse double-quoted `"x"`) are masked before keyword checks, so `UPDATE t SET \`where\`=1` / `[where]` / `"where"` cannot satisfy the mandatory-`WHERE` rule. For the read-only function denylist a second scan keeps the identifier's name, so `"nextval"('s')`, `\`SLEEP\`(5)` and `[OPENROWSET](...)` are still rejected, while a plain quoted column named `nextval`/`sleep` is allowed. `#` is a line comment only for MySQL-family dialects: PostgreSQL treats `#` as bitwise XOR, so `SELECT 1 # pg_sleep(10)` is rejected rather than masked as a comment.
- The masker handles standard single/double-quoted literals, PostgreSQL dollar-quoted strings (`$$...$$`, `$tag$...$tag$`, including Unicode tags), PostgreSQL `E'...'` and `U&'...'` escape strings, **Oracle alternative quoting** (`q'[...]'`, `q'{...}'`, `q'(...)'`, `q'<...>'`, `q'!...!'`, also `nq'…'`) using its real closing delimiter, **nested block comments** in PostgreSQL and SQL Server (`/* /* */ ... */` closes by depth), MySQL/MariaDB executable comments (`/*! ... */`, `/*M! ... */`), and MySQL's rule that `--` starts a comment only when followed by whitespace/control or end-of-line. Executable-comment bodies and dollar-quoted strings are treated as SQL/literals respectively, so they cannot hide `WHERE`, `OUTFILE`, or write keywords; a `WHERE` baked into an Oracle q-quote literal or a nested PostgreSQL/SQL Server comment can no longer satisfy the full-table write check.
- Read-only paths reject file-I/O markers, `SELECT ... INTO`, row-locking clauses (`FOR UPDATE` / `FOR SHARE` / `FOR NO KEY UPDATE` / `FOR KEY SHARE` / `LOCK IN SHARE MODE` / SQL Server `WITH (UPDLOCK|HOLDLOCK|TABLOCKX|...)`) and a curated list of side-effecting or high-risk functions by name (`nextval`/`setval`/`set_config`/`pg_sleep`/`pg_advisory_*`/`pg_terminate_backend`/`dblink`/`lo_import`/`SLEEP`/`BENCHMARK`/`GET_LOCK`/`load_extension`/`writefile`/`readfile`/`CSVREAD`/`CSVWRITE`/`FILE_READ`/ClickHouse `url()`/`file()`/`s3()`/…/Oracle `UTL_*`/`DBMS_*` package calls/`OPENROWSET`/`OPENQUERY`/`xp_cmdshell`). The list is a denylist, not a proof: user-defined functions, `generate_series`-style resource abuse and vendor-specific functions not listed here are not detected. Use a read-only database account/replica for a hard guarantee.
- The `UPDATE`/`DELETE`/`MERGE` mandatory-WHERE check counts only a **depth-0** `WHERE` on the masked body: a subquery's `WHERE` (`UPDATE t SET v=(SELECT ... WHERE ...)`) no longer satisfies it. Real top-level `WHERE` clauses and subquery filters under them still pass.
- Read-only strict mode (`readonlyStrict: true` or `JMG_READONLY_STRICT=1`; extra names via `readonlyAllowFunctions`) rejects any function call not in the built-in read-only allowlist or extra list, after the dangerous-function denylist runs. Quoted identifiers/ANSI_QUOTES function names are scanned; CTE column lists (`WITH x(a) AS ...`) are excluded. The built-in allowlist covers common aggregate/window/string/math/date/JSON/array read functions; it is deliberately lexical and can false-reject vendor functions — add trusted names explicitly. It is not a formal proof for writable connections.
- Read-only queries reject sequence mutation (Oracle/DM `seq.NEXTVAL`, `NEXT VALUE FOR`), and procedural definitions (`CREATE PROCEDURE`/`CREATE FUNCTION`/`DO $$...$$`/`BEGIN...END`) are rejected by the first-keyword/multi-statement/DDL allowlist gates (tests pin this). The dangerous-function denylist additionally covers Oracle `DBMS_SQL`/`DBMS_XMLGEN`/`DBMS_XDB`/`DBMS_JOB`/`DBMS_STATS`/`UTL_MAIL`, SQL Server file-reading `fn_*`/`dm_os_*`, PostgreSQL file/replication helpers, Hive `java_method`/`reflect` and ClickHouse external table functions. A full SQL parser/AST layer remains future work.
- **Statement-level timeout/cancel**: MCP cancellation and a per-statement Java watchdog call `Statement.cancel()` on the active JDBC statement (resident daemon); a cancelled write rolls back. One-shot JVMs are killed on abort. Connection locks are released after the JDBC driver unwinds.
- **Non-transactional dialects**: ClickHouse, Trino, Presto and Hive have no rollback, so `db_execute` is refused and only `db_query` is exposed; this prevents dry-run/maxAffected from pretending to protect non-transactional writes.
- **HTTP/SSE transport**: `/mcp`, `/sse`, `/messages` require `Authorization: Bearer` (token env/file, constant-time hash comparison); loopback bind by default, non-loopback needs `JMG_HTTP_ALLOW_REMOTE=1`, Host/Origin allowlists, DNS-rebinding protection for SSE; token values are never logged. Stateless Streamable HTTP uses one shared token and no TLS (use a TLS reverse proxy for remote deployments).
- Procedural bodies (`BEGIN ... END`) are not supported; `CALL` / `EXEC` are always rejected.
- Vendor-specific quoting forms not listed above and procedural languages are outside this lexer; keep writable permissions off for dialects that depend on them, or put a real SQL parser in front.
- The audit is local, append-only and best-effort: if the disk is unwritable, the error is reported in the tool result but the write is not blocked. Ship the audit file to a log collector if you need compliance-grade retention.

## Recommended setup

1. A read-only connection (e.g. `app-ro.json`) for day-to-day reading — there is no implicit default, every call names its connection.
2. One writable connection per database you actually let the agent modify, with `allowWrite:true` only.
3. `maxAffected` as low as your workflow allows.
4. Review `audit.jsonl` (or ship it) — rejected entries are the interesting ones.
