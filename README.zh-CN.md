# jdbc-mcp-guard

[![CI](https://github.com/lyb-java/jdbc-mcp-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/lyb-java/jdbc-mcp-guard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)
![Java](https://img.shields.io/badge/java-%E2%89%A517-orange.svg)

**给任意 JDBC 数据库的安全写入口，走 MCP。**

让 AI 能查、也能**安全地改**数据库：四级写权限、显式 confirm、超量自动回滚、全量审计。驱动自动解析，支持达梦 DM8、MySQL 协议族、PostgreSQL 协议族、SQL Server、Oracle、SQLite、DB2、ClickHouse 等，也支持任意 JDBC（`url` + `driverClass`）。

> 现有数据库 MCP 大多走两个极端：只读（安全但干不了活）或不设限（能干但一发不可收拾）。这个项目做中间那条线：**允许写，但绝不盲写。**

## 30 秒看懂

```bash
# 未发布到 npm 前，先用 GitHub Release 的预构建包（或从源码 npm link）
npm i -g https://github.com/lyb-java/jdbc-mcp-guard/releases/download/v0.11.0/jdbc-mcp-guard-0.11.0.tgz
# 发布到 npm 后可直接：npm i -g jdbc-mcp-guard  或  npx jdbc-mcp-guard

# 1) 不带 WHERE 的写：在碰到数据库之前就被拒绝
$ jdbc-mcp-guard exec --conn demo --sql "UPDATE tasks SET done=1" --reason "批量修复"
✗ 写守卫拒绝：UPDATE 必须带 WHERE 条件（禁止全表操作）。

# 2) 同样的语句加上 WHERE：预演（执行 → 计数 → 回滚）
$ jdbc-mcp-guard exec --conn demo --sql "UPDATE tasks SET done=1 WHERE id>0" --reason "批量修复"
[demo · 影响 3 行 · 预演未提交 · 上限 1000]
预演：真实提交请再调用一次并传 confirm="YES"。

# 3) 提交：同一套守卫，落库并写审计
$ jdbc-mcp-guard exec --conn demo --sql "UPDATE tasks SET done=1 WHERE id>0" --reason "批量修复" --confirm YES
[demo · 影响 3 行 · 已提交 · 上限 1000]
已提交。审计已写入 $JMG_HOME/audit.jsonl。
```

CLI、MCP 工具和 `--confirm` 走同一份守卫（`write-guard.js`）与同一份审计，没有第二条代码路径。上面是一次 SQLite 演示的真实输出。

## 核心能力

- **四级权限**（连接级开关，默认全关）：只读 → `allowWrite`(DML) → `allowDdl`(DDL) → `allowDestructive`(DROP/TRUNCATE/DROP COLUMN)
- **WHERE 强制**：UPDATE/DELETE/MERGE 必须带最外层真 WHERE（子查询里的 WHERE 不算）；判定跑在**掩码 SQL** 上（注释、字符串字面量先抹空，MySQL 反斜杠转义按方言处理）
- **只读严格模式**（可选）：连接配置 `readonlyStrict: true`（或 `JMG_READONLY_STRICT=1`）+ `readonlyAllowFunctions`；`db_query` 的函数调用必须在内置只读函数白名单或显式白名单中，未知 UDF/引用函数/schema 用户函数在执行前拒绝；危险函数黑名单永远优先
- **两段式写入**：DML 默认“执行后回滚”报影响行数，`confirm:"YES"` 才提交；DDL 预演只做静态校验、绝不执行
- **行数闸门**：影响行数超过 `maxAffected`（默认 1000）自动回滚
- **审计**：`$JMG_HOME/audit.jsonl`，**被拒/预演/失败**都记；按大小轮转
- **驱动零准备**：连接配置 → 本地缓存 → `~/.m2` → Maven 镜像自动下载
- **快路径**：按驱动 classpath 池化常驻 JVM，首次约 2s、之后毫秒级；驱动异常时回退一次性进程

## 快速开始

要求 **Node.js ≥ 20** 与 **Java 17+ 运行时**（JRE 即可，`db/` 里自带预编译桥 jar）。只有想自己重建桥、或改了 `db/*.java` 时才需要 JDK（`npm run build:java`）。

安装方式：从源码 `git clone` 后 `npm install`；或直接安装 GitHub Release 的预构建包：

```bash
npm i -g https://github.com/lyb-java/jdbc-mcp-guard/releases/download/v0.11.0/jdbc-mcp-guard-0.11.0.tgz
```

`npm i -g jdbc-mcp-guard` 需要 npm 上已有发布版；本仓库 release 工作流在未配置 `NPM_TOKEN` 时会跳过 npm 发布，所以在此之前请用上面的 Release tarball 或源码安装。

```bash
git clone <repo-url> jdbc-mcp-guard && cd jdbc-mcp-guard
npm install
mkdir -p ~/.jdbc-mcp-guard/connections
```

`~/.jdbc-mcp-guard/connections/<name>.json`（文件名就是连接名，如 `app.json`）；**没有默认连接**：每次调用必须显式指定 `connection`，`default` 会被拒绝（以前漏传连接会静默落到 `default.json` 那个库）：

```json
{
  "database": {
    "dialect": "mysql",
    "host": "127.0.0.1",
    "port": 3306,
    "database": "app",
    "description": "核心业务库（示例）",
    "user": "app_user",
    "password": "REPLACE_ME",
    "allowWrite": false
  }
}
```

### 凭证桥密码引用（可选）

如果本机运行并解锁了 [dsh-credential-bridge](https://github.com/lyb-java/dsh-credential-bridge)，连接可以把数据库密码留在凭证库里，JSON 只写引用：

```json
{
  "passwordRef": "Databases/Production/app-reader"
}
```

也可写成对象：`"passwordRef": { "provider": "kp-broker", "entry": "Databases/Production/app-reader", "stateDir": "D:/path/to/kp-broker", "config": "可选：显式 broker config.json 路径", "port": 18765 }`；环境变量 `KP_STATE_DIR`、`KP_BROKER_CONFIG`、`KP_HOST`、`KP_PORT` 作为回退。JMG 每次执行前通过 broker 的本机 `POST /secret`（bearer token + 已解锁）取密码，经 stdin 交给 Java 桥；不会把密码放进工具输出、`audit.jsonl` 或命令行。`db_connections` 只显示“密码来源=凭证桥:条目”，列表阶段不取密码。凭证库锁定后新的查询/写入会被拒绝；条目密码轮换后连接池会因密码指纹变化重新建连。**要求 dsh-credential-bridge ≥ 0.5.0，推荐 0.6.0+**（0.6.0 起新增按条目白名单 `security.secret_release_entries`，默认空 = 全拒，并启用审计 fail-closed；使用前请把数据库条目加入白名单）。旧版凭证桥会得到明确的“版本过旧，请升级”提示。凭证桥侧可用 `security.allow_secret_release: false` 完全关闭该端点。完整步骤见 [凭证桥联动 Quickstart](docs/credential-bridge-quickstart.md)。**不配置 `passwordRef` 时行为与旧版完全一致。**

### DSH 插件

本包同时是 DSH 的 configuration-only MCP bundle：`package.json` 声明 `dsh.bundle`，`cordis.patch.yml` 挂载官方 `@deepseek-ai/dsh-mcp-client`。在 DSH 的 **插件 → 添加插件** 粘贴上面的 Release tarball URL 即可安装（市场上架后也可直接搜 `jdbc-mcp-guard`）；核心仍是通用 MCP server，Claude Code / Cursor 等照常可用。安装后工具名为 `mcp__jdbc__db_connections`、`mcp__jdbc__db_query`、`mcp__jdbc__db_execute` 等；如果已手动启用旧的 `db-query` MCP，请先停用以避免重复的 `db_*` 工具。

MCP 客户端配置：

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

更多连接模板见 [examples/](examples/)，客户端配置见 [docs/mcp-clients.md](docs/mcp-clients.md)。

## 工具

| 工具 | 用途 |
|---|---|
| `db_query` | 只读 SQL；单条或最多 20 条批量；`format:"json"`、`maxRows`（默认 200） |
| `db_execute` | 分级写入；默认预演（执行后回滚），`confirm:"YES"` 提交；必须带 `reason`（≥6 字）并写入审计 |
| `db_connections` | 列出连接、目标与写权限 |
| `db_dialects` | 方言/驱动映射与常驻 JVM 池 |
| `db_schema` | 表结构（达梦/MySQL/PG/MSSQL/Oracle/SQLite/DB2/ClickHouse/Trino/Presto/H2） |
| `db_indexes` | 主键/唯一键/索引/外键，一列一行（SQLite/MySQL/PG/达梦/Oracle/SQL Server/DB2/ClickHouse） |
| `db_explain` | 只读 SQL 的执行计划（SQLite 用 `EXPLAIN QUERY PLAN`，MySQL/PG/ClickHouse/Trino/H2/Hive 用 `EXPLAIN`；达梦/Oracle/SQL Server/DB2 见限制）；不会执行原语句 |
| `db_search_columns` | 按列名找表（同上六族） |

## HTTP / SSE 传输

远程/团队使用可以不接 stdio，改用内置 HTTP 传输：

```bash
# token：显式设置 JMG_HTTP_TOKEN（≥16 字符），或让服务自动生成 $JMG_HOME/http-token（32 字节 hex，chmod 600）
JMG_HOME=~/.jdbc-mcp-guard JMG_HTTP_TOKEN="$(openssl rand -hex 32)" \
  node server.js --transport http --host 127.0.0.1 --port 8787
# CLI 等价：jdbc-mcp-guard --http --port 8787
```

- **Streamable HTTP**（推荐）：`POST http://127.0.0.1:8787/mcp`，无状态、JSON 响应；每个 POST 新建 MCP Server 实例，JVM 连接池共享。
- **旧版 SSE**：`GET /sse` 建立事件流，并指向 `POST /messages?sessionId=…`。
- **Bearer 鉴权**：`/mcp`、`/sse`、`/messages` 一律要求 `Authorization: Bearer <token>`。不设 `JMG_HTTP_TOKEN` 时服务自动生成/复用 `$JMG_HOME/http-token`（可用 `JMG_HTTP_TOKEN_FILE` 指定路径），token 值绝不写日志。
- **网络边界**：默认只绑定 `127.0.0.1`；非回环 `--host` 必须显式设置 `JMG_HTTP_ALLOW_REMOTE=1`，远程部署请在前面加 TLS 反向代理。`Host`/`Origin` 默认只允许回环，可用 `JMG_HTTP_ALLOWED_HOSTS` / `JMG_HTTP_ALLOWED_ORIGINS`（逗号分隔）追加；`GET /healthz` 是免鉴权的存活探针。
- **客户端**：配置 HTTP MCP 地址时，GET（SSE）与 POST 都要带 `Authorization` 头。`JMG_LANG=en` 可把全部运行时消息切换为英文。

## 安全模型

1. 第一条防线是**数据库账号权限**：只读连接就用只读账号；
2. 第二条是掩码后的 SQL 门禁（WHERE/多语句/禁词/文件 IO；只读查询另拦副作用函数如 `nextval`/`pg_sleep`/`load_extension`/ClickHouse `url()` 与加锁子句 `FOR UPDATE`/`WITH (UPDLOCK)` 等，字面量（含 Oracle `q'[...]'` 替代引号）与注释里出现这些词不误杀；`#` 只按 MySQL 族行注释处理，PG 的 `#` 是 XOR 运算符；反引号/方括号/双引号引用标识符按标识符掩码，引用形式的副作用函数名仍被拦）；
3. 第三条是执行级保险（预演回滚、maxAffected、confirm）；
4. 第四条是审计（含被拒写）；
5. MCP 取消（`notifications/cancelled` / AbortSignal）与语句超时会真正取消 JDBC `Statement`（常驻 JVM 调用 `Statement.cancel()`，Java 侧另有看门狗兜底忽略 `setQueryTimeout` 的驱动；一次性 JVM 中止直接杀进程）；被取消的写会回滚，连接池仍可继续使用；
6. 非事务引擎（ClickHouse / Trino / Presto / Hive）无法回滚，`db_execute` 对这些方言直接拒绝写入（fail-closed），`db_query` 仍可用。
7. 只读严格模式：`readonlyStrict: true`（或环境变量 `JMG_READONLY_STRICT=1`）启用只读函数白名单（内置只读函数 + 连接配置 `readonlyAllowFunctions` 追加）；未知 UDF、引用函数名、schema 限定的用户函数会被拒绝，危险函数黑名单先于白名单判定且不可被覆盖；CTE 列清单不会被误判为函数调用。该模式是可选词法白名单，不是形式化证明；
8. 只读查询拒绝序列递增（Oracle/达梦 `seq.NEXTVAL`、SQL Server/H2 等 `NEXT VALUE FOR`）；`CREATE PROCEDURE` / `CREATE FUNCTION` / `DO $$...$$` / `BEGIN...END` 过程体无法通过 `db_query` 或 `db_execute` 执行（按首关键字/多语句/允许列表拒绝）。

细节与已知边界见 [docs/security-model.md](docs/security-model.md)。**守卫是词法级检查，不替代数据库权限。**

## 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `JMG_HOME` | `~/.jdbc-mcp-guard` | 配置根：`connections/`、`drivers/`、`audit.jsonl`、`cache/` |
| `JMG_ACTOR` | `ai@<hostname>` | 审计里的操作者 |
| `JMG_AUDIT_MAX_BYTES` | 5 MB | 审计轮转阈值 |
| `JMG_MAX_DAEMONS` | 4 | 常驻 JVM 上限 |
| `JMG_SCHEMA_TTL_MS` | 10 分钟 | schema 缓存 TTL |
| `JMG_MAX_OUTPUT_BYTES` | 67108864（64 MiB） | Java 桥 stdout 输出上限；超过即报错终止，绝不静默截断 |
| `JMG_READONLY_STRICT` | 未设置 | 设为 `1` 时对所有连接强制只读函数严格白名单（等价于每个连接 `readonlyStrict: true`） |
| `JMG_LANG` | `zh` | 运行时消息语言：`zh`（默认）或 `en`（完整英文目录） |
| `JMG_TRANSPORT` | `stdio` | `stdio` 或 `http`（等价 `--transport http` / `--http`） |
| `JMG_HTTP_HOST` / `JMG_HTTP_PORT` | `127.0.0.1` / `8787` | HTTP 绑定地址/端口；非回环地址需 `JMG_HTTP_ALLOW_REMOTE=1` |
| `JMG_HTTP_TOKEN` | 自动生成 `$JMG_HOME/http-token` | `/mcp`、`/sse`、`/messages` 的 Bearer token（显式设置需 ≥16 字符；未设置时自动生成 32 字节 hex） |
| `JMG_HTTP_TOKEN_FILE` | `$JMG_HOME/http-token` | 未设置 `JMG_HTTP_TOKEN` 时使用的 token 文件路径 |
| `JMG_HTTP_ALLOWED_HOSTS` / `JMG_HTTP_ALLOWED_ORIGINS` | 回环默认值 | 额外允许的 `Host` / `Origin`（逗号分隔，防 DNS rebinding） |

## 开发

```bash
npm install
npm test    # 30 项只读守卫 + 98 项写守卫 + 31 项凭证引用 + 18 项 HTTP/SSE + 10 项取消/超时 + 19 项 i18n 断言，SQLite，不需要外部数据库
```

## 限制

- `db_explain`：达梦 JDBC 下 EXPLAIN 不返回结果集，Oracle/SQL Server/DB2 需两步；请用数据库自带工具查看。

- 词法级守卫，不做完整 SQL 解析；不要拿它替代数据库权限；`readonlyStrict` 能按函数白名单挡住未知 UDF（可选、仍为词法级），过程体按首关键字/多语句拒绝，完整 AST/解析器层仍是后续工作；
- 运行时消息支持中英双语（默认 `zh`，`JMG_LANG=en` 全量英文；目录缺条目时回退原文，不会吞错）；
- schema 工具覆盖十族方言，其他方言用 `db_query` 查元数据；
- CI 真库矩阵：MySQL / PostgreSQL / SQL Server / Oracle Free / DB2 / 达梦 DM8（事务 CRUD、回滚、schema/index/explain 限制），以及 ClickHouse / Trino（只读套件、非事务写拒绝）；DM/Oracle/DB2/ClickHouse/Trino 仍缺少本机 SQLite/H2 级别的交互覆盖；
- HTTP 传输为无状态 + 单一共享 Bearer token，不含内置 TLS；远程使用请放在 TLS 反向代理后；按客户端独立 token/OIDC 与会话持久化留给后续。

## 许可

MIT，见 [LICENSE](LICENSE)。
