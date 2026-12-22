#!/usr/bin/env node
/**
 * Runtime i18n tests (JMG_LANG=en).
 * - MCP tools/list descriptions and schemas have no CJK left
 * - representative runtime errors / DB guard messages are English
 * - CLI help + Java bridge help honour JMG_LANG=en
 * - English catalog contains no untranslated CJK values
 */
const assert = require("assert");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "server.js");
const CLI = path.join(ROOT, "cli.js");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { M } = require("../i18n.js");
const { bridgeJarPath } = require("../java-bridge.js");

const CJK = /[\u3400-\u9fff]/;
let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; failures.push(name); console.log("  ✗ " + name + " " + String(detail).slice(0, 320)); }
}

function runNode(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

(async () => {
  console.log("== i18n catalog ==");
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "locale", "messages.en.json"), "utf8"));
  const entries = Object.entries(catalog);
  check("英文目录条目充足（>= 200）", entries.length >= 200, `entries=${entries.length}`);
  const cjkValues = entries.filter(([, v]) => typeof v !== "string" || CJK.test(v));
  check("英文目录无残留中文翻译", cjkValues.length === 0, cjkValues.slice(0, 3).map(([k, v]) => k + " => " + v).join(" | "));
  M.setLang("en");
  check("M() 占位符替换与英文查表", M("写守卫拒绝：{0} 必须带 WHERE 条件（禁止全表操作）。", ["UPDATE"]).startsWith("Write guard rejected: UPDATE requires a WHERE clause"));
  M.setLang("zh");
  check("默认 zh 保持原文", M("未知连接 \"{0}\"。可用连接：{1}。", ["a", "b"]).startsWith("未知连接"));
  M.setLang("en");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jmg-i18n-test-"));
  console.log("== MCP server (JMG_LANG=en) ==");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, JMG_LANG: "en", JMG_HOME: tmp },
    stderr: "pipe",
  });
  const client = new Client({ name: "jmg-i18n-test", version: "1" });
  let tools = [];
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    tools = listed.tools;
    check("tools/list 返回 8 个工具", tools.length === 8, tools.map((t) => t.name).join(","));
    const schemaCjk = tools.filter((t) => CJK.test(JSON.stringify(t)));
    check("tools/list 名称/描述/schema 全部英文", schemaCjk.length === 0, schemaCjk.map((t) => t.name + ":" + JSON.stringify(t).slice(0, 100)).join(" | "));

    const cases = [
      ["db_query 缺少 sql/sqls", "db_query", {}, /Missing sql or sqls parameter/],
      ["db_query 缺 connection", "db_query", { sql: "SELECT 1" }, /Missing connection parameter/],
      ["db_query 未知连接", "db_query", { sql: "SELECT 1", connection: "nope" }, /Unknown connection "nope"/],
      ["db_query 只读守卫（写语句）", "db_query", { sql: "UPDATE t SET x=1 WHERE id=1", connection: "nope" }, /Unknown connection|Read-only guard/],
      ["db_execute 缺 reason", "db_execute", { sql: "UPDATE t SET x=1 WHERE id=1", connection: "nope" }, /reason must explain/],
      ["db_explain 缺 sql", "db_explain", {}, /Missing sql parameter/],
      ["db_schema 缺 table", "db_schema", {}, /Missing table parameter/],
      ["db_search_columns 缺 keyword", "db_search_columns", {}, /Missing keyword parameter/],
      ["未知工具错误", "__nope__", {}, /Unknown tool/],
    ];
    for (const [name, tool, args, re] of cases) {
      let text = "";
      let got = false;
      try {
        const res = await client.callTool({ name: tool, arguments: args });
        text = ((res.content || []).map((c) => c.text || "").join("\n"));
        got = re.test(text);
      } catch (e) {
        text = String(e && e.message || e);
        got = re.test(text);
      }
      check(name + " → English", got && !CJK.test(text), text.slice(0, 200));
    }
  } catch (e) {
    fail++;
    failures.push("MCP i18n 框架故障: " + (e && e.stack ? e.stack : e));
    console.error(e);
  } finally {
    try { await client.close(); } catch { /* ignore */ }
  }

  console.log("== CLI / HTTP / Java help (JMG_LANG=en) ==");
  const cli = await runNode([CLI, "help"], { JMG_LANG: "en" });
  check("CLI help 为英文且无中文", cli.code === 0 && /jdbc-mcp-guard CLI/.test(cli.out) && !CJK.test(cli.out + cli.err), (cli.out + cli.err).slice(0, 240));
  const cliErr = await runNode([CLI, "query", "--conn", "nope", "--sql", "SELECT 1"], { JMG_LANG: "en", JMG_HOME: tmp, JMG_NO_DAEMON: "1" });
  check("CLI 运行错误为英文", cliErr.code !== 0 && /Unknown connection|Missing|Error/.test(cliErr.err + cliErr.out) && !CJK.test(cliErr.err + cliErr.out), (cliErr.err + cliErr.out).slice(0, 240));
  const httpErr = await runNode([SERVER, "--transport", "http", "--host", "0.0.0.0", "--port", "1"], { JMG_LANG: "en", JMG_HOME: tmp, JMG_HTTP_TOKEN: "0123456789abcdef0123456789abcdef" });
  check("HTTP 拒绝非回环的错误为英文", httpErr.code !== 0 && /Refusing to listen on non-loopback/.test(httpErr.err) && !CJK.test(httpErr.err), httpErr.err.slice(0, 240));
  const jar = bridgeJarPath();
  let javaHelp = { code: 1, out: "", err: "" };
  if (jar) {
    javaHelp = await new Promise((resolve) => {
      const child = spawn("java", ["-cp", jar, "DbQuery", "--help"], { env: { ...process.env, JMG_LANG: "en" }, windowsHide: true });
      let out = "", err = "";
      child.stdout.on("data", (d) => { out += d.toString("utf8"); });
      child.stderr.on("data", (d) => { err += d.toString("utf8"); });
      child.on("close", (code) => resolve({ code, out, err }));
    });
  }
  check("Java DbQuery --help 为英文且无中文", javaHelp.code === 0 && /read the password from the first line/.test(javaHelp.out) && !CJK.test(javaHelp.out + javaHelp.err), (javaHelp.out + javaHelp.err).slice(0, 300));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n== i18n 结果：${pass} PASS / ${fail} FAIL ==`);
  if (fail) { console.log("失败项：\n" + failures.map((f) => "  - " + f).join("\n")); process.exit(1); }
  process.exit(0);
})();
