import test from "node:test";
import assert from "node:assert/strict";
import { SOCKET_NAME } from "../scripts/constants.mjs";
// Own file so the transport singleton is fresh and registers on this test's fake socket.
import * as transport from "../scripts/socket.mjs";

test("transport: hydration refetches are flagged and always applied before live refetches", async () => {
    const saved = { game: globalThis.game, CONFIG: globalThis.CONFIG };
  const socketHandlers = {};
  const emitted = [];
  const generation = Number.MAX_SAFE_INTEGER - 10;
  let seq = 0;
  const releases = [];
  const remoteGM = {
    id: "gm2",
    isGM: true,
    query: () =>
      new Promise((resolve) => {
        const session = { sessionId: "hydr", generation, seq: ++seq, participants: [] };
        releases.push(() => resolve({ ok: true, session }));
      }),
  };
  globalThis.CONFIG = {};
  globalThis.game = {
    user: { id: "player2", isGM: false },
    users: { activeGM: remoteGM },
    socket: { on: (name, fn) => (socketHandlers[name] = fn), emit: (name, msg) => emitted.push(msg) },
    settings: { get: () => undefined },
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const seen = [];
  const off = transport.onSessionEvent((session, _type, meta) => seen.push([session?.seq, meta?.hydrate]));
  try {
    transport.initTransport();
    const hydration = transport.getActiveSession({ hydrate: true });
    // A live notification arriving mid-hydration must not overtake it.
    socketHandlers[SOCKET_NAME]({ type: "roll" });
    await flush();
    assert.equal(releases.length, 1);
    releases[0]();
    await hydration;
    await flush();
    assert.equal(releases.length, 2);
    releases[1]();
    await flush();
    assert.deepEqual(seen, [
      [1, true],
      [2, false],
    ]);

    // Only the active GM announces a resync, and it carries no session body.
    transport.broadcastResync();
    assert.deepEqual(emitted, []);
    const gm = { id: "gm2", isGM: true };
    globalThis.game.user = gm;
    globalThis.game.users.activeGM = gm;
    transport.broadcastResync();
    assert.deepEqual(emitted, [{ type: "sync" }]);
  } finally {
    off();
    globalThis.game = saved.game;
    globalThis.CONFIG = saved.CONFIG;
  }
});
