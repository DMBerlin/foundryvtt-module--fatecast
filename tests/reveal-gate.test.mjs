import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_REVEAL_TIMEOUT_MS,
  MAX_QUEUED_REVEAL_TIMEOUT_MS,
  PROVISIONAL_REVEAL_TIMEOUT_MS,
  RevealGate,
  queuedRevealTimeout,
  revealAttemptKey,
  revealGate,
  revealRound,
} from "../scripts/reveal-gate.mjs";

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout: (id) => pending.delete(id),
    advance(ms) {
      now += ms;
      for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at > now || !pending.has(id)) continue;
        pending.delete(id);
        t.fn();
      }
    },
    get size() {
      return pending.size;
    },
  };
}

const makeGate = (opts = {}) => {
  const timers = fakeTimers();
  return { gate: new RevealGate({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, ...opts }), timers };
};

test("reveal gate: hold/release lifecycle", () => {
  const { gate, timers } = makeGate();
  const token = gate.hold("s1", "p1");
  assert.ok(token);
  assert.equal(gate.isHeld("s1", "p1"), true);
  assert.equal(gate.isHeld("s1", "p2"), false);
  assert.equal(gate.hasHeldForSession("s1"), true);
  assert.equal(gate.release("s1", "p1", token), true);
  assert.equal(gate.isHeld("s1", "p1"), false);
  assert.equal(gate.hasHeldForSession("s1"), false);
  assert.equal(timers.size, 0, "release clears the safety timer");
  assert.equal(gate.release("s1", "p1", token), false, "double release is a no-op");
});

test("reveal gate: an older hold's completion never releases a newer hold", () => {
  const { gate, timers } = makeGate();
  const older = gate.hold("s1", "p1");
  const newer = gate.hold("s1", "p1");
  assert.notEqual(older, newer);
  assert.equal(timers.size, 1, "the replaced hold's timer is cancelled");
  assert.equal(gate.release("s1", "p1", older), false);
  assert.equal(gate.isHeld("s1", "p1"), true);
  assert.equal(gate.release("s1", "p1", newer), true);
  assert.equal(gate.isHeld("s1", "p1"), false);
});

test("reveal gate: the safety timeout always unmasks a stuck row", () => {
  const { gate, timers } = makeGate();
  const changes = [];
  gate.onChange((sid) => changes.push(sid));
  gate.hold("s1", "p1");
  timers.advance(DEFAULT_REVEAL_TIMEOUT_MS - 1);
  assert.equal(gate.isHeld("s1", "p1"), true);
  timers.advance(1);
  assert.equal(gate.isHeld("s1", "p1"), false);
  assert.deepEqual(changes, ["s1", "s1"]);

  gate.hold("s1", "p2", { timeoutMs: 100 });
  timers.advance(100);
  assert.equal(gate.isHeld("s1", "p2"), false);

  // A replaced hold's timeout never fires for the newer hold.
  gate.hold("s1", "p3", { timeoutMs: 100 });
  timers.advance(50);
  gate.hold("s1", "p3", { timeoutMs: 100 });
  timers.advance(60);
  assert.equal(gate.isHeld("s1", "p3"), true);
  timers.advance(40);
  assert.equal(gate.isHeld("s1", "p3"), false);

  // extend restarts only the active hold's timer.
  const active = gate.hold("s1", "p4", { timeoutMs: 100 });
  timers.advance(90);
  assert.equal(gate.extend("s1", "p4", "stale"), false);
  assert.equal(gate.extend("s1", "p4", null), false);
  assert.equal(gate.extend("s1", "p4", active, { timeoutMs: 100 }), true);
  timers.advance(90);
  assert.equal(gate.isHeld("s1", "p4"), true);
  timers.advance(10);
  assert.equal(gate.isHeld("s1", "p4"), false);
  assert.equal(gate.extend("s1", "p4", active), false);
});

test("reveal gate: releaseSession and releaseAll", () => {
  const { gate, timers } = makeGate();
  const changes = [];
  gate.onChange((sid) => changes.push(sid));
  gate.hold("s1", "p1");
  gate.hold("s1", "p2");
  gate.hold("s2", "p1");
  changes.length = 0;
  assert.equal(gate.releaseSession("s1"), true);
  assert.deepEqual(changes, ["s1"], "one notification per released session");
  assert.equal(gate.hasHeldForSession("s1"), false);
  assert.equal(gate.isHeld("s2", "p1"), true);
  assert.equal(gate.releaseSession("s1"), false);
  assert.equal(gate.releaseAll(), true);
  assert.equal(gate.hasHeldForSession("s2"), false);
  assert.equal(timers.size, 0);
  assert.equal(gate.releaseAll(), false);
});

test("reveal gate: onChange only fires on real changes, dedupes, unsubscribes and isolates failures", () => {
  const { gate } = makeGate();
  const seen = [];
  const listener = (sid) => seen.push(sid);
  const unsubscribe = gate.onChange(listener);
  gate.onChange(listener);
  const original = console.error;
  console.error = () => {};
  try {
    gate.onChange(() => {
      throw new Error("boom");
    });
    gate.hold("s1", "p1");
    gate.hold("s1", "p1"); // still held: no change
    gate.hold("s1", "p2");
    assert.equal(gate.release("s1", "p1", "stale"), false);
    assert.deepEqual(seen, ["s1", "s1"]);
    unsubscribe();
    gate.releaseSession("s1");
    assert.deepEqual(seen, ["s1", "s1"]);
  } finally {
    console.error = original;
  }
});

test("reveal gate: invalid arguments are safe", () => {
  const { gate } = makeGate();
  assert.equal(gate.hold("", "p1"), null);
  assert.equal(gate.hold("s1", null), null);
  assert.equal(gate.hold(undefined, undefined), null);
  assert.equal(gate.release(undefined, undefined), false);
  assert.equal(gate.releaseSession(null), false);
  assert.equal(gate.isHeld(null, null), false);
  assert.equal(gate.hasHeldForSession(undefined), false);
  assert.equal(typeof gate.onChange(null), "function");
  // Omitting the token releases unconditionally (teardown paths).
  gate.hold("s1", "p1");
  assert.equal(gate.release("s1", "p1"), true);
  gate.hold("s1", "p1");
  gate.destroy();
  assert.equal(gate.isHeld("s1", "p1"), false);
});

test("reveal gate: exports a shared singleton", () => {
  assert.ok(revealGate instanceof RevealGate);
});

test("reveal gate: queued holds wait for beginPlayback, which restarts a fresh playback timeout", () => {
  const { gate, timers } = makeGate();
  const token = gate.hold("s1", "p1", { queued: true, timeoutMs: 20000 });
  assert.equal(gate.stateOf("s1", "p1"), "queued");
  timers.advance(15000);
  assert.equal(gate.isHeld("s1", "p1"), true, "the queue deadline, not the playback timeout, applies while queued");
  assert.equal(gate.beginPlayback("s1", "p1", token), true);
  assert.equal(gate.stateOf("s1", "p1"), "playing");
  timers.advance(DEFAULT_REVEAL_TIMEOUT_MS - 1);
  assert.equal(gate.isHeld("s1", "p1"), true);
  timers.advance(1);
  assert.equal(gate.isHeld("s1", "p1"), false);
  assert.equal(gate.beginPlayback("s1", "p1", token), false, "an expired token never starts playback");
  assert.equal(gate.isTokenActive("s1", "p1", token), false);

  const stale = gate.hold("s1", "p2", { queued: true });
  const newer = gate.hold("s1", "p2", { queued: true });
  assert.equal(gate.beginPlayback("s1", "p2", stale), false, "a replaced token never starts playback");
  assert.equal(gate.isTokenActive("s1", "p2", newer), true);
});

test("reveal gate: queued deadlines scale with queue position and are capped", () => {
  assert.equal(queuedRevealTimeout(0), DEFAULT_REVEAL_TIMEOUT_MS);
  assert.equal(queuedRevealTimeout(1), DEFAULT_REVEAL_TIMEOUT_MS * 2);
  assert.equal(queuedRevealTimeout(10), MAX_QUEUED_REVEAL_TIMEOUT_MS);
  assert.equal(queuedRevealTimeout(-3), DEFAULT_REVEAL_TIMEOUT_MS);
});

test("reveal gate: provisional holds are short, never replace a hold and skip settled attempts", () => {
  const { gate, timers } = makeGate();
  const token = gate.holdProvisional("s1", "p1", "0:a1");
  assert.ok(token);
  assert.equal(gate.stateOf("s1", "p1"), "provisional");
  assert.equal(gate.holdProvisional("s1", "p1", "0:a1"), null, "already held");
  assert.equal(gate.holdProvisional("s1", "p2", null), null, "needs an attempt key");
  timers.advance(PROVISIONAL_REVEAL_TIMEOUT_MS);
  assert.equal(gate.isHeld("s1", "p1"), false, "a lost refetch unmasks quickly");
  assert.equal(gate.isKnown("s1", "p1", "0:a1"), true, "an expired provisional mask is settled");
  assert.equal(gate.holdProvisional("s1", "p1", "0:a1"), null, "later renders never mask it again");

  // markKnown drops a matching provisional hold, but never a real animation hold.
  gate.holdProvisional("s1", "p3", "0:b1");
  gate.markKnown("s1", "p3", "0:other");
  assert.equal(gate.isHeld("s1", "p3"), true);
  gate.markKnown("s1", "p3", "0:b1");
  assert.equal(gate.isHeld("s1", "p3"), false);
  gate.hold("s1", "p4", { queued: true, attemptKey: "0:c1" });
  gate.markKnown("s1", "p4", "0:c1");
  assert.equal(gate.stateOf("s1", "p4"), "queued");

  // A provisional hold is promoted by a real hold without unmasking in between.
  const changes = [];
  gate.onChange((sid) => changes.push(sid));
  gate.holdProvisional("s1", "p5", "0:d1");
  gate.hold("s1", "p5", { queued: true, attemptKey: "0:d1" });
  assert.deepEqual(changes, ["s1"]);
  assert.equal(gate.stateOf("s1", "p5"), "queued");

  assert.equal(gate.releaseSession("s1"), true);
  assert.equal(gate.isKnown("s1", "p1", "0:a1"), false, "releaseSession forgets settled attempts");
  gate.markKnown("s2", "p1", "0:a1");
  gate.releaseAll();
  assert.equal(gate.isKnown("s2", "p1", "0:a1"), false, "releaseAll forgets settled attempts");
});

test("reveal gate: attempt keys are public round + attempt identities", () => {
  assert.equal(revealAttemptKey({ mode: "individual" }, { attemptId: "a1" }), "0:a1");
  assert.equal(revealAttemptKey({ mode: "opposed", opposedRound: 3 }, { attemptId: "a1" }), "3:a1");
  assert.equal(revealAttemptKey({ mode: "opposed" }, { attemptId: "a1" }), "1:a1");
  assert.equal(revealAttemptKey({ mode: "individual" }, { attemptId: null }), null);
  assert.equal(revealRound(null), 0);
});
