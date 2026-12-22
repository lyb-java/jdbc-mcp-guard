/**
 * daemon-path —— db_query 的常驻 JVM 快路径（供 db-query-server.js 调用）。
 * ---------------------------------------------------------------------------
 * server 侧接入点只有两个：
 *   tryDaemonQuery(connMeta, driver, { sql, sqls, maxRows, timeout, format })
 *     -> { text } 结构化结果渲染成文本；不可用返回 null（server 自动 fallback 一次性进程）
 *   tryDaemonWrite(connMeta, driver, { sql, dryRun, maxAffected, timeout })
 *     -> { affected, committed, aborted, dryRun }；不可用返回 null
 *
 * 渲染复刻原 Java dumpResultSet 的 table/json 两种格式，保证输出形态与一次性进程一致。
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { runner } = require("./java-runner.js");
const { M } = require("./i18n.js");

const JMG_HOME = process.env.JMG_HOME || path.join(os.homedir(), ".jdbc-mcp-guard");
const { bridgeJarPath } = require("./java-bridge.js");

// 方言 → JDBC URL（复刻 DbQuery.java dialectSpec）
// 文档支持的别名先归一到 canonical，否则 sqlserver/sqlite3/tidb 等别名会每次退回一次性 JVM。
const DIALECT_ALIASES = {
  dameng: "dm",
  mariadb: "mysql",
  tidb: "mysql",
  oceanbase: "mysql",
  starrocks: "mysql",
  doris: "mysql",
  goldendb: "mysql",
  postgres: "postgresql",
  opengauss: "postgresql",
  gaussdb: "postgresql",
  kingbase: "postgresql",
  highgo: "postgresql",
  vastbase: "postgresql",
  sqlserver: "mssql",
  sqlite3: "sqlite",
  hive2: "hive",
};

function canonicalDialect(dialect) {
  const d = String(dialect || "").trim().toLowerCase();
  return DIALECT_ALIASES[d] || d;
}

const DIALECT_URLS = {
  dm: { driver: "dm.jdbc.driver.DmDriver", tpl: "jdbc:dm://{host}:{port}/{database}?useSSL=false&charset=UTF-8" },
  mysql: { driver: "com.mysql.cj.jdbc.Driver", tpl: "jdbc:mysql://{host}:{port}/{database}?useUnicode=true&characterEncoding=utf8&useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=Asia/Shanghai" },
  mssql: { driver: "com.microsoft.sqlserver.jdbc.SQLServerDriver", tpl: "jdbc:sqlserver://{host}:{port};databaseName={database};encrypt=false;trustServerCertificate=true" },
  postgresql: { driver: "org.postgresql.Driver", tpl: "jdbc:postgresql://{host}:{port}/{database}" },
  oracle: { driver: "oracle.jdbc.OracleDriver", tpl: null },
  sqlite: { driver: "org.sqlite.JDBC", tpl: "jdbc:sqlite:{database}" },
  db2: { driver: "com.ibm.db2.jcc.DB2Driver", tpl: "jdbc:db2://{host}:{port}/{database}" },
  clickhouse: { driver: "com.clickhouse.jdbc.ClickHouseDriver", tpl: "jdbc:clickhouse://{host}:{port}/{database}" },
  trino: { driver: "io.trino.jdbc.TrinoDriver", tpl: "jdbc:trino://{host}:{port}/{database}" },
  presto: { driver: "com.facebook.presto.jdbc.PrestoDriver", tpl: "jdbc:presto://{host}:{port}/{database}" },
  hive: { driver: "org.apache.hive.jdbc.HiveDriver", tpl: "jdbc:hive2://{host}:{port}/{database}" },
  h2: { driver: "org.h2.Driver", tpl: "jdbc:h2:{database}" },
};

function buildJdbcUrl(meta, db) {
  if (db.url && String(db.url).trim()) return { url: String(db.url).trim(), driver: db.driverClass || "" };
  const d = DIALECT_URLS[canonicalDialect(meta.dialect)];
  if (!d) return null;
  if (!d.tpl) {
    const svc = String(db.database || "").includes("/");
    return {
      url: "jdbc:oracle:thin:@" + (db.host || "") + ":" + (db.port || "") + (svc ? "/" : ":") + (db.database || ""),
      driver: db.driverClass || d.driver,
    };
  }
  return {
    url: d.tpl.replace("{host}", db.host || "127.0.0.1").replace("{port}", db.port || "").replace("{database}", db.database || ""),
    driver: db.driverClass || d.driver,
  };
}

function loadRawConn(meta) {
  try { return JSON.parse(fs.readFileSync(meta.file, "utf8")); } catch { return null; }
}

function target(meta, driver, resolvedPassword) {
  const raw = loadRawConn(meta);
  const db = raw && raw.database ? raw.database : raw || {};
  const jdbc = buildJdbcUrl(meta, db);
  if (!jdbc) return null;
  return {
    url: jdbc.url,
    driver: jdbc.driver,
    user: db.user || "",
    // For passwordRef connections the server resolves the secret from the
    // credential bridge; otherwise keep the legacy plaintext-file path.
    password: resolvedPassword !== undefined ? resolvedPassword : db.password || "",
    classpath: [bridgeJarPath() || path.join(JMG_HOME, "cache", "daemon-classes"), ...driver.jars].join(path.delimiter),
  };
}

// ── 渲染：与一次性进程输出保持一致 ───────────────────────────────────────────
function renderTable(headers, rows) {
  const widths = headers.map((h) => Math.max(String(h).length, 4));
  rows.forEach((r) => r.forEach((v, i) => {
    const len = String(v == null ? "NULL" : v).length;
    widths[i] = Math.max(widths[i], Math.min(len, 45));
  }));
  const pad = (v, w) => (String(v).length > w ? String(v).slice(0, Math.max(w - 3, 1)) + "..." : String(v)).padEnd(w);
  const sep = "|-" + widths.map((w) => "-".repeat(w)).join("-|-") + "-|";
  const line = (cells) => "| " + cells.map((v, i) => pad(v == null ? "NULL" : v, widths[i])).join(" | ") + " |";
  const out = [line(headers), sep];
  for (const r of rows) out.push(line(r));
  out.push("");
  out.push(M("(共 ") + rows.length + M(" 条记录)"));
  return out.join("\n");
}

function renderJson(headers, rows) {
  return JSON.stringify(
    rows.map((r) => {
      const o = {};
      headers.forEach((h, i) => { o[h] = r[i]; });
      return o;
    }),
    null,
    1
  );
}

// ── 对外 API ────────────────────────────────────────────────────────────────
function daemonDisabled() {
  return process.env.JMG_NO_DAEMON === "1";
}

async function tryDaemonQuery(meta, driver, { sql, sqls, maxRows, timeout, format, resolvedPassword, signal }) {
  if (daemonDisabled()) return null;
  const t = target(meta, driver, resolvedPassword);
  if (!t) return null;
  const isBatch = Boolean(sqls && sqls.length);
  const list = isBatch ? sqls : [sql];
  const parts = [];
  const total = list.length;
  for (let i = 0; i < total; i++) {
    let r;
    try {
      r = await runner.query(t, { sql: list[i], maxRows, timeout, signal });
    } catch (e) {
      // 连接/daemon 级失败：整批报错（交给 server 呈现为错误）
      return { error: String(e.message || e) };
    }
    if (r.cancelled || r.aborted || r.timedOut) {
      return { error: r.error || "request cancelled", aborted: true, cancelled: true };
    }
    if (!r.ok) {
      // 单条调用与一次性路径保持同一契约：失败必须带 isError；批量才按块返回 @@ERROR。
      if (!isBatch) return { error: r.error || M("daemon query 失败") };
      // 单条失败只标记该块，不炸整批（与一次性进程 --multi 的 @@ERROR 语义一致）
      parts.push("【" + (i + 1) + "/" + total + "】 " + String(list[i]).replace(/\s+/g, " ").slice(0, 90) + "\n@@ERROR " + r.error);
      continue;
    }
    const head = "【" + (i + 1) + "/" + total + "】 " + String(list[i]).replace(/\s+/g, " ").slice(0, 90);
    const truncated = r.truncated ? M("（已截断，仅显示前 ") + maxRows + M(" 行，请加 LIMIT）") : "";
    const body = format === "json" ? renderJson(r.headers, r.rows) : renderTable(r.headers, r.rows);
    parts.push(head + "\n" + body + (truncated ? "\n" + truncated : ""));
  }
  return { text: parts.join("\n\n") };
}

async function tryDaemonWrite(meta, driver, { sql, dryRun, maxAffected, timeout, resolvedPassword, signal }) {
  if (daemonDisabled()) return null;
  const t = target(meta, driver, resolvedPassword);
  if (!t) return null;
  let r;
  try {
    r = await runner.write(t, { sql, dryRun, maxAffected, timeout, signal });
  } catch (e) {
    return { error: String(e.message || e) };
  }
  // 写请求一旦发到 daemon 就不能假定“没执行”：失败/超时都原样返回错误，
  // 绝不能让 server 把它当 null 再落一次一次性 JVM（可能重复写）。
  if (!r.ok) return { error: r.error || M("daemon write 失败"), aborted: Boolean(r.aborted || r.cancelled || r.timedOut), cancelled: Boolean(r.cancelled) };
  return { affected: r.affected, committed: r.committed, aborted: r.aborted || null, dryRun: r.dryRun || false };
}

/** 常驻 JVM 池状态（db_dialects 展示用）*/
function poolStats() {
  return runner.stats();
}

module.exports = { tryDaemonQuery, tryDaemonWrite, poolStats, canonicalDialect };
