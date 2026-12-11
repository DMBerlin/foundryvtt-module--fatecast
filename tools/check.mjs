#!/usr/bin/env node
// Static validation run by `make check`: manifest, declared files, i18n parity,
// i18n keys referenced from code/templates, and module template paths.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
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

// i18n parity across every declared language.
const languages = (manifest.languages ?? []).map((l) => ({
  lang: l.lang,
  keys: flatten(JSON.parse(read(l.path))),
}));
const [reference] = languages;
for (const { lang, keys } of languages.slice(1)) {
  const missing = [...reference.keys].filter((k) => !keys.has(k));
  const extra = [...keys].filter((k) => !reference.keys.has(k));
  if (missing.length) errors.push(`i18n ${lang}: missing ${missing.join(", ")}`);
  if (extra.length) errors.push(`i18n ${lang}: extra ${extra.join(", ")}`);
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
