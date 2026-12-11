import test from "node:test";
import assert from "node:assert/strict";
import { gmHiddenDcOverlay, groupSummaryView, verdictFor } from "../scripts/chat-verdicts.mjs";

const rolled = (id, extra = {}) => ({ id, status: "rolled", total: 18, ...extra });

test("verdictFor: hidden DC only ever shows Recorded", () => {
  const row = { state: "rolled", success: true, isNat20: true, autoOutcome: true };
  assert.equal(verdictFor(row, true).css, "recorded");
  assert.equal(verdictFor(row, false).css, "crit-success");
  assert.equal(verdictFor({ state: "pending" }, false), null);
});

test("gmHiddenDcOverlay: real DC, verdicts and margins for rolled participants only", () => {
  const overlay = gmHiddenDcOverlay({
    hiddenDc: true,
    dc: 20,
    participants: [
      rolled("a", { success: false, margin: -2 }),
      rolled("b", { success: true, isNat20: true, autoOutcome: true, margin: null, total: 21 }),
      { id: "c", status: "pending", total: null },
      { id: "d", status: "skipped", total: null },
      rolled("e", { total: 0, success: false, isNat1: true, autoOutcome: true }),
    ],
  });
  assert.equal(overlay.dc, 20);
  assert.deepEqual(
    overlay.participants.map((p) => [p.id, p.verdict?.css, p.margin]),
    [
      ["a", "failure", -2],
      ["b", "crit-success", null],
      ["e", "crit-failure", null],
    ],
  );
  assert.equal(overlay.participants[1].isNat20, true);
});

test("gmHiddenDcOverlay: nothing to reveal without a hidden DC", () => {
  assert.equal(gmHiddenDcOverlay({ hiddenDc: false, dc: 15, participants: [rolled("a")] }), null);
  assert.equal(gmHiddenDcOverlay(null), null);
});

test("gmHiddenDcOverlay: a player-safe projection reveals nothing", () => {
  const overlay = gmHiddenDcOverlay({ hiddenDc: true, participants: [rolled("a")] });
  assert.equal(overlay.dc, null);
  assert.deepEqual(overlay.participants.map((p) => [p.verdict, p.margin]), [[null, null]]);
});

test("gmHiddenDcOverlay: the GM gets the secret group verdict of a hidden-DC group check", () => {
  const overlay = gmHiddenDcOverlay({
    hiddenDc: true,
    dc: 15,
    groupCriterion: "majority",
    groupSummary: { criterion: "majority", passed: 2, failed: 1, pending: 0, groupSuccess: true },
    participants: [rolled("a", { success: true }), rolled("b", { success: true }), rolled("c", { success: false })],
  });
  assert.deepEqual(overlay.groupSummary, {
    criterion: "FATECAST.Chat.Group.Majority",
    passed: 2,
    failed: 1,
    pending: 0,
    verdict: { label: "FATECAST.Verdict.Success", css: "success" },
  });
  // Without a group summary (e.g. Individual) the overlay carries none.
  assert.equal(gmHiddenDcOverlay({ hiddenDc: true, dc: 15, participants: [] }).groupSummary, null);
});

test("groupSummaryView: undecided groups have no verdict and fall back to the session criterion", () => {
  const view = groupSummaryView({ passed: 1, failed: 0, pending: 2, groupSuccess: null }, "all");
  assert.equal(view.criterion, "FATECAST.Chat.Group.All");
  assert.equal(view.pending, 2);
  assert.equal(view.verdict, null);
  assert.equal(groupSummaryView(null), null);
});
