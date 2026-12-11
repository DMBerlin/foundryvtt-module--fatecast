import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RevealGate, revealAttemptKey } from "../scripts/reveal-gate.mjs";
import { createChatRowPredictor, createSessionVisualHandler } from "../scripts/reveal-orchestrator.mjs";
import { VisualAttemptTracker } from "../scripts/visual-tracker.mjs";
import { isSessionTerminal } from "../scripts/session.mjs";
import { applyRevealMask, holdProvisionalRows, isOutcomeActionBlocked } from "../scripts/chat.mjs";
import { rollMotionPlan } from "../scripts/dice/motion-policy.mjs";
import { FakeElement, fakeCard, fakeTimers } from "./fake-dom.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));

const rolled = (id, attemptId, extra = {}) => ({ id, status: "rolled", attemptId, total: 12, natural: 8, rollJSON: { formula: "1d20" }, ...extra });
const pending = (id) => ({ id, status: "pending", attemptId: null, total: null });
const snap = (participants, extra = {}) => ({
  sessionId: "s1",
  mode: "individual",
  delivery: "popup",
  phase: "awaiting_rolls",
  participants,
  ...extra,
});

/**
 * The orchestrator wired to fakes: Popup visuals stay in flight until `finish(attemptId)`
 * (resolving `claim`, like `playRollVisual` once the reveal landed) and every DSN fallback is logged.
 * With `autoBegin` the fake Popup starts the dice as soon as it claims the event; otherwise
 * `begin(attemptId)` does, like the real Popup once its queue and stage render are done.
 */
function harness({ willAnimate = () => true, canPlayDsn = () => true, autoBegin = true } = {}) {
  const timers = fakeTimers();
  const gate = new RevealGate({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });
  const popupCalls = [];
  const dsnCalls = [];
  const inFlight = new Map();
  const handle = createSessionVisualHandler({
    gate,
    tracker: new VisualAttemptTracker(),
    isTerminal: isSessionTerminal,
    willAnimate,
    canPlayDsn,
    syncPopup: async () => {},
    closePopup: async () => {},
    playPopupVisual: (evt) => {
      popupCalls.push(evt);
      // Like the Popup: stale or expired work is consumed without animating (never a DSN fallback).
      if (autoBegin && !evt.onBeginPlayback()) {
        evt.onComplete?.();
        return Promise.resolve(true);
      }
      return new Promise((resolve) => {
        inFlight.set(evt.attemptId, (claim = true) => {
          if (claim) evt.onComplete?.();
          resolve(claim);
        });
      });
    },
    playDsn: (evt) => {
      dsnCalls.push(evt);
      return Promise.resolve();
    },
  });
  const finish = async (attemptId, claim = true) => {
    inFlight.get(attemptId)(claim);
    inFlight.delete(attemptId);
    await flush();
  };
  const begin = (attemptId) => popupCalls.find((e) => e.attemptId === attemptId).onBeginPlayback();
  return { gate, timers, handle, popupCalls, dsnCalls, finish, begin };
}

function withGame(fn) {
  const saved = globalThis.game;
  globalThis.game = { i18n: { localize: (key) => key } };
  try {
    return fn();
  } finally {
    globalThis.game = saved;
  }
}

test("reveal flow: a card rendered before the refetch is masked provisionally, then promoted and settled", async () => {
  const { gate, handle, popupCalls, finish } = harness();
  const key = revealAttemptKey(snap([]), { attemptId: "x1" });
  const card = fakeCard([{ id: "a", attemptKey: key }]);
  // Live render first (the refetch is still in flight).
  assert.equal(holdProvisionalRows(card, "s1", { live: true, gate, mayAnimate: () => true }), 1);
  withGame(() => applyRevealMask(card, "s1", gate));
  assert.equal(card.querySelector(".fc-row").classList.contains("is-revealing"), true, "no first-paint spoiler");
  assert.equal(gate.stateOf("s1", "a"), "provisional");

  // The projection arrives: the provisional mask becomes the real animation hold.
  const done = handle(snap([rolled("a", "x1")]), "roll");
  assert.equal(gate.isHeld("s1", "a"), true);
  await flush();
  assert.equal(gate.stateOf("s1", "a"), "playing");
  assert.equal(popupCalls.length, 1);
  await finish("x1");
  await done;
  assert.equal(gate.isHeld("s1", "a"), false);
  // Re-renders of the same card never mask the settled attempt again.
  assert.equal(holdProvisionalRows(card, "s1", { live: true, gate, mayAnimate: () => true }), 0);
});

test("reveal flow: a provisional mask unmasks at once when this client will not animate the roll", async () => {
  const { gate, handle, popupCalls } = harness({ willAnimate: () => false, canPlayDsn: () => false });
  const card = fakeCard([{ id: "a", attemptKey: "0:x1" }]);
  holdProvisionalRows(card, "s1", { live: true, gate, mayAnimate: () => true });
  assert.equal(gate.isHeld("s1", "a"), true);
  const done = handle(snap([rolled("a", "x1")], { delivery: "chat" }), "roll");
  assert.equal(gate.isHeld("s1", "a"), false, "settled synchronously by the projection");
  await done;
  assert.equal(popupCalls.length, 0);
});

test("reveal flow: history (F5 hydration, initial log, take 10, terminal cards) is never masked provisionally", async () => {
  const { gate, handle } = harness();
  const card = fakeCard([{ id: "a", attemptKey: "0:x1" }, { id: "b", attemptKey: "0:y1" }]);
  // Initial chat log render before the module is ready: not live.
  assert.equal(holdProvisionalRows(card, "s1", { live: false, gate, mayAnimate: () => true }), 0);
  // Hydration snapshot settles every roll it carries.
  await handle(snap([rolled("a", "x1"), rolled("b", "y1")]), "sync", { hydrate: true });
  assert.equal(holdProvisionalRows(card, "s1", { live: true, gate, mayAnimate: () => true }), 0);
  assert.equal(gate.hasHeldForSession("s1"), false);

  const take10 = fakeCard([{ id: "c", attemptKey: "0:z1", take10: true }]);
  assert.equal(holdProvisionalRows(take10, "s1", { live: true, gate, mayAnimate: () => true }), 0);
  const cancelled = fakeCard([{ id: "c", attemptKey: "0:z1" }], { state: "cancelled" });
  assert.equal(holdProvisionalRows(cancelled, "s1", { live: true, gate, mayAnimate: () => true }), 0);
  const reducedNoDsn = fakeCard([{ id: "c", attemptKey: "0:z1" }]);
  assert.equal(holdProvisionalRows(reducedNoDsn, "s1", { live: true, gate, mayAnimate: () => false }), 0);
  assert.equal(gate.hasHeldForSession("s1"), false);
});

test("reveal flow: coalesced fresh rolls stay masked while queued and get a fresh playback timeout", async () => {
  const { gate, timers, handle, popupCalls, dsnCalls, finish } = harness();
  const done = handle(snap([rolled("a", "x1"), rolled("b", "y1"), rolled("c", "z1")]), "roll");
  await flush();
  assert.deepEqual(popupCalls.map((e) => e.participantId), ["a"], "visuals play serially");
  assert.equal(gate.stateOf("s1", "b"), "queued");
  assert.equal(gate.stateOf("s1", "c"), "queued");

  // Each visual takes 8.5 s: a flat 9 s hold would have unmasked b and c before they played.
  timers.advance(8500);
  await finish("x1");
  assert.equal(gate.stateOf("s1", "b"), "playing");
  timers.advance(8500);
  assert.equal(gate.isHeld("s1", "c"), true, "c is still masked 17 s in");
  await finish("y1");
  assert.equal(gate.stateOf("s1", "c"), "playing");
  timers.advance(8500);
  assert.equal(gate.isHeld("s1", "c"), true);
  await finish("z1");
  await done;
  assert.equal(gate.hasHeldForSession("s1"), false);
  assert.deepEqual(popupCalls.map((e) => e.participantId), ["a", "b", "c"]);
  assert.equal(dsnCalls.length, 0);
});

test("reveal flow: a hold that expired while queued never starts its visual nor falls back to DSN", async () => {
  const { gate, timers, handle, popupCalls, dsnCalls, finish } = harness();
  const done = handle(snap([rolled("a", "x1"), rolled("b", "y1")]), "roll");
  await flush();
  timers.advance(30000);
  assert.equal(gate.isHeld("s1", "b"), false, "the queue deadline still bounds the mask");
  await finish("x1");
  await done;
  assert.deepEqual(popupCalls.map((e) => e.participantId), ["a"]);
  assert.equal(dsnCalls.length, 0);
});

test("reveal flow: a stale opposed round is discarded without aborting the newer roll or playing DSN", async () => {
  const { gate, handle, popupCalls, dsnCalls, finish } = harness();
  const round1 = snap([rolled("a", "x1"), rolled("b", "y1")], { mode: "opposed", opposedRound: 1 });
  const first = handle(round1, "roll");
  await flush();
  assert.deepEqual(popupCalls.map((e) => e.attemptId), ["x1"]);

  // Technical tie: round 2 starts and a re-rolls while round 1's queue is still playing.
  const round2 = snap([rolled("a", "x2"), pending("b")], { mode: "opposed", opposedRound: 2 });
  const second = handle(round2, "roll");
  await flush();
  assert.deepEqual(popupCalls.map((e) => e.attemptId), ["x1", "x2"]);
  assert.equal(gate.isHeld("s1", "b"), false, "b's stale round 1 hold is gone");

  await finish("x1");
  await first;
  assert.deepEqual(popupCalls.map((e) => e.attemptId), ["x1", "x2"], "round 1's b never reaches the Popup");
  assert.equal(dsnCalls.length, 0, "stale work is never an unclaimed visual");
  assert.equal(gate.stateOf("s1", "a"), "playing", "round 1's completion never unmasks round 2");
  await finish("x2");
  await second;
  assert.equal(gate.hasHeldForSession("s1"), false);
});

test("reveal flow: a visual superseded while the Popup declines never falls back to DSN", async () => {
  const { handle, popupCalls, dsnCalls, finish } = harness();
  const first = handle(snap([rolled("a", "x1")], { mode: "opposed", opposedRound: 1 }), "roll");
  await flush();
  // A newer round lands before the Popup answers that it did not claim the round 1 visual.
  const second = handle(snap([pending("a")], { mode: "opposed", opposedRound: 2 }), "update");
  await second;
  await finish("x1", false);
  await first;
  assert.equal(popupCalls.length, 1);
  assert.equal(dsnCalls.length, 0);
});

test("reveal flow: an unclaimed current visual still falls back to DSN under its hold", async () => {
  const { gate, handle, dsnCalls, finish } = harness();
  const done = handle(snap([rolled("a", "x1")]), "roll");
  await flush();
  await finish("x1", false);
  await done;
  assert.equal(dsnCalls.length, 1);
  await flush();
  assert.equal(gate.isHeld("s1", "a"), false, "released once the 3D dice land");
});

for (const [label, next] of [
  ["cancel", snap([rolled("a", "x1"), rolled("b", "y1")], { cancelled: true, phase: "cancelled" })],
  ["close", snap([rolled("a", "x1"), rolled("b", "y1")], { closed: true, phase: "resolved" })],
  ["teardown", null],
  ["newer session", snap([pending("n")], { sessionId: "s2" })],
]) {
  test(`reveal flow: ${label} while playback is pending discards the queued visuals`, async () => {
    const { gate, handle, popupCalls, dsnCalls, finish } = harness();
    const first = handle(snap([rolled("a", "x1"), rolled("b", "y1")]), "roll");
    await flush();
    assert.equal(gate.stateOf("s1", "b"), "queued");
    await handle(next, "update");
    await finish("x1");
    await first;
    assert.deepEqual(popupCalls.map((e) => e.participantId), ["a"], "b never starts after teardown");
    assert.equal(dsnCalls.length, 0);
    assert.equal(gate.isHeld("s1", "b"), false, "the discarded row is unmasked");
  });
}

test("reveal flow: the leader's help aggregate and the Locked badge are masked during a session reveal", () => {
  const template = readFileSync(new URL("../templates/chat-card.hbs", import.meta.url), "utf8");
  assert.ok(template.includes("fc-badge--help-aggregate"));
  assert.ok(template.includes("fc-badge--help-locked"));
  assert.ok(template.includes('data-attempt-key="{{attemptKey}}"'));
  assert.ok(template.includes('data-take10="true"'));
  const css = readFileSync(new URL("../styles/requester-chat.css", import.meta.url), "utf8");
  for (const selector of [
    ".is-revealing-session .fc-badge--help-aggregate",
    ".is-revealing-session .fc-badge--help-locked",
    ".is-revealing-session .fc-opposed-actions",
    '.is-revealing-session [data-fc-action="close"]',
    '.is-revealing-session [data-fc-action="resolveOpposedTie"]',
    '.is-revealing-session [data-fc-action="nextOpposedRound"]',
  ]) {
    assert.ok(css.includes(selector), `missing mask rule ${selector}`);
  }
  assert.ok(!css.includes('.is-revealing-session [data-fc-action="cancel"]'), "Cancel stays available");
});

test("reveal flow: GM outcome controls are disabled and guarded while a roll is still tumbling", () => {
  const gate = new RevealGate({ setTimeout: () => 0, clearTimeout: () => {} });
  const card = fakeCard([{ id: "a", attemptKey: "0:x1" }]);
  const buttons = Object.fromEntries(
    ["close", "resolveOpposedTie", "nextOpposedRound", "cancel"].map((action) => [action, new FakeElement("fc-btn", { fcAction: action })]),
  );
  card.append(...Object.values(buttons));
  const token = gate.hold("s1", "a");
  withGame(() => applyRevealMask(card, "s1", gate));
  assert.equal(card.classList.contains("is-revealing-session"), true);
  for (const action of ["close", "resolveOpposedTie", "nextOpposedRound"]) {
    assert.equal(buttons[action].disabled, true, `${action} disabled`);
    assert.equal(isOutcomeActionBlocked(action, "s1", gate), true, `${action} guarded`);
  }
  assert.equal(buttons.cancel.disabled, false);
  assert.equal(isOutcomeActionBlocked("cancel", "s1", gate), false);
  gate.release("s1", "a", token);
  assert.equal(isOutcomeActionBlocked("close", "s1", gate), false);
});

test("motion policy: prediction and playback share one rule", () => {
  // Reduced motion without DSN: nothing animates, so the Chat is never masked.
  assert.deepEqual(rollMotionPlan({ hasRoll: true, reducedMotion: true }), { dsn: false, native: false, popup: false, fallback: false });
  // DSN is an explicit opt-in: it plays in the Popup and as a fallback even with reduced motion.
  assert.deepEqual(rollMotionPlan({ hasRoll: true, dsnAvailable: true, reducedMotion: true }), { dsn: true, native: false, popup: true, fallback: true });
  assert.equal(rollMotionPlan({ hasRoll: false, dsnAvailable: true }).fallback, false);
  assert.equal(rollMotionPlan({ hasRoll: true }).popup, true);
  assert.equal(rollMotionPlan({ take10: true, hasRoll: true, dsnAvailable: true }).popup, false);
});

test("reveal flow: a live card of a session this client never fetched is masked until its first refetch", async () => {
  const { gate, handle, popupCalls, finish } = harness();
  let latest = null;
  const predictor = createChatRowPredictor({ getLatestSession: () => latest, isTerminal: isSessionTerminal, willAnimate: () => true });
  // s1 is known (hydrated) and over; s2's first refetch is still in flight when its card renders.
  latest = snap([rolled("a", "x0")], { closed: true, phase: "resolved" });
  predictor.noteSession("s1");
  const card = fakeCard([{ id: "a", attemptKey: "0:x1" }]);
  assert.equal(holdProvisionalRows(card, "s2", { live: true, gate, mayAnimate: predictor.mayAnimate }), 1);
  assert.equal(gate.stateOf("s2", "a"), "provisional");
  // Known history is never masked.
  assert.equal(predictor.mayAnimate({ sessionId: "s1", participantId: "a" }), false);
  assert.equal(holdProvisionalRows(fakeCard([{ id: "a", attemptKey: "0:x0" }]), "s1", { live: true, gate, mayAnimate: predictor.mayAnimate }), 0);

  // The refetch arrives and promotes the mask into the real animation hold.
  const s2 = snap([rolled("a", "x1")], { sessionId: "s2" });
  predictor.noteSession("s2");
  latest = s2;
  const done = handle(s2, "roll");
  await flush();
  assert.equal(gate.stateOf("s2", "a"), "playing");
  await finish("x1");
  await done;
  assert.equal(popupCalls.length, 1);
  assert.equal(gate.hasHeldForSession("s2"), false);
});

test("reveal flow: an expired provisional mask exposes the attempt, so a late refetch never animates it", async () => {
  const { gate, timers, handle, popupCalls, dsnCalls, finish } = harness();
  const card = fakeCard([{ id: "a", attemptKey: "0:x1" }]);
  assert.equal(holdProvisionalRows(card, "s1", { live: true, gate, mayAnimate: () => true }), 1);
  timers.advance(2500);
  assert.equal(gate.isHeld("s1", "a"), false, "the provisional mask is bounded");
  assert.equal(gate.isExposed("s1", "a", "0:x1"), true);

  const done = handle(snap([rolled("a", "x1"), rolled("b", "y1")]), "roll");
  await flush();
  assert.equal(gate.isHeld("s1", "a"), false, "never masked again");
  assert.deepEqual(popupCalls.map((e) => e.participantId), ["b"], "the exposed attempt never animates");
  await finish("y1");
  await done;
  assert.equal(dsnCalls.length, 0);
  assert.equal(holdProvisionalRows(card, "s1", { live: true, gate, mayAnimate: () => true }), 0);
});

test("reveal flow: the hold stays queued until the Popup actually starts the dice", async () => {
  const { gate, timers, handle, popupCalls, dsnCalls, finish, begin } = harness({ autoBegin: false });
  const done = handle(snap([rolled("a", "x1")]), "roll");
  await flush();
  assert.equal(popupCalls.length, 1);
  assert.equal(gate.stateOf("s1", "a"), "queued", "claimed but still rendering its stage");
  assert.equal(begin("x1"), true);
  assert.equal(gate.stateOf("s1", "a"), "playing");
  // A fresh playback timeout starts with the dice.
  timers.advance(8500);
  assert.equal(gate.isHeld("s1", "a"), true);
  await finish("x1");
  await done;
  assert.equal(gate.isHeld("s1", "a"), false);
  assert.equal(dsnCalls.length, 0);
});

test("reveal flow: a hold that expires during the Popup's stage render never animates nor falls back to DSN", async () => {
  const { gate, timers, handle, popupCalls, dsnCalls, finish, begin } = harness({ autoBegin: false });
  const done = handle(snap([rolled("a", "x1")]), "roll");
  await flush();
  timers.advance(9000);
  assert.equal(gate.isHeld("s1", "a"), false);
  assert.equal(popupCalls[0].isCurrent(), false);
  assert.equal(begin("x1"), false, "the Popup aborts the dice");
  await finish("x1");
  await done;
  assert.equal(dsnCalls.length, 0);
});

test("reveal flow: stale Popup work is consumed (claimed) and never falls back to DSN", async () => {
  const { gate, handle, popupCalls, dsnCalls, finish, begin } = harness({ autoBegin: false });
  const first = handle(snap([rolled("a", "x1")], { mode: "opposed", opposedRound: 1 }), "roll");
  await flush();
  const second = handle(snap([rolled("a", "x2")], { mode: "opposed", opposedRound: 2 }), "roll");
  await flush();
  assert.equal(popupCalls[0].isCurrent(), false, "round 1 is stale before its dice start");
  assert.equal(begin("x1"), false);
  assert.equal(popupCalls[1].isCurrent(), true);
  // The Popup discards the stale event as handled: its completion never unmasks round 2.
  await finish("x1");
  await first;
  assert.equal(gate.stateOf("s1", "a"), "queued");
  assert.equal(begin("x2"), true);
  await finish("x2");
  await second;
  assert.equal(dsnCalls.length, 0);
  assert.equal(gate.hasHeldForSession("s1"), false);
});

test("reveal flow: the DSN fallback starts playback right before the 3D dice and skips an expired hold", async () => {
  const { gate, timers, handle, dsnCalls, finish } = harness({ autoBegin: false });
  const done = handle(snap([rolled("a", "x1")]), "roll");
  await flush();
  timers.advance(9000);
  await finish("x1", false);
  await done;
  assert.equal(dsnCalls.length, 0, "an exposed result is never replayed as 3D dice");
  assert.equal(gate.isHeld("s1", "a"), false);
});

test("popup: tiebreaker controls are locked while a reveal is pending and a cancelled check closes at once", () => {
  const template = readFileSync(new URL("../templates/popup-gmbar.hbs", import.meta.url), "utf8");
  assert.equal(template.match(/\{\{#if tiebreakLocked\}\}disabled\{\{\/if\}\}/g)?.length, 4);
  const source = readFileSync(new URL("../scripts/apps/roll-popup.mjs", import.meta.url), "utf8");
  assert.match(source, /tiebreakLocked: isRevealPending\(session, st\)/);
  assert.match(source, /!projected\.superseded && !cancelled\) \{\s*await popup\.whenVisualsSettled\(\)/);
});
