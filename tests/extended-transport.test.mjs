import test from "node:test";
import assert from "node:assert/strict";
import { CHECK_MODES, MODULE_ID, PARTICIPANT_ROLES, SESSION_PHASES, SOCKET_NAME } from "../scripts/constants.mjs";
import { EXTENDED_FLAG_KEY } from "../scripts/extended.mjs";
// Own file so the transport singleton (and its Extended Check manager) is fresh.
import * as transport from "../scripts/socket.mjs";

// initTransport registers once per process, so the socket handler is captured for every test.
const socketHandlers = {};

function makeGM() {
  const store = new Map();
  return {
    id: "gm1",
    isGM: true,
    store,
    getFlag: (scope, key) => store.get(`${scope}.${key}`),
    async setFlag(scope, key, value) {
      store.set(`${scope}.${key}`, structuredClone(value));
    },
    async unsetFlag(scope, key) {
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

function stageSession(extendedId, overrides = {}) {
  return {
    sessionId: "stage1",
    mode: CHECK_MODES.INDIVIDUAL,
    phase: SESSION_PHASES.RESOLVED,
    title: "Escalar a muralha",
    skillKey: "atle",
    extendedId,
    participants: [
      { id: "p1", name: "Aria", actorUuid: "Actor.aria", status: "rolled", total: 22, success: true },
      { id: "p2", name: "Bruno", actorUuid: "Actor.bruno", status: "rolled", total: 9, success: false },
    ],
    ...overrides,
  };
}

test("extended transport: flag persistence, id-only socket notices, confidential queries, idempotent auto-record, F5 hydrate and close", async () => {
  const saved = { game: globalThis.game, CONFIG: globalThis.CONFIG, localStorage: globalThis.localStorage };
  const gm = makeGM();
  const player = { id: "player1", isGM: false };
  const emitted = [];
  const storage = makeStorage();
  globalThis.CONFIG = {};
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  globalThis.game = {
    user: gm,
    users: { activeGM: gm },
    world: { id: "w1" },
    socket: { on: (name, fn) => (socketHandlers[name] = fn), emit: (name, msg) => emitted.push([name, msg]) },
    settings: { get: () => undefined },
  };
  const seen = [];
  const off = transport.onExtendedEvent((projected, type) => seen.push([type, projected]));
  const flagKey = `${MODULE_ID}.${EXTENDED_FLAG_KEY}`;
  try {
    transport.initTransport();
    const handler = globalThis.CONFIG.queries["fatecast.getActiveExtended"];
    assert.equal(typeof handler, "function");

    const started = await transport.startExtendedCheck({
      title: "  Escalar a muralha ",
      dc: "25",
      hiddenDc: true,
      targetSuccesses: 99,
      maxFailures: 2,
    });
    const id = started.extendedId;
    assert.equal(started.title, "Escalar a muralha");
    assert.equal(started.dc, 25);
    assert.equal(started.targetSuccesses, 20, "targetSuccesses is clamped to 20");
    assert.equal(started.maxFailures, 2);

    // Persisted on the GM flag; the hidden DC lives only in the GM's local storage.
    const flag = gm.store.get(flagKey);
    assert.equal(flag.extendedId, id);
    assert.equal("dc" in flag && flag.dc !== null, false, "the replicated flag never carries a hidden DC");
    assert.ok([...storage.map.values()].some((v) => v.includes('"dc":25')));

    // The socket carries the id only (never dc/verdicts).
    assert.deepEqual(emitted.at(-1), [SOCKET_NAME, { type: "extended_update", extendedId: id }]);
    assert.equal("dc" in emitted.at(-1)[1], false);

    // The GM's own listeners get the full projection.
    assert.equal(seen.at(-1)[1].dc, 25);
    assert.equal((await transport.getActiveExtended()).extended.dc, 25);

    // Auto-recording a resolved stage session is idempotent by (sessionId, actorUuid).
    const session = stageSession(id);
    const first = await transport.autoRecordExtendedSession(session);
    assert.equal(first.length, 2);
    assert.ok(first.every((r) => r.recorded));
    assert.deepEqual(await transport.autoRecordExtendedSession(session), []);
    assert.deepEqual(await transport.autoRecordExtendedSession(structuredClone(session)), []);
    // Even a direct replay of the same entry is refused by the manager.
    const replay = await transport.recordExtendedStage(id, {
      id: "stage1:p1",
      sessionId: "stage1",
      actorUuid: "Actor.aria",
      success: true,
      total: 22,
    });
    assert.equal(replay.recorded, false);
    const gmView = (await transport.getActiveExtended()).extended;
    assert.equal(gmView.events.length, 2);
    assert.equal(gmView.successes, 1);
    assert.equal(gmView.failures, 1);

    // A player querying the GM gets no DC and no verdicts (hidden DC).
    const playerView = await handler({}, { user: player });
    assert.equal(playerView.ok, true);
    assert.ok(playerView.extended.dc == null);
    assert.ok(playerView.extended.successes == null);
    assert.ok(playerView.extended.failures == null);
    assert.ok(playerView.extended.events.every((evt) => evt.success == null));
    assert.equal(JSON.stringify(playerView).includes('"dc":25'), false);
    // No socket notice ever carried anything but the type and the id.
    for (const [, msg] of emitted) {
      if (msg.type === "extended_update") assert.deepEqual(Object.keys(msg).sort(), ["extendedId", "type"]);
    }

    // F5 on the GM: the in-memory manager is lost, the flag (+ local secret) restores it.
    transport.getExtendedManager().closeExtended(id);
    assert.equal((await transport.getActiveExtended()).extended, null);
    const hydrated = transport.hydrateExtendedFromFlag();
    assert.equal(hydrated.extendedId, id);
    assert.equal(hydrated.dc, 25);
    assert.equal(hydrated.events.length, 2);
    assert.equal(seen.at(-1)[0], "extended_hydrate");

    // Undo then close: flag removed, listeners told to close the HUD (null).
    const undone = await transport.undoExtendedStage(id);
    assert.equal(undone.undone, true);
    assert.equal(gm.store.get(flagKey).events.length, 1);
    assert.equal(await transport.closeExtendedCheck(id), true);
    assert.equal(gm.store.has(flagKey), false);
    assert.equal(seen.at(-1)[1], null);
    assert.deepEqual(emitted.at(-1), [SOCKET_NAME, { type: "extended_update", extendedId: id }]);
    assert.equal((await handler({}, { user: player })).extended, null);

    // Only the active GM may mutate.
    globalThis.game.user = player;
    await assert.rejects(transport.startExtendedCheck({ title: "x" }), { code: "NOT_ACTIVE_GM" });
    assert.deepEqual(await transport.autoRecordExtendedSession(stageSession(id, { sessionId: "other" })), []);
  } finally {
    off();
    globalThis.game = saved.game;
    globalThis.CONFIG = saved.CONFIG;
    if (saved.localStorage === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", { value: saved.localStorage, configurable: true, writable: true });
  }
});

test("extended transport: a player refetches its projection on an extended_update notice", async () => {
  const saved = { game: globalThis.game, CONFIG: globalThis.CONFIG };
  const projected = { extendedId: "ext9", title: "T", hiddenDc: true, events: [], verdictsHidden: true };
  const queries = [];
  const remoteGM = {
    id: "gmX",
    isGM: true,
    query: async (name) => {
      queries.push(name);
      return { ok: true, extended: projected };
    },
  };
  globalThis.CONFIG = {};
  globalThis.game = {
    user: { id: "player2", isGM: false },
    users: { activeGM: remoteGM },
    socket: { on: () => {}, emit: () => {} },
    settings: { get: () => undefined },
  };
  const seen = [];
  const off = transport.onExtendedEvent((state) => seen.push(state));
  try {
    transport.initTransport();
    socketHandlers[SOCKET_NAME]({ type: "extended_update", extendedId: "ext9" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(queries, ["fatecast.getActiveExtended"]);
    assert.deepEqual(seen.at(-1), projected);
    // Initial load (ready) uses the same authenticated refetch.
    const response = await transport.syncActiveExtended();
    assert.equal(response.ok, true);
    assert.equal(queries.length, 2);
  } finally {
    off();
    globalThis.game = saved.game;
    globalThis.CONFIG = saved.CONFIG;
  }
});

test("buildExtendedStageEntries: only resolved, linked sessions; Help counts the leader only", () => {
  assert.deepEqual(transport.buildExtendedStageEntries(stageSession(null)), []);
  assert.deepEqual(transport.buildExtendedStageEntries(stageSession("e1", { phase: SESSION_PHASES.AWAITING_ROLLS })), []);
  assert.deepEqual(transport.buildExtendedStageEntries(stageSession("e1", { cancelled: true })), []);

  const entries = transport.buildExtendedStageEntries(stageSession("e1"));
  assert.deepEqual(
    entries.map((e) => [e.id, e.actorUuid, e.success, e.total, e.skipped]),
    [
      ["stage1:p1", "Actor.aria", true, 22, false],
      ["stage1:p2", "Actor.bruno", false, 9, false],
    ],
  );

  const help = stageSession("e1", {
    mode: CHECK_MODES.HELP,
    participants: [
      { id: "h", role: PARTICIPANT_ROLES.HELPER, actorUuid: "Actor.h", status: "rolled", total: 12, success: true },
      { id: "l", role: PARTICIPANT_ROLES.LEADER, actorUuid: "Actor.l", status: "rolled", total: 18, success: false },
    ],
  });
  assert.deepEqual(transport.buildExtendedStageEntries(help).map((e) => e.actorUuid), ["Actor.l"]);

  const mixed = stageSession("e1", {
    participants: [
      { id: "s", actorUuid: "Actor.s", status: "skipped", total: null, success: null },
      { id: "o", actorUuid: "Actor.o", status: "rolled", total: 14, success: null },
    ],
  });
  const [skipped, ...rest] = transport.buildExtendedStageEntries(mixed);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.success, null);
  assert.deepEqual(rest, [], "a roll without a verdict (open DC) is never recorded");
});
