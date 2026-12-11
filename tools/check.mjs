#!/usr/bin/env node
// Static validation run by `make check`: manifest, declared files, i18n parity,
// i18n keys referenced from code/templates, and module template paths.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath decodes the URL, so checkouts under paths with spaces (%20) still resolve.
const root = fileURLToPath(new URL("..", import.meta.url));
const errors = [];
const read = (path) => readFileSync(join(root, path), "utf8");

function walk(dir, exts) {
  const full = join(root, dir);
  if (!existsSync(full)) return [];
  const out = [];
  for (const name of readdirSync(full)) {
    const rel = join(dir, name);
    if (statSync(join(root, rel)).isDirectory()) out.push(...walk(rel, exts));
    else if (exts.some((ext) => name.endsWith(ext))) out.push(rel);
  }
  return out;
}

function flatten(obj, prefix = "", out = new Set()) {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object") flatten(value, path, out);
    else out.add(path);
  }
  return out;
}

// Manifest and every file it declares.
const manifest = JSON.parse(read("module.json"));
for (const field of ["id", "title", "version", "compatibility", "license", "url", "manifest", "download"]) {
  if (!manifest[field]) errors.push(`module.json: missing "${field}"`);
}
const declared = [
  ...(manifest.esmodules ?? []),
  ...(manifest.styles ?? []),
  ...(manifest.languages ?? []).map((l) => l.path),
  ...(manifest.license ? [manifest.license] : []),
];
for (const path of declared) {
  if (!existsSync(join(root, path))) errors.push(`module.json: declared file not found: ${path}`);
}

function parseLanguage(path) {
  try {
    return flatten(JSON.parse(read(path)));
  } catch (err) {
    errors.push(`i18n ${path}: invalid JSON (${err.message})`);
    return null;
  }
}

function checkParity(label, reference, keys) {
  const missing = [...reference].filter((k) => !keys.has(k));
  const extra = [...keys].filter((k) => !reference.has(k));
  if (missing.length) errors.push(`i18n ${label}: missing ${missing.join(", ")}`);
  if (extra.length) errors.push(`i18n ${label}: extra ${extra.join(", ")}`);
}

// i18n parity across every declared language.
const languages = (manifest.languages ?? []).map((l) => ({ lang: l.lang, path: l.path, keys: parseLanguage(l.path) }));
const [reference] = languages;
if (!reference?.keys) {
  for (const err of [...errors, "i18n: no valid reference language"]) console.error(`✖ ${err}`);
  process.exit(1);
}
for (const { lang, keys } of languages.slice(1)) if (keys) checkParity(lang, reference.keys, keys);

// module.json intentionally maps "en" to the reference file, so every translation on disk
// (e.g. lang/en.json) is validated too: valid JSON and full key parity with the reference.
const declaredLangPaths = new Set(languages.map((l) => l.path));
for (const file of walk("lang", [".json"])) {
  if (declaredLangPaths.has(file)) continue;
  const keys = parseLanguage(file);
  if (keys) checkParity(file, reference.keys, keys);
}

// Static keys referenced by scripts and templates must exist.
const namespaces = new Set();
for (const key of reference.keys) {
  const parts = key.split(".");
  for (let i = 1; i < parts.length; i++) namespaces.add(parts.slice(0, i).join("."));
}
const sources = [...walk("scripts", [".mjs"]), ...walk("templates", [".hbs"])];
const keyPattern = /["'`](FATECAST\.[A-Za-z0-9.]+)["'`]/g;
for (const file of sources) {
  const content = read(file);
  for (const [, key] of content.matchAll(keyPattern)) {
    const normalized = key.replace(/\.$/, "");
    if (!reference.keys.has(normalized) && !namespaces.has(normalized)) {
      errors.push(`${file}: unknown i18n key ${normalized}`);
    }
  }
  for (const [, path] of content.matchAll(/modules\/\$\{MODULE_ID\}\/(templates\/[A-Za-z0-9_./-]+\.hbs)/g)) {
    if (!existsSync(join(root, path))) errors.push(`${file}: template not found ${path}`);
  }
}

if (errors.length) {
  for (const err of errors) console.error(`✖ ${err}`);
  process.exit(1);
}
console.log(`check OK (${reference.keys.size} i18n keys, ${sources.length} sources)`);
