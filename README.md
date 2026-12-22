# jdbc-mcp-guard

[![CI](https://github.com/lyb-java/jdbc-mcp-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/lyb-java/jdbc-mcp-guard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)
![Java](https://img.shields.io/badge/java-%E2%89%A517-orange.svg)

**Safe writes for any JDBC database, over MCP.**

An [MCP](https://modelcontextprotocol.io) server that lets AI agents query **and safely modify** any JDBC database — with four-level write permissions, an explicit confirm flow, automatic rollback on oversized changes, and a full audit trail.

Works with any JDBC driver: **Dameng (DM8), MySQL / MariaDB / TiDB / OceanBase / Doris / StarRocks, PostgreSQL / openGauss / GaussDB / Kingbase / HighGo / Vastbase, SQL Server, Oracle, SQLite, DB2, ClickHouse, Trino, Presto, H2** — or your own `url` + `driverClass`.

> Most database MCP servers are read-only (safe but limited) or unrestricted (convenient but dangerous). This one is built for the middle ground: **let the agent write, but never blind.**

## 30 seconds

```bash
npm i -g https://github.com/lyb-java/jdbc-mcp-guard/releases/download/v0.11.0/jdbc-mcp-guard-0.11.0.tgz
# (or `npm i -g jdbc-mcp-guard` / `npx jdbc-mcp-guard` once the package is published on npm)

# 1) a write without WHERE — refused before it reaches the database
$ jdbc-mcp-guard exec --conn demo --sql "UPDATE tasks SET done=1" --reason "bulk fix"
✗ 写守卫拒绝：UPDATE 必须带 WHERE 条件（禁止全表操作）。

# 2) the same statement with WHERE — dry-run: executed, counted, rolled back
$ jdbc-mcp-guard exec --conn demo --sql "UPDATE tasks SET done=1 WHERE id>0" --reason "bulk fix"
[demo · 影响 3 行 · 预演未提交 · 上限 1000]
预演：真实提交请再调用一次并传 confirm="YES"。

# 3) commit — same guards, now persisted and audited
$ jdbc-mcp-guard exec --conn demo --sql "UPDATE tasks SET done=1 WHERE id>0" --reason "bulk fix" --confirm YES
[demo · 影响 3 行 · 已提交 · 上限 1000]
已提交。审计已写入 $JMG_HOME/audit.jsonl。
```

The CLI, the MCP tools and `--confirm` all run the same guard (`write-guard.js`) and the same audit log — there is no second code path to trust. Rows and limits above are from a SQLite demo. Runtime messages are Chinese by default; set `JMG_LANG=en` for full English messages (tool descriptions, errors, CLI and Java bridge output).

---

## Why

- **Read-only MCPs** (dbhub, mcp-dbutils) can't do migrations, fixes, or data corrections.
- **Unrestricted MCPs** (mcp-alchemy's `execute_query`) hand the LLM an AUTOCOMMIT connection — one bad `UPDATE` without `WHERE` and the table is gone.
- **jdbc-mcp-guard** adds the missing safety layer:
  - 4 permission tiers per connection: read-only → DML → DDL → destructive;
  - `UPDATE` / `DELETE` / `MERGE` **must** have a `WHERE` (checked on masked SQL, so comments and string literals can't fake it);
  - DML is **dry-run by default** (executed then rolled back, reporting the affected row count);
  - `maxAffected` guard rolls back any write that touches too many rows;
  - every write — **including rejected ones** — is appended to `audit.jsonl`.

## Features

| | |
|---|---|
| **Any JDBC database** | 11 driver families / 26 dialect aliases + arbitrary JDBC via `url` + `driverClass` |
| **Zero driver setup** | drivers are resolved from the connection config, local cache, `~/.m2`, or downloaded from Maven Central |
| **Tiered writes** | `allowWrite` (DML), `allowDdl` (DDL), `allowDestructive` (DROP / TRUNCATE / DROP COLUMN) — off by default |
| **Two-phase DDL** | DDL is *statically validated* first (no execution), then committed with `confirm: "YES"` |
| **Row-count guard** | writes affecting more than `maxAffected` rows (default 1000) are rolled back automatically |
| **Audit** | `$JMG_HOME/audit.jsonl`, includes dry-run, rejected and failed attempts; size-based rotation |
| **Fast path** | pooled long-lived JVM per driver classpath (milliseconds after the first query); falls back to a one-shot process if a driver misbehaves |
| **Schema tools** | `db_schema` / `db_search_columns` for DM, MySQL, PostgreSQL, SQL Server, Oracle, SQLite, DB2, ClickHouse, Trino/Presto, H2; cached for 10 minutes (invalidated after DDL) |

## Quick start

Requirements: **Node.js ≥ 20** and **Java 17+**. A prebuilt JDBC bridge jar ships in `db/`, so a **JRE is enough** — a JDK is only needed if you rebuild the bridge (`npm run build:java`).

```bash
git clone <repo-url> jdbc-mcp-guard
cd jdbc-mcp-guard
npm install
```

Create a connection file (one file per connection). There is **no default connection**: every tool call must name one explicitly (`connection`), and the name `default` is rejected — a forgotten connection used to fall back to whatever `default.json` pointed at:

```bash
mkdir -p ~/.jdbc-mcp-guard/connections
```

`~/.jdbc-mcp-guard/connections/<name>.json` (the file name *is* the connection name, e.g. `app.json`):

```json
{
  "database": {
    "dialect": "postgresql",
    "host": "127.0.0.1",
    "port": 5432,
    "database": "app",
    "user": "app_user",
    "password": "REPLACE_ME",
    "allowWrite": false,
    "allowDdl": false,
    "allowDestructive": false
  }
}
```

Run it:

```bash
node server.js
```

It speaks MCP over stdio, so you normally register it in your client instead:

```json
{
  "mcpServers": {
    "jdbc": {
      "command": "node",
      "args": ["/absolute/path/to/jdbc-mcp-guard/server.js"],
      "env": { "JMG_HOME": "/absolute/path/to/.jdbc-mcp-guard" }
    }
  }
}
```

See [examples/](examples/) for more connection templates (MySQL, DM8, Oracle, custom JDBC) and [docs/mcp-clients.md](docs/mcp-clients.md) for Claude Desktop / Cursor / Claude Code / generic stdio configs.

### Install options

| Option | Command |
|---|---|
| From source | `git clone … && npm install` (above) |
| Docker | `docker build -t jdbc-mcp-guard .` then `docker run -i --rm -v ~/.jdbc-mcp-guard:/data jdbc-mcp-guard` — see [docs/docker.md](docs/docker.md) |
| GitHub Release tarball | `npm i -g https://github.com/lyb-java/jdbc-mcp-guard/releases/download/v0.11.0/jdbc-mcp-guard-0.11.0.tgz` (available without an npm login) |
| npm | `npm i -g jdbc-mcp-guard` / `npx jdbc-mcp-guard` — only after the package is published to npm; the release workflow skips npm when `NPM_TOKEN` is not configured, so use the tarball above meanwhile |
| DSH plugin | Plugins → Add plugin → paste the Release tarball URL (or, once listed, install `jdbc-mcp-guard` from the DSH market) |
| Verify the package | `npm run test:pack` (packs, installs into a temp dir and checks the MCP handshake) |

### DSH plugin

The package is also a configuration-only DSH bundle: it declares `dsh.bundle` and mounts the official `@deepseek-ai/dsh-mcp-client`, so DSH can install it like any other plugin while the server remains usable from Claude Code / Cursor / any MCP client. After install the tools are named `mcp__jdbc__db_connections`, `mcp__jdbc__db_query`, `mcp__jdbc__db_execute`, etc. If a manually configured `db-query` MCP entry is already enabled, disable it first to avoid duplicate `db_*` tools. Requirements: Node.js 20+ and Java 17+ (JRE is enough).

## Tools

| Tool | Purpose |
|---|---|
| `db_query` | Read-only SQL. Single statement or a batch of up to 20 (`sqls`). `format: "json"` for JSON output, `maxRows` (default 200). |
| `db_execute` | Write SQL with tiered permissions. Default is **dry-run** (execute + rollback); pass `confirm: "YES"` to commit. Requires a `reason` (≥6 chars) that is written to the audit log. |
| `db_connections` | List configured connections, their dialect/target and write permissions. |
| `db_dialects` | List supported dialects, driver mapping and the live JVM pool. |
| `db_schema` | Table columns / types / nullability / comments (DM, MySQL, PG, MSSQL, Oracle, SQLite). |
| `db_indexes` | Primary / unique / foreign keys and indexes, one row per column (SQLite, MySQL, PG, DM, Oracle, MSSQL, DB2, ClickHouse). |
| `db_explain` | Execution plan for a read-only statement (SQLite `EXPLAIN QUERY PLAN`; MySQL/PG/ClickHouse/Trino/H2/Hive use `EXPLAIN`). Never runs the statement. DM is unavailable because its JDBC driver returns no result set. |
| `db_search_columns` | Find which table contains a column name (same six families). |

## CLI (for agents without MCP, or for humans)

Every safety rule is enforced in the same code path — the CLI is not a bypass.

~~~bash
# list connections
npx jdbc-mcp-guard connections

# read-only query
npx jdbc-mcp-guard query --conn app --sql "SELECT * FROM users LIMIT 5"

# write: dry-run first (default), then commit
npx jdbc-mcp-guard exec --conn app --sql "UPDATE t SET x=1 WHERE id=2" --reason "fix bad row"
npx jdbc-mcp-guard exec --conn app --sql "UPDATE t SET x=1 WHERE id=2" --reason "fix bad row" --confirm YES
~~~

Writes still require `--reason` (>=6 chars), still obey the tiered permissions, and are still audited.
The CLI defaults to a one-shot JVM so it exits cleanly; set `JMG_NO_DAEMON=0` to keep the pooled daemon.

## HTTP / SSE transport

For remote or team access the same server can speak HTTP instead of stdio:

~~~bash
# token: either set JMG_HTTP_TOKEN yourself (≥16 chars) or let the server generate $JMG_HOME/http-token (32-byte hex, chmod 600)
JMG_HOME=~/.jdbc-mcp-guard JMG_HTTP_TOKEN="$(openssl rand -hex 32)" \
  node server.js --transport http --host 127.0.0.1 --port 8787
# the CLI wrapper accepts the same flags: jdbc-mcp-guard --http --port 8787
~~~

- **Streamable HTTP** (recommended): `POST http://127.0.0.1:8787/mcp` — stateless, JSON responses (`enableJsonResponse`); each POST gets a fresh MCP server instance while the JVM pool is shared.
- **Legacy SSE**: `GET /sse` opens the event stream and advertises `POST /messages?sessionId=…`; both endpoints require auth.
- **Bearer auth**: every `/mcp`, `/sse`, `/messages` request must send `Authorization: Bearer <token>`. Without `JMG_HTTP_TOKEN` the server generates/reuses `$JMG_HOME/http-token` (`JMG_HTTP_TOKEN_FILE` overrides the path); the token value is never logged.
- **Network safety**: binds `127.0.0.1` by default. A non-loopback `--host` is refused unless `JMG_HTTP_ALLOW_REMOTE=1`; terminate TLS and authenticate at a reverse proxy for remote use. `Host` and `Origin` are checked against loopback defaults or `JMG_HTTP_ALLOWED_HOSTS` / `JMG_HTTP_ALLOWED_ORIGINS` (comma-separated). `GET /healthz` is an unauthenticated liveness probe.
- **Clients**: configure the HTTP MCP URL with the `Authorization` header on both GET (SSE) and POST requests. `JMG_LANG=en` switches every runtime message to English.

## Permission model

Everything is **off by default**. Permissions live in the connection file:

```json
"allowWrite": true,        // INSERT / UPDATE / DELETE / MERGE / REPLACE
"allowDdl": true,          // CREATE TABLE|INDEX, ALTER TABLE ADD|MODIFY, COMMENT ON, DROP INDEX
"allowDestructive": false  // DROP TABLE, TRUNCATE, DROP COLUMN — keep this false in production
```

Guard rules (see [docs/security-model.md](docs/security-model.md)):

1. `UPDATE` / `DELETE` / `MERGE` without a real `WHERE` are rejected — verification runs on **masked SQL** (block/line comments, string literals and quoted identifiers are blanked first; MySQL backslash escapes, MySQL `#` comments, PostgreSQL/SQL Server nested comments and SQL Server `[identifier]` quoting are dialect-aware). The `WHERE` must be at the **outermost** level: a `WHERE` inside a subquery (`UPDATE t SET v=(SELECT ... WHERE ...)`) does not satisfy the check.
2. A statement containing multiple statements is rejected.
3. `GRANT` / `REVOKE` / `CALL` / `EXEC` and file I/O (`INTO OUTFILE`, `LOAD_FILE`, `COPY`, `pg_read_file`, …) are always rejected.
4. DDL is never executed during dry-run; DML dry-runs are rolled back.
5. Writes touching more rows than `maxAffected` are rolled back.
6. Read-only `db_query` also rejects side-effecting / high-risk function calls (`nextval`, `setval`, `pg_sleep`, `pg_advisory_lock`, `SLEEP`, `BENCHMARK`, `GET_LOCK`, `load_extension`, `writefile`, ClickHouse `url()/file()` table functions, Oracle `UTL_*`/`DBMS_*`, H2 `CSVREAD`/`FILE_READ`, SQL Server `OPENROWSET`, …) and row-locking clauses (`FOR UPDATE`, `FOR SHARE`, `FOR NO KEY UPDATE`, `FOR KEY SHARE`, `LOCK IN SHARE MODE`, SQL Server `WITH (UPDLOCK/HOLDLOCK/TABLOCKX)`). Literals and comments containing those words are masked first and stay allowed; quoted function names (`"nextval"(...)`, `` `SLEEP`(...) ``, `[OPENROWSET](...)`) are still caught by the denylist.
7. MCP cancellation (`notifications/cancelled` / AbortSignal) and statement timeouts cancel the actual JDBC `Statement` (`Statement.cancel()` in the resident JVM plus a Java watchdog for drivers ignoring `setQueryTimeout`; one-shot aborts kill the JVM). Cancelled writes roll back and the pooled connection stays usable.
8. Non-transactional engines (ClickHouse / Trino / Presto / Hive) cannot roll back, so `db_execute` fails closed and refuses writes; `db_query` remains available.
9. **Read-only strict mode** (opt-in): set `"readonlyStrict": true` in the connection JSON (or `JMG_READONLY_STRICT=1`) to require every function call on `db_query` to be in the built-in read-only allowlist or the connection's `"readonlyAllowFunctions": [...]`. Unknown/UDF/quoted/schema-qualified functions are rejected before execution; the dangerous-function denylist always runs first and cannot be overridden. CTE column lists and quoted identifier names are handled; this is still a lexical allowlist, not a formal proof.
10. Read-only queries reject sequence mutations (`seq.NEXTVAL` on Oracle/DM, `NEXT VALUE FOR` on SQL Server/H2/etc.). `CREATE PROCEDURE` / `CREATE FUNCTION` / `DO $$...$$` / `BEGIN...END` bodies are never executable through `db_query` or `db_execute` (rejected by first-keyword/multi-statement/allowlist checks).

**Defense in depth:** the first line of defense is the database account itself. Use a read-only account for read-only connections and grant DML only where you actually need it.

## Configuration

### Connection file

`$JMG_HOME/connections/<name>.json` (default `$JMG_HOME` = `~/.jdbc-mcp-guard`):

| Field | Description |
|---|---|
| `dialect` | `dm` `mysql` `postgresql` `mssql` `oracle` `sqlite` `db2` `clickhouse` `trino` `presto` `h2` + aliases (see `db_dialects`) |
| `host` / `port` / `database` / `user` / `password` | Standard JDBC coordinates |
| `passwordRef` | Optional credential-bridge reference instead of `password` (string entry name or `{ provider, entry, stateDir? }`); mutually exclusive with `password`. See below. |
| `description` | Optional free text, returned by `db_connections` so an agent can pick a database by meaning |
| `url` | Optional full JDBC URL (overrides host/port/database) |
| `driverClass` | Optional; inferred from `dialect` when omitted |
| `driverJar` | Optional absolute path (or array) to a driver jar |
| `allowWrite` / `allowDdl` / `allowDestructive` | Permission tiers (default `false`) |
| `readonlyStrict` | Optional (default `false`): reject unknown/UDF function calls on `db_query`; enable with `true` or global `JMG_READONLY_STRICT=1` |
| `readonlyAllowFunctions` | Optional array (or comma-separated string) of extra function names allowed in strict mode, e.g. `["app.safe_fn"]`; dangerous functions remain denied |

#### Credential-bridge password references (optional)

If [dsh-credential-bridge](https://github.com/lyb-java/dsh-credential-bridge) is running and unlocked, a connection can keep its database password in the credential vault instead of the JSON file:

```json
{
  "database": {
    "dialect": "mysql",
    "host": "127.0.0.1",
    "port": 3306,
    "database": "app",
    "user": "app_reader",
    "passwordRef": "Databases/Production/app-reader"
  }
}
```

An object form supports a non-default state directory and explicit broker location: `"passwordRef": { "provider": "kp-broker", "entry": "Databases/Production/app-reader", "stateDir": "D:/path/to/kp-broker", "config": "optional/path/to/config.json", "port": 18765 }`. `KP_STATE_DIR`, `KP_BROKER_CONFIG`, `KP_HOST` and `KP_PORT` are honored as fallbacks. JMG fetches the password just-in-time over the broker's loopback `POST /secret` endpoint (bearer token + unlocked vault), passes it to the Java bridge on stdin, and never returns it through a tool, writes it to `audit.jsonl`, or puts it on a command line. `db_connections` shows the source label without fetching the secret. Each database operation re-checks the broker, so a locked vault blocks new queries; rotating the vault entry opens a fresh JDBC connection because the pool key includes a password fingerprint. **Requires dsh-credential-bridge 0.5.0 or newer; 0.6.0+ is recommended** because it adds a per-entry allowlist (`security.secret_release_entries`, default empty = deny all) and audit fail-closed — add the database entry to that list before using `passwordRef`. Set `security.allow_secret_release: false` in the bridge config to disable the endpoint entirely. An older bridge produces a clear "version too old, upgrade" error. See the step-by-step [credential-bridge quick start](docs/credential-bridge-quickstart.md). Without `passwordRef`, behavior is unchanged.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `JMG_HOME` | `~/.jdbc-mcp-guard` | Config root: `connections/`, `drivers/`, `audit.jsonl`, `cache/` |
| `JMG_ACTOR` | `ai@<hostname>` | Actor recorded in the audit log |
| `JMG_AUDIT_MAX_BYTES` | `5242880` | Audit rotation threshold |
| `JMG_MAX_DAEMONS` | `4` | Max pooled JVMs |
| `JMG_SCHEMA_TTL_MS` | `600000` | Schema cache TTL |
| `JMG_MAX_OUTPUT_BYTES` | `67108864` (64 MiB) | Cap for Java bridge stdout; output above the cap is rejected (never silently truncated) |
| `JMG_LANG` | `zh` | Runtime message language: `zh` (default) or `en` (full English catalog) |
| `JMG_TRANSPORT` | `stdio` | `stdio` or `http` (equivalent to `--transport http` / `--http`) |
| `JMG_HTTP_HOST` / `JMG_HTTP_PORT` | `127.0.0.1` / `8787` | HTTP transport bind address/port; non-loopback hosts require `JMG_HTTP_ALLOW_REMOTE=1` |
| `JMG_HTTP_TOKEN` | auto-generated `$JMG_HOME/http-token` | Bearer token for `/mcp`, `/sse`, `/messages` (≥16 chars if set explicitly; 32-byte hex generated when absent) |
| `JMG_HTTP_TOKEN_FILE` | `$JMG_HOME/http-token` | Token file path used when `JMG_HTTP_TOKEN` is not set |
| `JMG_HTTP_ALLOWED_HOSTS` / `JMG_HTTP_ALLOWED_ORIGINS` | loopback defaults | Extra comma-separated `Host` / `Origin` values allowed (DNS-rebinding guard) |

### Drivers

Drivers are resolved in this order:

1. `driverJar` in the connection file;
2. `$JMG_HOME/drivers.json` `aliases` (custom coordinate overrides);
3. jars already cached in `$JMG_HOME/drivers/`;
4. an existing jar in `~/.m2/repository` (offline-friendly);
5. download from Maven mirrors (`drivers.json.repos`, default Aliyun → Maven Central), verify the **SHA-256 against the built-in pin** for every official driver coordinate, then cache. `drivers.json.checksums` can override a filename (for custom coordinates or a non-official jar); unpinned downloads report their hash on stderr.

## Development

```bash
npm install
npm test        # 30 read-only guard + 98 write-guard + 31 credential-reference + 18 HTTP/SSE + 10 timeout/cancel + 19 i18n assertions, SQLite (no external database needed)
```

The regression suite spins up the MCP server over stdio, exercises every guard tier and cleans up after itself. It uses the prebuilt bridge jar (no JDK needed) and downloads the SQLite/H2 drivers once (`$JMG_HOME/drivers`). Rebuild the bridge with `npm run build:java` (JDK 17+) after changing the Java sources.

## Releases

Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml): tests, a GitHub Release with the npm tarball, `npm publish --provenance` (skipped with a warning when `NPM_TOKEN` is absent), and the container image at `ghcr.io/lyb-java/jdbc-mcp-guard`. The MCP Registry manifest is [`server.json`](server.json); the full checklist lives in [docs/publishing.md](docs/publishing.md).

## Limitations / roadmap

- The write guard is a **lexer-level** checker (comments/literals masked, statement classification) — not a full SQL parser. Do not treat it as a substitute for database-side permissions. Strict read-only function allowlisting (`readonlyStrict`) narrows UDF risk but is opt-in and lexical; procedural bodies and new vendor functions are rejected structurally, and a full AST/parser layer for writable connections remains future work.
- Runtime messages are bilingual (`zh` default, `JMG_LANG=en` full English); a missing future catalog entry falls back to the source text rather than hiding the error.
- Schema tools cover ten dialect families (DM, MySQL, PostgreSQL, SQL Server, Oracle, SQLite, DB2, ClickHouse, Trino/Presto, H2); any other JDBC database can still be queried with `db_query` (`information_schema` etc.).
- `db_indexes` covers SQLite / MySQL / PG / DM / Oracle / SQL Server / DB2 / ClickHouse; Trino and H2 expose no index metadata. `db_explain` is unavailable on DM (the JDBC driver returns no result set), and needs a manual two-step for Oracle / SQL Server / DB2. CI runs real-database jobs for MySQL, PostgreSQL, SQL Server, Oracle Free, DB2, Dameng DM8 (transactional CRUD/rollback/schema/index) and ClickHouse + Trino (read-only suites); DM/Oracle/DB2/ClickHouse/Trino still lack the local interactive coverage of SQLite/H2.
- The HTTP transport is stateless with one shared Bearer token and no built-in TLS: put it behind a TLS reverse proxy for remote use; per-client tokens/OIDC and session persistence are future work.
- `--force`-style escape hatches are intentionally absent: if a write is rejected, fix the SQL or the account permissions.

## License

MIT — see [LICENSE](LICENSE).
