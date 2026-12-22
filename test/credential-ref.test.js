#!/usr/bin/env node
/**
 * Regression: optional dsh-credential-bridge integration (passwordRef).
 *
 * A local fake broker implements POST /secret with the same contract as
 * dsh-credential-bridge 0.5.0 (loopback + bearer + unlocked + audit). The real
 * JMG MCP server is exercised over stdio with a temp JMG_HOME and SQLite, in
 * both the resident-JVM (daemon) and one-shot (--password-stdin) paths.
 *
 * The asserted secret never appears in tool output, audit.jsonl, or the
 * connection JSON (which only stores the reference).
 */
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "server.js");
const TAG = "jmg-kpref-" + process.pid;
const TMP = path.join(os.tmpdir(), TAG);
fs.rmSync(TMP, { recursive: true, force: true });
// Windows: the just-killed server's daemon JVM may still hold a file for a
// moment while its stdin pipe closes. Retry the temp cleanup instead of
// turning a passing suite into a transient EPERM failure.
async function cleanupTmp() {
  for (let i = 0; i < 25; i++) {
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
const HOME = path.join(TMP, "home");
const CONN_DIR = path.join(HOME, "connections");
const DRIVER_DIR = path.join(HOME, "drivers");
const STATE_DIR = path.join(TMP, "kp-state");
for (const d of [CONN_DIR, DRIVER_DIR, STATE_DIR]) fs.mkdirSync(d, { recursive: true });

function ensureJar(file, rel) {
  const dst = path.join(DRIVER_DIR, file);
  if (fs.existsSync(dst)) return;
  const candidates = [
    path.join(os.homedir(), ".jdbc-mcp-guard", "drivers", file),
    path.join(os.homedir(), ".m2", "repository", rel),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) {
    fs.copyFileSync(found, dst);
    return;
  }
  execFileSync("curl", ["-fsSL", "https://repo1.maven.org/maven2/" + rel, "-o", dst], {
    timeout: 180000,
    stdio: "pipe",
  });
}
ensureJar("sqlite-jdbc-3.46.1.0.jar", "org/xerial/sqlite-jdbc/3.46.1.0/sqlite-jdbc-3.46.1.0.jar");
ensureJar("slf4j-api-2.0.16.jar", "org/slf4j/slf4j-api/2.0.16/slf4j-api-2.0.16.jar");

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log("  ✓ " + name);
  } else {
    fail++;
    failures.push(name);
    console.log("  ✗ " + name + " " + String(detail).slice(0, 160));
  }
}

// ── fake credential broker ───────────────────────────────────────────────────
const SECRET = "JMG-credential-secret-9xQ!";
const TOKEN = "fake-broker-token-" + process.pid;
let brokerMode = "ok";
let secretRequests = 0;
let lastSecretRequest = null;
let currentSecret = SECRET;
const broker = http.createServer((req, res) => {
  const send = (status, obj) => {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
    res.end(body);
  };
  if (req.method !== "POST" || req.url !== "/secret") return send(404, { error: "not found" });
  if (req.headers.authorization !== "Bearer " + TOKEN) return send(401, { error: "bad token" });
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    secretRequests++;
    lastSecretRequest = body;
    if (brokerMode === "locked") return send(423, { error: "凭证库已锁定" });
    if (brokerMode === "disabled") return send(403, { error: "凭证密码释放已被禁用" });
    if (brokerMode === "missing") return send(404, { error: "条目不存在" });
    if (brokerMode === "old-broker") return send(404, { error: "未知路径 /secret" });
    if (brokerMode === "echo-secret") return send(500, { error: "internal boom " + SECRET });
    if (body.entry !== "db/sqlite") return send(404, { error: "条目不存在" });
    send(200, { ok: true, entry: body.entry, password: currentSecret });
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeConn(name, obj) {
  const file = path.join(CONN_DIR, name + ".json");
  fs.writeFileSync(file, JSON.stringify({ database: obj }), "utf8");
  return file;
}

function startJmg(extraEnv = {}) {
  const srv = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      JMG_HOME: HOME,
      KP_STATE_DIR: STATE_DIR,
      KP_PORT: "",
      KP_HOST: "",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  srv.stdout.on("data", (c) => {
    buf += c.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    }
  });
  srv.stderr.on("data", () => { /* driver noise */ });
  let nextId = 1;
  const req = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => reject(new Error("timeout " + method)), 120000);
    });
  const call = (name, args) => req("tools/call", { name, arguments: args });
  const txt = (r) => (r.result?.content || []).map((c) => c.text).join("\n").trim();
  const isErr = (r) => Boolean(r.result?.isError);
  const init = async () => {
    await req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cred-ref-test", version: "1" } });
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
    await req("tools/list", {});
  };
  return { srv, call, txt, isErr, init };
}

(async () => {
  await new Promise((resolve) => broker.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(path.join(STATE_DIR, "token"), TOKEN, "utf8");
  fs.writeFileSync(
    path.join(STATE_DIR, "config.json"),
    JSON.stringify({ host: "127.0.0.1", port: broker.address().port }),
    "utf8",
  );

  const dbFile = path.join(TMP, "app.db");
  const ref = { provider: "kp-broker", entry: "db/sqlite", stateDir: STATE_DIR };
  const refConn = writeConn("ref", { dialect: "sqlite", database: dbFile, passwordRef: ref, allowWrite: true, allowDdl: true });
  const refPlainString = writeConn("ref-short", { dialect: "sqlite", database: dbFile, passwordRef: "db/sqlite" });
  // ref-short uses the default state dir; point KP_STATE_DIR at the temp state for this test.
  const plainConn = writeConn("plain", { dialect: "sqlite", database: dbFile });
  const both = writeConn("both", { dialect: "sqlite", database: dbFile, password: "plain", passwordRef: ref });
  const wrongEntry = writeConn("wrong-entry", { dialect: "sqlite", database: dbFile, passwordRef: "db/does-not-exist" });
  // A connection file must contain a reference, never the resolved password.
  check("连接配置只保存 passwordRef、不保存密码", !fs.readFileSync(refConn, "utf8").includes(SECRET));
  check("测试夹具同时创建了 plain/both 配置", fs.existsSync(plainConn) && fs.existsSync(both) && fs.existsSync(wrongEntry));

  const { connectionPoolKey } = require("../java-runner.js");
  const ROTATED_SECRET = "JMG-rotated-secret-7pR!";
  check(
    "密码轮换改变 JDBC 连接池 key（同密码稳定、不同密码不同）",
    connectionPoolKey({ url: "jdbc:sqlite:a", user: "u", password: SECRET }) !==
      connectionPoolKey({ url: "jdbc:sqlite:a", user: "u", password: ROTATED_SECRET }) &&
      connectionPoolKey({ url: "jdbc:sqlite:a", user: "u", password: SECRET }) ===
        connectionPoolKey({ url: "jdbc:sqlite:a", user: "u", password: SECRET })
  );

  console.log("== 常驻 JVM 路径（daemon）==");
  const daemon = startJmg();
  try {
    await daemon.init();
    const tools = await daemon.call("db_connections", {});
    const connsText = daemon.txt(tools);
    check("db_connections 显示密码来源", connsText.includes("密码来源=凭证桥:db/sqlite"), connsText.slice(0, 300));
    check("db_connections 不触发取密", secretRequests === 0, "requests=" + secretRequests);
    check("db_connections 不泄露密码", !connsText.includes(SECRET));
    const bothRes = await daemon.call("db_connections", {});
    check("password 与 passwordRef 同时配置被拒", daemon.txt(bothRes).includes("只能配置一个"), daemon.txt(bothRes).slice(0, 200));

    let r = await daemon.call("db_query", { connection: "ref", sql: "SELECT 1 AS ok" });
    check("参考连接 daemon 查询成功", !daemon.isErr(r) && /1/.test(daemon.txt(r)), daemon.txt(r).slice(0, 200));
    check("broker 收到取密请求（consumer/entry/connection）",
      secretRequests >= 1 &&
      lastSecretRequest?.consumer === "jdbc-mcp-guard" &&
      lastSecretRequest?.entry === "db/sqlite" &&
      lastSecretRequest?.connection === "ref",
      JSON.stringify(lastSecretRequest));
    check("查询结果不含密码", !daemon.txt(r).includes(SECRET));

    r = await daemon.call("db_query", { connection: "ref-short", sql: "SELECT 2 AS ok" });
    check("字符串简写 passwordRef 走默认状态目录", !daemon.isErr(r) && daemon.txt(r).includes("2"), daemon.txt(r).slice(0, 160));

    const beforePlain = secretRequests;
    r = await daemon.call("db_query", { connection: "plain", sql: "SELECT 3 AS ok" });
    check("未配置 passwordRef 的旧连接照常工作且不连凭证桥", !daemon.isErr(r) && daemon.txt(r).includes("3") && secretRequests === beforePlain, daemon.txt(r).slice(0, 120));

    // Setup the fixture through the passwordRef path itself (write path).
    r = await daemon.call("db_execute", { connection: "ref", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", reason: "准备凭证引用回归表", confirm: "YES" });
    check("参考连接 DDL 提交成功", !daemon.isErr(r) && daemon.txt(r).includes("已提交"), daemon.txt(r).slice(0, 200));
    r = await daemon.call("db_execute", { connection: "ref", sql: "INSERT INTO t (id, v) VALUES (1, 'ok')", reason: "准备凭证引用回归数据" });
    check("参考连接 DML 预演成功", !daemon.isErr(r) && daemon.txt(r).includes("预演"), daemon.txt(r).slice(0, 200));
    r = await daemon.call("db_execute", { connection: "ref", sql: "INSERT INTO t (id, v) VALUES (1, 'ok')", reason: "准备凭证引用回归数据", confirm: "YES" });
    check("参考连接 DML 提交成功", !daemon.isErr(r) && daemon.txt(r).includes("已提交"), daemon.txt(r).slice(0, 200));

    r = await daemon.call("db_schema", { connection: "ref", table: "t", refresh: true });
    check("参考连接 db_schema 成功", !daemon.isErr(r) && /NAME/.test(daemon.txt(r)), daemon.txt(r).slice(0, 200));
    r = await daemon.call("db_explain", { connection: "ref", sql: "SELECT * FROM t WHERE id=1" });
    check("参考连接 db_explain 成功", !daemon.isErr(r) && /SCAN|SEARCH/.test(daemon.txt(r)), daemon.txt(r).slice(0, 200));

    brokerMode = "locked";
    r = await daemon.call("db_query", { connection: "ref", sql: "SELECT 1" });
    check("broker 锁定时查询被拒并提示解锁", daemon.isErr(r) && /锁定/.test(daemon.txt(r)), daemon.txt(r).slice(0, 200));
    brokerMode = "ok";

    brokerMode = "missing";
    r = await daemon.call("db_query", { connection: "wrong-entry", sql: "SELECT 1" });
    check("条目不存在时给出清晰错误", daemon.isErr(r) && /条目不存在/.test(daemon.txt(r)), daemon.txt(r).slice(0, 200));
    brokerMode = "ok";

    brokerMode = "old-broker";
    r = await daemon.call("db_query", { connection: "ref", sql: "SELECT 1" });
    check("旧版凭证桥（/secret 未知路径）提示升级", daemon.isErr(r) && /版本过旧/.test(daemon.txt(r)) && /升级/.test(daemon.txt(r)), daemon.txt(r).slice(0, 200));
    brokerMode = "ok";

    // Password rotation: the next operation re-fetches the new secret (and the
    // daemon pool key changes, so a new JDBC connection is opened).
    const beforeRotate = secretRequests;
    currentSecret = ROTATED_SECRET;
    r = await daemon.call("db_query", { connection: "ref", sql: "SELECT 5 AS ok" });
    check(
      "密码轮换后再次取密并查询成功",
      !daemon.isErr(r) && /5/.test(daemon.txt(r)) && secretRequests > beforeRotate,
      daemon.txt(r).slice(0, 200)
    );

    // Password must not appear in any tool response or audit log.
    const auditFile = path.join(HOME, "audit.jsonl");
    const auditRaw = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, "utf8") : "";
    check("审计日志不含密码", auditRaw.length > 0 && !auditRaw.includes(SECRET));
    check("审计日志不含轮换后的密码", !auditRaw.includes(ROTATED_SECRET));
    check("审计记录参考连接写入", auditRaw.includes('"connection":"ref"'));

    // error redaction: a broker 500 whose error text contains the secret must be redacted by JMG.
    brokerMode = "echo-secret";
    r = await daemon.call("db_query", { connection: "ref", sql: "SELECT 4" });
    check("broker 500 响应体不回显、不泄漏密码", daemon.isErr(r) && !daemon.txt(r).includes(SECRET), daemon.txt(r).slice(0, 200));
    brokerMode = "ok";
    currentSecret = SECRET;
  } finally {
    daemon.srv.kill();
  }

  console.log("== 一次性 JVM 路径（JMG_NO_DAEMON=1, --password-stdin）==");
  const one = startJmg({ JMG_NO_DAEMON: "1" });
  try {
    await one.init();
    let r = await one.call("db_query", { connection: "ref", sql: "SELECT COUNT(*) AS n FROM t" });
    check("一次性路径参考连接查询成功", !one.isErr(r) && /1/.test(one.txt(r)), one.txt(r).slice(0, 200));
    r = await one.call("db_execute", { connection: "ref", sql: "UPDATE t SET v='x' WHERE id=1", reason: "一次性路径凭证引用写入", confirm: "YES" });
    check("一次性路径参考连接写入成功", !one.isErr(r) && /已提交/.test(one.txt(r)), one.txt(r).slice(0, 200));
    r = await one.call("db_schema", { connection: "ref", table: "t", refresh: true });
    check("一次性路径 db_schema 成功", !one.isErr(r) && /NAME/.test(one.txt(r)), one.txt(r).slice(0, 200));
    check("一次性路径结果不含密码", !one.txt(r).includes(SECRET));
  } finally {
    one.srv.kill();
  }

  console.log("== 一次性路径输出上限（不得静默截断）==");
  const small = startJmg({ JMG_NO_DAEMON: "1", JMG_MAX_OUTPUT_BYTES: "64" });
  try {
    await small.init();
    let r = await small.call("db_query", { connection: "ref", sql: "SELECT 'abcdefghij' AS v, 'klmnopqrst' AS w, 'uvwxyz0123' AS x, '456789ABCD' AS y, 'EFGHIJKLMN' AS z" });
    check("超过输出上限时明确报错而非静默截断", small.isErr(r) && /输出超过/.test(small.txt(r)), small.txt(r).slice(0, 200));
    check("被截断的输出不会回传给模型", !small.txt(r).includes("abcdefghij"));
  } finally {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 5000);
      small.srv.once("exit", () => { clearTimeout(t); resolve(); });
      small.srv.kill();
    });
  }

  console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
  if (fail) console.log("失败项：\n" + failures.map((f) => "  - " + f).join("\n"));
  await new Promise((resolve) => broker.close(resolve));
  await cleanupTmp();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error("测试框架故障：", e && e.stack ? e.stack : e);
  try { await new Promise((resolve) => broker.close(resolve)); } catch { /* ignore */ }
  try { await cleanupTmp(); } catch { /* ignore */ }
  process.exit(1);
});
