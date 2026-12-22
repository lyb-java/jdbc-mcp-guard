/**
 * Optional dsh-credential-bridge integration.
 *
 * A connection can replace its plaintext "password" with:
 *   "passwordRef": "database/app-reader"
 *   "passwordRef": { "provider": "kp-broker", "entry": "database/app-reader",
 *                    "stateDir": "optional state directory",
 *                    "config": "optional explicit broker config.json",
 *                    "port": 18765 }
 *
 * The password is fetched just-in-time from the local credential broker
 * (loopback + bearer token + unlocked vault) and is only forwarded to the JDBC
 * bridge over stdin. It is never returned through MCP tools, written to audit
 * logs, or placed on a command line. Without passwordRef, behavior is unchanged.
 */
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { M } = require("./i18n.js");

const PROVIDER = "kp-broker";
const CONSUMER = "jdbc-mcp-guard";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function expandVars(value) {
  let out = String(value || "");
  if (out === "~" || out.startsWith("~/") || out.startsWith("~\\")) out = path.join(os.homedir(), out.slice(1));
  out = out.replace(/%([^%]+)%/g, (_m, name) => process.env[name] ?? `${name}`);
  return out;
}

/**
 * Validate the optional passwordRef field. Returns { ok, ref?, error? }.
 * ref is null when the field is absent (so the legacy plaintext path applies).
 */
function parsePasswordRef(db) {
  const raw = db && db.passwordRef;
  if (raw === undefined || raw === null || raw === "") return { ok: true, ref: null };
  let ref;
  if (typeof raw === "string") {
    ref = { provider: PROVIDER, entry: raw.trim() };
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const provider = raw.provider === undefined ? PROVIDER : String(raw.provider || "").trim();
    const stateDir = raw.stateDir === undefined ? "" : String(raw.stateDir || "").trim();
    const config = raw.config === undefined ? "" : String(raw.config || "").trim();
    let port = 0;
    if (raw.port !== undefined && raw.port !== null && raw.port !== "") {
      port = Number(raw.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return { ok: false, error: M("passwordRef.port 必须是 1-65535 的整数") };
      }
    }
    ref = {
      provider,
      entry: String(raw.entry || "").trim(),
      stateDir,
      host: raw.host === undefined ? "" : String(raw.host || "").trim(),
      config,
      port,
    };
  } else {
    return { ok: false, error: M("passwordRef 必须是字符串条目名或 { provider, entry } 对象") };
  }
  if (ref.provider !== PROVIDER) {
    return { ok: false, error: M("不支持的 passwordRef.provider: {0}（目前只支持 {1}）", [ref.provider || M("(空)"), PROVIDER]) };
  }
  if (!ref.entry) return { ok: false, error: M("passwordRef.entry 不能为空") };
  if (ref.entry.startsWith("-")) return { ok: false, error: M("passwordRef.entry 不能以 - 开头") };
  if (ref.entry.length > 300) return { ok: false, error: M("passwordRef.entry 过长") };
  return { ok: true, ref };
}

/** Whether this connection uses the credential bridge instead of a plaintext password. */
function hasPasswordRef(db) {
  return Boolean(db && db.passwordRef !== undefined && db.passwordRef !== null && db.passwordRef !== "");
}

/** Best-effort destination host for audit metadata only (never used as an auth boundary). */
function guessHost(db) {
  if (!db || typeof db !== "object") return "";
  if (typeof db.host === "string" && db.host.trim()) return db.host.trim();
  const url = typeof db.url === "string" ? db.url.trim() : "";
  if (!url) return "";
  let m = /^jdbc:[a-z0-9_]+:\/\/\[?([^\]/:;@]+)\]?/i.exec(url);
  if (m) return m[1];
  m = /^jdbc:oracle:[^@]*@(?:\/\/)?\[?([^\]/:;@]+)\]?/i.exec(url);
  if (m) return m[1];
  return "";
}

function resolveStateDir(ref) {
  const explicit = (ref && ref.stateDir) || process.env.KP_STATE_DIR;
  if (explicit) return path.resolve(expandVars(explicit));
  const base = process.env.LOCALAPPDATA || os.homedir();
  return path.join(base, "kp-broker");
}

function readBrokerConfig(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function brokerAddress(stateDir, ref) {
  const explicitConfig = (ref && ref.config) || process.env.KP_BROKER_CONFIG;
  const cfgFile = explicitConfig ? path.resolve(expandVars(explicitConfig)) : path.join(stateDir, "config.json");
  const cfg = readBrokerConfig(cfgFile);
  let host = typeof cfg.host === "string" && cfg.host.trim() ? cfg.host.trim() : "127.0.0.1";
  let port = Number(ref && ref.port) || Number(cfg.port) || 18765;
  if (process.env.KP_HOST) host = process.env.KP_HOST.trim();
  if (process.env.KP_PORT) port = Number(process.env.KP_PORT) || port;
  if (!LOOPBACK.has(host.toLowerCase())) {
    throw new Error(M("凭证桥配置了非回环地址 {0}，拒绝向它发送 token", [host]));
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(M("凭证桥端口配置非法"));
  return { host: host.replace(/^\[|\]$/g, ""), port };
}

/**
 * Fetch the password for one credential-bridge entry.
 * @param {{provider:string, entry:string, stateDir?:string, host?:string}} ref
 * @param {{connection?:string, host?:string}} [context]
 * @returns {Promise<string>}
 */
function resolvePassword(ref, context = {}) {
  return new Promise((resolve, reject) => {
    const fail = (message) => reject(new Error(message));
    let stateDir;
    try {
      stateDir = resolveStateDir(ref);
    } catch (e) {
      fail(String(e && e.message ? e.message : e));
      return;
    }
    let token;
    try {
      token = fs.readFileSync(path.join(stateDir, "token"), "utf8").trim();
    } catch {
      token = "";
    }
    if (!token) {
      fail(M("凭证桥 broker 未运行（找不到 token：{0}）。请先在 DSH 侧栏「凭证桥」面板启动并解锁。", [path.join(stateDir, "token")]));
      return;
    }
    let address;
    try {
      address = brokerAddress(stateDir, ref);
    } catch (e) {
      fail(String(e && e.message ? e.message : e));
      return;
    }
    const payload = Buffer.from(
      JSON.stringify({
        entry: ref.entry,
        consumer: CONSUMER,
        connection: String(context.connection || "").slice(0, 120),
        host: String(context.host || ref.host || "").slice(0, 200),
      }),
      "utf8",
    );
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const req = http.request(
      {
        host: address.host,
        port: address.port,
        path: "/secret",
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(payload.length),
        },
        timeout: 15000,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size <= 256 * 1024) chunks.push(c);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = {};
          try {
            json = text ? JSON.parse(text) : {};
          } catch {
            json = {};
          }
          const status = res.statusCode || 0;
          const safeError = typeof json.error === "string" ? json.error.slice(0, 200) : "";
          if (status === 200) {
            if (typeof json.password !== "string") {
              finish(fail, M("凭证桥返回成功但缺少密码字段"));
              return;
            }
            finish(resolve, json.password);
            return;
          }
          if (status === 423) {
            finish(fail, M("凭证桥已锁定：请先在 DSH 侧栏「凭证桥」面板解锁（或运行 kp unlock）"));
          } else if (status === 404) {
            if (/未知路径/.test(safeError)) {
              finish(fail, M("凭证桥版本过旧，不支持 /secret 密码释放；请升级 dsh-credential-bridge 到 0.5.0 或更高版本"));
            } else {
              finish(fail, M("凭证桥条目不存在或无密码字段：{0}。请检查连接配置的 passwordRef.entry（可用 cred_list / kp list 查看条目名）。", [ref.entry]));
            }
          } else if (status === 401) {
            finish(fail, M("凭证桥鉴权失败（token 不匹配）；请确认状态目录与运行中的 broker 一致"));
          } else if (status === 403) {
            finish(fail, M("凭证桥拒绝释放密码：{0}", [safeError || M("已禁用")]));
          } else if (status === 400) {
            finish(fail, M("凭证桥拒绝请求：{0}", [safeError || M("参数非法")]));
          } else if (status === 0) {
            finish(fail, M("凭证桥请求失败"));
          } else if (status === 500) {
            finish(fail, M("凭证桥内部错误（HTTP 500）；不转发响应体"));
          } else {
            finish(fail, M("凭证桥返回 HTTP {0}", [status]));
          }
        });
        res.on("aborted", () => finish(fail, M("凭证桥响应被中止")));
        res.on("error", () => finish(fail, M("凭证桥响应中断")));
      },
    );
    timer = setTimeout(() => {
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
      finish(fail, M("凭证桥请求超时（15s）"));
    }, 15000);
    req.on("timeout", () => {
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
      finish(fail, M("凭证桥请求超时（15s）"));
    });
    req.on("error", (e) => {
      const code = e && e.code ? e.code : "";
      if (code === "ECONNREFUSED") finish(fail, M("凭证桥 broker 未运行（连接被拒绝）。请先在 DSH 侧栏「凭证桥」面板启动。"));
      else finish(fail, M("凭证桥连接失败：") + String((e && e.message) || e).slice(0, 160));
    });
    req.end(payload);
  });
}

module.exports = { parsePasswordRef, hasPasswordRef, guessHost, resolvePassword, resolveStateDir };
