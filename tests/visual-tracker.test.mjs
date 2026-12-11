import test from "node:test";
import assert from "node:assert/strict";
import { VisualAttemptTracker } from "../scripts/visual-tracker.mjs";

const rolled = (id, attemptId) => ({ id, status: "rolled", attemptId });
const pending = (id) => ({ id, status: "pending", attemptId: null });
const snapshot = (sessionId, participants) => ({ sessionId, participants });
const ids = (list) => list.map((p) => p.id);
const HYDRATE = { hydrate: true };

test("visual tracker: hydration (F5) seeds existing rolls without replaying them", () => {
  const tracker = new VisualAttemptTracker();
  const first = snapshot("s1", [rolled("a", "x1"), rolled("b", "x2"), pending("c")]);
  assert.deepEqual(tracker.collect(first, HYDRATE), []);
  // The same snapshot again, live or hydrated, replays nothing either.
  assert.deepEqual(tracker.collect(first), []);
  assert.deepEqual(tracker.collect(first, HYDRATE), []);
  // A roll arriving after hydration animates exactly once.
  const next = snapshot("s1", [rolled("a", "x1"), rolled("b", "x2"), rolled("c", "x3")]);
  assert.deepEqual(ids(tracker.collect(next)), ["c"]);
  assert.deepEqual(tracker.collect(next), []);
  // A reconnect refetch seeds rolls missed meanwhile instead of replaying them.
  assert.deepEqual(tracker.collect(snapshot("s1", [rolled("a", "x4")]), HYDRATE), []);
  assert.deepEqual(tracker.collect(snapshot("s1", [rolled("a", "x4")])), []);
});

test("visual tracker: a connected client's first live snapshot still animates its rolls", () => {
  const tracker = new VisualAttemptTracker();
  // E.g. the session's first broadcast this client saw already carries a roll.
  assert.deepEqual(ids(tracker.collect(snapshot("s2", [rolled("a", "y1"), pending("b")]))), ["a"]);
  assert.deepEqual(tracker.collect(snapshot("s2", [rolled("a", "y1"), pending("b")])), []);
  // A reroll (new attemptId) is a new visual; sessions are tracked independently.
  assert.deepEqual(ids(tracker.collect(snapshot("s2", [rolled("a", "y2"), rolled("b", "y3")]))), ["a", "b"]);
  assert.deepEqual(ids(tracker.collect(snapshot("s3", [rolled("a", "y1")]))), ["a"]);
  assert.deepEqual(tracker.collect(null), []);
});

test("visual tracker: a large session is never partially evicted; memory is bounded by sessions", () => {
  const tracker = new VisualAttemptTracker({ sessionLimit: 2 });
  const big = Array.from({ length: 500 }, (_, i) => rolled(`p${i}`, `a${i}`));
  assert.deepEqual(tracker.collect(snapshot("big", big), HYDRATE), []);
  tracker.collect(snapshot("other", []));
  // Every attempt of the active session is still remembered.
  assert.deepEqual(tracker.collect(snapshot("big", big)), []);
  // "big" was touched last, so adding a third session evicts "other", not "big".
  tracker.collect(snapshot("s3", []));
  assert.deepEqual(tracker.collect(snapshot("big", big)), []);
  assert.deepEqual(ids(tracker.collect(snapshot("other", [rolled("z", "z1")]))), ["z"]);
});
