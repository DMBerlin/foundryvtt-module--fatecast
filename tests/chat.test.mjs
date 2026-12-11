import test from "node:test";
import assert from "node:assert/strict";
import { MODULE_ID } from "../scripts/constants.mjs";
import { applyRevealMask, recentSessionCards } from "../scripts/chat.mjs";
import { RevealGate } from "../scripts/reveal-gate.mjs";
import { readFileSync } from "node:fs";
import { fakeCard } from "./fake-dom.mjs";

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

test("chat reveal: held rows are masked with a localized Rolling badge and unmask live", () => {
  const saved = globalThis.game;
  globalThis.game = { i18n: { localize: (key) => `L:${key}` } };
  const gate = new RevealGate({ setTimeout: () => 0, clearTimeout: () => {} });
  try {
    const card = fakeCard(["a", "b"]);
    const [rowA, rowB] = card.querySelectorAll(".fc-row[data-participant-id]");
    const token = gate.hold("s1", "a");
    applyRevealMask(card, "s1", gate);
    assert.equal(rowA.classList.contains("is-revealing"), true);
    assert.equal(rowB.classList.contains("is-revealing"), false);
    assert.equal(card.classList.contains("is-revealing-session"), true);
    const badges = card.querySelectorAll("[data-fc-rolling-badge]");
    assert.equal(badges.length, 1);
    assert.equal(badges[0].textContent, "L:FATECAST.Chat.Status.Rolling");
    // Re-applying never duplicates the badge.
    applyRevealMask(card, "s1", gate);
    assert.equal(card.querySelectorAll("[data-fc-rolling-badge]").length, 1);

    gate.release("s1", "a", token);
    applyRevealMask(card, "s1", gate);
    assert.equal(rowA.classList.contains("is-revealing"), false);
    assert.equal(rowA.classList.contains("is-unmasked"), true, "a live unmask fades in");
    assert.equal(rowB.classList.contains("is-unmasked"), false, "never-masked rows do not animate");
    assert.equal(card.classList.contains("is-revealing-session"), false);
    assert.equal(card.classList.contains("is-unmasked"), true);
    assert.equal(card.querySelectorAll("[data-fc-rolling-badge]").length, 0);
    // A different session's holds never mask this card.
    gate.hold("s2", "a");
    applyRevealMask(card, "s1", gate);
    assert.equal(rowA.classList.contains("is-revealing"), false);
  } finally {
    globalThis.game = saved;
  }
});

test("chat reveal: Rolling badge is localized and masking CSS hides outcome spoilers", () => {
  for (const lang of ["en", "pt-BR"]) {
    const json = JSON.parse(readFileSync(new URL(`../lang/${lang}.json`, import.meta.url), "utf8"));
    assert.equal(typeof json.FATECAST.Chat.Status.Rolling, "string");
  }
  const css = readFileSync(new URL("../styles/requester-chat.css", import.meta.url), "utf8");
  for (const selector of [".fc-row.is-revealing .fc-total", ".fc-row.is-revealing .fc-verdict", ".fc-row.is-revealing .fc-gm-reveal", ".is-revealing-session .fc-card-group", ".is-revealing-session .fc-opposed-result", ".is-revealing-session .fc-banner--completed"]) {
    assert.ok(css.includes(selector), `missing mask rule ${selector}`);
  }
});
