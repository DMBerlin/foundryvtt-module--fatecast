import test from "node:test";
import assert from "node:assert/strict";
import { EXTENDED_DEFAULT_MAX_FAILURES, MODULE_ID } from "../scripts/constants.mjs";
import {
  EXTENDED_FLAG_KEY,
  EXTENDED_SECRETS_KEY,
  EXTENDED_STATUSES,
  ExtendedCheckError,
  ExtendedCheckManager,
  projectExtendedForAudience,
} from "../scripts/extended.mjs";

// The tracker module must import without Foundry; a second instance runs against a minimal
// ApplicationV2 mock to exercise the singleton lifecycle.
const bare = await import("../scripts/apps/extended-tracker.mjs?bare");

class MockApplicationV2 {
  /** Mirrors Foundry's native accessor; the tracker must never shadow it. */
  get minimized() {
    return false;
  }
  rendered = false;
  renders = [];
  closeCount = 0;
  closeGate = null;
  async render(options) {
    this.renders.push(options);
    this.lastContext = await this._prepareContext(options);
    this.rendered = true;
    return this;
  }
  async close(options) {
    if (this.closeGate) await this.closeGate;
    this.rendered = false;
    this.closeCount += 1;
    this._onClose(options);
    return this;
  }
}
globalThis.foundry = {
  applications: { api: { ApplicationV2: MockApplicationV2, HandlebarsApplicationMixin: (Base) => class extends Base {} } },
};
const tracker = await import("../scripts/apps/extended-tracker.mjs?mock");
delete globalThis.foundry;

// ---------- Fixtures ----------

function makeManager() {
  let clock = 1000;
  let seq = 0;
  return new ExtendedCheckManager({ now: () => ++clock, idFactory: () => `gen-${++seq}` });
}

function stage(success, extra = {}) {
  return { name: "Aldric", actorUuid: "Actor.a", skillKey: "sobr", label: "Sobrevivência", total: success ? 22 : 8, success, ...extra };
}

function makeUser({ isGM = true, flag } = {}) {
  const store = new Map();
  if (flag !== undefined) store.set(`${MODULE_ID}.${EXTENDED_FLAG_KEY}`, flag);
  const calls = [];
  return {
    isGM,
    calls,
    store,
    getFlag: (scope, key) => store.get(`${scope}.${key}`),
    async setFlag(scope, key, value) {
      calls.push(["setFlag", scope, key, value]);
      // Mirrors Foundry: object values are merged into an object already stored at the key.
      const prior = store.get(`${scope}.${key}`);
      const merge = prior && typeof prior === "object" && value && typeof value === "object";
      store.set(`${scope}.${key}`, merge ? { ...prior, ...structuredClone(value) } : structuredClone(value));
    },
    async unsetFlag(scope, key) {
      calls.push(["unsetFlag", scope, key]);
      store.delete(`${scope}.${key}`);
    },
  };
}

function makeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

// ---------- Creation & validation ----------

test("createExtended applies defaults (maxFailures 3) and becomes active", () => {
  const m = makeManager();
  const state = m.createExtended({ title: "Atravessar o pântano", dc: 20, targetSuccesses: 4 });
  assert.equal(EXTENDED_DEFAULT_MAX_FAILURES, 3);
  assert.equal(state.maxFailures, 3);
  assert.equal(state.targetSuccesses, 4);
  assert.equal(state.dc, 20);
  assert.equal(state.hiddenDc, false);
  assert.deepEqual(state.events, []);
  assert.equal(state.status, EXTENDED_STATUSES.IN_PROGRESS);
  assert.equal(state.successes, 0);
  assert.equal(state.failures, 0);
  assert.ok(state.extendedId);
  assert.deepEqual(m.getActive(), state);
  assert.deepEqual(m.getById(state.extendedId), state);

  const defaults = makeManager().createExtended();
  assert.equal(defaults.targetSuccesses, 3);
  assert.equal(defaults.dc, null);
  assert.equal(defaults.title, "");
});

test("createExtended validates its inputs strictly", () => {
  const m = makeManager();
  for (const bad of [{ targetSuccesses: 0 }, { targetSuccesses: 2.5 }, { maxFailures: 0 }, { maxFailures: "3" }]) {
    assert.throws(() => m.createExtended(bad), (err) => err instanceof ExtendedCheckError && err.code === "INVALID_CONFIG");
  }
  for (const dc of [Number.NaN, Infinity, "20"]) {
    assert.throws(() => m.createExtended({ dc }), (err) => err.code === "INVALID_DC");
  }
  assert.throws(() => m.createExtended({ title: 42 }), (err) => err.code === "INVALID_CONFIG");
  m.createExtended({ extendedId: "x1" });
  assert.throws(() => m.createExtended({ extendedId: "x1" }), (err) => err.code === "DUPLICATE_EXTENDED");
  assert.throws(() => m.recordStageResult("missing", stage(true)), (err) => err.code === "EXTENDED_NOT_FOUND");
  assert.equal(m.getById("missing"), null);
});

// ---------- Recording stages ----------

test("recordStageResult tracks successes, failures and skipped stages", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended({ dc: 15, targetSuccesses: 3 });
  let r = m.recordStageResult(extendedId, stage(true, { id: "e1", sessionId: "s1", dc: 15, margin: 7 }));
  assert.equal(r.recorded, true);
  assert.equal(r.state.successes, 1);
  assert.deepEqual(Object.keys(r.state.events[0]).sort(), [
    "actorUuid", "id", "label", "name", "sessionId", "skillKey", "skipped", "success", "timestamp", "total",
  ]);
  r = m.recordStageResult(extendedId, stage(false, { id: "e2" }));
  assert.equal(r.state.failures, 1);
  r = m.recordStageResult(extendedId, { id: "e3", name: "Bruna", skipped: true, success: true });
  assert.equal(r.recorded, true);
  assert.equal(r.state.events.length, 3);
  assert.equal(r.state.events[2].success, null);
  assert.equal(r.state.successes, 1);
  assert.equal(r.state.failures, 1);
  assert.equal(r.state.status, EXTENDED_STATUSES.IN_PROGRESS);
  r = m.recordStageResult(extendedId, stage(true, { id: "e4" }));
  r = m.recordStageResult(extendedId, stage(true, { id: "e5" }));
  assert.equal(r.state.successes, 3);
  assert.equal(r.state.status, EXTENDED_STATUSES.SUCCESS);
});

test("recordStageResult rejects malformed entries", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended();
  for (const bad of [null, { name: "x" }, { success: "yes" }, { success: true, total: Number.NaN }, { success: true, id: "" }]) {
    assert.throws(() => m.recordStageResult(extendedId, bad), (err) => err.code === "INVALID_ENTRY");
  }
  assert.equal(m.getActive().events.length, 0);
});

test("recordStageResult is idempotent by entry id", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended();
  m.recordStageResult(extendedId, stage(true, { id: "e1" }));
  const dup = m.recordStageResult(extendedId, stage(false, { id: "e1", sessionId: "other", actorUuid: "Actor.z" }));
  assert.equal(dup.recorded, false);
  assert.equal(dup.reason, "duplicate");
  assert.equal(dup.state.events.length, 1);
  assert.equal(dup.state.successes, 1);
  assert.equal(dup.state.failures, 0);
});

test("recordStageResult is idempotent by sessionId (per actor)", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended({ targetSuccesses: 5 });
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s1" })).recorded, true);
  // Same session + same actor: duplicate, with or without a fresh id.
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s1" })).reason, "duplicate");
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s1", id: "new-id" })).reason, "duplicate");
  // Same session, different actor: a distinct result.
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s1", actorUuid: "Actor.b" })).recorded, true);
  // Different session, same actor: a new stage.
  const r = m.recordStageResult(extendedId, stage(false, { sessionId: "s2" }));
  assert.equal(r.recorded, true);
  assert.equal(r.state.events.length, 3);
  assert.deepEqual(r.state.events.map((e) => e.id), ["gen-2", "gen-3", "gen-4"]);
  // Same session where either side has no actor: an actorless retry, always a duplicate.
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s2", actorUuid: null })).reason, "duplicate");
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s3", actorUuid: null })).recorded, true);
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s3" })).reason, "duplicate");
  assert.equal(m.recordStageResult(extendedId, stage(true, { sessionId: "s3", actorUuid: null, id: "z" })).reason, "duplicate");
  m.undoLastStage(extendedId);
  // Entries without id nor sessionId are never treated as duplicates.
  assert.equal(m.recordStageResult(extendedId, stage(true, { actorUuid: null })).recorded, true);
  assert.equal(m.recordStageResult(extendedId, stage(true, { actorUuid: null })).recorded, true);
});

test("terminal checks freeze the event log", () => {
  const m = makeManager();
  const win = m.createExtended({ targetSuccesses: 1 }).extendedId;
  m.recordStageResult(win, stage(true, { id: "a" }));
  const lose = m.createExtended({ targetSuccesses: 5, maxFailures: 1 }).extendedId;
  m.recordStageResult(lose, stage(false, { id: "b" }));
  const cancel = m.createExtended().extendedId;
  m.recordStageResult(cancel, stage(true, { id: "c" }));
  m.cancelExtended(cancel);

  for (const [id, status] of [[win, "success"], [lose, "failure"], [cancel, "cancelled"]]) {
    const before = m.getById(id);
    assert.equal(before.status, status);
    const r = m.recordStageResult(id, stage(true, { id: "late" }));
    assert.equal(r.recorded, false);
    assert.equal(r.reason, "terminal");
    assert.deepEqual(m.getById(id), before);
  }
});

// ---------- Undo ----------

test("undoLastStage recomputes counts and reverts terminal outcomes", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended({ targetSuccesses: 2, maxFailures: 2 });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  m.recordStageResult(extendedId, stage(true, { id: "2" }));
  assert.equal(m.getById(extendedId).status, "success");

  let r = m.undoLastStage(extendedId);
  assert.equal(r.undone, true);
  assert.equal(r.removed.id, "2");
  assert.equal(r.state.status, "in_progress");
  assert.equal(r.state.successes, 1);

  m.recordStageResult(extendedId, stage(false, { id: "3" }));
  m.recordStageResult(extendedId, stage(false, { id: "4" }));
  assert.equal(m.getById(extendedId).status, "failure");
  r = m.undoLastStage(extendedId);
  assert.equal(r.state.status, "in_progress");
  assert.equal(r.state.failures, 1);
  // The undone id may be recorded again.
  assert.equal(m.recordStageResult(extendedId, stage(true, { id: "4" })).recorded, true);

  for (let i = 0; i < 3; i++) m.undoLastStage(extendedId);
  r = m.undoLastStage(extendedId);
  assert.equal(r.undone, false);
  assert.equal(r.reason, "empty");
  assert.deepEqual(r.state.events, []);
  assert.equal(r.state.status, "in_progress");
});

test("undoLastStage refuses to un-cancel", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended();
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  m.cancelExtended(extendedId);
  const r = m.undoLastStage(extendedId);
  assert.equal(r.undone, false);
  assert.equal(r.reason, "cancelled");
  assert.equal(r.state.status, "cancelled");
  assert.equal(r.state.events.length, 1);
});

// ---------- Cancel & close ----------

test("cancel and close lifecycle", () => {
  const m = makeManager();
  const resolved = m.createExtended({ targetSuccesses: 1 }).extendedId;
  m.recordStageResult(resolved, stage(true));
  assert.equal(m.cancelExtended(resolved).status, "success", "resolved checks are not re-labelled");

  const { extendedId } = m.createExtended();
  assert.equal(m.cancelExtended(extendedId).status, "cancelled");
  assert.equal(m.getActive().extendedId, extendedId);
  assert.equal(m.closeExtended(extendedId), true);
  assert.equal(m.getActive(), null);
  assert.equal(m.getById(extendedId), null);
  assert.equal(m.closeExtended(extendedId), false);
  // Closing a non-active check keeps nothing active implicitly.
  assert.equal(m.getById(resolved).status, "success");
});

test("returned snapshots never leak internal references", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended({ dc: 20 });
  const r = m.recordStageResult(extendedId, stage(true, { id: "e" }));
  r.state.events.push({ id: "evil" });
  r.state.status = "success";
  m.getActive().events.length = 0;
  assert.equal(m.getById(extendedId).events.length, 1);
  assert.equal(m.getById(extendedId).status, "in_progress");
});

// ---------- Audience projection ----------

test("projectForAudience strictly hides DC and verdicts from players on hidden-DC checks", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended({ title: "Ritual", dc: 25, hiddenDc: true, targetSuccesses: 2 });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  m.recordStageResult(extendedId, { id: "2", name: "Bruna", skipped: true });
  const state = m.getById(extendedId);
  state.events[0].dc = 25;
  state.events[0].margin = 3;

  const player = projectExtendedForAudience(state, { isGM: false });
  for (const key of ["dc", "successes", "failures", "margin", "autoOutcome"]) assert.equal(key in player, false, key);
  for (const evt of player.events) {
    for (const key of ["success", "dc", "margin"]) assert.equal(key in evt, false, key);
  }
  assert.equal(JSON.stringify(player).includes("25"), false);
  assert.equal(player.verdictsHidden, true);
  assert.equal(player.completedStages, 1);
  assert.equal(player.targetSuccesses, 2);
  assert.equal(player.status, "in_progress");
  assert.equal(player.hiddenDc, true);
  assert.deepEqual(projectExtendedForAudience(state), player, "defaults to the player audience");

  // A terminal success / failure is never revealed; a cancellation is.
  m.recordStageResult(extendedId, stage(true, { id: "3" }));
  assert.equal(m.getById(extendedId).status, "success");
  assert.equal(projectExtendedForAudience(m.getById(extendedId)).status, "in_progress");
  const lose = m.createExtended({ dc: 25, hiddenDc: true, maxFailures: 1 });
  m.recordStageResult(lose.extendedId, stage(false, { id: "x" }));
  assert.equal(projectExtendedForAudience(m.getById(lose.extendedId)).status, "in_progress");
  const cancelled = m.createExtended({ dc: 25, hiddenDc: true });
  assert.equal(projectExtendedForAudience(m.cancelExtended(cancelled.extendedId)).status, "cancelled");

  const gm = m.projectForAudience(m.getById(extendedId), { isGM: true });
  assert.equal(gm.dc, 25);
  assert.equal(gm.verdictsHidden, false);
  assert.equal(gm.successes, 2);
  assert.equal(gm.failures, 0);
  assert.equal(gm.status, "success");
  assert.deepEqual(gm.events.map((e) => e.success), [true, null, true]);

  const publicState = m.createExtended({ dc: 15 });
  const pub = projectExtendedForAudience(publicState, { isGM: false });
  assert.equal(pub.dc, 15);
  assert.equal(pub.verdictsHidden, false);
  assert.equal(pub.successes, 0);
  assert.equal(projectExtendedForAudience(null), null);
  assert.equal(m.projectForAudience(undefined), null);
});

test("projectForAudience returns a deep clone", () => {
  const m = makeManager();
  const { extendedId } = m.createExtended({ dc: 15 });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  const state = m.getById(extendedId);
  const projected = projectExtendedForAudience(state, { isGM: true });
  projected.events[0].name = "mutated";
  projected.title = "mutated";
  assert.equal(state.events[0].name, "Aldric");
  assert.notEqual(state.title, "mutated");
});

// ---------- GM flag persistence ----------

test("saveToGMFlag persists a public check fully and unsets when closed", async () => {
  const m = makeManager();
  const user = makeUser();
  const secretStorage = makeStorage();
  secretStorage.setItem(EXTENDED_SECRETS_KEY, "stale");
  const { extendedId } = m.createExtended({ title: "Fuga", dc: 20 });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  assert.equal(await m.saveToGMFlag(user, { secretStorage }), true);
  // A replacement is a single setFlag: never an unset that an F5 could interrupt.
  assert.equal(user.calls.length, 1);
  assert.deepEqual(user.calls[0].slice(0, 3), ["setFlag", MODULE_ID, "activeExtendedCheck"]);
  assert.deepEqual(user.calls[0][3], m.getActive());
  assert.deepEqual(user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY), m.getActive());
  assert.equal(secretStorage.map.size, 0, "stale secret removed");

  m.closeExtended(extendedId);
  secretStorage.setItem(EXTENDED_SECRETS_KEY, "stale");
  assert.equal(await m.saveToGMFlag(user, { secretStorage }), true);
  assert.deepEqual(user.calls[1], ["unsetFlag", MODULE_ID, "activeExtendedCheck"]);
  assert.equal(user.calls.length, 2);
  assert.equal(user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY), undefined);
  assert.equal(secretStorage.map.size, 0);

  const legacy = makeUser();
  delete legacy.unsetFlag;
  await m.saveToGMFlag(legacy);
  assert.deepEqual(legacy.calls[0], ["setFlag", MODULE_ID, "activeExtendedCheck", null]);
});

test("hidden-DC checks keep DC and verdicts out of the replicated User flag", async () => {
  const m = makeManager();
  const user = makeUser();
  const secretStorage = makeStorage();
  const { extendedId } = m.createExtended({ title: "Fuga", dc: 27, hiddenDc: true, targetSuccesses: 2 });
  m.recordStageResult(extendedId, stage(true, { id: "1", total: 30 }));
  m.recordStageResult(extendedId, { id: "2", name: "Bruna", skipped: true });
  m.recordStageResult(extendedId, stage(false, { id: "3", sessionId: "s3" }));
  const gmState = m.getActive();
  assert.equal(await m.saveToGMFlag(user, { secretStorage }), true);

  const flag = user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY);
  for (const key of ["dc", "successes", "failures"]) assert.equal(flag[key], null, key);
  for (const evt of flag.events) assert.deepEqual([evt.success, evt.total], [null, null]);
  assert.equal(flag.status, "in_progress");
  assert.equal(flag.hiddenDc, true);
  assert.equal(JSON.stringify(flag).includes("27"), false);

  const secret = JSON.parse(secretStorage.getItem(EXTENDED_SECRETS_KEY));
  assert.deepEqual(secret, {
    extendedId,
    dc: 27,
    eventVerdicts: [
      { id: "1", success: true, total: 30 },
      { id: "2", success: null, total: null },
      { id: "3", success: false, total: 8 },
    ],
    status: "in_progress",
  });

  // Round trip restores the full GM state.
  const restored = makeManager().loadFromGMFlag(user, { secretStorage });
  assert.deepEqual(restored, gmState);

  // A terminal verdict stays in the secret record only.
  m.recordStageResult(extendedId, stage(true, { id: "4" }));
  await m.saveToGMFlag(user, { secretStorage });
  assert.equal(user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY).status, "in_progress");
  assert.equal(JSON.parse(secretStorage.getItem(EXTENDED_SECRETS_KEY)).status, "success");
  assert.equal(makeManager().loadFromGMFlag(user, { secretStorage }).status, "success");

  // Without the secret record: neutral stages and no DC, without crashing.
  const neutral = makeManager().loadFromGMFlag(user, { secretStorage: makeStorage() });
  assert.equal(neutral.dc, null);
  assert.deepEqual(neutral.events.map((e) => e.success), [null, null, null, null]);
  assert.equal(neutral.successes, 0);
  assert.equal(neutral.status, "in_progress");
  // A secret of another check is ignored.
  const other = makeStorage();
  other.setItem(EXTENDED_SECRETS_KEY, JSON.stringify({ extendedId: "other", dc: 5, eventVerdicts: [{ id: "1", success: true }] }));
  assert.equal(makeManager().loadFromGMFlag(user, { secretStorage: other }).dc, null);

  // Closing clears both the flag and the secret.
  m.closeExtended(extendedId);
  await m.saveToGMFlag(user, { secretStorage });
  assert.equal(user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY), undefined);
  assert.equal(secretStorage.map.size, 0);
});

test("a hidden-DC snapshot never inherits dc/successes/failures from an earlier public flag", async () => {
  // Second user lacks unsetFlag and must fall back to setFlag(null) before writing.
  for (const user of [makeUser(), Object.assign(makeUser(), { unsetFlag: undefined })]) {
    const m = makeManager();
    const secretStorage = makeStorage();
    const pub = m.createExtended({ title: "Pública", dc: 20 });
    m.recordStageResult(pub.extendedId, stage(true, { id: "1" }));
    m.recordStageResult(pub.extendedId, stage(true, { id: "2" }));
    m.recordStageResult(pub.extendedId, stage(false, { id: "3" }));
    await m.saveToGMFlag(user, { secretStorage });
    const stored = user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY);
    assert.deepEqual([stored.dc, stored.successes, stored.failures], [20, 2, 1]);

    m.createExtended({ title: "Secreta", dc: 27, hiddenDc: true });
    await m.saveToGMFlag(user, { secretStorage });
    const flag = user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY);
    for (const key of ["dc", "successes", "failures"]) assert.equal(flag[key], null, key);
    assert.equal(flag.hiddenDc, true);
  }
});

test("GM flag persistence refuses non-GM users", async () => {
  const m = makeManager();
  m.createExtended({ dc: 20, hiddenDc: true });
  const player = makeUser({ isGM: false, flag: m.getActive() });
  assert.equal(await m.saveToGMFlag(player), false);
  assert.equal(await m.saveToGMFlag(null), false);
  assert.deepEqual(player.calls, []);
  assert.equal(makeManager().loadFromGMFlag(player), null);

  // A GM user object handled on a player client is refused as well.
  globalThis.game = { user: { isGM: false } };
  try {
    const gm = makeUser();
    assert.equal(await m.saveToGMFlag(gm), false);
    assert.deepEqual(gm.calls, []);
    assert.equal(makeManager().loadFromGMFlag(makeUser({ flag: m.getActive() })), null);
  } finally {
    delete globalThis.game;
  }
});

test("loadFromGMFlag hydrates and recomputes progress from events", async () => {
  const source = makeManager();
  const { extendedId } = source.createExtended({ title: "Escalada", dc: 18, targetSuccesses: 2 });
  source.recordStageResult(extendedId, stage(true, { id: "1" }));
  source.recordStageResult(extendedId, stage(true, { id: "2" }));
  const user = makeUser();
  await source.saveToGMFlag(user);

  // Tamper with the derived counters: they are recomputed from the log.
  const stored = user.store.get(`${MODULE_ID}.${EXTENDED_FLAG_KEY}`);
  Object.assign(stored, { successes: 0, failures: 9, status: "in_progress" });

  const m = makeManager();
  const hydrated = m.loadFromGMFlag(user);
  assert.equal(hydrated.extendedId, extendedId);
  assert.equal(hydrated.successes, 2);
  assert.equal(hydrated.failures, 0);
  assert.equal(hydrated.status, "success");
  assert.deepEqual(m.getActive(), hydrated);
  assert.equal(m.undoLastStage(extendedId).state.status, "in_progress");
});

test("loadFromGMFlag keeps a stored cancellation", () => {
  const source = makeManager();
  const { extendedId } = source.createExtended();
  source.cancelExtended(extendedId);
  const hydrated = makeManager().loadFromGMFlag(makeUser({ flag: source.getActive() }));
  assert.equal(hydrated.status, "cancelled");
});

test("loadFromGMFlag ignores missing or corrupted flags", () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const m = makeManager();
    assert.equal(m.loadFromGMFlag(makeUser()), null);
    assert.equal(m.loadFromGMFlag(makeUser({ flag: null })), null);
    const corrupt = [
      "garbage",
      { extendedId: "", events: [] , targetSuccesses: 3 },
      { extendedId: "x", events: "nope", targetSuccesses: 3 },
      { extendedId: "x", events: [], targetSuccesses: 0 },
      { extendedId: "x", events: [], targetSuccesses: 3, dc: "20" },
      { extendedId: "x", events: [], targetSuccesses: 3, status: "weird" },
      { extendedId: "x", events: [{ id: "1", success: "yes" }], targetSuccesses: 3 },
      { extendedId: "x", events: [{ id: "1" }], targetSuccesses: 3 },
      { extendedId: "x", events: [{ success: true }], targetSuccesses: 3 },
    ];
    for (const flag of corrupt) assert.equal(m.loadFromGMFlag(makeUser({ flag })), null, JSON.stringify(flag));
    assert.equal(m.getActive(), null);
  } finally {
    console.warn = warn;
  }
});

test("hydration replays the log with recordStageResult invariants and the injected clock", () => {
  const flag = {
    extendedId: "x",
    targetSuccesses: 2,
    maxFailures: 2,
    status: "cancelled",
    events: [
      { id: "1", sessionId: "s1", actorUuid: "Actor.a", success: true },
      { id: "1", success: false },
      { id: "2", sessionId: "s1", actorUuid: null, success: false },
      { id: "3", sessionId: "s1", actorUuid: "Actor.b", success: true },
      { id: "4", success: false },
      { id: "5", success: true },
    ],
  };
  const m = new ExtendedCheckManager({ now: () => 4242, idFactory: () => "gen" });
  const hydrated = m.loadFromGMFlag(makeUser({ flag }));
  assert.deepEqual(hydrated.events.map((e) => e.id), ["1", "3"], "duplicates dropped, post-terminal trimmed");
  assert.equal(hydrated.status, "success", "a reached verdict overrides a contradictory cancellation");
  assert.equal(hydrated.createdAt, 4242);
  assert.equal(hydrated.updatedAt, 4242);
  assert.ok(hydrated.events.every((e) => e.timestamp === 4242));
  const undone = m.undoLastStage("x");
  assert.equal(undone.removed.id, "3");
  assert.equal(undone.state.status, "in_progress");
  assert.equal(undone.state.successes, 1);

  const stillCancelled = makeManager().loadFromGMFlag(
    makeUser({ flag: { ...flag, events: [{ id: "1", success: true }] } }),
  );
  assert.equal(stillCancelled.status, "cancelled");
});

test("generated stage ids never collide with the log", () => {
  const ids = ["dup", "dup", "dup", "fresh"];
  const m = new ExtendedCheckManager({ idFactory: () => ids.shift() ?? "dup" });
  const { extendedId } = m.createExtended({ extendedId: "x", targetSuccesses: 9 });
  m.recordStageResult(extendedId, stage(true));
  const r = m.recordStageResult(extendedId, stage(true));
  assert.deepEqual(r.state.events.map((e) => e.id), ["dup", "fresh"]);
  assert.throws(() => m.recordStageResult(extendedId, stage(true)), (err) => err.code === "ID_COLLISION");
  assert.equal(m.getById(extendedId).events.length, 2);
});

// ---------- Tracker view model ----------

function trackerState(overrides = {}) {
  const m = makeManager();
  const { extendedId } = m.createExtended({ title: "Ritual", dc: 25, hiddenDc: true, targetSuccesses: 3, ...overrides });
  return { m, extendedId };
}

test("tracker module imports without Foundry and builds a pure view model", () => {
  assert.equal(typeof bare.FatecastExtendedTrackerApp, "function");
  assert.equal(bare.buildExtendedTrackerContext(null), null);

  const { m, extendedId } = trackerState();
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  m.recordStageResult(extendedId, { id: "2", name: "Bruna", label: "Misticismo", skipped: true });
  m.recordStageResult(extendedId, stage(false, { id: "3", total: 9 }));
  const state = m.getById(extendedId);

  const ctx = bare.buildExtendedTrackerContext(projectExtendedForAudience(state, { isGM: false }), { isGM: false });
  assert.equal(ctx.verdictsHidden, true);
  assert.equal(ctx.summary, "Etapas: 2 · CD Oculta");
  assert.equal(ctx.hiddenProgressLabel, "Progresso oculto pelo Mestre · 2 etapa(s) registrada(s)");
  assert.equal(ctx.useNumericProgress, true);
  assert.deepEqual(ctx.successPips, []);
  assert.deepEqual(ctx.failurePips, []);
  assert.equal(ctx.successCount, null);
  assert.deepEqual(ctx.stages.map((s) => s.outcome), ["recorded", "skipped", "recorded"]);
  assert.equal(ctx.stages[2].total, "—", "hidden-DC totals are never shown to players");
  assert.equal(ctx.stages[1].label, "Misticismo");
  assert.equal(ctx.dcBadge, null, "hidden DC never shown to players");
  assert.equal(ctx.controls, null, "no GM controls for players");
  assert.equal(ctx.banner, null);
  assert.equal(ctx.terminal, false);

  // Even an unprojected hidden-DC state never shows the DC nor verdicts to a player.
  const raw = bare.buildExtendedTrackerContext(state, { isGM: false });
  assert.equal(raw.dcBadge, null);
  assert.equal(raw.verdictsHidden, true);
  assert.ok(raw.stages.every((s) => s.outcome !== "success" && s.outcome !== "failure"));
  assert.ok(raw.stages.every((s) => s.total === "—"));

  const gm = bare.buildExtendedTrackerContext(projectExtendedForAudience(state, { isGM: true }), { isGM: true });
  assert.equal(gm.verdictsHidden, false);
  assert.equal(gm.summary, "Sucessos 1/3 · Falhas 1/3");
  assert.deepEqual(gm.successPips.map((p) => p.filled), [true, false, false]);
  assert.deepEqual(gm.failurePips.map((p) => p.filled), [true, false, false]);
  assert.deepEqual(gm.stages.map((s) => s.outcome), ["success", "skipped", "failure"]);
  assert.equal(gm.dcBadge.value, 25);
  assert.equal(gm.dcBadge.sealed, true);
  assert.equal(gm.dcBadge.label, "CD 25 (oculta)");
  assert.equal(gm.controls.next.label, "Próxima Etapa");
  assert.equal(gm.controls.next.disabled, false);
  assert.equal(gm.controls.undo.disabled, false);
  assert.equal(gm.controls.close.label, "Encerrar");

  const publicCtx = bare.buildExtendedTrackerContext({ ...state, hiddenDc: false, dc: 15 }, { isGM: false });
  assert.equal(publicCtx.dcBadge.label, "CD 15");
  assert.equal(publicCtx.summary, "Sucessos 1/3 · Falhas 1/3");
});

test("tracker view model: hidden verdicts never show terminal success/failure banners", () => {
  const { m, extendedId } = trackerState({ targetSuccesses: 1 });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  const won = bare.buildExtendedTrackerContext(projectExtendedForAudience(m.getById(extendedId)));
  assert.equal(won.status, "in_progress");
  assert.equal(won.banner, null);
  assert.equal(won.terminal, false);

  const cancelled = trackerState();
  const ctx = bare.buildExtendedTrackerContext(projectExtendedForAudience(cancelled.m.cancelExtended(cancelled.extendedId)));
  assert.equal(ctx.banner.kind, "cancelled");
});

test("tracker view model bounds rendered pips", () => {
  const { m, extendedId } = trackerState({ hiddenDc: false, targetSuccesses: 100000, maxFailures: 100000 });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  const ctx = bare.buildExtendedTrackerContext(m.getById(extendedId), { isGM: true });
  assert.equal(ctx.useNumericProgress, true);
  assert.deepEqual(ctx.successPips, []);
  assert.deepEqual(ctx.failurePips, []);
  assert.equal(ctx.successCount, "1/100000");

  const edge = trackerState({ hiddenDc: false, targetSuccesses: bare.MAX_RENDERED_PIPS, maxFailures: 21 });
  const edgeCtx = bare.buildExtendedTrackerContext(edge.m.getById(edge.extendedId), { isGM: true });
  assert.equal(bare.MAX_RENDERED_PIPS, 20);
  assert.equal(edgeCtx.useNumericProgress, true);

  const small = trackerState({ hiddenDc: false, targetSuccesses: 20, maxFailures: 20 });
  const smallCtx = bare.buildExtendedTrackerContext(small.m.getById(small.extendedId), { isGM: true });
  assert.equal(smallCtx.useNumericProgress, false);
  assert.equal(smallCtx.successPips.length, 20);
  const pill = bare.buildExtendedTrackerContext(small.m.getById(small.extendedId), { isGM: true, minimized: true });
  assert.equal(pill.useNumericProgress, true);
  assert.deepEqual(pill.successPips, []);
});

test("tracker view model: GM control states and terminal banners", () => {
  const { m, extendedId } = trackerState({ targetSuccesses: 1 });
  let ctx = bare.buildExtendedTrackerContext(m.getById(extendedId), { isGM: true });
  assert.equal(ctx.controls.undo.disabled, true, "nothing to undo");
  assert.equal(ctx.hasStages, false);

  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  ctx = bare.buildExtendedTrackerContext(m.getById(extendedId), { isGM: true });
  assert.equal(ctx.banner.kind, "success");
  assert.equal(ctx.controls.next.disabled, true);
  assert.equal(ctx.controls.undo.disabled, false);

  const lose = trackerState({ maxFailures: 1 });
  lose.m.recordStageResult(lose.extendedId, stage(false, { id: "1" }));
  assert.equal(bare.buildExtendedTrackerContext(lose.m.getById(lose.extendedId), { isGM: true }).banner.kind, "failure");

  const cancelled = trackerState();
  cancelled.m.recordStageResult(cancelled.extendedId, stage(true, { id: "1" }));
  cancelled.m.cancelExtended(cancelled.extendedId);
  ctx = bare.buildExtendedTrackerContext(cancelled.m.getById(cancelled.extendedId), { isGM: true });
  assert.equal(ctx.banner.kind, "cancelled");
  assert.equal(ctx.controls.next.disabled, true);
  assert.equal(ctx.controls.undo.disabled, true);
  assert.equal(ctx.controls.close.disabled, false);
});

test("tracker view model uses localized strings when available", () => {
  const { m, extendedId } = trackerState({ hiddenDc: false });
  const ctx = bare.buildExtendedTrackerContext(m.getById(extendedId), {
    minimized: true,
    localize: (key) => ({ "FATECAST.Chat.Group.Passed": "Successes", "FATECAST.Chat.Group.Failed": "Failures" })[key] ?? key,
  });
  assert.equal(ctx.summary, "Successes 0/3 · Failures 0/3");
  assert.equal(ctx.minimized, true);
  assert.equal(ctx.toggleLabel, "Restaurar");
});

// ---------- Tracker singleton ----------

test("syncExtendedTracker creates, updates, preserves minimize and closes the singleton", async () => {
  const { m, extendedId } = trackerState();
  const calls = [];
  const callbacks = {
    isGM: true,
    onRequestNextStage: (s) => calls.push(["next", s.extendedId]),
    onUndoLastStage: (s) => calls.push(["undo", s.extendedId]),
    onCloseExtended: (s) => calls.push(["close", s.extendedId]),
  };
  const app = await tracker.syncExtendedTracker(m.getById(extendedId), callbacks);
  assert.ok(app instanceof tracker.FatecastExtendedTrackerApp);
  assert.equal(tracker.getExtendedTracker(), app);
  assert.equal(app.rendered, true);
  assert.equal(app.lastContext.isGM, true);

  const { actions } = tracker.FatecastExtendedTrackerApp.DEFAULT_OPTIONS;
  await actions.toggleMinimize.call(app);
  assert.equal(app.isPillMinimized, true);
  assert.equal(app.minimized, false, "native ApplicationV2#minimized is not shadowed");
  assert.equal(Object.hasOwn(app, "minimized"), false);
  assert.equal(Object.hasOwn(tracker.FatecastExtendedTrackerApp.prototype, "minimized"), false);
  assert.equal(app.lastContext.minimized, true);

  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  assert.equal(await tracker.syncExtendedTracker(m.getById(extendedId), callbacks), app, "same singleton");
  assert.equal(app.isPillMinimized, true, "pill state survives updates");
  assert.equal(app.lastContext.summary, "Sucessos 1/3 · Falhas 0/3");

  await actions.nextStage.call(app);
  await actions.undoStage.call(app);
  await actions.closeExtended.call(app);
  assert.deepEqual(calls, [["next", extendedId], ["undo", extendedId], ["close", extendedId]]);

  // Terminal state: "Próxima Etapa" is inert.
  m.cancelExtended(extendedId);
  await tracker.syncExtendedTracker(m.getById(extendedId), callbacks);
  calls.length = 0;
  await actions.nextStage.call(app);
  await actions.undoStage.call(app);
  assert.deepEqual(calls, []);

  // A different extended check starts expanded.
  const other = m.createExtended({ title: "Outro" });
  await tracker.syncExtendedTracker(other, callbacks);
  assert.equal(app.isPillMinimized, false);

  await tracker.syncExtendedTracker(null);
  assert.equal(app.closeCount, 1);
  assert.equal(tracker.getExtendedTracker(), null);
});

test("player trackers never invoke GM callbacks; closeExtendedTracker cleans up", async () => {
  const { m, extendedId } = trackerState();
  const calls = [];
  const app = await tracker.syncExtendedTracker(projectExtendedForAudience(m.getById(extendedId)), {
    isGM: false,
    onCloseExtended: () => calls.push("close"),
  });
  assert.equal(app.lastContext.controls, null);
  assert.equal(app.lastContext.dcBadge, null);
  await tracker.FatecastExtendedTrackerApp.DEFAULT_OPTIONS.actions.closeExtended.call(app);
  assert.deepEqual(calls, []);

  await tracker.closeExtendedTracker();
  assert.equal(app.rendered, false);
  assert.equal(tracker.getExtendedTracker(), null);
  await tracker.closeExtendedTracker();
});

test("overlapping GM actions are ignored while a callback is in flight", async () => {
  const { m, extendedId } = trackerState();
  const gate = deferred();
  const calls = [];
  const app = await tracker.syncExtendedTracker(m.getById(extendedId), {
    isGM: true,
    onRequestNextStage: async () => {
      calls.push("next");
      await gate.promise;
    },
    onUndoLastStage: () => calls.push("undo"),
    onCloseExtended: () => calls.push("close"),
  });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  await tracker.syncExtendedTracker(m.getById(extendedId), { isGM: true });
  const { actions } = tracker.FatecastExtendedTrackerApp.DEFAULT_OPTIONS;
  const first = actions.nextStage.call(app);
  assert.equal(app.isActionPending, true);
  await actions.nextStage.call(app);
  await actions.undoStage.call(app);
  await actions.closeExtended.call(app);
  assert.deepEqual(calls, ["next"]);
  gate.resolve();
  await first;
  assert.equal(app.isActionPending, false);
  await actions.undoStage.call(app);
  assert.deepEqual(calls, ["next", "undo"]);

  // A throwing callback releases the guard too.
  const error = console.error;
  console.error = () => {};
  try {
    await tracker.syncExtendedTracker(m.getById(extendedId), { isGM: true, onUndoLastStage: () => { throw new Error("boom"); } });
    await actions.undoStage.call(app);
    assert.equal(app.isActionPending, false);
  } finally {
    console.error = error;
  }
  await tracker.closeExtendedTracker();
});

test("state-only syncExtendedTracker updates keep the callbacks of the same check", async () => {
  const { m, extendedId } = trackerState();
  const calls = [];
  const app = await tracker.syncExtendedTracker(m.getById(extendedId), {
    isGM: true,
    onRequestNextStage: (s) => calls.push(s.events.length),
  });
  m.recordStageResult(extendedId, stage(true, { id: "1" }));
  await tracker.syncExtendedTracker(m.getById(extendedId));
  assert.equal(app.isGM, true);
  await tracker.FatecastExtendedTrackerApp.DEFAULT_OPTIONS.actions.nextStage.call(app);
  assert.deepEqual(calls, [1]);

  // A different check never inherits them.
  await tracker.syncExtendedTracker(m.createExtended({ title: "B" }), { isGM: true });
  await tracker.FatecastExtendedTrackerApp.DEFAULT_OPTIONS.actions.nextStage.call(app);
  assert.deepEqual(calls, [1]);
  await tracker.closeExtendedTracker();
});

test("closeExtendedTracker({ extendedId }) never closes a newer check; closed apps never re-render", async () => {
  const m = makeManager();
  const a = m.createExtended({ title: "A" });
  const b = m.createExtended({ title: "B" });
  const app = await tracker.syncExtendedTracker(a, { isGM: true });
  await tracker.syncExtendedTracker(b, { isGM: true });
  assert.equal(await tracker.closeExtendedTracker({ extendedId: a.extendedId }), false);
  assert.equal(tracker.getExtendedTracker(), app);
  assert.equal(app.rendered, true);

  assert.equal(await tracker.closeExtendedTracker({ extendedId: b.extendedId }), true);
  assert.equal(tracker.getExtendedTracker(), null);
  assert.equal(app.closeCount, 1);
  assert.equal(app.isClosing, true);
  const renders = app.renders.length;
  await tracker.FatecastExtendedTrackerApp.DEFAULT_OPTIONS.actions.toggleMinimize.call(app);
  await app.refresh();
  await app.close();
  assert.equal(app.renders.length, renders, "no render after close");
  assert.equal(app.closeCount, 1);

  // A failing teardown still clears the singleton without an unhandled rejection.
  const warn = console.warn;
  console.warn = () => {};
  try {
    const broken = await tracker.syncExtendedTracker(a, { isGM: true });
    assert.notEqual(broken, app);
    broken._onClose = () => {
      throw new Error("teardown");
    };
    assert.equal(await tracker.closeExtendedTracker(), true);
    assert.equal(tracker.getExtendedTracker(), null);
  } finally {
    console.warn = warn;
  }
});

test("syncExtendedTracker waits for a direct close() teardown before rendering a replacement", async () => {
  const m = makeManager();
  const a = m.createExtended({ title: "A" });
  const b = m.createExtended({ title: "B" });
  const first = await tracker.syncExtendedTracker(a, { isGM: true });
  const gate = deferred();
  first.closeGate = gate.promise;
  const closing = first.close();
  assert.equal(first.closingPromise, closing);

  let settled = false;
  const replacement = tracker.syncExtendedTracker(b, { isGM: true }).then((app) => {
    settled = true;
    return app;
  });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(settled, false, "replacement waits for the in-flight close");
  assert.equal(tracker.getExtendedTracker(), first);
  assert.equal(first.closeCount, 0);

  gate.resolve();
  await closing;
  const second = await replacement;
  assert.notEqual(second, first);
  assert.equal(first.closeCount, 1);
  assert.equal(first.rendered, false);
  assert.equal(second.rendered, true);
  assert.equal(second.extendedState.extendedId, b.extendedId);
  assert.equal(tracker.getExtendedTracker(), second);
  await tracker.closeExtendedTracker();
});
