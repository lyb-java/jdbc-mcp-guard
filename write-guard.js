/**
 * write-guard —— db_execute 的语句分级校验（独立模块，可单测）。
 * ---------------------------------------------------------------------------
 * 四级权限（连接 json 里的开关）：
 *   只读          默认                   SELECT 等（由 db_query 走，不进这里）
 *   DML           allowWrite: true       insert / update / delete / merge / replace
 *   DDL           allowDdl: true         create table|index、alter table add|modify|alter、comment on、drop index
 *   破坏性        allowDestructive: true drop table、truncate、drop column、drop view|schema|database
 *
 * 永远禁止（与开关无关）：grant / revoke / call / exec / execute / attach / detach /
 *                        vacuum / pragma，以及一切文件 I/O / 服务端文件外带（见 FILE_IO）。
 *
 * 2026-11-13（P0-1）：所有判定改为跑在 maskLiterals() 的"掩码 body"上。
 *   旧实现直接对原文做正则，两条绕过链：
 *     DELETE FROM t # WHERE id=1   → # 注释里的 WHERE 骗过全表检查（真提交全表删除）
 *     UPDATE t SET note='where'    → 字面量里的 where 骗过全表检查
 *   掩码后注释与字面量内容都变成空白（引号保留），WHERE / 多语句 / 禁词只认真实语法。
 *   顺带修掉三处反向误杀：值里的分号被当多语句、值里的 call/exec 被永久禁止。
 * 2026-12-19：补 PostgreSQL 美元引号、MySQL 可执行注释 / -- 后无空白的减法语义，
 *             都是在同一套掩码里处理，避免它们被用来藏 WHERE / 写关键字 / 文件 IO。
 *
 * 注意：DDL 在 MySQL / 达梦是隐式提交，ROLLBACK 无效。所以 DDL 的"预演"只能是
 *      静态校验（不执行），不能像 DML 那样"执行后回滚"。调用方必须区别处理。
 */

const DML_KEYWORDS = new Set(["insert", "update", "delete", "merge", "replace"]);
const { M } = require("./i18n.js");

const DDL_ALLOWED = [
  /^create\s+(table|index|unique\s+index)\b/i,
  /^alter\s+table\s+\S+\s+(add|modify|alter)\b/i,
  /^comment\s+on\b/i,
  /^drop\s+index\b/i,
];

const DDL_DESTRUCTIVE = [
  /^drop\s+table\b/i,
  /^truncate\b/i,
  /^alter\s+table\s+\S+\s+drop\b/i,
  /^drop\s+(view|schema|database)\b/i,
];

/** 权限/存储过程类：任何模式下都不允许 */
const ALWAYS_FORBIDDEN = /\b(grant|revoke|call|exec|execute|attach|detach|vacuum|pragma)\b/i;

/**
 * 文件 I/O / 服务端文件外带：写守卫永远禁止；db-query-server 的只读守卫复用同一张表（P1-2 对称）。
 * - 单标记：load_file / outfile（含 INTO OUTFILE）/ dumpfile / lo_import / lo_export / pg_read_file …
 * - 双词：LOAD DATA
 * - COPY 只在"语句起始"才算（PG COPY table TO/FROM ...），避免把名叫 copy 的列误杀。
 */
const FILE_IO = /\b(load_file|outfile|dumpfile|lo_import|lo_export|pg_read_file|pg_read_binary_file|pg_write_file|pg_ls_dir)\b|\bload\s+data\b|(?:^|;)\s*copy\b/i;

/**
 * 只读守卫额外禁止的有副作用 / 高风险函数调用（必须排除字面量与注释，在掩码 body 上匹配）。
 * 覆盖：序列/锁/休眠/复制与通知（PG）、MySQL 锁与 DoS、SQLite 文件与扩展加载、H2 文件读取、
 * ClickHouse 表函数外带、Oracle UTL_/DBMS_ 包、SQL Server 远程数据与扩展过程。只挡「函数调用」形式（名字后紧跟 `(`），
 * 不拦同名列或字符串字面量。
 */
const READONLY_DANGEROUS_FUNCS =
  /\b(?:nextval|setval|set_config|pg_sleep|pg_sleep_for|pg_sleep_until|pg_advisory_lock|pg_advisory_lock_shared|pg_advisory_xact_lock|pg_advisory_xact_lock_shared|pg_try_advisory_lock|pg_try_advisory_xact_lock|pg_advisory_unlock|pg_advisory_unlock_all|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_switch_wal|pg_start_backup|pg_stop_backup|pg_create_restore_point|pg_logical_emit_message|pg_notify|dblink|dblink_exec|dblink_connect|dblink_connect_u|dblink_disconnect|lo_import|lo_export|lo_unlink|lo_create|lo_put|lo_from_bytea|pg_read_file|pg_read_binary_file|pg_write_file|pg_ls_dir|pg_stat_file|sleep|benchmark|get_lock|release_lock|release_all_locks|master_pos_wait|sys_exec|sys_eval|xp_cmdshell|openrowset|openquery|opendatasource|load_extension|writefile|readfile|csvread|csvwrite|file_read|file_write|link_schema|runscript|url|file|s3|remote|remoteSecure|hdfs|jdbc|odbc|azureBlobStorage|executable|utl_http|utl_https|utl_file|utl_tcp|utl_smtp|utl_inaddr|dbms_java|dbms_scheduler|dbms_pipe|dbms_lock|dbms_file_transfer|dbms_lob|dbms_aq)\s*\(/i;

/** Oracle 包调用形如 pkg.function(...)（点号隔开）；单名函数规则匹配不到，单独拦。 */
const READONLY_DANGEROUS_PACKAGES =
  /\b(?:utl_http|utl_https|utl_file|utl_tcp|utl_smtp|utl_inaddr|dbms_java|dbms_scheduler|dbms_pipe|dbms_lock|dbms_file_transfer|dbms_lob|dbms_aq)(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_$]*)?\s*\(/i;

/**
 * 只读守卫禁止的加锁子句：SELECT ... FOR UPDATE/SHARE（含 PG 的 FOR NO KEY UPDATE / FOR KEY SHARE）、
 * MySQL 的 LOCK IN SHARE MODE、SQL Server 的 WITH (UPDLOCK/HOLDLOCK/TABLOCKX/...)。同样只看掩码 body。
 */
const READONLY_ROW_LOCKING =
  /\bfor\s+(?:update|share|no\s+key\s+update|key\s+share)\b|\block\s+in\s+share\s+mode\b|\bwith\s*\([^)]*\b(?:updlock|holdlock|tablockx|tablock|paglock|rowlock|ranglock|xlock)\b[^)]*\)/i;

/** 只剥注释、不动字面量：仅用于返回给调用方展示的原始 body，不参与判定 */
function stripComments(sql) {
  return String(sql || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
}

/**
 * 掩码：把"注释"与"字符串字面量/引用标识符内容"替换成空白，保留引号与换行。
 * 顺序即 P0-1 要求的：块注释 → '..' / ".." 字面量（含 '' / "" 转义）→ -- 与 # 行注释。
 * 用单次字符扫描实现：纯正则无法区分"引号里的 /* "和真正的块注释，
 * 三段式 regex 在遇到 值里含 /* 时会把后面的引号一起吞掉，造成掩码错位。
 *
 * 方言开关（默认都取安全方向：不确定时不把内容当注释/标识符抹掉）：
 *   hashComments：只有 MySQL 族把 # 当行注释（PostgreSQL 的 # 是 XOR 运算符，
 *                 当成注释会把 # 后面的 nextval/pg_sleep/FOR UPDATE 藏起来）。
 *   bracketIdentifiers：SQL Server / SQLite 的 [ident] 引用标识符按整体掩码
 *                 （否则 UPDATE t SET [where]=1 能伪造 WHERE）。
 *   mysqlDoubleDash / nestedComments / dollarQuotes / pgEscapeStrings / backslashEscapes：见下。
 *   keepIdentifierContent：仅供函数扫描使用，保留双引号/反引号/[] 标识符里的名字
 *                 （否则 "nextval"('s') / `SLEEP`(5) / [OPENROWSET](...) 会绕过函数黑名单）。
 *   doubleQuotesAreIdentifiers：在 keepIdentifierContent 模式下是否把 "..." 当标识符
 *                 （MySQL 默认把双引号当字符串，不能解开，否则字符串里的 nextval( 会误杀）。
 */
function maskLiterals(sql, opts = {}) {
  // MySQL 族默认开启反斜杠转义（\' / \"）；达梦/MSSQL/SQLite/PG 的标准串里 \ 是普通字符。
  // 默认 true 是安全方向：宁可多掩码（可能导致误拒），不可漏判（会让 \' 后的 " WHERE " 被当成真语法）。
  const backslashEscapes = opts.backslashEscapes !== false;
  const keepIdentifiers = opts.keepIdentifierContent === true;
  const doubleQuotesKeep =
    keepIdentifiers && opts.doubleQuotesAreIdentifiers !== false;
  const src = String(sql == null ? "" : sql);
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    // 0a) 引用标识符：反引号 (MySQL/ClickHouse/SQLite) 与方括号 (SQL Server/SQLite)。
    //     普通判定时整体抹成空白，避免引号里的关键字参与 WHERE/危险函数判定；
    //     函数扫描 (keepIdentifiers) 时去掉定界符保留名字，让黑名单看得到。
    if (ch === "`" || (opts.bracketIdentifiers === true && ch === "[")) {
      const close = ch === "`" ? "`" : "]";
      if (!keepIdentifiers) out += " ";
      i++;
      while (i < src.length) {
        if (src[i] === close) {
          if (src[i + 1] === close) {
            out += keepIdentifiers ? close : "  ";
            i += 2;
            continue;
          }
          if (!keepIdentifiers) out += " ";
          i++;
          break;
        }
        out += keepIdentifiers ? src[i] : src[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    // 0) PostgreSQL 美元引号 $$...$$ / $tag$...$tag$（只在方言允许时开启）。
    //    tag 跟随 PostgreSQL 非引号标识符：Unicode 字母/下划线开头 + 字母/数字/下划线，
    //    且前面紧贴标识符字符时不是引号（foo$tag$ 属于同一个标识符）。
    if (opts.dollarQuotes === true && ch === "$") {
      const tagChar = /[\p{L}\p{N}\p{M}_]/u;
      const tagStart = /[\p{L}\p{M}_]/u;
      const prev = i > 0 ? src[i - 1] : "";
      const startsQuote = !prev || !/[\p{L}\p{N}\p{M}_$]/u.test(prev);
      let j = i + 1;
      while (j < src.length && tagChar.test(src[j])) j++;
      const validTag = startsQuote && src[j] === "$" && (j === i + 1 || tagStart.test(src[i + 1]));
      if (validTag) {
        const tag = src.slice(i, j + 1);
        out += " ".repeat(tag.length);
        i = j + 1;
        while (i < src.length && src.slice(i, i + tag.length) !== tag) {
          out += src[i] === "\n" ? "\n" : " ";
          i++;
        }
        if (i < src.length) {
          out += " ".repeat(tag.length);
          i += tag.length;
        }
        continue;
      }
    }
    // 0b) Oracle alternative quoting: q'[...]' q'{...}' q'(...)' q'<...>' q'!...!' (also nq' / NQ').
    //     The delimiter selects the closing pair; a plain ' inside the body is content, not a terminator.
    //     Without this, `UPDATE t SET c = q'[it's WHERE 1=1]'` closed the mask at the apostrophe and
    //     let the baked-in "WHERE" fool the full-table write check.
    if (ch === "q" || ch === "Q" || ch === "n" || ch === "N") {
      const precededByIdent = i > 0 && /[\p{L}\p{N}_$#]/u.test(src[i - 1]);
      const qAt = ch === "q" || ch === "Q" ? i : i + 1;
      const isQPrefix =
        !precededByIdent &&
        (src[qAt] === "q" || src[qAt] === "Q") &&
        src[qAt + 1] === "'" &&
        (qAt === i || ch === "n" || ch === "N");
      if (isQPrefix) {
        const delim = src[qAt + 2];
        if (delim && delim !== "\n" && delim !== "\r") {
          const closer = delim === "[" ? "]" : delim === "{" ? "}" : delim === "<" ? ">" : delim === "(" ? ")" : delim;
          let j = qAt + 3;
          let end = src.length;
          while (j < src.length) {
            if (src[j] === closer && src[j + 1] === "'") {
              end = j + 2;
              break;
            }
            j++;
          }
          for (let k = i; k < end; k++) out += src[k] === "\n" ? "\n" : " ";
          i = end;
          continue;
        }
      }
    }
    // 1) 块注释 /* ... */（未闭合则吃到结尾）
    if (ch === "/" && src[i + 1] === "*") {
      // MySQL 可执行注释 /*! ... */（以及 MariaDB 的 /*M! ... */）会被数据库执行，
      // 不能按普通注释抹掉；剥掉标记后把内容当真实 SQL 递归掩码。
      const mark = i + 2;
      let exec = false;
      let innerStart = mark;
      if (src[mark] === "!") {
        exec = true;
        innerStart = mark + 1;
      } else if (src[mark] === "M" && src[mark + 1] === "!") {
        exec = true;
        innerStart = mark + 2;
      }
      if (exec) {
        let digits = 0;
        while (innerStart < src.length && digits < 6 && /\d/.test(src[innerStart])) {
          innerStart++;
          digits++;
        }
        const end = src.indexOf("*/", innerStart);
        const inner = end >= 0 ? src.slice(innerStart, end) : src.slice(innerStart);
        out += " " + maskLiterals(inner, opts) + " ";
        i = end >= 0 ? end + 2 : src.length;
        continue;
      }
      // PostgreSQL and SQL Server support NESTED block comments. A single-pass
      // "ends at first */" masker lets `/* /* */ WHERE 1=1 */` expose a fake
      // WHERE that the database actually treats as comment content.
      out += "  ";
      i += 2;
      let depth = 1;
      while (i < src.length && depth > 0) {
        if (opts.nestedComments === true && src[i] === "/" && src[i + 1] === "*") {
          depth++;
          out += "  ";
          i += 2;
          continue;
        }
        if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          out += "  ";
          i += 2;
          continue;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    // 2) 行注释 -- 与 #（MySQL 族）——到行尾，换行保留
    // MySQL 的 -- 只有后面跟空白/控制符/结尾时才是注释；--1 是减负号。
    const doubleDash = ch === "-" && src[i + 1] === "-";
    const dashNext = i + 2 < src.length ? src.charCodeAt(i + 2) : -1;
    const mysqlDashOperator =
      doubleDash && opts.mysqlDoubleDash === true && dashNext > 0x20 && dashNext !== 0x7f;
    if ((doubleDash && !mysqlDashOperator) || (ch === "#" && opts.hashComments === true)) {
      out += ch === "#" ? " " : "  ";
      i += ch === "#" ? 1 : 2;
      while (i < src.length && src[i] !== "\n") { out += " "; i++; }
      continue;
    }
    // 2b) 双引号标识符（PostgreSQL/Oracle/SQL Server 等）：函数扫描时保留内容，
    //     只去掉外层引号（"" 转义还原成一个 "）；其它判定仍走下面的字面量掩码。
    if (ch === '"' && doubleQuotesKeep) {
      i++;
      while (i < src.length) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            out += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        out += src[i];
        i++;
      }
      continue;
    }
    // 3) 字符串字面量 '...' / "..."：内容抹空白，引号保留；'' / "" 是转义
    if (ch === "'" || ch === '"') {
      // PostgreSQL 标准 '...' 不转义反斜杠，但 E'...' 与 Unicode 转义串 U&'...' 支持；按每个字面量决定。
      let thisBackslash = backslashEscapes;
      if (!thisBackslash && opts.pgEscapeStrings === true && ch === "'" && i > 0 && (src[i - 1] === "E" || src[i - 1] === "e")) {
        const before = i > 1 ? src[i - 2] : "";
        if (!before || !/[\p{L}\p{N}\p{M}_$]/u.test(before)) thisBackslash = true;
      }
      if (!thisBackslash && opts.pgEscapeStrings === true && ch === "'" && i > 1 && src[i - 1] === "&" && (src[i - 2] === "U" || src[i - 2] === "u")) {
        const before = i > 2 ? src[i - 3] : "";
        if (!before || !/[\p{L}\p{N}\p{M}_$]/u.test(before)) thisBackslash = true;
      }
      out += ch;
      i++;
      while (i < src.length) {
        // 反斜杠转义：不处理会让字符串提前闭合，\' 后面的 WHERE 被当成真语法（P0-1 残留绕过）
        if (thisBackslash && src[i] === "\\") { out += "  "; i += 2; continue; }
        if (src[i] === ch) {
          if (src[i + 1] === ch) { out += "  "; i += 2; continue; }
          out += ch;
          i++;
          break;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  // 空白压缩：只影响可读性，不改变 token 边界（引号还在，不会把两个标识符粘起来）
  return out.replace(/[ \t]+/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 只做分类，不校验权限（供预演/展示用）*/
function classifyStatement(sql, opts = {}) {
  const body = maskLiterals(sql, opts).replace(/;\s*$/, "");
  if (DDL_DESTRUCTIVE.some((re) => re.test(body))) return "destructive";
  if (DDL_ALLOWED.some((re) => re.test(body))) return "ddl";
  const first = (body.match(/^[A-Za-z]+/) || [""])[0].toLowerCase();
  if (DML_KEYWORDS.has(first)) return "dml";
  return "unknown";
}

/**
 * 校验写语句。
 * @param {string} sql
 * @param {{allowWrite?:boolean, allowDdl?:boolean, allowDestructive?:boolean, connName?:string,
 *          backslashEscapes?:boolean, pgEscapeStrings?:boolean, dollarQuotes?:boolean, mysqlDoubleDash?:boolean,
 *          nestedComments?:boolean, hashComments?:boolean, bracketIdentifiers?:boolean}} perms
 * @returns {{kind:"dml"|"ddl"|"destructive", first:string, body:string, masked:string}}
 * @throws {Error} 不满足权限或不合法时
 */
function assertWriteSafe(sql, perms = {}) {
  const masked = maskLiterals(sql, {
    backslashEscapes: perms.backslashEscapes,
    pgEscapeStrings: perms.pgEscapeStrings === true,
    dollarQuotes: perms.dollarQuotes === true,
    mysqlDoubleDash: perms.mysqlDoubleDash === true,
    nestedComments: perms.nestedComments === true,
    hashComments: perms.hashComments === true,
    bracketIdentifiers: perms.bracketIdentifiers === true,
  }).replace(/;\s*$/, "");
  const body = stripComments(sql).replace(/;\s*$/, ""); // 原文（只去注释），仅用于返回/展示
  const first = (masked.match(/^[A-Za-z]+/) || [""])[0].toLowerCase();

  if (!first) throw new Error(M("写守卫拒绝：空语句。"));
  // 多语句：只看掩码（值里的 'a;b' 不再被误判）
  if (/;\s*\S/.test(masked)) throw new Error(M("写守卫拒绝：检测到多语句，请拆成单条。"));
  if (ALWAYS_FORBIDDEN.test(masked)) {
    throw new Error(M("写守卫拒绝：权限/存储过程/系统命令类语句永远禁止（grant/revoke/call/exec 等）。"));
  }
  if (FILE_IO.test(masked)) {
    throw new Error(M("写守卫拒绝：文件 I/O / 服务端文件读写类语句永远禁止（OUTFILE / LOAD_FILE / COPY / pg_read_file 等）。"));
  }

  if (DDL_DESTRUCTIVE.some((re) => re.test(masked))) {
    if (!perms.allowDestructive) {
      throw new Error(
        M("写守卫拒绝：这是破坏性 DDL（DROP TABLE / TRUNCATE / DROP COLUMN），且不可回滚。") +
          M("需要在连接配置里显式加 \"allowDestructive\": true（生产库不要开）。")
      );
    }
    return { kind: "destructive", first, body, masked };
  }

  if (DDL_ALLOWED.some((re) => re.test(masked))) {
    if (!perms.allowDdl) {
      throw new Error(
        M("写守卫拒绝：DDL 未授权。要建表/改表，需在连接 json 里加 \"allowDdl\": true（建议只对开发/测试库开）。")
      );
    }
    return { kind: "ddl", first, body, masked };
  }

  if (DML_KEYWORDS.has(first)) {
    if (!perms.allowWrite) {
      throw new Error(M("写守卫拒绝：连接 \"{0}\" 未开启写权限（allowWrite）。", [perms.connName || "?"]));
    }
    // 只看掩码：'where' 字面量 / # 注释里的 WHERE 都不再算数
    if (["update", "delete", "merge"].includes(first) && !/\bwhere\b/i.test(masked)) {
      throw new Error(M("写守卫拒绝：{0} 必须带 WHERE 条件（禁止全表操作）。", [first.toUpperCase()]));
    }
    return { kind: "dml", first, body, masked };
  }

  throw new Error(
    M("写守卫拒绝：不支持的语句类型 \"{0}\"。允许 DML(insert/update/delete/merge/replace)、", [first]) +
      M("DDL(create / alter add|modify / comment on / drop index)、破坏性(drop table/truncate/drop column，需 allowDestructive)。")
  );
}

module.exports = {
  assertWriteSafe,
  classifyStatement,
  maskLiterals,
  FILE_IO,
  DML_KEYWORDS,
  READONLY_DANGEROUS_FUNCS,
  READONLY_DANGEROUS_PACKAGES,
  READONLY_ROW_LOCKING,
};
