#!/usr/bin/env node
/**
 * HTTP / SSE transport tests: Bearer auth, Host/Origin guard, token file
 * generation, non-loopback opt-in, Streamable HTTP client roundtrip and the
 * legacy SSE transport roundtrip.
 */
const assert = require("assert");
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "server.js");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { SSEClientTransport } = require("@modelcontextprotocol/sdk/client/sse.js");

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; failures.push(name); console.log("  ✗ " + name + " " + String(detail).slice(0, 300)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function rawRequest({ host = "127.0.0.1", port, method = "GET", pathname = "/", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("rawRequest timeout")));
    if (body) req.write(body);
    req.end();
  });
}

async function startHttpServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER, "--transport", "http", "--port", String(port), "--host", "127.0.0.1"], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  for (let i = 0; i < 100 && !/listening on http/.test(stderr); i++) {
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  return { child, port, base: `http://127.0.0.1:${port}`, stderr: () => stderr };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jmg-http-test-"));
  const tokenFile = path.join(tmp, "token");
  const token = "http-test-token-0123456789abcdef0123456789abcdef";
  console.log("== HTTP transport: auth / host / guard ==");
  const server = await startHttpServer({ JMG_HOME: path.join(tmp, "home"), JMG_HTTP_TOKEN: token, JMG_HTTP_TOKEN_FILE: "" });
  try {
    check("server 启动并输出监听地址", /listening on http/.test(server.stderr()) && server.child.exitCode === null, server.stderr());
    check("日志不泄露 token 值", !server.stderr().includes(token), server.stderr());
    check("/healthz 无需 token", (await rawRequest({ port: server.port, pathname: "/healthz" })).status === 200);

    const initBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const baseHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    let r = await rawRequest({ port: server.port, method: "POST", pathname: "/mcp", headers: baseHeaders, body: initBody });
    check("POST /mcp 无 Authorization → 401", r.status === 401 && /WWW-Authenticate/i.test(JSON.stringify(r.headers)), r.text);
    r = await rawRequest({ port: server.port, method: "POST", pathname: "/mcp", headers: { ...baseHeaders, Authorization: "Bearer wrong-token-0123456789abcdef" }, body: initBody });
    check("POST /mcp 错误 token → 401", r.status === 401, r.text);
    r = await rawRequest({ port: server.port, method: "POST", pathname: "/mcp", headers: { ...baseHeaders, Authorization: "Bearer " + token, Host: "evil.example" }, body: initBody });
    check("合法 token 但 Host 不在白名单 → 403", r.status === 403, r.text);
    check("GET /sse 无 token → 401", (await rawRequest({ port: server.port, pathname: "/sse" })).status === 401, "");
    r = await rawRequest({ port: server.port, method: "GET", pathname: "/mcp", headers: { Authorization: "Bearer " + token } });
    check("GET /mcp → 405（stateless 仅 POST）", r.status === 405, r.text);
    r = await rawRequest({ port: server.port, method: "POST", pathname: "/messages", headers: baseHeaders, body: "{}" });
    check("POST /messages 无 token → 401", r.status === 401, r.text);
    r = await rawRequest({ port: server.port, method: "POST", pathname: "/messages?sessionId=missing", headers: { ...baseHeaders, Authorization: "Bearer " + token }, body: "{}" });
    check("POST /messages 未知 sessionId → 404", r.status === 404, r.text);

    console.log("== HTTP transport: MCP clients ==");
    const hdr = { Authorization: "Bearer " + token };
    for (const kind of ["http", "sse"]) {
      const client = new Client({ name: "jmg-http-test", version: "1" });
      const transport = kind === "http"
        ? new StreamableHTTPClientTransport(new URL(server.base + "/mcp"), { requestInit: { headers: hdr } })
        : new SSEClientTransport(new URL(server.base + "/sse"), {
            requestInit: { headers: hdr },
            eventSourceInit: { fetch: (url, init) => fetch(url, { ...init, headers: { ...(init && init.headers ? init.headers : {}), ...hdr } }) },
          });
      await client.connect(transport);
      const tools = await client.listTools();
      check(`${kind}: 连接并 tools/list（8 个工具）`, tools.tools.length === 8, JSON.stringify(tools).slice(0, 200));
      const call = await client.callTool({ name: "db_query", arguments: { connection: "missing-conn", sql: "SELECT 1" } });
      check(`${kind}: tools/call 返回业务错误提示`, /未知连接|连接/.test((call.content || []).map((c) => c.text).join("")), JSON.stringify(call).slice(0, 200));
      await client.close();
    }
  } finally {
    try { server.child.kill(); } catch { /* ignore */ }
  }

  console.log("== HTTP transport: token file + remote bind guard ==");
  const tokenServer = await startHttpServer({ JMG_HOME: path.join(tmp, "home2"), JMG_HTTP_TOKEN: "", JMG_HTTP_TOKEN_FILE: tokenFile });
  try {
    check("未显式给 token：服务自动生成 token 文件", /listening on http/.test(tokenServer.stderr()), tokenServer.stderr());
    const generated = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
    check("自动生成的 token 至少 32 位且可通过鉴权", generated.length >= 32 && !tokenServer.stderr().includes(generated), `len=${generated.length}`);
    const r = await rawRequest({
      port: tokenServer.port, method: "POST", pathname: "/mcp",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + generated },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    check("自动生成的 token 可完成 initialize", r.status === 200, r.text.slice(0, 200));
  } finally {
    try { tokenServer.child.kill(); } catch { /* ignore */ }
  }
  const remotePort = await freePort();
  const remote = spawn(process.execPath, [SERVER, "--transport", "http", "--port", String(remotePort), "--host", "0.0.0.0"], {
    env: { ...process.env, JMG_HOME: path.join(tmp, "home3"), JMG_HTTP_TOKEN: token, JMG_HTTP_ALLOW_REMOTE: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let remoteErr = "";
  remote.stderr.on("data", (d) => { remoteErr += d.toString("utf8"); });
  const remoteExit = await Promise.race([
    new Promise((resolve) => remote.once("exit", (code) => resolve(code))),
    sleep(8000).then(() => "timeout"),
  ]);
  try { remote.kill(); } catch { /* ignore */ }
  check("非回环绑定默认拒绝（未设 JMG_HTTP_ALLOW_REMOTE=1）", remoteExit !== 0 && remoteExit !== "timeout" && /拒绝监听非回环地址/.test(remoteErr), `exit=${remoteExit} ${remoteErr.slice(0, 200)}`);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n== HTTP 传输结果：${pass} PASS / ${fail} FAIL ==`);
  if (fail) { console.log("失败项：\n" + failures.map((f) => "  - " + f).join("\n")); process.exit(1); }
  process.exit(0);
})().catch((e) => {
  console.error("测试框架故障：", e);
  process.exit(1);
});
