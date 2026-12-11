// Regression tests for the Wave 2 adversarial review fixes (hidden Extended links, atomic stage
// batches, flag persistence ordering, opposed round stamping and opposed side slots).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHECK_MODES, MODULE_ID, NAT20_RULES, PARTICIPANT_ROLES, SESSION_PHASES, SOCKET_NAME } from "../scripts/constants.mjs";
import { EXTENDED_FLAG_KEY, ExtendedCheckManager, projectExtendedForAudience } from "../scripts/extended.mjs";
import { GM_ACTIONS, SessionManager } from "../scripts/session.mjs";
import { parseOpposedRound, sameTargetDocument, validateOpposedParticipants } from "../scripts/opposed.mjs";
import { freshPrefillReset, isHiddenDcLocked, resolveOpposedSlots } from "../scripts/apps/requester-rules.mjs";
// Own file so the transport singleton (and its Extended Check manager) is fresh.
import * as transport from "../scripts/socket.mjs";

const A = PARTICIPANT_ROLES.SIDE_A;
const B = PARTICIPANT_ROLES.SIDE_B;

function makeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

/** GM user whose setFlag merges like Foundry and logs every call (optionally failing). */
function makeGM({ log = [] } = {}) {
  const store = new Map();
  const gm = {
    id: "gm1",
    isGM: true,
    store,
    log,
    failWrites: false,
    getFlag: (scope, key) => store.get(`${scope}.${key}`),
    async setFlag(scope, key, value) {
      await new Promise((r) => setTimeout(r, 1));
      if (gm.failWrites) throw new Error("disk full");
      log.push("setFlag");
      const prior = store.get(`${scope}.${key}`);
      const merge = prior && typeof prior === "object" && value && typeof value === "object";
      store.set(`${scope}.${key}`, merge ? { ...prior, ...structuredClone(value) } : structuredClone(value));
    },
    async unsetFlag(scope, key) {
      log.push("unsetFlag");
      store.delete(`${scope}.${key}`);
    },
  };
  return gm;
}

/** Runs `fn` as the active GM with a capturing socket; restores the globals afterwards. */
async function asActiveGM(fn) {
  const saved = { game: globalThis.game, CONFIG: globalThis.CONFIG, localStorage: globalThis.localStorage };
  const log = [];
  const gm = makeGM({ log });
  const emitted = [];
  globalThis.CONFIG = {};
  Object.defineProperty(globalThis, "localStorage", { value: makeStorage(), configurable: true, writable: true });
  globalThis.game = {
    user: gm,
    users: { activeGM: gm },
    world: { id: "w-hardening" },
    socket: {
      on: () => {},
      emit: (name, msg) => {
        log.push(`emit:${msg.type}`);
        emitted.push([name, msg]);
      },
    },
    settings: { get: () => undefined },
  };
  try {
    transport.initTransport();
    return await fn({ gm, log, emitted });
  } finally {
    const active = transport.getExtendedManager().getActive();
    if (active) transport.getExtendedManager().closeExtended(active.extendedId);
    globalThis.game = saved.game;
    globalThis.CONFIG = saved.CONFIG;
    if (saved.localStorage === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", { value: saved.localStorage, configurable: true, writable: true });
  }
}

const rolled = (id, success, total, rolledAtSeq) => ({
  id,
  name: id.toUpperCase(),
  actorUuid: `Actor.${id}`,
  status: "rolled",
  total,
  success,
  rolledAtSeq,
});

function stageSession(extendedId, participants, overrides = {}) {
  return {
    sessionId: "stage-h",
    mode: CHECK_MODES.INDIVIDUAL,
    phase: SESSION_PHASES.RESOLVED,
    title: "Ritual",
    skillKey: "mist",
    extendedId,
    participants,
    ...overrides,
  };
}

// ---------- HIGH #1: linked stages of a hidden Extended Check ----------

test("a linked stage of a hidden-DC Extended Check is always hidden; stale or finished links are refused", async () => {
  await asActiveGM(async () => {
    const hidden = await transport.startExtendedCheck({ title: "Ritual", dc: 25, hiddenDc: true });
    const linked = transport.enforceExtendedLink({ mode: CHECK_MODES.INDIVIDUAL, dc: 25, hiddenDc: false, extendedId: ` ${hidden.extendedId} ` });
    assert.equal(linked.hiddenDc, true, "the caller can never publish the hidden DC of a linked stage");
    assert.equal(linked.extendedId, hidden.extendedId);

    // Modes that never feed an Extended Check drop the link instead of validating it.
    assert.equal("extendedId" in transport.enforceExtendedLink({ mode: CHECK_MODES.OPPOSED, extendedId: "nope" }), false);
    assert.equal(transport.enforceExtendedLink({ mode: CHECK_MODES.INDIVIDUAL, hiddenDc: false }).hiddenDc, false);

    assert.throws(() => transport.enforceExtendedLink({ mode: CHECK_MODES.INDIVIDUAL, extendedId: "stale" }), {
      code: "EXTENDED_NOT_ACTIVE",
    });

    // A finished check (threshold reached) cannot receive new stages.
    const quick = await transport.startExtendedCheck({ title: "Q", dc: 10, targetSuccesses: 1 });
    await transport.recordExtendedStage(quick.extendedId, { id: "q1", sessionId: "s", actorUuid: "Actor.q", success: true, total: 15 });
    assert.throws(() => transport.enforceExtendedLink({ mode: CHECK_MODES.INDIVIDUAL, extendedId: quick.extendedId }), {
      code: "EXTENDED_NOT_ACTIVE",
    });

    // A closed check is stale too.
    await transport.closeExtendedCheck(quick.extendedId);
    await assert.rejects(
      transport.startSession({
        mode: CHECK_MODES.INDIVIDUAL,
        skillKey: "atle",
        extendedId: quick.extendedId,
        participants: [{ id: "p", actorUuid: "Actor.p" }],
      }),
      { code: "EXTENDED_NOT_ACTIVE" },
    );
  });
});

test("Requester drafts: a fresh prefill resets the stale link and DC; a hidden link locks hiddenDc", () => {
  assert.equal(freshPrefillReset({}), null, "a plain reopen keeps the draft");
  assert.equal(freshPrefillReset(null), null);
  assert.deepEqual(freshPrefillReset({ skillKey: "atle" }), {
    extendedId: null,
    extendedHiddenDc: false,
    hiddenDc: false,
    dc: null,
    dcInvalid: false,
    altAttribute: null,
  });

  const linked = { mode: CHECK_MODES.INDIVIDUAL, extendedId: "e1", extendedHiddenDc: true };
  assert.equal(isHiddenDcLocked(linked), true);
  assert.equal(isHiddenDcLocked({ ...linked, extendedId: null }), false, "unlinking releases the lock");
  assert.equal(isHiddenDcLocked({ ...linked, extendedHiddenDc: false }), false);
  assert.equal(isHiddenDcLocked({ ...linked, mode: CHECK_MODES.OPPOSED }), false);
});

// ---------- HIGH #2: hidden verdicts and batch atomicity ----------

test("a hidden Extended batch is recorded whole: player history never reveals where the threshold was crossed", () => {
  let n = 0;
  const m = new ExtendedCheckManager({ now: () => 1000, idFactory: () => `id-${++n}` });
  const crossing = m.createExtended({ dc: 20, hiddenDc: true, targetSuccesses: 1 });
  const entries = (sessionId, verdicts) =>
    verdicts.map((success, i) => ({ id: `${sessionId}:${i}`, sessionId, actorUuid: `Actor.${i}`, success, total: success ? 24 : 9 }));

  // The first entry crosses the secret threshold; the rest of the batch is still logged.
  const result = m.recordStageBatch(crossing.extendedId, entries("s1", [true, false, true]));
  assert.equal(result.recorded, true);
  assert.deepEqual(result.results.map((r) => r.recorded), [true, true, true]);
  assert.equal(result.state.status, "success");
  assert.equal(result.state.successes, 1, "progress still freezes at the first threshold");

  const open = m.createExtended({ dc: 20, hiddenDc: true, targetSuccesses: 5, maxFailures: 5 });
  m.recordStageBatch(open.extendedId, entries("s1", [false, false, false]));

  const crossed = projectExtendedForAudience(m.getById(crossing.extendedId), { isGM: false });
  const notCrossed = projectExtendedForAudience(m.getById(open.extendedId), { isGM: false });
  assert.equal(crossed.events.length, notCrossed.events.length, "same public entry count either way");
  assert.equal(crossed.status, notCrossed.status);
  for (const evt of [...crossed.events, ...notCrossed.events]) {
    assert.equal("total" in evt, false, "no total narrows the hidden DC");
    assert.equal("success" in evt, false, "no verdict");
  }
  // The GM keeps everything.
  const gm = projectExtendedForAudience(m.getById(crossing.extendedId), { isGM: true });
  assert.deepEqual(gm.events.map((e) => e.total), [24, 9, 24]);

  // Nothing is appended once terminal; a replayed batch is a duplicate.
  assert.equal(m.recordStageBatch(crossing.extendedId, entries("s2", [true])).results[0].reason, "terminal");
  assert.deepEqual(m.recordStageBatch(open.extendedId, entries("s1", [true])).results.map((r) => r.reason), ["duplicate"]);
});

test("F5 hydration keeps the whole batch that crossed a hidden threshold, with GM totals", async () => {
  const user = makeGM();
  const secretStorage = makeStorage();
  const m = new ExtendedCheckManager({ now: () => 1000 });
  const { extendedId } = m.createExtended({ dc: 20, hiddenDc: true, targetSuccesses: 1 });
  m.recordStageBatch(extendedId, [
    { id: "a", sessionId: "s1", actorUuid: "Actor.a", success: true, total: 22 },
    { id: "b", sessionId: "s1", actorUuid: "Actor.b", success: false, total: 7 },
  ]);
  await m.saveToGMFlag(user, { secretStorage });
  const flag = user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY);
  assert.deepEqual(flag.events.map((e) => [e.total, e.success]), [[null, null], [null, null]]);

  const restored = new ExtendedCheckManager({ now: () => 2000 }).loadFromGMFlag(user, { secretStorage });
  assert.deepEqual(restored.events.map((e) => [e.id, e.total, e.success]), [["a", 22, true], ["b", 7, false]]);
  assert.equal(restored.status, "success");
});

// ---------- HIGH #3: persistence ordering and atomic auto-record ----------

test("a replacement snapshot is one setFlag write (never unset first); only a close unsets", async () => {
  const user = makeGM();
  const m = new ExtendedCheckManager();
  m.createExtended({ title: "Pública", dc: 15 });
  await m.saveToGMFlag(user, { secretStorage: makeStorage() });
  m.createExtended({ title: "Secreta", dc: 30, hiddenDc: true });
  await m.saveToGMFlag(user, { secretStorage: makeStorage() });
  assert.deepEqual(user.log, ["setFlag", "setFlag"]);
  const flag = user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY);
  assert.equal(flag.title, "Secreta");
  assert.equal(flag.dc, null, "the merged write never keeps the earlier public DC");
  m.closeExtended(m.getActive().extendedId);
  await m.saveToGMFlag(user, { secretStorage: makeStorage() });
  assert.deepEqual(user.log, ["setFlag", "setFlag", "unsetFlag"]);
});

test("extended mutations persist before broadcasting and surface failed writes", async () => {
  await asActiveGM(async ({ gm, log }) => {
    const started = await transport.startExtendedCheck({ title: "T", dc: 15 });
    assert.deepEqual(log, ["setFlag", "emit:extended_update"], "the notice follows the completed write");

    log.length = 0;
    gm.failWrites = true;
    await assert.rejects(
      transport.recordExtendedStage(started.extendedId, { id: "x", sessionId: "s", actorUuid: "Actor.x", success: true }),
      { code: "EXTENDED_PERSIST_FAILED" },
    );
    await assert.rejects(transport.undoExtendedStage(started.extendedId), { code: "EXTENDED_PERSIST_FAILED" });
    gm.failWrites = false;
    // The chain recovers for the next snapshot.
    assert.equal((await transport.undoExtendedStage(started.extendedId)).undone, false);
    await transport.closeExtendedCheck(started.extendedId);
    assert.equal(gm.store.has(`${MODULE_ID}.${EXTENDED_FLAG_KEY}`), false);
  });
});

test("auto-record writes a resolved batch once, in roll order, with one flag write and one notice", async () => {
  await asActiveGM(async ({ gm, log, emitted }) => {
    const { extendedId } = await transport.startExtendedCheck({ title: "Duelo", dc: 15, targetSuccesses: 1, maxFailures: 1 });
    log.length = 0;
    emitted.length = 0;
    // Listed success-first, but the failure was rolled first: the failure ends the check.
    const session = stageSession(extendedId, [rolled("win", true, 20, 5), rolled("lose", false, 3, 3), rolled("late", true, 18, 7)]);
    assert.deepEqual(transport.buildExtendedStageEntries(session).map((e) => e.actorUuid), ["Actor.lose", "Actor.win", "Actor.late"]);

    const results = await transport.autoRecordExtendedSession(session);
    assert.deepEqual(results.map((r) => r.recorded), [true, true, true]);
    assert.deepEqual(log, ["setFlag", "emit:extended_update"]);
    const gmView = (await transport.getActiveExtended()).extended;
    assert.equal(gmView.status, "failure");
    assert.equal(gmView.events.length, 3);
    assert.deepEqual(gm.getFlag(MODULE_ID, EXTENDED_FLAG_KEY).events.map((e) => e.actorUuid), ["Actor.lose", "Actor.win", "Actor.late"]);

    assert.deepEqual(await transport.autoRecordExtendedSession(structuredClone(session)), []);
    assert.equal(emitted.filter(([name]) => name === SOCKET_NAME).length, 1);
  });
});

// ---------- MEDIUM #10: stale opposed rounds ----------

function opposedManager() {
  let n = 0;
  return new SessionManager({
    rollEvaluator: async () => ({ total: 10, natural: 10, baseModifier: 0, formula: "1d20" }),
    idGenerator: () => `h-${++n}`,
    now: () => 1000,
    getNat20Rule: () => NAT20_RULES.AUTO_SUCCESS_FAILURE,
  });
}

test("opposed intents must carry the current round: missing, malformed and stale rounds are refused", async () => {
  const manager = opposedManager();
  const s = manager.createSession({
    mode: CHECK_MODES.OPPOSED,
    skillKey: "atle",
    participants: [{ id: "a", actorUuid: "Actor.a", role: A }, { id: "b", actorUuid: "Actor.b", role: B }],
  });
  const roll = (participantId, options) => manager.submitRoll({ sessionId: s.sessionId, participantId, userId: "u", options });
  for (const options of [{}, { opposedRound: 0 }, { opposedRound: "1" }, { opposedRound: 1.5 }, { opposedRound: 2 }]) {
    await assert.rejects(roll("a", options), { code: "WRONG_PHASE" }, JSON.stringify(options));
  }
  await assert.rejects(
    manager.gmAction({ sessionId: s.sessionId, action: GM_ACTIONS.ROLL_FOR, participantId: "a", options: {} }),
    { code: "WRONG_PHASE" },
  );
  await roll("a", { opposedRound: 1 });
  await roll("b", { opposedRound: 1 });
  assert.equal(s.phase, SESSION_PHASES.AWAITING_TIEBREAKER);

  for (const action of [GM_ACTIONS.NEXT_OPPOSED_ROUND, GM_ACTIONS.RESOLVE_OPPOSED_TIE]) {
    await assert.rejects(manager.gmAction({ sessionId: s.sessionId, action, options: { winner: "a" } }), { code: "WRONG_PHASE" });
  }
  await manager.gmAction({ sessionId: s.sessionId, action: GM_ACTIONS.NEXT_OPPOSED_ROUND, options: { opposedRound: 1 } });
  assert.equal(s.opposedRound, 2);
  // A skip may still omit the round (only a sent round is checked).
  await manager.gmAction({ sessionId: s.sessionId, action: GM_ACTIONS.SKIP, participantId: "a" });
  await assert.rejects(
    manager.gmAction({ sessionId: s.sessionId, action: GM_ACTIONS.SKIP, participantId: "b", options: { opposedRound: 1 } }),
    { code: "WRONG_PHASE" },
  );

  // Non-opposed sessions never need a round.
  const solo = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, skillKey: "atle", participants: [{ id: "c", actorUuid: "Actor.c" }] });
  await manager.submitRoll({ sessionId: solo.sessionId, participantId: "c", userId: "u" });
});

test("popup controls are stamped with their opposed round and parsed strictly", () => {
  assert.equal(parseOpposedRound("3"), 3);
  assert.equal(parseOpposedRound(2), 2);
  for (const value of ["", " ", "0", "-1", "1.5", "x", null, undefined, 0]) assert.equal(parseOpposedRound(value), null, String(value));

  const gmbar = readFileSync(new URL("../templates/popup-gmbar.hbs", import.meta.url), "utf8");
  for (const action of ["gmSkip", "gmRollFor", "gmNextOpposedRound", "gmResolveOpposedTie"]) {
    const buttons = gmbar.match(new RegExp(`<button[^>]*data-action="${action}"[^>]*>`, "g")) ?? [];
    assert.ok(buttons.length > 0, action);
    for (const tag of buttons) assert.match(tag, /data-opposed-round="\{\{opposedRound\}\}"/, action);
  }
  const popup = readFileSync(new URL("../templates/roll-popup.hbs", import.meta.url), "utf8");
  const controls = popup.match(/<button[^>]*data-action="(roll|gmRollFor|gmSkip)"[^>]*>/g) ?? [];
  assert.ok(controls.length >= 5);
  for (const tag of controls) assert.match(tag, /data-opposed-round="\{\{@root\.opposedRound\}\}"/);
});

// ---------- MEDIUM #12: opposed side slots ----------

test("opposed slots: an explicit Side B never lands on Side A and fallbacks exclude the other side", () => {
  assert.deepEqual(resolveOpposedSlots({ explicitB: "x", base: ["x", "y"] }), { sideAId: "y", sideBId: "x" });
  assert.deepEqual(resolveOpposedSlots({ explicitB: "x", base: ["x"] }), { sideAId: null, sideBId: "x" });
  assert.deepEqual(resolveOpposedSlots({ explicitA: "y", base: ["y", "z"] }), { sideAId: "y", sideBId: "z" });
  assert.deepEqual(resolveOpposedSlots({ explicitA: "a", explicitB: "b", base: ["c"] }), { sideAId: "a", sideBId: "b" });
  assert.deepEqual(resolveOpposedSlots({ explicitA: "a", explicitB: "a", base: ["a", "c"] }), { sideAId: "a", sideBId: "c" });
  assert.deepEqual(resolveOpposedSlots({ base: ["p", "q", "r"] }), { sideAId: "p", sideBId: "q" });
  assert.deepEqual(resolveOpposedSlots(), { sideAId: null, sideBId: null });
});

test("opposed sides can never reference the same canonical target document", () => {
  const side = (id, role, extra) => ({ id, role, ...extra });
  assert.equal(sameTargetDocument({ tokenUuid: "Scene.s.Token.t" }, { tokenUuid: "Scene.s.Token.t" }), true);
  // Two unlinked tokens of one actor are distinct targets.
  assert.equal(sameTargetDocument({ actorUuid: "Actor.g", tokenUuid: "T.1" }, { actorUuid: "Actor.g", tokenUuid: "T.2" }), false);
  assert.equal(sameTargetDocument({ actorUuid: "Actor.g", tokenUuid: "T.1" }, { actorUuid: "Actor.g" }), true);
  assert.equal(sameTargetDocument({ actorUuid: "Actor.a" }, { actorUuid: "Actor.b" }), false);
  assert.equal(sameTargetDocument({}, {}), false);

  const dup = validateOpposedParticipants([side("a", A, { actorUuid: "Actor.x" }), side("b", B, { actorUuid: "Actor.x" })]);
  assert.equal(dup.valid, false);
  assert.throws(
    () =>
      opposedManager().createSession({
        mode: CHECK_MODES.OPPOSED,
        skillKey: "atle",
        participants: [side("t1", A, { actorUuid: "Actor.x", tokenUuid: "T.9" }), side("t2", B, { actorUuid: "Actor.x", tokenUuid: "T.9" })],
      }),
    { code: "INVALID_PARTICIPANTS" },
  );
});
