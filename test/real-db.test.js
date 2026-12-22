#!/usr/bin/env node
/**
 * Real-database integration matrix (MySQL / PostgreSQL / SQL Server plus
 * Oracle / DB2 / Dameng transactional flows and read-only ClickHouse / Trino).
 *
 * Opt-in by environment: each dialect is exercised only when its
 * JMG_TEST_<DIALECT>_HOST is set. CI starts one service container per job.
 *   JMG_TEST_MYSQL_HOST / _PORT / _DATABASE / _USER / _PASSWORD
 *   JMG_TEST_POSTGRES_HOST / ...
 *   JMG_TEST_MSSQL_HOST / ...
 *   JMG_TEST_DM_* / ORACLE_* / DB2_* / CLICKHOUSE_* / TRINO_* (optional _URL / _DRIVER / _SCHEMA)
 *
 * Runs the real MCP server over stdio against throwaway tables:
 * read-only guard, tiered writes (DDL / dry-run / commit / maxAffected rollback),
 * WHERE enforcement, schema/index/column/explain tools. No passwordRef here
 * (that path is covered by credential-ref.test.js).
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "server.js");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "jmg-realdb-"));
const HOME = path.join(TMP, "home");
const CONN_DIR = path.join(HOME, "connections");
fs.mkdirSync(CONN_DIR, { recursive: true });

const DIALECTS = [
  { key: "mysql", dialect: "mysql", schema: (cfg) => cfg.database },
  { key: "postgres", dialect: "postgresql", schema: () => "public" },
  { key: "mssql", dialect: "mssql", schema: () => "dbo", explainError: true },
  { key: "dm", dialect: "dm", schema: (cfg) => cfg.schema || (cfg.user || "SYSDBA").toUpperCase(), explainError: true },
  { key: "oracle", dialect: "oracle", schema: (cfg) => cfg.schema || (cfg.user || "").toUpperCase(), explainError: true },
  { key: "db2", dialect: "db2", schema: (cfg) => cfg.schema || (cfg.user || "").toUpperCase(), explainError: true },
  { key: "clickhouse", dialect: "clickhouse", schema: (cfg) => cfg.schema || cfg.database || "default", readOnlyOnly: true },
  { key: "trino", dialect: "trino", schema: (cfg) => cfg.schema || "tiny", readOnlyOnly: true },
];

function readConfig(key) {
  const prefix = "JMG_TEST_" + key.toUpperCase() + "_";
  const env = (name) => (process.env[prefix + name] || "").trim();
  const host = env("HOST");
  if (!host) return null;
  const defaultPort =
    key === "mysql" ? 3306 : key === "postgres" ? 5432 : key === "mssql" ? 1433 :
    key === "dm" ? 5236 : key === "oracle" ? 1521 : key === "db2" ? 50000 :
    key === "clickhouse" ? 8123 : 8080;
  const defaultDatabase =
    key === "postgres" ? "jmg_test" : key === "oracle" ? "JMG_TEST" : key === "db2" ? "jmg_test" :
    key === "clickhouse" ? "default" : key === "trino" ? "tpch" : key === "dm" ? "SYSDBA" : "jmg_test";
  const defaultUser =
    key === "postgres" ? "postgres" : key === "oracle" ? "JMG_TEST" : key === "db2" ? "db2inst1" :
    key === "dm" ? "SYSDBA" : key === "clickhouse" ? "default" : key === "trino" ? "trino" : "root";
  return {
    key,
    host,
    port: Number(env("PORT") || defaultPort),
    database: env("DATABASE") || defaultDatabase,
    user: env("USER") || defaultUser,
    password: env("PASSWORD"),
    url: env("URL") || "",
    driverClass: env("DRIVER") || "",
    schema: env("SCHEMA") || "",
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
    console.log("  ✗ " + name + " " + String(detail).slice(0, 240));
  }
}

function startJmg() {
  const srv = spawn(process.execPath, [SERVER], {
    env: { ...process.env, JMG_HOME: HOME, KP_STATE_DIR: path.join(TMP, "no-broker"), KP_PORT: "", KP_HOST: "" },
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
  const stderr = [];
  srv.stderr.on("data", (c) => stderr.push(c.toString("utf8")));
  let nextId = 1;
  const req = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => reject(new Error("timeout " + method)), 240000);
    });
  const call = (name, args) => req("tools/call", { name, arguments: args });
  const txt = (r) => (r.result?.content || []).map((c) => c.text).join("\n").trim();
  const isErr = (r) => Boolean(r.result?.isError);
  const init = async () => {
    await req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "jmg-real-db", version: "1" } });
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
    await req("tools/list", {});
  };
  return { srv, call, txt, isErr, init, stderr };
}

(async () => {
  const active = [];
  for (const spec of DIALECTS) {
    const cfg = readConfig(spec.key);
    if (!cfg) continue;
    active.push({ ...spec, cfg });
    const base = {
      dialect: spec.dialect,
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.user,
      password: cfg.password,
      ...(cfg.url ? { url: cfg.url } : {}),
      ...(cfg.driverClass ? { driverClass: cfg.driverClass } : {}),
    };
    const rw = {
      ...base,
      allowWrite: true,
      allowDdl: true,
      allowDestructive: true,
    };
    fs.writeFileSync(
      path.join(CONN_DIR, spec.key + "-rw.json"),
      JSON.stringify({ database: { ...rw, description: "CI real-db matrix (writable)" } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(CONN_DIR, spec.key + "-ro.json"),
      JSON.stringify({ database: { ...rw, allowWrite: false, allowDdl: false, allowDestructive: false, description: "CI real-db matrix (read-only)" } }),
      "utf8"
    );
  }
  if (!active.length) {
    console.log("real-db: 未设置任何 JMG_TEST_*_HOST，跳过");
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }

  const jmg = startJmg();
  let exitCode = 0;
  try {
    await jmg.init();
    for (const { key, cfg, schema, readOnlyOnly, explainError } of active) {
      const rw = key + "-rw";
      const ro = key + "-ro";
      const schemaName = schema(cfg);
      const table = "jmg_it_" + key.slice(0, 2) + "_" + Date.now().toString(36);
      console.log(`== ${key} (${cfg.host}:${cfg.port}/${cfg.database}) ==`);

      // Wait for a freshly started service container to accept queries.
      let ready = null;
      const probeSql =
        key === "db2" ? "SELECT 1 AS ok FROM SYSIBM.SYSDUMMY1" :
        key === "dm" || key === "oracle" ? "SELECT 1 AS ok FROM DUAL" :
        "SELECT 1 AS ok";
      for (let i = 0; i < 80; i++) {
        const probe = await jmg.call("db_query", { connection: rw, sql: probeSql });
        if (!jmg.isErr(probe) && /1/.test(jmg.txt(probe))) { ready = probe; break; }
        if (i === 0) console.log("  等待数据库就绪：" + jmg.txt(probe).slice(0, 180).replace(/\n/g, " "));
        await sleep(3000);
      }
      check(`${key}: 只读查询 SELECT 1`, Boolean(ready), ready ? "" : jmg.txt(await jmg.call("db_query", { connection: rw, sql: probeSql })).slice(0, 200));
      if (!ready) continue;

      let r = await jmg.call("db_connections", {});
      check(`${key}: db_connections 列出连接`, !jmg.isErr(r) && jmg.txt(r).includes(rw), jmg.txt(r).slice(0, 200));

      if (readOnlyOnly) {
        let fixtureTable = null;
        const fixtureSchema = schemaName;
        try {
          r = await jmg.call("db_query", { connection: rw, sql: `INSERT INTO ${table} (id, v) VALUES (1, 'no')` });
          check(`${key}: 只读工具拒绝写入`, jmg.isErr(r), jmg.txt(r).slice(0, 200));
          r = await jmg.call("db_execute", {
            connection: rw, sql: `INSERT INTO ${table} (id, v) VALUES (1, 'no')`,
            reason: "real-db CI matrix: non-transactional write guard", confirm: "YES",
          });
          check(`${key}: 非事务方言 db_execute 拒绝写`, jmg.isErr(r) && /事务|回滚|禁用/.test(jmg.txt(r)), jmg.txt(r).slice(0, 200));
          if (key === "clickhouse") {
            const chQuery = async (sql) => {
              const res = await fetch(`http://${cfg.host}:${cfg.port}/?database=${encodeURIComponent(cfg.database || "default")}`, {
                method: "POST", headers: { "Content-Type": "text/plain" }, body: sql,
              });
              if (!res.ok) throw new Error((await res.text()).slice(0, 300));
              return await res.text();
            };
            await chQuery(`CREATE TABLE ${table} (id Int32, v String) ENGINE = MergeTree ORDER BY id`);
            fixtureTable = table;
            await chQuery(`INSERT INTO ${table} VALUES (1, 'ok')`);
          } else {
            fixtureTable = "nation";
          }
          r = await jmg.call("db_query", {
            connection: rw,
            sql: key === "clickhouse" ? `SELECT COUNT(*) AS n FROM ${fixtureTable}` : `SELECT COUNT(*) AS n FROM tpch.tiny.${fixtureTable}`,
          });
          check(`${key}: 只读查询真表`, !jmg.isErr(r) && /\b\d+\b/.test(jmg.txt(r)), jmg.txt(r).slice(0, 200));
          r = await jmg.call("db_schema", { connection: rw, table: fixtureTable, schema: fixtureSchema, refresh: true });
          check(
            `${key}: db_schema`,
            !jmg.isErr(r) && (key === "clickhouse" ? /\bid\b/i.test(jmg.txt(r)) && /\bv\b/i.test(jmg.txt(r)) : /nationkey/i.test(jmg.txt(r)) && /name/i.test(jmg.txt(r))),
            jmg.txt(r).slice(0, 240)
          );
          r = await jmg.call("db_search_columns", { connection: rw, keyword: key === "clickhouse" ? "v" : "nationkey", schema: fixtureSchema });
          check(`${key}: db_search_columns`, !jmg.isErr(r) && new RegExp(fixtureTable, "i").test(jmg.txt(r)), jmg.txt(r).slice(0, 240));
          r = await jmg.call("db_indexes", { connection: rw, table: fixtureTable, schema: fixtureSchema });
          if (key === "clickhouse") check(`${key}: db_indexes`, !jmg.isErr(r) && /PRIMARY/i.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));
          else check(`${key}: db_indexes 给出不支持提示`, jmg.isErr(r) && /不支持|information_schema/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));
          r = await jmg.call("db_explain", {
            connection: rw,
            sql: key === "clickhouse" ? `SELECT * FROM ${fixtureTable} WHERE id = 1` : `SELECT * FROM tpch.tiny.nation WHERE nationkey = 1`,
          });
          check(`${key}: db_explain`, !jmg.isErr(r), jmg.txt(r).slice(0, 240));
        } finally {
          if (key === "clickhouse" && fixtureTable) {
            try {
              const res = await fetch(`http://${cfg.host}:${cfg.port}/?database=${encodeURIComponent(cfg.database || "default")}`, {
                method: "POST", headers: { "Content-Type": "text/plain" }, body: `DROP TABLE IF EXISTS ${fixtureTable}`,
              });
              if (!res.ok) console.log("  ClickHouse 清理失败：" + (await res.text()).slice(0, 200));
            } catch { /* best effort */ }
          }
        }
        continue;
      }

      r = await jmg.call("db_query", { connection: rw, sql: `CREATE TABLE ${table} (id INT NOT NULL PRIMARY KEY, v VARCHAR(50))` });
      check(`${key}: 只读工具拒绝 DDL`, jmg.isErr(r), jmg.txt(r).slice(0, 160));

      r = await jmg.call("db_execute", {
        connection: rw,
        sql: `CREATE TABLE ${table} (id INT NOT NULL PRIMARY KEY, v VARCHAR(50))`,
        reason: "real-db CI matrix: create test table",
        confirm: "YES",
      });
      check(`${key}: db_execute DDL 提交`, !jmg.isErr(r) && /已提交/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_execute", {
        connection: rw,
        sql: `INSERT INTO ${table} (id, v) VALUES (1, 'ok')`,
        reason: "real-db CI matrix: dry-run insert",
      });
      check(`${key}: DML 预演不提交`, !jmg.isErr(r) && /预演/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_execute", {
        connection: rw,
        sql: `INSERT INTO ${table} (id, v) VALUES (1, 'ok')`,
        reason: "real-db CI matrix: commit insert",
        confirm: "YES",
      });
      check(`${key}: DML 提交`, !jmg.isErr(r) && /已提交/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_query", { connection: rw, sql: `SELECT COUNT(*) AS n FROM ${table}` });
      check(`${key}: 数据已落库`, !jmg.isErr(r) && /\b1\b/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_execute", {
        connection: rw,
        sql: `UPDATE ${table} SET v = 'x' WHERE id = 1`,
        reason: "real-db CI matrix: update with where",
        confirm: "YES",
      });
      check(`${key}: 带 WHERE 的 UPDATE 提交`, !jmg.isErr(r) && /已提交/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_execute", {
        connection: rw,
        sql: `UPDATE ${table} SET v = 'x'`,
        reason: "real-db CI matrix: update without where",
        confirm: "YES",
      });
      check(`${key}: 无 WHERE 的 UPDATE 被拒`, jmg.isErr(r), jmg.txt(r).slice(0, 240));

      // Add rows so the WHERE query matches 3, then exceed maxAffected=1 -> rollback.
      for (const id of [2, 3]) {
        r = await jmg.call("db_execute", {
          connection: rw,
          sql: `INSERT INTO ${table} (id, v) VALUES (${id}, 'seed')`,
          reason: "real-db CI matrix: seed rollback rows",
          confirm: "YES",
        });
        if (jmg.isErr(r)) check(`${key}: 预置行 ${id}`, false, jmg.txt(r).slice(0, 200));
      }
      r = await jmg.call("db_execute", {
        connection: rw,
        sql: `UPDATE ${table} SET v = 'y' WHERE id >= 1`,
        reason: "real-db CI matrix: exceed maxAffected",
        confirm: "YES",
        maxAffected: 1,
      });
      check(`${key}: 超 maxAffected 自动回滚`, jmg.isErr(r) && /回滚|上限/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));
      r = await jmg.call("db_query", { connection: rw, sql: `SELECT COUNT(*) AS n FROM ${table} WHERE v = 'y'` });
      check(`${key}: 回滚后数据未改变`, !jmg.isErr(r) && /\b0\b/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_query", { connection: ro, sql: "INSERT INTO " + table + " (id, v) VALUES (99, 'no')" });
      check(`${key}: 只读连接拒绝写入`, jmg.isErr(r), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_schema", { connection: rw, table, schema: schemaName, refresh: true });
      check(`${key}: db_schema`, !jmg.isErr(r) && /\bid\b/i.test(jmg.txt(r)) && /\bv\b/i.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_indexes", { connection: rw, table, schema: schemaName, refresh: true });
      check(`${key}: db_indexes 返回主键`, !jmg.isErr(r) && /PRIMARY|PK|id/i.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_search_columns", { connection: rw, keyword: "v", schema: schemaName });
      check(`${key}: db_search_columns`, !jmg.isErr(r) && new RegExp(table, "i").test(jmg.txt(r)), jmg.txt(r).slice(0, 240));

      r = await jmg.call("db_explain", { connection: rw, sql: `SELECT * FROM ${table} WHERE id = 1` });
      if (explainError) {
        // SQL Server's SHOWPLAN cannot share a batch; the tool returns an
        // explicit two-step hint instead of pretending to explain.
        check(`${key}: db_explain 给出明确限制/两步提示`, jmg.isErr(r) && /两步|SHOWPLAN|手工|disql|EXPLAIN|DBMS_XPLAN|管理工具/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));
      } else {
        check(`${key}: db_explain`, !jmg.isErr(r), jmg.txt(r).slice(0, 240));
      }

      r = await jmg.call("db_execute", {
        connection: rw,
        sql: `DROP TABLE ${table}`,
        reason: "real-db CI matrix: cleanup test table",
        confirm: "YES",
      });
      check(`${key}: 清理测试表`, !jmg.isErr(r) && /已提交/.test(jmg.txt(r)), jmg.txt(r).slice(0, 240));
    }
  } catch (e) {
    fail++;
    console.error("测试框架故障：", e && e.stack ? e.stack : e);
    try { console.error(jmg.stderr.join("").slice(-1500)); } catch { /* ignore */ }
  } finally {
    try { jmg.srv.kill(); } catch { /* ignore */ }
  }
  console.log(`\n== real-db 结果：${pass} PASS / ${fail} FAIL ==`);
  if (fail) {
    console.log("失败项：\n" + failures.map((f) => "  - " + f).join("\n"));
    exitCode = 1;
  }
  await sleep(300);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(exitCode);
})();
