#!/usr/bin/env node
/**
 * Guard: every local JS module reachable from server.js must be copied into
 * the container image. Catches the 0.6.0/0.7.0 regression where the image
 * build succeeded but the container crashed on `require("./credential-bridge.js")`.
 * No Docker daemon needed.
 */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");

const copiedFiles = new Set();
const copiedDirs = [];
for (const raw of dockerfile.split(/\r?\n/)) {
  const line = raw.trim();
  if (!/^COPY\s+/i.test(line)) continue;
  const tokens = line.split(/\s+/).slice(1).filter((t) => !t.startsWith("--"));
  if (tokens.length < 2) continue;
  const dest = tokens[tokens.length - 1];
  for (const src of tokens.slice(0, -1)) {
    if (src.endsWith("/")) copiedDirs.push(src);
    else copiedFiles.add(src);
  }
  if (dest.endsWith("/")) copiedDirs.push(dest);
}

const missing = [];
const seen = new Set();
function walk(relFile) {
  if (seen.has(relFile)) return;
  seen.add(relFile);
  const abs = path.join(root, relFile);
  if (!fs.existsSync(abs)) return;
  const src = fs.readFileSync(abs, "utf8");
  for (const m of src.matchAll(/require\(\s*["'](\.\/[^"']+)["']\s*\)/g)) {
    const target = m[1].replace(/^\.\//, "");
    if (!copiedFiles.has(target)) missing.push(`${relFile} -> ${target}`);
    if (target.endsWith(".js")) walk(target);
  }
  for (const m of src.matchAll(/require\(\s*["'](\.\/db\/[^"']+)["']\s*\)/g)) {
    if (!copiedDirs.some((d) => `db/` === d || m[1].startsWith("./" + d))) {
      missing.push(`${relFile} -> ${m[1]}`);
    }
  }
}
walk("server.js");
if (!copiedFiles.has("package.json")) missing.push("Dockerfile -> package.json");
if (!copiedDirs.some((d) => d === "locale/" || d === "locale")) missing.push("Dockerfile -> locale/messages.en.json");

if (missing.length) {
  console.error("Dockerfile is missing runtime modules required by server.js:");
  for (const x of [...new Set(missing)]) console.error("  - " + x);
  process.exit(1);
}
console.log(`Dockerfile runtime copy check OK (${seen.size} JS modules reachable from server.js)`);
