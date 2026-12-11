import test from "node:test";
import assert from "node:assert/strict";
import { MODULE_ID } from "../scripts/constants.mjs";
import { recentSessionCards } from "../scripts/chat.mjs";

const gm = { id: "gm", isGM: true };
const player = { id: "pl", isGM: false };
const card = (sessionId, author = gm) => ({ author, flags: { [MODULE_ID]: { type: "sessionCard", sessionId } } });
const chatter = (n) => Array.from({ length: n }, (_, i) => ({ author: player, content: `msg ${i}`, flags: {} }));

test("orphan sweep: ordinary chat traffic never hides a Fatecast card", () => {
  const saved = globalThis.game;
  globalThis.game = { users: { get: (id) => (id === gm.id ? gm : player) } };
  try {
    const messages = [card("old"), ...chatter(120), card("mid"), ...chatter(60)];
    assert.deepEqual(recentSessionCards(messages).map((c) => c.sessionId), ["old", "mid"]);
    // Forged (non-GM) cards are ignored; the newest `limit` cards are kept, oldest first.
    const many = [card("forged", player), ...Array.from({ length: 5 }, (_, i) => card(`s${i}`))];
    assert.deepEqual(recentSessionCards(many, { limit: 3 }).map((c) => c.sessionId), ["s2", "s3", "s4"]);
    // The backwards walk is still bounded by the message limit.
    assert.deepEqual(recentSessionCards([card("far"), ...chatter(10)], { messageLimit: 10 }), []);
    assert.deepEqual(recentSessionCards(undefined), []);
  } finally {
    globalThis.game = saved;
  }
});
