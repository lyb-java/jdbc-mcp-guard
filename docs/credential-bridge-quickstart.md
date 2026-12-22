# Credential-bridge + jdbc-mcp-guard quick start

This guide connects **jdbc-mcp-guard 0.10.0+** to **dsh-credential-bridge 0.6.0+** so database passwords stay in the KeePassXC vault instead of `connections/*.json`. The integration is optional: without `passwordRef`, JMG keeps working with plaintext connection files.

中文步骤见文末。

## Requirements

- DeepSeek Harness with bundle support (0.3.0-rc.2 or newer in the 0.3 line).
- Node.js 20+ for JMG, Node 22+ for the bridge, Java 17+ (JRE is enough) for JMG.
- KeePassXC CLI 2.7 on PATH or configured in the bridge.
- A KeePassXC `.kdbx` vault with one entry for the database account (for example `Databases/Production/app-reader`, username = DB user, password = DB password).

## 1. Install and start the credential bridge

1. In DSH open **Plugins → Add plugin** and paste the bridge release tarball URL:
   `https://github.com/lyb-java/dsh-credential-bridge/releases/download/v0.6.0/dsh-credential-bridge-0.6.0.tgz`
   (or use the DSH market entry once the catalog lists 0.6.0).
2. Enable **Credential bridge** and open it in the sidebar.
3. On first run it creates `%LOCALAPPDATA%/kp-broker/config.json` (`$HOME/kp-broker` on non-Windows). Set the vault path (Overview → Vault file) and the `keepassxc_cli` path if it is not on PATH.
4. Unlock the vault in the panel. Locking later blocks new JMG database operations until you unlock again.

## 2. Allowlist the database entry

Since bridge 0.6.0, `POST /secret` only releases entries explicitly listed in `security.secret_release_entries`. The default `[]` denies every entry.

Edit `%LOCALAPPDATA%/kp-broker/config.json`:

```json
{
  "security": {
    "allow_secret_release": true,
    "secret_release_entries": ["Databases/Production/app-reader"]
  }
}
```

- Use the exact entry name or path shown in the bridge's Credentials panel (`cred_list` / `kp list`).
- Add only database-password entries that JMG should read. Other vault entries (SSH keys, API tokens) stay unreachable through `/secret`.
- Save and reload/restart the broker (or use the panel's Diagnostics reload) so the new allowlist takes effect.
- Set `"allow_secret_release": false` to disable the endpoint completely.

## 3. Install jdbc-mcp-guard and reference the entry

1. In DSH **Plugins → Add plugin** paste the JMG release tarball URL (v0.10.0 or newer):
   `https://github.com/lyb-java/jdbc-mcp-guard/releases/download/v0.10.0/jdbc-mcp-guard-0.10.0.tgz`
   If you previously used the bundled `db-query` MCP server or a manually mounted `mcp-db-query` entry, disable it first — otherwise two servers expose the same `db_*` tool names.
2. Create the connection file under `~/.jdbc-mcp-guard/connections/<name>.json` (or `$JMG_HOME/connections`):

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

`passwordRef` can be a string entry name (as above) or an object when the broker runs with a non-default state directory / config / port:

```json
"passwordRef": { "provider": "kp-broker", "entry": "Databases/Production/app-reader",
                 "stateDir": "D:/path/to/kp-broker", "port": 18765 }
```

Never keep a plaintext `"password"` in the same file — having both is rejected.
3. Restart DSH (or start a new session) so the new bundle and connection are picked up.

## 4. Verify

- `db_connections` should list the connection with `密码来源=凭证桥:<entry>` (password source = credential bridge) and never the password.
- Run `db_query` with `SELECT 1 AS ok` on the connection. The first call may take a few seconds while the JDBC driver is fetched and the daemon JVM starts.
- Optional: call `cred_audit` or run `kp audit verify` and look for a `secret-release` record with `ok: true` (no password is recorded).
- Lock the bridge in the panel and run another query: it must fail with an unlock hint. Unlock and retry: it works again.
- Update the vault entry's password and rotate the database account password: the next JMG operation opens a fresh JDBC connection because the pool key includes a password fingerprint.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `凭证桥版本过旧，不支持 /secret 密码释放` | Bridge is older than 0.5.0. Upgrade to 0.6.0+ (0.6.0 is recommended because it adds the per-entry allowlist). |
| `该条目未允许释放密码` / HTTP 403 | Add the exact entry to `security.secret_release_entries` and reload the broker. |
| `凭证桥已锁定` / HTTP 423 | Unlock the vault in the DSH Credential bridge panel. |
| `找不到 token` / broker not running | Start the bridge and make sure `stateDir` (or `KP_STATE_DIR`) points at the same state directory as the running broker. |
| `审计日志写入失败，已拒绝释放密码` | The broker could not write `audit.log` (disk/permissions). Fix the state directory; fail-closed is intentional. |
| Duplicate `db_*` tools | Disable the old `db-query` MCP entry or the manually mounted `mcp-db-query`; keep only JMG. |

## 中文步骤（简版）

1. 在 DSH 插件里安装 **dsh-credential-bridge 0.6.0+**，在侧栏打开凭证桥，配置 `.kdbx` 路径并解锁。
2. 编辑 `%LOCALAPPDATA%/kp-broker/config.json`，在 `security.secret_release_entries` 白名单里只加入 JMG 要读的数据库条目名/路径（默认空 = 全拒）；保存后重新加载 broker。
3. 安装 **jdbc-mcp-guard 0.10.0+**；如之前装过旧的 `db-query` MCP 或手工 `mcp-db-query` 条目，先停用，避免 `db_*` 工具重复。
4. 在 `~/.jdbc-mcp-guard/connections/<名字>.json` 写 `dialect/host/port/database/user` 和 `"passwordRef": "条目名或路径"`，不要写 `password`。如有自定义状态目录可写对象形式 `{ "provider": "kp-broker", "entry": "...", "stateDir": "...", "port": 18765 }`。
5. 重启 DSH / 开新会话，用 `db_connections` 确认密码来源为凭证桥，再用 `db_query` 执行 `SELECT 1`。凭证桥锁定后新的查询应被拒绝；解锁后恢复。
