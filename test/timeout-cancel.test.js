#!/usr/bin/env node
/**
 * Statement-level timeout / cancellation tests (SQLite + resident JVM daemon).
 *
 * Seams:
 *  - MCP stdio cancellation (client sends notifications/cancelled; server
 *    forwards its AbortSignal to the resident JVM, which calls Statement.cancel()).
 *  - SQL timeout: Statement.setQueryTimeout + a Java watchdog calling cancel()
 *    for drivers that ignore query timeout.
 *  - The same connection remains usable after cancel (and a cancelled write is
 *    rolled back).
 */
const assert = require("assert");
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "server.js");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; failures.push(name); console.log("  ✗ " + name + " " + String(detail).slice(0, 300)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (r) => ((r && r.content) || []).map((c) => c.text || "").join("\n");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "jmg-cancel-test-"));
const HOME = path.join(TMP, "home");
const DB_DIR = path.join(HOME, "connections");
const DRIVER_DIR = path.join(HOME, "drivers");
fs.mkdirSync(DB_DIR, { recursive: true });
fs.mkdirSync(DRIVER_DIR, { recursive: true });

function ensureJar(file, rel) {
  const candidates = [
    path.join(os.homedir(), ".jdbc-mcp-guard", "drivers", file),
    path.join(os.tmpdir(), "jmg-regress-home", "drivers", file),
    path.join(os.homedir(), ".m2", "repository", rel),
  ];
  const dst = path.join(DRIVER_DIR, file);
  for (const c of candidates) {
    if (fs.existsSync(c)) { fs.copyFileSync(c, dst); return dst; }
  }
  execFileSync("curl", ["-fsSL", "https://repo1.maven.org/maven2/" + rel, "-o", dst], { timeout: 180000, stdio: "pipe" });
  return dst;
}
const SQLITE_JARS = [
  ensureJar("sqlite-jdbc-3.46.1.0.jar", "org/xerial/sqlite-jdbc/3.46.1.0/sqlite-jdbc-3.46.1.0.jar"),
  ensureJar("slf4j-api-2.0.16.jar", "org/slf4j/slf4j-api/2.0.16/slf4j-api-2.0.16.jar"),
];

const DB_FILE = path.join(TMP, "cancel.db").replace(/\\/g, "/");
const connCfg = JSON.stringify({ database: { dialect: "sqlite", database: DB_FILE, driverJar: SQLITE_JARS } });
const writeCfg = JSON.stringify({ database: { dialect: "sqlite", database: DB_FILE, driverJar: SQLITE_JARS, allowWrite: true, allowDdl: true } });
fs.writeFileSync(path.join(DB_DIR, "c.json"), connCfg, "utf8");
fs.writeFileSync(path.join(DB_DIR, "w.json"), writeCfg, "utf8");

const LONG_READ =
  "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 2000000000) SELECT sum(x) AS total FROM cnt";
const LONG_WRITE =
  "UPDATE t SET v = (WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 2000000000) SELECT sum(x) FROM cnt) WHERE id = 1";

(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, JMG_HOME: HOME, JMG_HTTP_TOKEN: "" },
    stderr: "pipe",
  });
  let stderr = "";
  if (transport.stderr) transport.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  const client = new Client({ name: "jmg-cancel-test", version: "1" });
  try {
    await client.connect(transport);
    const init = await client.callTool({
      name: "db_execute",
      arguments: { connection: "w", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER)", reason: "cancel test: create table", confirm: "YES" },
    });
    check("建测试表（allowInsert + allowDdl）", !init.isError, text(init).slice(0, 160));
    await client.callTool({
      name: "db_execute",
      arguments: { connection: "w", sql: "INSERT OR REPLACE INTO t (id, v) VALUES (1, 7)", reason: "cancel test: seed row", confirm: "YES" },
    });
    let warm = await client.callTool({ name: "db_query", arguments: { connection: "c", sql: "SELECT v FROM t WHERE id = 1" } });
    check("预热查询走常驻 JVM（JVM 已就绪）", !warm.isError && text(warm).includes("7"), text(warm).slice(0, 160));

    console.log("== MCP 取消 → Statement.cancel（常驻 JVM） ==");
    const ac = new AbortController();
    const t0 = Date.now();
    const timer = setTimeout(() => ac.abort(), 700);
    let caught = null;
    try {
      await client.callTool(
        { name: "db_query", arguments: { connection: "c", sql: LONG_READ } },
        undefined,
        { signal: ac.signal }
      );
    } catch (e) {
      caught = e;
    } finally {
      clearTimeout(timer);
    }
    const cancelMs = Date.now() - t0;
    check("客户端取消后请求立即结束（不等到长查询跑完）", caught !== null, String(caught));
    check(`取消响应耗时 < 4000ms（实际 ${cancelMs}ms）`, cancelMs < 4000, "");
    const t1 = Date.now();
    const after = await client.callTool({ name: "db_query", arguments: { connection: "c", sql: "SELECT 42 AS n" } });
    check(`取消后同连接可恢复查询（${Date.now() - t1}ms）`, !after.isError && text(after).includes("42"), text(after).slice(0, 160));

    console.log("== 语句超时（timeout=1s）→ 驱动 queryTimeout / Java watchdog ==");
    const t2 = Date.now();
    const timed = await client.callTool({ name: "db_query", arguments: { connection: "c", sql: LONG_READ, timeout: 1 } });
    const timedMs = Date.now() - t2;
    check("timeout=1s 返回错误（查询被取消）", timed.isError && /取消|cancel|timeout|超时/i.test(text(timed)), text(timed).slice(0, 200));
    check(`timeout=1s 在合理时间内返回（${timedMs}ms < 8000）`, timedMs < 8000, "");
    const after2 = await client.callTool({ name: "db_query", arguments: { connection: "c", sql: "SELECT 99 AS n" } });
    check("超时取消后连接仍可用", !after2.isError && text(after2).includes("99"), text(after2).slice(0, 160));

    console.log("== 写请求取消 → 回滚并释放连接锁 ==");
    const ac2 = new AbortController();
    const t3 = Date.now();
    const timer2 = setTimeout(() => ac2.abort(), 700);
    let writeCaught = null;
    try {
      await client.callTool({ name: "db_execute", arguments: { connection: "w", sql: LONG_WRITE, reason: "cancel test: long write", confirm: "YES" } }, undefined, { signal: ac2.signal });
    } catch (e) {
      writeCaught = e;
    } finally {
      clearTimeout(timer2);
    }
    check(`写取消响应耗时 < 4000ms（${Date.now() - t3}ms）`, writeCaught !== null && Date.now() - t3 < 4000, String(writeCaught));
    const afterWrite = await client.callTool({ name: "db_query", arguments: { connection: "c", sql: "SELECT v FROM t WHERE id = 1" } });
    check("被取消的写已回滚（v 仍为 7）", !afterWrite.isError && /\b7\b/.test(text(afterWrite)), text(afterWrite).slice(0, 160));
  } catch (e) {
    fail++;
    failures.push("测试框架故障: " + (e && e.stack ? e.stack : e));
    console.error("测试框架故障：", e);
    console.error(stderr.slice(-1500));
  } finally {
    try { await client.close(); } catch { /* ignore */ }
  }
  await sleep(200);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n== 取消/超时结果：${pass} PASS / ${fail} FAIL ==`);
  if (fail) { console.log("失败项：\n" + failures.map((f) => "  - " + f).join("\n")); process.exit(1); }
  process.exit(0);
})();
