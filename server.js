#!/usr/bin/env node
/**
 * jdbc-mcp-guard —— 任意 JDBC 数据库的 MCP 网关：只读查询 + 分级写入 + 全量审计
 * ---------------------------------------------------------------------------
 * 设计：不依赖任何厂商 CLI，直接调用 Java 查询器（绕开 PATH/PATHEXT 转发问题）：
 *   java -cp <DbQuery 类目录>;<驱动 jar> DbQuery --file <临时 sql> [--json] --config <连接配置>
 *
 * 方言：dm、mysql 协议族(mariadb/tidb/oceanbase/starrocks/doris/goldendb)、
 *       postgresql 协议族(opengauss/gaussdb/kingbase/highgo/vastbase)、mssql、oracle、
 *       sqlite、db2、clickhouse、trino、presto、hive2、h2；
 *       其它任意数据库可在连接配置里写 "url" + "driverClass"（JDBC 全覆盖）。
 *
 * 驱动 jar：JDBC 必须有驱动，但**不需要你手动准备**——按以下顺序自动找：
 *   1) 连接配置里的 database.driverJar（绝对路径，可数组）
 *   2) $JMG_HOME/drivers.json 的 aliases
 *   3) $JMG_HOME/drivers/*.jar（已缓存的）
 *   4) 本机 ~/.m2 仓库里已有的（离线可用）
 *   5) 从 Maven 镜像自动下载并缓存（默认阿里云 → 中央仓库；可用 drivers.json.repos 覆盖）
 *
 * 配置根：JMG_HOME（默认 ~/.jdbc-mcp-guard）
 *   connections/<name>.json   连接配置（含写开关）；没有默认连接，每次调用必须显式传 connection
 *   drivers/                  驱动缓存（自动下载）
 *   audit.jsonl               写操作审计（含被拒/预演）
 */
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { SSEServerTransport } = require("@modelcontextprotocol/sdk/server/sse.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { execFile, execFileSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { tryDaemonQuery, tryDaemonWrite, poolStats } = require("./daemon-path.js");
const { buildSchemaSql, buildSearchSql, cacheGet, cacheSet, cacheClear, keyOf } = require("./schema-cache.js");
const {
  assertWriteSafe,
  classifyStatement,
  maskLiterals,
  FILE_IO,
  READONLY_DANGEROUS_FUNCS,
  READONLY_DANGEROUS_PACKAGES,
  READONLY_ROW_LOCKING,
  READONLY_SEQUENCE_MUTATION,
  READONLY_ORACLE_NEXTVAL,
  unknownReadonlyFunctions,
} = require("./write-guard.js");
const { bridgeJarPath } = require("./java-bridge.js");
const { buildIndexSql } = require("./index-meta.js");
const { buildExplainSql } = require("./explain.js");
const credentialBridge = require("./credential-bridge.js");
const { M } = require("./i18n.js");

const HOME = os.homedir();
const JMG_HOME = process.env.JMG_HOME || path.join(HOME, ".jdbc-mcp-guard");
const DB_DIR = path.join(JMG_HOME, "connections");
const DRIVER_DIR = path.join(JMG_HOME, "drivers");
// ~/.m2 里同名目录下常同时存在 -sources.jar / -javadoc.jar（也有项目手工放），
// 它们体积相似、能被 *.jar 匹配到，但里面没有驱动类 —— 拿去当驱动就是
// "No suitable driver found" / ClassNotFoundException。解析时一律排除。
const DRIVER_JAR_NOISE = /-(sources|javadoc|tests)\.jar$/i;
const CLASS_CACHE = path.join(JMG_HOME, "cache", "classes");
const JAVA_SRC = path.join(__dirname, "db", "DbQuery.java");
const MAX_ROWS_DEFAULT = 200;
const LINE_SAFETY_CAP = 3000;
// db_schema / db_search_columns 的默认预算：daemon 快路径与一次性回退共用（P1-6）
const SCHEMA_MAX_ROWS = 500;
const SCHEMA_TIMEOUT_SEC = 30;
const SEARCH_MAX_ROWS = 300;
const SEARCH_TIMEOUT_SEC = 60;
// 写审计里的操作者标识：优先环境变量（可指向 AI 专用账号），否则 ai@<主机名>
const ACTOR = process.env.JMG_ACTOR || `ai@${os.hostname()}`;

/**
 * 审计里的 SQL 预览：保留语句结构、抹掉字符串字面量内容。
 * 手机号/身份证/口令常常写在 SET 或 WHERE 的值里，原文落盘等于二次泄露。
 */
const AUDIT_MYSQL = new Set(["mysql", "mariadb", "tidb", "oceanbase", "starrocks", "doris", "goldendb"]);
// 这些引擎没有可回滚事务：dry-run / maxAffected 回滚保护不成立，写路径必须 fail-closed。
const NON_TRANSACTIONAL_DRIVERS = new Set(["clickhouse", "trino", "presto", "hive", "hive2"]);
function isNonTransactionalDialect(dialect) {
  const d = String(dialect || "").trim().toLowerCase();
  const key = DIALECT_TO_DRIVER[d] || d;
  return NON_TRANSACTIONAL_DRIVERS.has(key);
}
function cacheableMeta(text) {
  // DM 的错误会以 @@ERROR 文本返回（不是异常），不能当成正常结果缓存 10 分钟
  return Boolean(text) && !/(^|\n)@@ERROR|SQL Execution Failed|查询失败/.test(text);
}

function auditPreview(sql, dialect) {
  return maskLiterals(String(sql == null ? "" : sql), {
    backslashEscapes: mysqlBackslashEscapes(dialect),
    pgEscapeStrings: pgEscapeStringsFor(dialect),
    dollarQuotes: dollarQuotesFor(dialect),
    mysqlDoubleDash: mysqlDoubleDashFor(dialect),
    nestedComments: nestedCommentsFor(dialect),
    hashComments: hashCommentsFor(dialect),
    bracketIdentifiers: bracketIdentifiersFor(dialect),
  })
    .replace(/'\s*'/g, "'?'")
    .replace(/"\s*"/g, '"?"')
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

const READONLY_KEYWORDS = new Set(["select", "with", "show", "desc", "describe", "explain", "values"]);

// 反斜杠转义是否生效：MySQL 族 true；达梦/MSSQL/SQLite/PG/Oracle 等标准串里 \ 是普通字符。
// 空/未知方言按 true（安全方向：宁可多掩码导致误拒，不可漏判）。
function mysqlBackslashEscapes(dialect) {
  const d = String(dialect || "").trim().toLowerCase();
  if (!d) return true;
  if (AUDIT_MYSQL.has(d)) return true;
  // 已知的非 MySQL 方言（DIALECT_TO_DRIVER 里有映射的）用标准字符串规则；未知方言仍按安全方向 true。
  return !DIALECT_TO_DRIVER[d];
}

// PostgreSQL 族的美元引号 $$...$$ / $tag$...$tag$；未知方言保守开启（只可能误拒，不会漏判）。
function dollarQuotesFor(dialect) {
  const d = String(dialect || "").trim().toLowerCase();
  if (!d) return true;
  if (!DIALECT_TO_DRIVER[d]) return true;
  return DIALECT_TO_DRIVER[d] === "postgresql";
}

// PostgreSQL 的标准 '...' 不转义反斜杠，但 E'...' 仍然支持 \'；写/读守卫按字面量逐个判断。
function pgEscapeStringsFor(dialect) {
  return DIALECT_TO_DRIVER[String(dialect || "").trim().toLowerCase()] === "postgresql";
}

// MySQL 的 -- 只有后面跟空白/结尾时才是注释（--1 是减负号）；其他方言沿用标准 -- 注释。
function mysqlDoubleDashFor(dialect) {
  return AUDIT_MYSQL.has(String(dialect || "").trim().toLowerCase());
}
// Block comments nest in PostgreSQL and SQL Server (not in MySQL/SQLite/Oracle/DB2).
function nestedCommentsFor(dialect) {
  const k = DIALECT_TO_DRIVER[String(dialect || "").trim().toLowerCase()];
  return k === "postgresql" || k === "mssql";
}
// MySQL 族把 # 当行注释；PostgreSQL 等方言里 # 是运算符，不能抹掉它后面的内容。
function hashCommentsFor(dialect) {
  return AUDIT_MYSQL.has(String(dialect || "").trim().toLowerCase());
}
// SQL Server / SQLite 支持 [ident] 方括号引用标识符；PostgreSQL 的 [] 是数组下标，不能掩码。
function bracketIdentifiersFor(dialect) {
  const k = DIALECT_TO_DRIVER[String(dialect || "").trim().toLowerCase()];
  return k === "mssql" || k === "sqlite";
}
// "..." 在 PostgreSQL/Oracle/SQL Server 等是标识符；MySQL 默认是字符串（ANSI_QUOTES 未跟踪），
// 只在非 MySQL 方言的函数扫描里保留双引号标识符内容，避免把字符串里的 "nextval(" 误判。
function doubleQuotesAreIdentifiersFor(dialect) {
  return !AUDIT_MYSQL.has(String(dialect || "").trim().toLowerCase());
}
// 二次防线：即使首关键字合法（如 WITH ... DELETE），出现这些写/DDL 关键字一律拒绝。
// 判定一律在 maskLiterals() 的掩码 body 上做，否则「WHERE remark='update'」会被误杀（P0-1）。
const WRITE_KEYWORDS = /\b(insert|update|delete|merge|drop|alter|truncate|create|grant|revoke|rename|comment\s+on|call|exec|execute)\b/i;

// ── 方言 → 驱动规格（coords: group:artifact:version[:classifier]）─────────────
// coords 为数组：某些驱动还需伴随依赖（如 sqlite-jdbc 需要 slf4j-api）；cache 与 coords 一一对应
const DRIVER_SPECS = {
  dm: { coords: ["com.dameng:DmJdbcDriver18:8.1.3.62"], m2: ["com", "dameng", "*", "*", "*.jar"] },
  // m2Alt：老项目还在用 mysql:mysql-connector-java（group 不是 com.mysql），两处都认
  mysql: {
    coords: ["com.mysql:mysql-connector-j:9.1.0"],
    m2: ["com", "mysql", "*", "*", "*.jar"],
    m2Alt: [["mysql", "mysql-connector-java", "*", "*", "*.jar"]],
  },
  postgresql: { coords: ["org.postgresql:postgresql:42.7.4"], m2: ["org", "postgresql", "postgresql", "*", "*.jar"] },
  mssql: { coords: ["com.microsoft.sqlserver:mssql-jdbc:12.8.1.jre11"], m2: ["com", "microsoft", "sqlserver", "*", "*", "*.jar"] },
  oracle: { coords: ["com.oracle.database.jdbc:ojdbc11:23.5.0.24.07"], m2: ["com", "oracle", "database", "jdbc", "*", "*", "ojdbc*.jar"] },
  sqlite: { coords: ["org.xerial:sqlite-jdbc:3.46.1.0", "org.slf4j:slf4j-api:2.0.16"], m2: ["org", "xerial", "sqlite-jdbc", "*", "*.jar"] },
  db2: { coords: ["com.ibm.db2:jcc:11.5.9.0"], m2: ["com", "ibm", "db2", "jcc", "*", "*.jar"] },
  // 0.6.5-all on Maven Central is missing com.clickhouse.client.ClickHouseClient
  // (driver static init throws NoClassDefFoundError); 0.6.0-all loads and connects.
  clickhouse: { coords: ["com.clickhouse:clickhouse-jdbc:0.6.0:all"], m2: ["com", "clickhouse", "clickhouse-jdbc", "*", "*.jar"] },
  trino: { coords: ["io.trino:trino-jdbc:451"], m2: ["io", "trino", "trino-jdbc", "*", "*.jar"] },
  presto: { coords: ["com.facebook.presto:presto-jdbc:0.287"], m2: ["com", "facebook", "presto", "presto-jdbc", "*", "*.jar"] },
  h2: { coords: ["com.h2database:h2:2.3.232"], m2: ["com", "h2database", "h2", "*", "*.jar"] },
};

/**
 * SHA-256 of the official jars for every built-in driver coordinate
 * (computed from Maven Central / the vendor-published checksum). Automatic
 * downloads are verified against these by default; drivers.json `checksums`
 * can override a filename (for example when pointing at a different jar).
 */
const DEFAULT_DRIVER_SHA256 = Object.freeze({
  "DmJdbcDriver18-8.1.3.62.jar": "327bade775f4f15b97618bc9736a4625def52701cf53f5ef5ad72580797e6e45",
  "sqlite-jdbc-3.46.1.0.jar": "6dc7464e3803648d3ff18a7359bab6adf079fcd8495b18991f6f5edcb8ac6e3b",
  "slf4j-api-2.0.16.jar": "a12578dde1ba00bd9b816d388a0b879928d00bab3c83c240f7013bf4196c579a",
  "h2-2.3.232.jar": "8dae62d22db8982c3dcb3826edb9c727c5d302063a67eef7d63d82de401f07d3",
  "mysql-connector-j-9.1.0.jar": "8776e2ebc46072c9a47ea59d98298c4273bd9f16a7b26b5dfa4744535aa26c62",
  "postgresql-42.7.4.jar": "188976721ead8e8627eb6d8389d500dccc0c9bebd885268a3047180274a6031e",
  "mssql-jdbc-12.8.1.jre11.jar": "e6933c0711e598a224060e52ed31392f720a4a7664e85d8ae37c52a85b67ebb0",
  "ojdbc11-23.5.0.24.07.jar": "2cc69b821da842c5f5be8877444631cf9fa89561f1f6f5ad7bf1293eb669fc27",
  "jcc-11.5.9.0.jar": "3d7ddbfe04b63cc349fe6cc7f5aaf92cf21a1a11dd57225298aa716f9f4ecda4",
  "clickhouse-jdbc-0.6.0-all.jar": "5a536f817d63c0120cb093a5b55917aef50f1efda195f83a09a4f98128856d9c",
  "trino-jdbc-451.jar": "a33af3d0e2e58856368778aff9b0ac1419e7f6ceb6cfaa15ed45a37e36d0cf42",
  "presto-jdbc-0.287.jar": "e40328a85e0a9a132ba08c3d94d0c7ac8d186a99cc71caec53c71ceca7891dcc",
});

// 方言别名 → 驱动键
const DIALECT_TO_DRIVER = {
  dm: "dm", dameng: "dm",
  mysql: "mysql", mariadb: "mysql", tidb: "mysql", oceanbase: "mysql", starrocks: "mysql", doris: "mysql", goldendb: "mysql",
  postgresql: "postgresql", postgres: "postgresql", opengauss: "postgresql", gaussdb: "postgresql",
  kingbase: "postgresql", highgo: "postgresql", vastbase: "postgresql",
  mssql: "mssql", sqlserver: "mssql",
  oracle: "oracle",
  sqlite: "sqlite", sqlite3: "sqlite",
  db2: "db2",
  clickhouse: "clickhouse",
  trino: "trino",
  presto: "presto",
  h2: "h2",
};

const DEFAULT_REPOS = ["https://maven.aliyun.com/repository/public", "https://repo1.maven.org/maven2"];

// ── 工具函数 ─────────────────────────────────────────────────────────────────
function loadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function driverSettings() {
  // 文档约定 $JMG_HOME/drivers.json；兼容旧版误放在 connections/ 下的配置（后者仅回退）。
  const cfg =
    loadJson(path.join(JMG_HOME, "drivers.json")) ||
    loadJson(path.join(DB_DIR, "drivers.json")) ||
    {};
  return {
    aliases: cfg.aliases || {},
    repos: Array.isArray(cfg.repos) && cfg.repos.length ? cfg.repos : DEFAULT_REPOS,
    autoDownload: cfg.autoDownload !== false,
    // Built-in driver coordinates are pinned to the official SHA-256 by
    // default; drivers.json `checksums` can override per filename (or pin an
    // alias/custom coordinate). Unknown filenames are reported on download.
    checksums: {
      ...DEFAULT_DRIVER_SHA256,
      ...(cfg.checksums && typeof cfg.checksums === "object" && !Array.isArray(cfg.checksums) ? cfg.checksums : {}),
    },
  };
}

function firstGlob(segments) {
  let current = [HOME];
  for (const seg of segments) {
    const next = [];
    for (const base of current) {
      if (!seg.includes("*")) {
        next.push(path.join(base, seg));
        continue;
      }
      let entries = [];
      try {
        entries = fs.readdirSync(base);
      } catch {
        continue;
      }
      const re = new RegExp("^" + seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
      for (const entry of entries.sort().reverse()) if (re.test(entry)) next.push(path.join(base, entry));
    }
    current = next;
    if (!current.length) return null;
  }
  // 优先真实 jar（排除 sources/javadoc），全被排除时退回原候选，保持旧行为
  const usable = current.filter((p) => !DRIVER_JAR_NOISE.test(p));
  return usable.find((p) => fs.existsSync(p)) || current.find((p) => fs.existsSync(p)) || null;
}

function mavenRelative(coords) {
  const parts = coords.split(":");
  const [group, artifact, version] = parts;
  const classifier = parts[3] ? `-${parts[3]}` : "";
  const dir = group.split(".").join("/");
  return { rel: `${dir}/${artifact}/${version}/${artifact}-${version}${classifier}.jar`, file: `${artifact}-${version}${classifier}.jar` };
}

function downloadTo(url, dest, depth = 0, opts = {}) {
  return new Promise((resolve, reject) => {
    if (depth > 5) return reject(new Error(M("重定向过多")));
    const req = https.get(url, { timeout: 120000, headers: { "user-agent": "jdbc-mcp-guard/0.1" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return downloadTo(nextUrl, dest, depth + 1, opts).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // P1-5：临时文件名必须唯一 —— 并发首查同一驱动时两个下载流不能互写同一个 .part
      const tmp = dest + ".part." + process.pid + "." + crypto.randomBytes(6).toString("hex");
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on("finish", () => {
        out.close(() => {
          try {
            const size = fs.statSync(tmp).size;
            if (size < 10240) {
              fs.unlink(tmp, () => {});
              return reject(new Error(M("下载内容过小（{0} 字节），可能是错误页", [size])));
            }
            // P1-5：jar 本质是 ZIP，先验 PK 魔数，避免把错误页/被劫持内容当驱动加载
            const magic = Buffer.alloc(4);
            const fd = fs.openSync(tmp, "r");
            try { fs.readSync(fd, magic, 0, 4, 0); } finally { fs.closeSync(fd); }
            if (!(magic[0] === 0x50 && magic[1] === 0x4b)) {
              fs.unlink(tmp, () => {});
              return reject(new Error(M("下载内容不是 ZIP/JAR（缺少 PK 魔数），已丢弃")));
            }
            // 记 sha256；内置坐标默认用 DEFAULT_DRIVER_SHA256 强校验；自定义坐标可用 drivers.json checksums 覆盖
            const sha256 = crypto.createHash("sha256").update(fs.readFileSync(tmp)).digest("hex");
            const expected = opts && opts.expectedSha256 ? String(opts.expectedSha256).trim().toLowerCase() : "";
            if (expected && expected !== sha256) {
              fs.unlink(tmp, () => {});
              return reject(new Error(M("sha256 校验失败（{0}）：期望 {1}，实际 {2}", [path.basename(dest), expected, sha256])));
            }
            if (!expected) {
              process.stderr.write(M("[jdbc-mcp-guard] 驱动 ") + path.basename(dest) + M(" 下载完成 sha256=") + sha256 + M("（无内置 pin / drivers.json 未配置 checksums，跳过校验）\n"));
            }
            fs.renameSync(tmp, dest);
            resolve(dest);
          } catch (error) {
            fs.unlink(tmp, () => {});
            reject(error);
          }
        });
      });
      out.on("error", (error) => {
        fs.unlink(tmp, () => {});
        reject(error);
      });
    });
    req.on("timeout", () => req.destroy(new Error(M("下载超时"))));
    req.on("error", reject);
  });
}

/** 在 ~/.m2 里找主驱动 jar（支持一个方言多个 group，如 mysql-connector-j / mysql-connector-java） */
function findM2Jar(spec) {
  for (const group of [spec.m2, ...(spec.m2Alt || [])]) {
    const hit = firstGlob([".m2", "repository", ...group]);
    if (hit) return hit;
  }
  return null;
}

/** 解析某个连接应该用哪个驱动 jar：返回 { jar, source } 或 { missing: true, coords } */
async function resolveDriver(meta, settings, allowDownload) {
  const dialect = (meta.dialect || "dm").toLowerCase();
  const driverKey = DIALECT_TO_DRIVER[dialect];

  // 1) 连接配置里显式指定
  const explicit = meta.driverJar ? (Array.isArray(meta.driverJar) ? meta.driverJar : [meta.driverJar]) : [];
  if (explicit.length) {
    const ok = explicit.filter((p) => fs.existsSync(p));
    if (ok.length) return { jars: ok, source: M("连接配置 driverJar") };
    return { missing: true, reason: M("driverJar 路径不存在：{0}", [explicit.join(", ")]) };
  }

  // 2) drivers.json aliases（按方言名或驱动键）
  const aliasKey = [dialect, driverKey].find((k) => k && settings.aliases[k]);
  if (aliasKey) {
    const list = [].concat(settings.aliases[aliasKey]);
    const ok = list.filter((p) => fs.existsSync(p));
    if (ok.length) return { jars: ok, source: "drivers.json aliases" };
  }

  if (!driverKey || !DRIVER_SPECS[driverKey]) {
    return { missing: true, reason: M("方言 \"{0}\" 没有内置驱动映射；请在连接配置里写 \"url\" + \"driverClass\" + \"driverJar\"", [dialect]) };
  }
  const spec = DRIVER_SPECS[driverKey];

  // 3) 缓存目录：coords 全部就位才算完整（有的驱动需要伴随依赖 jar）
  const cacheFiles = spec.coords.map((c) => mavenRelative(c).file);
  const cachedJars = cacheFiles.map((f) => path.join(DRIVER_DIR, f));
  if (cachedJars.every((p) => fs.existsSync(p))) return { jars: cachedJars, source: M("本地缓存 $JMG_HOME/drivers") };

  // 4) 本机 ~/.m2（主驱动命中可直接用；伴随依赖若缺且允许下载则补齐，否则带上已缓存的）
  const m2 = findM2Jar(spec);
  if (m2) {
    const jars = [m2];
    // 只补"伴随依赖"（coords[0] 就是 m2 里那份主驱动，不重复下载）
    for (const coords of spec.coords.slice(1)) {
      const { rel, file } = mavenRelative(coords);
      const target = path.join(DRIVER_DIR, file);
      if (fs.existsSync(target)) {
        if (!jars.includes(target)) jars.push(target);
        continue;
      }
      if (!allowDownload || !settings.autoDownload) continue;
      for (const repo of settings.repos) {
        try {
          await downloadTo(`${repo.replace(/\/$/, "")}/${rel}`, target, 0, { expectedSha256: (settings.checksums || {})[file] });
          jars.push(target);
          break;
        } catch {
          /* 伴随依赖下载失败不致命：主驱动已就绪，运行时若报 NoClassDefFoundError 再补 */
        }
      }
    }
    return { jars, source: M("本机 ~/.m2") };
  }

  // 5) 下载（全部 coords）
  if (!allowDownload || !settings.autoDownload) {
    return {
      missing: true,
      reason: settings.autoDownload
        ? M("驱动未缓存（{0}）——首次查询时会自动下载，或手动放到 {1}", [spec.coords.join(" + "), DRIVER_DIR])
        : M("未找到驱动（{0}）；自动下载已关闭，请手动放到 {1}", [spec.coords.join(" + "), DRIVER_DIR]),
    };
  }
  const errors = [];
  const jars = [];
  let downloaded = 0;
  for (const coords of spec.coords) {
    const { rel, file } = mavenRelative(coords);
    const target = path.join(DRIVER_DIR, file);
    if (fs.existsSync(target)) {
      jars.push(target);
      continue;
    }
    let done = false;
    for (const repo of settings.repos) {
      try {
        await downloadTo(`${repo.replace(/\/$/, "")}/${rel}`, target, 0, { expectedSha256: (settings.checksums || {})[file] });
        jars.push(target);
        downloaded++;
        done = true;
        break;
      } catch (error) {
        errors.push(`${repo}: ${error.message}`);
      }
    }
    if (!done) return { missing: true, reason: M("驱动下载失败（{0}）：{1}", [coords, errors.join("; ")]) };
  }
  return { jars, source: downloaded ? M("自动下载 {0} 个 jar", [downloaded]) : M("本地缓存 $JMG_HOME/drivers") };
}

// ── 写操作守卫（db_execute 专用，默认关闭）──────────────────────────────────
// 写语句分级校验已抽到 write-guard.js（DML / DDL / 破坏性 三级）

function describePool() {
  const pool = poolStats();
  if (!pool.length) return M("无（首次查询时按驱动懒启动）");
  return (
    M("{0} 个：", [pool.length]) +
    pool
      .map((d) => {
        const jars = d.jars.filter((j) => !/^db-daemon-classes$/.test(j)).join(" + ") || M("无驱动");
        return `${jars}${d.ready ? "" : M("(启动中)")}`;
      })
      .join("；")
  );
}

const AUDIT_FILE = path.join(JMG_HOME, "audit.jsonl");
const AUDIT_MAX_BYTES = Number(process.env.JMG_AUDIT_MAX_BYTES || 5 * 1024 * 1024);

// 审计不能无限长：超过阈值就把当前文件转成 _audit.1.jsonl（只留一份历史）
function rotateAudit() {
  try {
    if (fs.statSync(AUDIT_FILE).size < AUDIT_MAX_BYTES) return;
    const prev = path.join(JMG_HOME, "audit.1.jsonl");
    try {
      fs.unlinkSync(prev);
    } catch {
      /* 首次轮转没有旧文件 */
    }
    fs.renameSync(AUDIT_FILE, prev);
  } catch {
    /* 轮转失败不影响写入 */
  }
}

// P1-4：审计写失败不再静默（磁盘满/权限问题以前是 fail-open 且无感知）
let lastAuditError = "";

function auditLog(record) {
  try {
    fs.mkdirSync(DB_DIR, { recursive: true });
    rotateAudit();
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(record) + "\n", "utf8");
    lastAuditError = "";
    return true;
  } catch (error) {
    lastAuditError = String((error && error.message) || error);
    try {
      process.stderr.write(M("[jdbc-mcp-guard] 审计写入失败 ") + AUDIT_FILE + "：" + lastAuditError + "\n");
    } catch {
      /* stderr 也写不了时只剩内存标志 */
    }
    return false;
  }
}

/** 结果文本追加"审计写失败"提示（成功时为空串）*/
function auditNote() {
  return lastAuditError ? M("\n⚠ 审计写入失败（") + AUDIT_FILE + "）：" + lastAuditError : "";
}

// ── 只读守卫 ─────────────────────────────────────────────────────────────────
function assertReadOnly(sql, dialect, policy = {}) {
  // P0-1：判定一律用掩码 body —— 注释/字符串字面量里的关键字不再影响只读判定，
  // 同时修掉「值里含分号被当多语句」「WHERE remark='update' 被误杀」。
  const maskOpts = {
    backslashEscapes: mysqlBackslashEscapes(dialect),
    pgEscapeStrings: pgEscapeStringsFor(dialect),
    dollarQuotes: dollarQuotesFor(dialect),
    mysqlDoubleDash: mysqlDoubleDashFor(dialect),
    nestedComments: nestedCommentsFor(dialect),
    hashComments: hashCommentsFor(dialect),
    bracketIdentifiers: bracketIdentifiersFor(dialect),
  };
  const body = maskLiterals(sql, maskOpts).replace(/;\s*$/, "");
  const first = (body.match(/^[A-Za-z]+/) || [""])[0].toLowerCase();
  if (!READONLY_KEYWORDS.has(first)) {
    throw new Error(
      M("只读守卫拒绝执行：语句以 \"{0}\" 开头。只允许 SELECT / WITH / SHOW / DESC / EXPLAIN / VALUES；", [first || "?"]) +
        M("写操作（INSERT/UPDATE/DELETE/DDL）请人工在数据库客户端执行。")
    );
  }
  if (READONLY_ROW_LOCKING.test(body)) {
    throw new Error(
      M("只读守卫拒绝执行：检测到加锁子句（FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE / SQL Server WITH (UPDLOCK) 等），只读连接不允许加锁。")
    );
  }
  if (WRITE_KEYWORDS.test(body)) {
    throw new Error(M("只读守卫拒绝执行：语句里含写/DDL 关键字（如 WITH ... DELETE 这类变体也会被拦）。写操作请人工在数据库客户端执行。"));
  }
  // P1-2：文件 I/O / 服务端文件外带与写守卫对称（INTO OUTFILE / LOAD_FILE / COPY / pg_read_file …）
  if (FILE_IO.test(body)) {
    throw new Error(M("只读守卫拒绝执行：语句里含文件 I/O / 服务端文件读取关键字（INTO OUTFILE / LOAD_FILE / COPY / pg_read_file 等），一律不放行。"));
  }
  // 引用标识符（"nextval"('s') / `SLEEP`(5) / [OPENROWSET](...)）在普通掩码里会被抹掉，
  // 函数黑名单必须再扫一遍保留标识符名字的版本（字符串与注释仍被掩码）。
  const fnBody = maskLiterals(sql, {
    ...maskOpts,
    keepIdentifierContent: true,
    doubleQuotesAreIdentifiers: doubleQuotesAreIdentifiersFor(dialect),
  });
  if (
    READONLY_DANGEROUS_FUNCS.test(body) ||
    READONLY_DANGEROUS_PACKAGES.test(body) ||
    READONLY_DANGEROUS_FUNCS.test(fnBody) ||
    READONLY_DANGEROUS_PACKAGES.test(fnBody)
  ) {
    throw new Error(
      M("只读守卫拒绝执行：语句调用了有副作用/高风险函数（如 nextval / setval / pg_sleep / load_extension / url() / dbms_* 等），只读查询不允许。")
    );
  }
  const d = String(dialect || "").trim().toLowerCase();
  if (
    READONLY_SEQUENCE_MUTATION.test(fnBody) ||
    ((d === "oracle" || d === "dm" || d === "dameng") && READONLY_ORACLE_NEXTVAL.test(fnBody))
  ) {
    throw new Error(
      M("只读守卫拒绝执行：检测到序列递增（NEXTVAL / NEXT VALUE FOR），只读查询不允许改序列状态。")
    );
  }
  // PostgreSQL / SQL Server 的 SELECT ... INTO 会建表并写入；MySQL 的 INTO @var 也会改会话状态。
  if (/\binto\b/i.test(body)) {
    throw new Error(M("只读守卫拒绝执行：检测到 SELECT ... INTO（会建表/写文件或改写会话变量），不属于只读查询。"));
  }
  // 多语句检测：在掩码 body 上做，字面量里的分号不再误判
  if (/;\s*\S/.test(body)) {
    throw new Error(M("只读守卫拒绝执行：检测到多语句（分号后仍有内容），请拆成单条查询。"));
  }
  if (policy && policy.strict === true) {
    const unknown = unknownReadonlyFunctions(fnBody, policy.allowFunctions || []);
    if (unknown.length) {
      throw new Error(
        M("只读严格模式拒绝执行：函数 \"{0}\" 不在只读白名单中。请把可信函数加入连接配置的 readonlyAllowFunctions（或关闭 readonlyStrict）；危险函数黑名单永远优先。", [unknown[0]])
      );
    }
  }
}

// ── DbQuery 编译（首次 javac，之后复用；无 JDK 直接报错并给出安装提示）──
function compileClassSync() {
  // 优先用预编译 jar（只需 JRE）；没有 jar 才回退到 javac 现场编译
  if (bridgeJarPath()) return bridgeJarPath();
  const target = path.join(CLASS_CACHE, "DbQuery.class");
  try {
    if (fs.statSync(target).mtimeMs >= fs.statSync(JAVA_SRC).mtimeMs) return CLASS_CACHE;
  } catch {
    /* 需要编译 */
  }
  if (!fs.existsSync(JAVA_SRC)) {
    throw new Error(M("找不到查询器源码：{0}", [JAVA_SRC]));
  }
  fs.mkdirSync(CLASS_CACHE, { recursive: true });
  const javac = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac") : "javac";
  try {
    execFileSync(javac, ["-encoding", "UTF-8", "-d", CLASS_CACHE, JAVA_SRC], { stdio: "pipe", windowsHide: true, timeout: 60000 });
    return CLASS_CACHE;
  } catch (error) {
    throw new Error(M("DbQuery 编译失败且无预编译副本（{0}）：{1}", [javac, (error.stderr || error.message || "").toString().slice(0, 400)]));
  }
}

// ── 连接注册 ─────────────────────────────────────────────────────────────────
function readConnectionMeta(file) {
  const raw = loadJson(file);
  if (!raw) return { error: M("配置文件不是合法 JSON") };
  const db = raw.database || raw;
  const parsedRef = credentialBridge.parsePasswordRef(db);
  if (!parsedRef.ok) return { error: parsedRef.error };
  const hasPlainPassword = Boolean(db.password);
  if (parsedRef.ref && hasPlainPassword) {
    return { error: M("password 与 passwordRef 只能配置一个（passwordRef 是凭证桥引用的可选方式）") };
  }
  return {
    dialect: (db.dialect || "dm").toLowerCase(),
    host: db.host || "",
    port: db.port || "",
    database: db.database || "",
    user: db.user || "",
    description: String(db.description || db.desc || "").slice(0, 160),
    hasPassword: hasPlainPassword || Boolean(parsedRef.ref),
    passwordSource: parsedRef.ref ? M("凭证桥:") + parsedRef.ref.entry : hasPlainPassword ? M("配置文件") : M("无"),
    url: db.url || "",
    driverClass: db.driverClass || "",
    driverJar: db.driverJar || "",
    // 写权限：连接级显式开关，默认 false（生产库默认不给）
    allowWrite: db.allowWrite === true || String(db.allowWrite).toLowerCase() === "true",
    // 写权限分级：DML / DDL / 破坏性，默认全关（生产库不要开 DDL/破坏性）
    allowDdl: db.allowDdl === true || String(db.allowDdl).toLowerCase() === "true",
    allowDestructive: db.allowDestructive === true || String(db.allowDestructive).toLowerCase() === "true",
    // 只读严格模式：未在内置/显式白名单内的函数调用（UDF、schema 函数等）一律拒绝
    readonlyStrict:
      process.env.JMG_READONLY_STRICT === "1" ||
      db.readonlyStrict === true ||
      String(db.readonlyStrict).toLowerCase() === "true",
    readonlyAllowFunctions: Array.isArray(db.readonlyAllowFunctions)
      ? db.readonlyAllowFunctions.map((x) => String(x).trim()).filter(Boolean)
      : typeof db.readonlyAllowFunctions === "string"
        ? db.readonlyAllowFunctions.split(",").map((x) => x.trim()).filter(Boolean)
        : [],
  };
}

function listConnections() {
  const result = [];
  let entries = [];
  try {
    entries = fs
      .readdirSync(DB_DIR)
      // 跳过 _ 开头（_index.json 等索引/说明文件）、drivers.json、模板
      .filter((f) => f.toLowerCase().endsWith(".json") && !f.startsWith("_") && f !== "drivers.json" && !f.includes("example"));
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const file = path.join(DB_DIR, entry);
    result.push({ name: entry.replace(/\.json$/i, ""), file, ...readConnectionMeta(file) });
  }
  return result;
}

function resolveConnection(name) {
  const all = listConnections();
  const names = all.map((c) => c.name).join(", ") || M("(无)");
  const want = String(name == null ? "" : name).trim();
  // 没有"默认库"：忘传 connection 时绝不猜一个真库执行（2026-12-09 用户要求）。
  if (!want) {
    throw new Error(M("缺少 connection 参数：必须显式指定连接名（可用：{0}）。本工具没有默认库。", [names]));
  }
  if (want.toLowerCase() === "default") {
    throw new Error(M("连接名 \"default\" 已废弃：它曾固定指向一个库，容易误连。请显式指定具体连接名（可用：{0}）。", [names]));
  }
  const hit = all.find((c) => c.name === want);
  if (!hit) {
    throw new Error(M("未知连接 \"{0}\"。可用连接：{1}。新增：在 {2} 放 <name>.json。", [want, names, DB_DIR]));
  }
  if (hit.error) throw new Error(M("连接 \"{0}\" 配置有问题：{1}", [want, hit.error]));
  return hit;
}

/**
 * Resolve the password source for one DB operation.
 * - legacy plaintext config: returns { hasRef:false } so existing paths read the config file
 * - passwordRef config: asks the local credential bridge just-in-time; the
 *   returned string is only forwarded to the JDBC bridge over stdin.
 */
async function connectionSecret(conn) {
  const raw = loadJson(conn.file);
  if (!raw) throw new Error(M("连接 \"{0}\" 配置文件不是合法 JSON", [conn.name]));
  const db = raw.database || raw;
  const parsed = credentialBridge.parsePasswordRef(db);
  if (!parsed.ok) throw new Error(M("连接 \"{0}\" 配置有问题：{1}", [conn.name, parsed.error]));
  if (!parsed.ref) return { hasRef: false, password: undefined };
  if (db.password) throw new Error(M("连接 \"{0}\" 配置有问题：password 与 passwordRef 只能配置一个", [conn.name]));
  const password = await credentialBridge.resolvePassword(parsed.ref, {
    connection: conn.name,
    host: credentialBridge.guessHost(db),
  });
  return { hasRef: true, password };
}

/** Never let a JDBC driver error echo the resolved connection password back to the model/log. */
function redactSecret(text, secret) {
  if (!secret) return String(text == null ? "" : text);
  return String(text == null ? "" : text).split(secret).join("***");
}

// ── 查询执行 ─────────────────────────────────────────────────────────────────
function driverStderrNote(stderr) {
  return String(stderr || "")
    .split("\n")
    .filter((line) => line.trim() && !/^SLF4J/.test(line.trim()) && !/^StatusLogger/.test(line.trim()))
    .join("\n")
    .trim();
}

/**
 * Run the Java bridge. Legacy connections pass the config file and use
 * execFile as before. passwordRef connections pass the resolved password on
 * stdin (never argv, never a temp file) via --password-stdin.
 */
function outputLimit(fallback) {
  const raw = Number(process.env.JMG_MAX_OUTPUT_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), fallback) : fallback;
}

function runJavaProcess(java, args, { password, timeout = 150000, maxBuffer = outputLimit(64 << 20), signal } = {}) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve({ error: new Error("request cancelled"), stdout: "", stderr: "", aborted: true });
      return;
    }
    if (password === undefined) {
      const child = execFile(java, args, { encoding: "utf8", windowsHide: true, timeout, maxBuffer }, (error, stdout, stderr) => {
        const aborted = Boolean(signal && signal.aborted);
        resolve({
          error: aborted ? new Error("request cancelled") : error || null,
          stdout: stdout || "",
          stderr: stderr || "",
          aborted,
        });
      });
      if (signal) {
        const onAbort = () => {
          try { child.kill(); } catch { /* already gone */ }
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        child.once("exit", () => signal.removeEventListener("abort", onAbort));
      }
      return;
    }
    const child = spawn(java, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    let outBytes = 0;
    let aborted = false;
    let onAbort = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    if (signal) {
      onAbort = () => {
        aborted = true;
        try { child.kill(); } catch { /* already gone */ }
        finish({ error: new Error("request cancelled"), stdout, stderr, aborted: true });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ error: new Error(M("java 进程超时")), stdout, stderr });
    }, timeout);
    child.stdout.on("data", (d) => {
      outBytes += d.length;
      if (outBytes > maxBuffer) {
        // Never silently return a truncated result: the legacy execFile path
        // fails when maxBuffer is exceeded, so the passwordRef path must too.
        try { child.kill(); } catch { /* already gone */ }
        finish({
          error: new Error(M("Java 输出超过 {0} 字节上限，已终止子进程并拒绝返回不完整结果", [maxBuffer])),
          stdout: "",
          stderr,
        });
        return;
      }
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d.toString("utf8")).slice(-8192);
    });
    child.on("error", (e) => finish({ error: e, stdout, stderr }));
    child.on("close", (code) => finish({ error: aborted ? new Error("request cancelled") : code === 0 ? null : new Error(M("java 退出码 ") + code), stdout, stderr, aborted }));
    // A child that exits before consuming stdin (bad flags, missing JVM) must
    // never surface an unhandled EPIPE that crashes the MCP server.
    child.stdin.on("error", () => {});
    try {
      child.stdin.end(password + String.fromCharCode(10));
    } catch (e) {
      try { child.kill(); } catch { /* ignore */ }
      finish({ error: e, stdout, stderr });
    }
  });
}

/**
 * 一次性 JVM 执行（daemon 不可用 / 方言不支持池化 时的兜底）。
 * P1-6：db_schema / db_search_columns 也复用它，不再"daemon 一挂、schema 能力全灭"。
 * @returns {Promise<{text?:string, error?:string}>}
 */
function runOneShot(conn, driver, { sql, batch, rows, timeout, format, resolvedPassword, signal }) {
  const classDir = compileClassSync();
  const cp = [classDir, ...driver.jars].join(path.delimiter);
  const tmp = path.join(os.tmpdir(), `dbq-${process.pid}-${Date.now()}.sql`);
  fs.writeFileSync(tmp, batch ? batch.join("\n--@@BATCH_SPLIT@@--\n") : sql, "utf8");

  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java") : "java";
  const args = ["-Dfile.encoding=UTF-8", "-cp", cp, "DbQuery", "--file", tmp, "--config", conn.file, "--max-rows", String(rows)];
  if (batch) args.push("--multi");
  if (format === "json") args.push("--json");
  if (Number.isFinite(timeout) && timeout > 0) args.push("--timeout", String(Math.floor(timeout)));
  if (resolvedPassword !== undefined) args.push("--password-stdin");

  return runJavaProcess(java, args, { password: resolvedPassword, timeout: 150000, maxBuffer: outputLimit(64 << 20), signal }).then(({ error, stdout, stderr, aborted }) => {
    fs.unlink(tmp, () => {});
    if (error) {
      return { error: aborted ? "request cancelled" : driverStderrNote(stderr) || (error.message || "").trim(), aborted: Boolean(aborted) };
    }
      let text = stdout || M("(查询成功，无数据行返回)");
      if (batch && stdout) {
        // 批量：把 @@RESULT_BEGIN/END 标记重组为分块结果
        const blocks = [];
        let cur = null;
        for (const line of stdout.split(/\r?\n/)) {
          const b = line.match(/^@@RESULT_BEGIN (\d+) ?(.*)$/);
          if (b) { cur = { idx: Number(b[1]), label: b[2] || "", lines: [] }; continue; }
          if (/^@@RESULT_END \d+$/.test(line)) { if (cur) { blocks.push(cur); cur = null; } continue; }
          if (cur) cur.lines.push(line);
        }
        if (blocks.length) {
          const parts = blocks.map((blk) => "【" + (blk.idx + 1) + "/" + blocks.length + "】 " + blk.label + "\n" + blk.lines.join("\n").replace(/\n+$/, ""));
          text = parts.join("\n\n");
        }
      }
      if (format !== "json" && !batch) {
        const lines = text.split("\n");
        if (lines.length > LINE_SAFETY_CAP) {
          text = lines.slice(0, LINE_SAFETY_CAP).join("\n") + M("\n…（单行内容过长已保护性截断；请只取必要列）");
        }
      }
      // stderr 只保留真正的错误信息，过滤驱动自带的日志噪声（如 SLF4J 无 provider 警告）
    const note = driverStderrNote(redactSecret(stderr, resolvedPassword));
      return { text: text + (note ? "\n" + note : "") };
  });
}

async function runQuery({ sql, sqls, connection, format, maxRows, timeout, signal }) {
  // 批量模式：一次 JVM + 一次建连执行多条只读 SQL（每条独立守卫，单条失败不影响其它条）
  const batch = Array.isArray(sqls) && sqls.length ? sqls.map(String).filter((x) => x.trim()) : null;
  const conn = resolveConnection(connection);
  const readonlyPolicy = { strict: conn.readonlyStrict === true, allowFunctions: conn.readonlyAllowFunctions || [] };
  // 只读守卫按方言决定反斜杠转义语义（MySQL 族支持 \'）；连接解析提前到守卫之前，只为拿 dialect
  if (sql && !batch) assertReadOnly(sql, conn.dialect, readonlyPolicy);
  if (batch) {
    if (batch.length > 20) throw new Error(M("批量上限 20 条；更多请分批调用。"));
    for (const one of batch) assertReadOnly(one, conn.dialect, readonlyPolicy);
  }
  const settings = driverSettings();
  const driver = await resolveDriver(conn, settings, true);
  if (driver.missing) throw new Error(M("连接 \"{0}\" 缺少驱动：{1}", [conn.name, driver.reason]));
  const resolvedSecret = await connectionSecret(conn);
  const resolvedPassword = resolvedSecret.hasRef ? resolvedSecret.password : undefined;
  const secret = resolvedSecret.hasRef ? resolvedSecret.password : null;

  // 默认行数上限在两条路径上必须一致：常驻 JVM 的 maxRows=0 表示"不限"，
  // 不显式兜底的话 `SELECT * FROM 大表` 会把整表倒进上下文（实测 SHOW TABLES 回 517 行）。
  const rows = Number.isFinite(maxRows) && maxRows > 0 ? Math.floor(maxRows) : MAX_ROWS_DEFAULT;

  // ── 快路径：常驻 JVM（同连接首次 ~2.5s，之后毫秒级；失败自动 fallback 一次性进程）──
  let fast = null;
  try {
    fast = await tryDaemonQuery(conn, driver, { sql: batch ? null : sql, sqls: batch, maxRows: rows, timeout, format, resolvedPassword, signal });
  } catch (daemonErr) {
    fast = { error: String(daemonErr.message || daemonErr) };
  }
  const head = M("[{0} / {1}{2} · 常驻]", [conn.name, conn.dialect, conn.host ? " " + conn.host + ":" + conn.port + "/" + conn.database : conn.database ? " " + conn.database : ""]);
  if (fast && fast.error) {
    // daemon 路径的业务性失败（连接拒绝/认证失败等）：语义与一次性进程一致，直接返回错误
    const label = fast.aborted || (signal && signal.aborted) ? M("查询已取消（Statement 已 cancel）") : M("查询失败：") + redactSecret(fast.error, secret);
    return { isError: true, content: [{ type: "text", text: `${head}\n${label}` }] };
  }
  if (fast && fast.text) {
    return { content: [{ type: "text", text: fast.text + String.fromCharCode(10) + head }] };
  }
  // fast === null：方言/驱动不支持 daemon 化，走一次性进程
  const oneShot = await runOneShot(conn, driver, { sql, batch, rows, timeout, format, resolvedPassword, signal });
  const oneHead = M("[{0} / {1}{2} · 驱动 {3}]", [conn.name, conn.dialect, conn.host ? " " + conn.host + ":" + conn.port + "/" + conn.database : conn.database ? " " + conn.database : "", driver.source]);
  if (oneShot.error) {
    const label = oneShot.aborted || (signal && signal.aborted) ? M("查询已取消（Statement 已 cancel）") : M("查询失败：") + redactSecret(oneShot.error, secret);
    return { isError: true, content: [{ type: "text", text: `${oneHead}\n${label}` }] };
  }
  return { content: [{ type: "text", text: `${oneShot.text}\n${oneHead}` }] };
}

// ── 写执行（db_execute）：连接级白名单 + 事务 + 影响行数上限 + 审计 ──────────
async function runWrite({ sql, connection, reason, confirm, maxAffected, timeout, signal }) {
  if (!reason || String(reason).trim().length < 6) {
    throw new Error(M("写守卫拒绝：必须用 reason 说明「为什么要改」（≥6 字，会写进审计日志）。"));
  }
  const conn = resolveConnection(connection);
  if (isNonTransactionalDialect(conn.dialect)) {
    throw new Error(
      M("写守卫拒绝：方言 \"{0}\" 不支持事务回滚（dry-run / maxAffected 保护无法成立），db_execute 已禁用；只读查询仍可用。", [conn.dialect])
    );
  }
  // 分级权限：DML(allowWrite) / DDL(allowDdl) / 破坏性(allowDestructive)
  const verdict = assertWriteSafe(sql, {
    allowWrite: conn.allowWrite,
    allowDdl: conn.allowDdl,
    allowDestructive: conn.allowDestructive,
    connName: conn.name,
    backslashEscapes: mysqlBackslashEscapes(conn.dialect),
    pgEscapeStrings: pgEscapeStringsFor(conn.dialect),
    dollarQuotes: dollarQuotesFor(conn.dialect),
    mysqlDoubleDash: mysqlDoubleDashFor(conn.dialect),
    nestedComments: nestedCommentsFor(conn.dialect),
    hashComments: hashCommentsFor(conn.dialect),
    bracketIdentifiers: bracketIdentifiersFor(conn.dialect),
  });
  const isDdl = verdict.kind === "ddl" || verdict.kind === "destructive";
  const wCommit = String(confirm || "").toUpperCase() === "YES";

  // DDL 在 MySQL/达梦是隐式提交，ROLLBACK 无效 —— 预演只做静态校验，绝不执行
  if (isDdl && !wCommit) {
    const kindLabel = verdict.kind === "destructive" ? M("破坏性 DDL") : "DDL";
    const head = M("[{0} · {1} · {2} · 预演（未执行）]", [conn.name, conn.dialect, kindLabel]);
    const text = [
      head,
      M("语句类型：{0}", [verdict.first.toUpperCase()]) ,
      M("将执行：{0}", [String(sql).replace(/\s+/g, " ").slice(0, 300)]),
      "",
      M("DDL 在 MySQL/达梦为隐式提交、不可回滚，故预演不执行、只做静态校验。"),
      M("确认无误后，再调用一次并传 confirm=\"YES\" 才会真正执行。"),
      verdict.kind === "destructive" ? M("⚠ 这是破坏性操作（DROP/TRUNCATE/DROP COLUMN），数据可能无法恢复。") : "",
    ].filter(Boolean).join(String.fromCharCode(10));
    auditLog({ at: new Date().toISOString(), connection: conn.name, dialect: conn.dialect, target: `${conn.host}:${conn.port}/${conn.database}`, actor: ACTOR, sqlSha256: require("crypto").createHash("sha256").update(sql).digest("hex"), sqlPreview: auditPreview(sql, conn.dialect), reason: String(reason), affected: null, committed: false, ddl: true, kind: verdict.kind, ok: true, note: "dry-run (not executed)" });
    return { content: [{ type: "text", text: text + auditNote() }] };
  }

  const settings = driverSettings();
  const driver = await resolveDriver(conn, settings, true);
  if (driver.missing) throw new Error(M("连接 \"{0}\" 缺少驱动：{1}", [conn.name, driver.reason]));
  const resolvedSecret = await connectionSecret(conn);
  const resolvedPassword = resolvedSecret.hasRef ? resolvedSecret.password : undefined;
  const secret = resolvedSecret.hasRef ? resolvedSecret.password : null;

  // ── 快路径：常驻 JVM ──
  const wCapNum = Number(maxAffected);
  const wCap = Number.isFinite(wCapNum) && wCapNum > 0 ? Math.floor(wCapNum) : 1000;
  let fast = null;
  try {
    fast = await tryDaemonWrite(conn, driver, { sql, dryRun: !wCommit, maxAffected: wCap, timeout, resolvedPassword, signal });
  } catch (daemonErr) {
    fast = { error: String(daemonErr.message || daemonErr) };
  }
  if (fast && fast.error) {
    if (fast.aborted || fast.cancelled || (signal && signal.aborted)) {
      return { isError: true, content: [{ type: "text", text: M("写执行已取消 [{0} · 常驻]\nStatement 已 cancel，未提交（事务已回滚）。", [conn.name]) }] };
    }
    return { isError: true, content: [{ type: "text", text: M("写执行失败 [{0} · 常驻]\n{1}", [conn.name, redactSecret(fast.error, secret)]) }] };
  }
  if (fast && (fast.committed !== undefined || fast.aborted)) {
    const whead = M("[{0} · 影响 {1} 行 · {2} · 上限 {3} · 常驻]", [conn.name, fast.affected, fast.committed ? M("已提交") : fast.aborted ? M("已回滚（超上限）") : M("预演未提交"), wCap]);
    auditLog({ at: new Date().toISOString(), connection: conn.name, dialect: conn.dialect, target: `${conn.host}:${conn.port}/${conn.database}`, actor: ACTOR, sqlSha256: require("crypto").createHash("sha256").update(sql).digest("hex"), sqlPreview: auditPreview(sql, conn.dialect), reason: String(reason), affected: fast.affected, committed: fast.committed, aborted: Boolean(fast.aborted), ddl: isDdl, kind: verdict.kind, ok: true });
    // P1-1：DDL 提交后 schema 缓存必须失效（否则 db_schema 最长脏 10 分钟）
    if (fast.committed && isDdl) {
      cacheClear(verdict.kind === "destructive" ? undefined : conn.name);
    }
    if (fast.aborted) return { isError: true, content: [{ type: "text", text: M("{0}\n影响行数超过上限 {1}，已自动回滚，未落库。请缩小 WHERE 范围或显式调大 maxAffected。{2}", [whead, wCap, auditNote()]) }] };
    return { content: [{ type: "text", text: `${whead}\n${fast.committed ? M("已提交。审计已写入 $JMG_HOME/audit.jsonl。") : M("预演：真实提交请再调用一次并传 confirm=YES。")} ${auditNote()}` }] };
  }
  // fast === null：走一次性进程

  const classDir = compileClassSync();
  const cp = [classDir, ...driver.jars].join(path.delimiter);
  const tmp = path.join(os.tmpdir(), `dbw-${process.pid}-${Date.now()}.sql`);
  fs.writeFileSync(tmp, sql, "utf8");

  const commit = String(confirm || "").toUpperCase() === "YES";
  const capNum = Number(maxAffected);
  const cap = Number.isFinite(capNum) && capNum > 0 ? Math.floor(capNum) : 1000;
  const args = [
    "-Dfile.encoding=UTF-8",
    "-cp",
    cp,
    "DbQuery",
    "--file",
    tmp,
    "--config",
    conn.file,
    "--write",
    "--max-affected",
    String(cap),
  ];
  if (Number.isFinite(timeout) && timeout > 0) args.push("--timeout", String(Math.floor(timeout)));
  if (!commit) args.push("--dry-run");
  if (resolvedPassword !== undefined) args.push("--password-stdin");

  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java") : "java";
  return runJavaProcess(java, args, { password: resolvedPassword, timeout: 150000, maxBuffer: outputLimit(16 << 20), signal }).then(({ error, stdout, stderr, aborted: wasAborted }) => {
      fs.unlink(tmp, () => {});
      const raw = `${stdout || ""}\n${stderr || ""}`.trim();
      const m = /AFFECTED=(\d+)\s+COMMITTED=(true|false)/.exec(raw);
      const affected = m ? Number(m[1]) : null;
      const committed = m ? m[2] === "true" : false;
      const aborted = /ABORTED=/.test(raw);

      auditLog({
        at: new Date().toISOString(),
        connection: conn.name,
        dialect: conn.dialect,
        target: `${conn.host}:${conn.port}/${conn.database}`,
        actor: ACTOR,
        sqlSha256: require("crypto").createHash("sha256").update(sql).digest("hex"),
        sqlPreview: auditPreview(sql, conn.dialect),
        reason: String(reason),
        affected,
        committed,
        aborted,
        ddl: isDdl,
        kind: verdict.kind,
        ok: !error && m !== null,
      });

      // P1-1：DDL 提交后立即失效 schema 缓存（一次性进程路径）
      if (committed && isDdl) {
        cacheClear(verdict.kind === "destructive" ? undefined : conn.name);
      }

      if (error || !m) {
        if (wasAborted || (signal && signal.aborted)) {
          return { isError: true, content: [{ type: "text", text: M("写执行已取消 [{0}]\nStatement 已 cancel，未提交（进程已终止）。{1}", [conn.name, auditNote()]) }] };
        }
        return { isError: true, content: [{ type: "text", text: M("写执行失败 [{0}]\n{1}{2}", [conn.name, redactSecret(raw, secret).slice(0, 900), auditNote()]) }] };
        return;
      }
      const head = M("[{0} · 影响 {1} 行 · {2} · 上限 {3}]", [conn.name, affected, committed ? M("已提交") : aborted ? M("已回滚（超上限）") : M("预演未提交"), cap]);
      if (aborted) {
        return {
          isError: true,
          content: [{ type: "text", text: M("{0}\n影响行数超过上限 {1}，已自动回滚，未落库。请缩小 WHERE 范围或显式调大 maxAffected。{2}", [head, cap, auditNote()]) }],
        };
        return;
      }
      const tail = committed
        ? M("已提交。审计已写入 $JMG_HOME/audit.jsonl。")
        : M("预演：真实提交请再调用一次并传 confirm=\"YES\"。");
      return { content: [{ type: "text", text: `${head}\n${tail}${auditNote()}` }] };
  });
}

// ── MCP 服务 ─────────────────────────────────────────────────────────────────
function createServer() {
const server = new Server({ name: "jdbc-mcp-guard", version: require("./package.json").version }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "db_query",
      description:
        M("通用只读 SQL 查询（达梦/MySQL 协议族/PostgreSQL 协议族/SQL Server/Oracle/SQLite/DB2/ClickHouse/Trino/H2，任意库也可用 url+driverClass）。") +
        M("查表结构、字段、索引、数据核对、SQL 排查一律用它，禁止另写 Python/Java 查库脚本。只放行 SELECT/WITH/SHOW/DESC/EXPLAIN/VALUES。先用 db_connections 看连接。") +
        M("【重要】只要这次要查的东西不止一条 SQL，就把它们全部放进 sqls 数组一次提交（≤20 条），不要循环单条调用 sql ——") +
        M("每次单条调用都等于一轮完整的模型往返，是真正的时间大头；SQL 执行本身只要 10-30ms。"),
      inputSchema: {
        type: "object",
        properties: {
          sqls: {
            type: "array",
            items: { type: "string" },
            maxItems: 20,
            description: M("【首选】批量只读 SQL（≤20 条）：一次建连顺序执行，每条独立过只读守卫，单条失败只影响该块。要查 2 条以上就一律用这个。"),
          },
          sql: { type: "string", description: M("【仅在确实只有一条 SQL 时用】单条只读 SQL（建议带 LIMIT；多语句会被拒绝）") },
          connection: { type: "string", description: M("连接名（必填；本工具没有默认库，先 db_connections 看可用连接）") },
          format: { type: "string", enum: ["table", "json"], default: "table", description: M("table=Markdown 表格；json=JSON 数组") },
          maxRows: { type: "number", description: M("返回行数上限，默认 {0}（驱动层截断，两种格式都合法）", [MAX_ROWS_DEFAULT]) },
          timeout: { type: "number", description: M("语句超时秒数，默认由驱动决定") },
        },
        required: ["connection"],
      },
    },
    {
      name: "db_connections",
      description: M("列出本机已配置的数据库连接及其驱动状态（只回显 dialect/host/port/database/user 与密码来源，永不回显密码；凭证桥来源也不会在列表时取密码）。"),
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "db_dialects",
      description: M("列出支持的数据库方言、各自驱动是否已就绪（本地/缓存/可自动下载），以及如何接入未内置的数据库。"),
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "db_schema",
      description: M("查表结构（列名/类型/可空/注释），带 10 分钟本地缓存；支持达梦/MySQL/PG/MSSQL/Oracle/SQLite/DB2/ClickHouse/Trino(Presto)/H2。主键/唯一键/索引/外键请用 db_indexes。"),
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: M("表名（不区分大小写）") },
          schema: { type: "string", description: M("schema/owner（默认取连接配置的 database；SQL Server 未给时用登录默认 schema，通常 dbo）") },
          connection: { type: "string", description: M("连接名（必填；没有默认库）") },
          refresh: { type: "boolean", description: M("跳过缓存强制刷新") },
        },
        required: ["table", "connection"],
      },
    },
    {
      name: "db_indexes",
      description:
        M("查表的主键/唯一键/索引/外键，每列一行（NAME/KIND/COL/REF_TABLE/SEQ），带 10 分钟缓存。") +
        M("支持 SQLite/MySQL 协议族/PG 协议族/达梦/Oracle/SQL Server/DB2/ClickHouse；Trino、H2 不支持。"),
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: M("表名") },
          schema: { type: "string", description: M("schema/owner（默认取连接配置的 database；SQL Server 未给时用登录默认 schema，通常 dbo）") },
          connection: { type: "string", description: M("连接名（必填；没有默认库）") },
          refresh: { type: "boolean", description: M("跳过缓存强制刷新") },
        },
        required: ["table", "connection"],
      },
    },
    {
      name: "db_explain",
      description:
        M("执行计划：把一条只读 SQL 包成方言对应的 EXPLAIN 返回（SQLite=EXPLAIN QUERY PLAN；MySQL/PG/ClickHouse/Trino/H2/Hive=EXPLAIN）。") +
        M("只读：不会执行原语句，也不会加 ANALYZE。达梦 JDBC 不返回结果集；Oracle/SQL Server/DB2 需手工两步，暂不封装，请用数据库工具或 db_query 处理。"),
      inputSchema: {
        type: "object",
        properties: {
          sql: { type: "string", description: M("要分析的只读 SQL（单条）") },
          connection: { type: "string", description: M("连接名（必填；没有默认库）") },
          maxRows: { type: "number", description: M("计划行数上限，默认 {0}", [MAX_ROWS_DEFAULT]) },
          timeout: { type: "number", description: M("语句超时秒数，默认 60") },
        },
        required: ["sql", "connection"],
      },
    },
    {
      name: "db_search_columns",
      description: M("全库模糊搜索列名（回答「这个字段在哪些表」），带缓存。"),
      inputSchema: {
        type: "object",
        properties: {
          keyword: { type: "string", description: M("列名关键字（模糊匹配，不区分大小写）") },
          schema: { type: "string", description: M("schema/owner（默认取连接配置的 database）") },
          connection: { type: "string", description: M("连接名（必填；没有默认库）") },
        },
        required: ["keyword", "connection"],
      },
    },
    {
      name: "db_execute",
      description:
        M("【写操作，分级授权】只读→DML(allowWrite)→DDL(allowDdl)→破坏性(allowDestructive)，默认全关；") +
        M("DML: insert/update/delete/merge/replace（UPDATE/DELETE 必须带 WHERE）；DDL: create table|index、alter table add|modify、comment on、drop index；") +
        M("破坏性: drop table/truncate/drop column（需 allowDestructive）；grant/revoke/call/exec 永远禁止；") +
        M("DML 不传 confirm 时「执行后回滚」报影响行数；DDL 因隐式提交不可回滚，预演只做静态校验不执行；传 confirm=\"YES\" 才真正执行；DML 超 maxAffected（默认 1000）自动回滚；每次写都记审计。必须给 reason。"),
      inputSchema: {
        type: "object",
        properties: {
          sql: { type: "string", description: M("单条写语句（禁多语句；DDL/破坏性是否允许由连接开关决定）") },
          connection: { type: "string", description: M("连接名（必填；且该连接 json 里要设 allowWrite: true）") },
          reason: { type: "string", description: M("为什么要改（≥6 字，写入审计日志）") },
          confirm: { type: "string", description: M("预演不传；确认提交传 \"YES\"") },
          maxAffected: { type: "number", description: M("允许影响的最大行数，默认 1000（超出自动回滚）") },
          timeout: { type: "number", description: M("语句超时秒数，默认由驱动/连接决定") },
        },
        required: ["connection", "sql", "reason"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const name = request.params.name;
  const args = request.params.arguments || {};
  const signal = extra && extra.signal;

  if (name === "db_connections") {
    const all = listConnections();
    if (!all.length) {
      return { content: [{ type: "text", text: M("未发现任何连接。把连接配置放到 {0}\\<name>.json（格式见 connections.example.json）。", [DB_DIR]) }] };
    }    const settings = driverSettings();
    const lines = [];
    for (const c of all) {
      if (c.error) {
        lines.push(`- ${c.name}: ${c.error}`);
        continue;
      }
      const driver = await resolveDriver(c, settings, false);
      const drv = driver.missing ? `⚠ ${driver.reason}` : M("驱动 {0}", [driver.source]);
      const target = c.url ? c.url : c.host ? `${c.dialect} ${c.host}:${c.port}/${c.database}` : `${c.dialect} ${c.database || M("(未指定库)")}`;
      const grant = c.allowDestructive ? M("⚠可写+DDL+破坏性") : c.allowDdl ? M("⚠可写+DDL") : c.allowWrite ? M("⚠可写") : M("只读");
      const pwd = c.hasPassword
        ? (c.passwordSource && c.passwordSource !== M("配置文件") ? M("，密码来源={0}", [c.passwordSource]) : "")
        : M("，⚠无密码");
      lines.push(`- ${c.name}: ${target} (user=${c.user}${pwd})${c.description ? " · " + c.description : ""} · ${grant} · ${drv}`);
    }
    return { content: [{ type: "text", text: M("可用连接：\n{0}\n\n配置目录：{1}", [lines.join("\n"), DB_DIR]) }] };
  }

  if (name === "db_dialects") {
    const settings = driverSettings();
    const groups = [
      [M("达梦"), ["dm"]],
      [M("MySQL 协议族"), ["mysql", "mariadb", "tidb", "oceanbase", "starrocks", "doris", "goldendb"]],
      [M("PostgreSQL 协议族"), ["postgresql", "opengauss", "gaussdb", "kingbase", "highgo", "vastbase"]],
      ["SQL Server", ["mssql", "sqlserver"]],
      ["Oracle", ["oracle"]],
      ["SQLite", ["sqlite", "sqlite3"]],
      ["DB2", ["db2"]],
      ["ClickHouse", ["clickhouse"]],
      ["Trino / Presto", ["trino", "presto"]],
      ["Hive", ["hive2"]],
      [M("H2（本地自检）"), ["h2"]],
    ];
    const rows = [];
    for (const [label, dialects] of groups) {
      const key = DIALECT_TO_DRIVER[dialects[0]];
      let status;
      if (!key) status = M("需自带驱动（url + driverClass + driverJar）");
      else {
        const spec = DRIVER_SPECS[key];
        const cacheFiles = spec.coords.map((c) => path.join(DRIVER_DIR, mavenRelative(c).file));
        const cached = cacheFiles.every((p) => fs.existsSync(p));
        const m2 = findM2Jar(spec);
        status = cached
          ? M("已缓存")
          : m2
            ? M("本机 ~/.m2（{0}）", [path.basename(m2)])
            : settings.autoDownload
              ? M("首次使用自动下载（{0}）", [spec.coords.join(" + ")])
              : M("缺失（自动下载已关）");
      }
      rows.push(`| ${label} | ${dialects.join(" / ")} | ${status} |`);
    }
    return {
      content: [
        {
          type: "text",
          text:
            M("| 数据库 | dialect 取值 | 驱动状态 |\n|---|---|---|\n") +
            rows.join("\n") +
            M("\n\n驱动目录：{0}\n镜像顺序：{1}\n", [DRIVER_DIR, settings.repos.join(" → ")]) +
            M("当前常驻 JVM：{0}\n", [describePool()]) +
            M("任何未内置的库：连接配置里写 \"url\"(JDBC URL) + \"driverClass\" + \"driverJar\"(可选，缺则按类名无法自动下载)。"),
        },
      ],
    };
  }

  if (name === "db_query") {
    if ((!args.sql || !String(args.sql).trim()) && !(Array.isArray(args.sqls) && args.sqls.length)) {
      return { isError: true, content: [{ type: "text", text: M("缺少 sql 或 sqls 参数。要查多条时请一次用 sqls 数组提交（≤20 条），不要循环单条调用。") }] };
    }
    try {
      return await runQuery({
        sql: args.sql ? String(args.sql) : null,
        sqls: args.sqls,
        connection: args.connection,
        format: args.format,
        maxRows: args.maxRows ?? args.maxLines,
        timeout: args.timeout,
        signal,
      });
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  }

  if (name === "db_explain") {
    if (!args.sql) return { isError: true, content: [{ type: "text", text: M("缺少 sql 参数。") }] };
    try {
      const conn = resolveConnection(args.connection);
      // 内层语句先过只读守卫：防止 EXPLAIN 包住 DML/DDL，也挡住多语句
      assertReadOnly(String(args.sql), conn.dialect, { strict: conn.readonlyStrict === true, allowFunctions: conn.readonlyAllowFunctions || [] });
      const spec = buildExplainSql(conn.dialect, args.sql);
      if (spec.error) return { isError: true, content: [{ type: "text", text: spec.error }] };
      const res = await runQuery({
        sql: spec.sql,
        connection: conn.name,
        maxRows: args.maxRows ?? MAX_ROWS_DEFAULT,
        timeout: args.timeout ?? 60,
        format: "table",
        signal,
      });
      if (spec.note) (res.content || []).push({ type: "text", text: spec.note });
      return res;
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  }

  if (name === "db_schema") {
    if (!args.table) return { isError: true, content: [{ type: "text", text: M("缺少 table 参数。") }] };
    try {
      const conn = resolveConnection(args.connection);
      const key = keyOf(conn.name, conn.dialect, (args.schema || conn.database || "") + "." + args.table);
      if (!args.refresh) {
        const hit = cacheGet(key);
        if (hit) return { content: [{ type: "text", text: M("（缓存命中）") + String.fromCharCode(10) + hit }] };
      }
      const spec = buildSchemaSql(conn, args.table, args.schema);
      if (!spec) return { isError: true, content: [{ type: "text", text: M("方言 {0} 暂不支持 db_schema。", [conn.dialect]) }] };
      const settings = driverSettings();
      const driver = await resolveDriver(conn, settings, true);
      if (driver.missing) throw new Error(M("连接 \"{0}\" 缺少驱动：{1}", [conn.name, driver.reason]));
      const resolvedSecret = await connectionSecret(conn);
      const resolvedPassword = resolvedSecret.hasRef ? resolvedSecret.password : undefined;
      const secret = resolvedSecret.hasRef ? resolvedSecret.password : null;
      let fast = null;
      try {
        fast = await tryDaemonQuery(conn, driver, { sql: spec.sql, maxRows: SCHEMA_MAX_ROWS, timeout: SCHEMA_TIMEOUT_SEC, format: "table", resolvedPassword, signal });
      } catch (e) {
        fast = { error: String(e.message || e) }; // daemon 不可用（无 JDK / 方言未池化 / 进程异常）
      }
      let text = (fast && fast.text) || "";
      let via = M("常驻");
      if (!text && signal && signal.aborted) {
        return { isError: true, content: [{ type: "text", text: M("查询已取消（{0} · {1}）。", [conn.name, conn.dialect]) }] };
      }
      if (!text) {
        // P1-6：daemon 不可用时回退一次性进程，不让"查结构"能力随 daemon 一起全灭
        const one = await runOneShot(conn, driver, { sql: spec.sql, rows: SCHEMA_MAX_ROWS, timeout: SCHEMA_TIMEOUT_SEC, format: "table", resolvedPassword, signal });
        if (one.error) {
          return { isError: true, content: [{ type: "text", text: redactSecret(M("查询失败：{0}{1}", [(fast && fast.error) ? fast.error + M("；一次性进程：") : M("daemon 不可用，一次性进程："), one.error]), secret) }] };
        }
        text = one.text;
        via = M("一次性");
      }
      if (cacheableMeta(text)) cacheSet(key, text);
      const head = `[${conn.name} · ${conn.dialect} · ${args.table} · ${via}]`;
      return { content: [{ type: "text", text: text + String.fromCharCode(10) + head }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  }

  if (name === "db_indexes") {
    if (!args.table) return { isError: true, content: [{ type: "text", text: M("缺少 table 参数。") }] };
    try {
      const conn = resolveConnection(args.connection);
      const key = keyOf(conn.name, conn.dialect, "__idx__" + (args.schema || conn.database || "") + "." + args.table);
      if (!args.refresh) {
        const hit = cacheGet(key);
        if (hit) return { content: [{ type: "text", text: M("（缓存命中）") + String.fromCharCode(10) + hit }] };
      }
      const spec = buildIndexSql(conn, args.table, args.schema);
      if (spec.error) return { isError: true, content: [{ type: "text", text: spec.error }] };
      const settings = driverSettings();
      const driver = await resolveDriver(conn, settings, true);
      if (driver.missing) throw new Error(M("连接 \"{0}\" 缺少驱动：{1}", [conn.name, driver.reason]));
      const resolvedSecret = await connectionSecret(conn);
      const resolvedPassword = resolvedSecret.hasRef ? resolvedSecret.password : undefined;
      const secret = resolvedSecret.hasRef ? resolvedSecret.password : null;
      let fast = null;
      try {
        fast = await tryDaemonQuery(conn, driver, { sql: spec.sql, maxRows: SCHEMA_MAX_ROWS, timeout: SCHEMA_TIMEOUT_SEC, format: "table", resolvedPassword, signal });
      } catch (e) {
        fast = { error: String(e.message || e) };
      }
      let text = (fast && fast.text) || "";
      let via = M("常驻");
      if (!text && signal && signal.aborted) {
        return { isError: true, content: [{ type: "text", text: M("查询已取消（{0} · {1}）。", [conn.name, conn.dialect]) }] };
      }
      if (!text) {
        const one = await runOneShot(conn, driver, { sql: spec.sql, rows: SCHEMA_MAX_ROWS, timeout: SCHEMA_TIMEOUT_SEC, format: "table", resolvedPassword, signal });
        if (one.error) {
          return { isError: true, content: [{ type: "text", text: redactSecret(M("查询失败：{0}{1}", [(fast && fast.error) ? fast.error + M("；一次性进程：") : M("daemon 不可用，一次性进程："), one.error]), secret) }] };
        }
        text = one.text;
        via = M("一次性");
      }
      if (cacheableMeta(text)) cacheSet(key, text);
      const head = M("[{0} · {1} · 索引 {2} · {3}]", [conn.name, conn.dialect, args.table, via]);
      return { content: [{ type: "text", text: text + String.fromCharCode(10) + head }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  }

  if (name === "db_search_columns") {
    if (!args.keyword) return { isError: true, content: [{ type: "text", text: M("缺少 keyword 参数。") }] };
    try {
      const conn = resolveConnection(args.connection);
      const key = keyOf(conn.name, conn.dialect, "__colsearch__" + (args.schema || conn.database || "") + "." + args.keyword);
      const hit = cacheGet(key);
      if (hit) return { content: [{ type: "text", text: M("（缓存命中）") + String.fromCharCode(10) + hit }] };
      const spec = buildSearchSql(conn, args.keyword, args.schema);
      if (!spec) return { isError: true, content: [{ type: "text", text: M("方言 {0} 暂不支持 db_search_columns。", [conn.dialect]) }] };
      const settings = driverSettings();
      const driver = await resolveDriver(conn, settings, true);
      if (driver.missing) throw new Error(M("连接 \"{0}\" 缺少驱动：{1}", [conn.name, driver.reason]));
      const resolvedSecret = await connectionSecret(conn);
      const resolvedPassword = resolvedSecret.hasRef ? resolvedSecret.password : undefined;
      const secret = resolvedSecret.hasRef ? resolvedSecret.password : null;
      let fast = null;
      try {
        fast = await tryDaemonQuery(conn, driver, { sql: spec.sql, maxRows: SEARCH_MAX_ROWS, timeout: SEARCH_TIMEOUT_SEC, format: "table", resolvedPassword, signal });
      } catch (e) {
        fast = { error: String(e.message || e) };
      }
      let text = (fast && fast.text) || "";
      let via = M("常驻");
      if (!text && signal && signal.aborted) {
        return { isError: true, content: [{ type: "text", text: M("查询已取消（{0} · {1}）。", [conn.name, conn.dialect]) }] };
      }
      if (!text) {
        // P1-6：daemon 不可用时回退一次性进程
        const one = await runOneShot(conn, driver, { sql: spec.sql, rows: SEARCH_MAX_ROWS, timeout: SEARCH_TIMEOUT_SEC, format: "table", resolvedPassword, signal });
        if (one.error) {
          return { isError: true, content: [{ type: "text", text: redactSecret(M("查询失败：{0}{1}", [(fast && fast.error) ? fast.error + M("；一次性进程：") : M("daemon 不可用，一次性进程："), one.error]), secret) }] };
        }
        text = one.text;
        via = M("一次性");
      }
      if (cacheableMeta(text)) cacheSet(key, text);
      const head = M("[{0} · {1} · 列名含 \"{2}\" · {3}]", [conn.name, conn.dialect, args.keyword, via]);
      return { content: [{ type: "text", text: text + String.fromCharCode(10) + head }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  }
  if (name === "db_execute") {
    if (!args.sql || !String(args.sql).trim()) return { isError: true, content: [{ type: "text", text: M("缺少 sql 参数。") }] };
    try {
      return await runWrite({
        sql: String(args.sql),
        connection: args.connection,
        reason: args.reason,
        confirm: args.confirm,
        maxAffected: args.maxAffected,
        timeout: args.timeout,
        signal,
      });
    } catch (error) {
      // 被拒/参数不全的写尝试也要留痕（「每次写都记，含被拦」）
      auditLog({
        at: new Date().toISOString(),
        connection: String(args.connection || M("(未指定)")),
        actor: ACTOR,
        sqlSha256: crypto.createHash("sha256").update(String(args.sql || "")).digest("hex"),
        sqlPreview: auditPreview(args.sql, null),
        reason: String(args.reason || ""),
        affected: null,
        committed: false,
        aborted: false,
        ddl: false,
        kind: "rejected",
        ok: false,
        note: String(error.message || error).slice(0, 300),
      });
      return { isError: true, content: [{ type: "text", text: error.message + auditNote() }] };
    }
  }

  throw new Error(M("未知工具: {0}", [name]));
});

return server;
}

// ── 传输：stdio（默认）/ Streamable HTTP + legacy SSE（带 token 鉴权）─────────
function parseTransportArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || "");
    if (a === "--http") { out.transport = "http"; continue; }
    if (a === "--stdio") { out.transport = "stdio"; continue; }
    if (a.startsWith("--transport=")) { out.transport = a.slice("--transport=".length); continue; }
    if (a.startsWith("--port=")) { out.port = a.slice("--port=".length); continue; }
    if (a.startsWith("--host=")) { out.host = a.slice("--host=".length); continue; }
    if (a.startsWith("--token-file=")) { out.tokenFile = a.slice("--token-file=".length); continue; }
    if (a === "--transport" || a === "--port" || a === "--host" || a === "--token-file") {
      if (i + 1 >= argv.length) throw new Error(M("缺少 {0} 的参数值", [a]));
      out[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(argv[++i]);
      continue;
    }
    if (!a.startsWith("-") && ["http", "sse", "stdio"].includes(a.toLowerCase())) {
      out.transport = a.toLowerCase();
      continue;
    }
    throw new Error(M("未知参数 {0}（可用：--http / --transport stdio|http / --port N / --host H / --token-file path）", [a]));
  }
  return out;
}

function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

function resolveHttpToken(tokenFile) {
  const explicit = String(process.env.JMG_HTTP_TOKEN || "").trim();
  if (explicit) {
    if (explicit.length < 16) throw new Error(M("JMG_HTTP_TOKEN 至少需要 16 个字符（建议用 openssl rand -hex 32 生成）"));
    return { value: explicit, source: "env JMG_HTTP_TOKEN" };
  }
  const file = path.resolve(String(tokenFile || process.env.JMG_HTTP_TOKEN_FILE || path.join(JMG_HOME, "http-token")));
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing.length >= 16) return { value: existing, source: "file " + file };
  } catch {
    /* generate below */
  }
  const value = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows / unsupported FS */ }
  return { value, source: "file " + file + " (generated)" };
}

function bearerAuthorized(header, expectedHash) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(header || ""));
  if (!m) return false;
  const got = crypto.createHash("sha256").update(m[1]).digest();
  return got.length === expectedHash.length && crypto.timingSafeEqual(got, expectedHash);
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
  res.end(body);
}

function allowedHostsFor(host, port) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  if (!isLoopbackHost(host)) hosts.add(`${String(host).includes(":") && !String(host).startsWith("[") ? `[${host}]` : host}:${port}`);
  for (const item of String(process.env.JMG_HTTP_ALLOWED_HOSTS || "").split(",")) {
    const h = item.trim();
    if (h) hosts.add(h.toLowerCase());
  }
  return hosts;
}

function allowedOriginsFor(hosts) {
  const origins = new Set();
  for (const h of hosts) {
    origins.add("http://" + h);
    origins.add("https://" + h);
  }
  for (const item of String(process.env.JMG_HTTP_ALLOWED_ORIGINS || "").split(",")) {
    const o = item.trim().replace(/\/$/, "");
    if (o) origins.add(o);
  }
  return origins;
}

async function runHttp(opts = {}) {
  const host = String(opts.host || process.env.JMG_HTTP_HOST || "127.0.0.1").trim();
  const portRaw = opts.port !== undefined ? opts.port : process.env.JMG_HTTP_PORT;
  const port = portRaw === undefined || portRaw === "" ? 8787 : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(M("JMG_HTTP_PORT 非法：{0}", [portRaw]));
  if (!isLoopbackHost(host) && String(process.env.JMG_HTTP_ALLOW_REMOTE || "") !== "1") {
    throw new Error(M("拒绝监听非回环地址 {0}：默认只允许 127.0.0.1/localhost/::1；远程部署需显式设置 JMG_HTTP_ALLOW_REMOTE=1，并自行在反向代理上启用 TLS。", [host]));
  }
  const token = resolveHttpToken(opts.tokenFile);
  const expectedHash = crypto.createHash("sha256").update(token.value).digest();
  let boundPort = port;
  const sessions = new Map();

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (url.pathname === "/healthz") {
        sendJson(res, 200, { ok: true, service: "jdbc-mcp-guard" });
        return;
      }
      const hosts = allowedHostsFor(host, boundPort);
      const origin = String(req.headers.origin || "").trim();
      if (req.headers.host && !hosts.has(String(req.headers.host).toLowerCase())) {
        sendJson(res, 403, { error: "forbidden host" });
        return;
      }
      if (origin && !allowedOriginsFor(hosts).has(origin.replace(/\/$/, ""))) {
        sendJson(res, 403, { error: "forbidden origin" });
        return;
      }
      if (!bearerAuthorized(req.headers.authorization, expectedHash)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="jdbc-mcp-guard"');
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      // 推荐的 Streamable HTTP 端点（无状态：每个 POST 新建一个 MCP Server）。
      if (url.pathname === "/mcp") {
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const srv = createServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        const cleanup = () => { transport.close().catch(() => {}); srv.close().catch(() => {}); };
        res.once("close", cleanup);
        await srv.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }

      // 兼容旧客户端的 SSE 传输：GET /sse 建立事件流，POST /messages?sessionId=... 发请求。
      if (url.pathname === "/sse") {
        if (req.method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const srv = createServer();
        const transport = new SSEServerTransport("/messages", res, {
          enableDnsRebindingProtection: true,
          allowedHosts: Array.from(allowedHostsFor(host, boundPort)),
          allowedOrigins: Array.from(allowedOriginsFor(allowedHostsFor(host, boundPort))),
        });
        const sessionId = transport.sessionId;
        sessions.set(sessionId, { transport, srv });
        transport.onclose = () => {
          sessions.delete(sessionId);
          srv.close().catch(() => {});
        };
        await srv.connect(transport);
        return;
      }

      if (url.pathname === "/messages") {
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const sessionId = String(url.searchParams.get("sessionId") || "");
        const entry = sessions.get(sessionId);
        if (!entry) {
          sendJson(res, 404, { error: "unknown sessionId" });
          return;
        }
        await entry.transport.handlePostMessage(req, res);
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      if (!res.headersSent) sendJson(res, 400, { error: String((err && err.message) || err).slice(0, 300) });
      else {
        try { res.end(); } catch { /* already ended */ }
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      const addr = httpServer.address();
      if (addr && typeof addr === "object") boundPort = addr.port;
      resolve();
    });
  });
  const shownHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  process.stderr.write(
    `[jdbc-mcp-guard] HTTP transport listening on http://${shownHost}:${boundPort}/mcp (legacy SSE: /sse)\n` +
      `[jdbc-mcp-guard] Bearer token required (${token.source}); token value is never logged.\n`
  );

  const shutdown = async () => {
    for (const { transport, srv } of sessions.values()) {
      try { await transport.close(); } catch { /* ignore */ }
      try { await srv.close(); } catch { /* ignore */ }
    }
    sessions.clear();
    try { httpServer.close(); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return { httpServer, port: boundPort, host };
}

async function run(argv) {
  const cli = parseTransportArgs(Array.isArray(argv) ? argv : process.argv.slice(2));
  const transport = String(cli.transport || process.env.JMG_TRANSPORT || "stdio").toLowerCase();
  if (transport === "stdio") {
    const server = createServer();
    await server.connect(new StdioServerTransport());
    return server;
  }
  if (transport === "http" || transport === "streamable-http" || transport === "sse") {
    return runHttp(cli);
  }
  throw new Error(M("不支持的传输方式 \"{0}\"（可用 stdio / http）", [transport]));
}

if (require.main === module) {
  run().catch((err) => {
    process.stderr.write(M("jdbc-mcp-guard 致命错误: ") + err.message + '\n');
    process.exit(1);
  });
}

// CLI（cli.js）复用同一套查询/写入/守卫/审计实现
module.exports = { run, runHttp, createServer, parseTransportArgs, runQuery, runWrite, listConnections, resolveConnection, auditNote, assertReadOnly, DEFAULT_DRIVER_SHA256 };
