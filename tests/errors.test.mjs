import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ERROR_MESSAGES, UNKNOWN_ERROR_KEY, errorCodeOf, errorMessageKey, localizeError } from "../scripts/errors.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const lang = (name) => JSON.parse(readFileSync(join(root, "lang", name), "utf8"));
const lookup = (obj, key) => key.split(".").reduce((o, k) => o?.[k], obj);

function scripts(dir = join(root, "scripts")) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return scripts(full);
    return name.endsWith(".mjs") ? [full] : [];
  });
}

const fakeI18n = { format: (key, data) => `${key}|${data.code}` };

test("every coded error thrown by the module has a friendly message in both languages", () => {
  // Multi-line calls are covered: the code is the first string argument, wherever it sits.
  const pattern = /(?:codedError|SessionError)\(\s*"([A-Z][A-Z0-9_]+)"/g;
  const codes = new Set();
  for (const file of scripts()) for (const [, code] of readFileSync(file, "utf8").matchAll(pattern)) codes.add(code);
  assert.ok(codes.has("TRAINED_ONLY_BLOCKED") && codes.has("SESSION_NOT_FOUND") && codes.has("INVALID_MODE"));
  const pt = lang("pt-BR.json");
  const en = lang("en.json");
  for (const code of codes) {
    assert.ok(Object.hasOwn(ERROR_MESSAGES, code), `unmapped error code ${code}`);
  }
  for (const key of [...Object.values(ERROR_MESSAGES), UNKNOWN_ERROR_KEY]) {
    assert.equal(typeof lookup(pt, key), "string", `pt-BR missing ${key}`);
    assert.equal(typeof lookup(en, key), "string", `en missing ${key}`);
  }
});

test("errorCodeOf reads thrown errors, rejected responses and bare codes", () => {
  assert.equal(errorCodeOf(Object.assign(new Error("x"), { code: "SESSION_NOT_FOUND" })), "SESSION_NOT_FOUND");
  assert.equal(errorCodeOf({ ok: false, error: "NOT_AUTHORIZED", message: "raw" }), "NOT_AUTHORIZED");
  assert.equal(errorCodeOf("INVALID_MODE"), "INVALID_MODE");
  assert.equal(errorCodeOf(new Error("plain")), null);
  assert.equal(errorCodeOf(null), null);
});

test("localizeError maps known codes and keeps unknown codes for diagnosis", () => {
  assert.equal(
    localizeError({ ok: false, error: "TRAINED_ONLY_BLOCKED" }, fakeI18n),
    "FATECAST.Errors.TrainedOnlyBlocked|TRAINED_ONLY_BLOCKED",
  );
  assert.equal(localizeError({ ok: false, error: "UNKNOWN_ERROR" }, fakeI18n), `${UNKNOWN_ERROR_KEY}|UNKNOWN_ERROR`);
  assert.equal(localizeError(new Error("boom"), fakeI18n), `${UNKNOWN_ERROR_KEY}|boom`);
  // Prototype keys are never treated as mapped codes.
  assert.equal(errorMessageKey("toString"), UNKNOWN_ERROR_KEY);
  assert.equal(localizeError("SESSION_NOT_FOUND", null), "FATECAST.Errors.SessionNotFound");
});
