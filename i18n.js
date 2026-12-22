/**
 * Runtime message catalog for jdbc-mcp-guard.
 *
 * Source messages are Chinese (the historical default). English translations
 * live in locale/messages.en.json keyed by the Chinese template; runtime
 * interpolations are passed as `{0}`, `{1}`, ... placeholders, e.g.
 *   M("连接 \"{0}\" 缺少驱动：{1}", [conn.name, reason])
 *
 * JMG_LANG=en (or en-*) selects English; anything else keeps Chinese for
 * backward compatibility. Missing translations fall back to the source text
 * (never crashes the server).
 */
const fs = require("fs");
const path = require("path");

function normalizeLang(raw) {
  const s = String(raw == null ? "" : raw).trim().toLowerCase();
  return s === "en" || s.startsWith("en-") || s.startsWith("en_") ? "en" : "zh";
}

let lang = normalizeLang(process.env.JMG_LANG);
let catalog = {};

function loadCatalog(l) {
  if (l !== "en") return {};
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "locale", "messages.en.json"), "utf8"));
  } catch (e) {
    try {
      process.stderr.write("[jdbc-mcp-guard] 无法加载英文消息目录 locale/messages.en.json：" + e.message + "\n");
    } catch {
      /* ignore */
    }
    return {};
  }
}
catalog = loadCatalog(lang);

function M(key, params) {
  let template = key;
  if (lang === "en" && typeof key === "string" && Object.prototype.hasOwnProperty.call(catalog, key)) {
    template = catalog[key];
  }
  if (!params || !params.length) return template;
  return template.replace(/\{(\d+)\}/g, (match, n) => {
    const i = Number(n);
    return i < params.length && params[i] !== undefined && params[i] !== null ? String(params[i]) : "";
  });
}

M.getLang = () => lang;
M.setLang = (l) => {
  lang = normalizeLang(l);
  catalog = loadCatalog(lang);
};
M.normalizeLang = normalizeLang;
M.t = M;

module.exports = { M, normalizeLang, getLang: M.getLang, setLang: M.setLang };
