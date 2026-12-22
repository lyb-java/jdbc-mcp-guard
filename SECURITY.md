# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.7.x | Yes |
| 0.6.x | Security fixes only; upgrade to 0.7.x for the credential-bridge hardening |
| <= 0.5.x | No |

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
