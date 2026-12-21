# Roadmap

## 0.6.0 (current)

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

- **Real-database integration matrix** in CI (MySQL/TiDB, PostgreSQL, SQL Server, DM8, Oracle, DB2, ClickHouse) — still missing; SQLite + H2 alone are not enough for a production-grade claim.
- **English i18n** — user-facing messages are currently Chinese; add a message catalog and `JMG_LANG`.
- **HTTP/SSE transport** with token auth, for remote/team deployments.
- Broader SQL guard coverage (side-effecting functions, row-locking clauses, procedural bodies) and/or an optional AST parser for writable connections.
- Statement-level cancel on timeout (abort the JDBC statement, not just the MCP request).

## Non-goals

- Becoming a full SQL parser / query planner.
- Replacing database-side permissions — the account is always the first line of defense.
