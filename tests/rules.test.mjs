import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateHelpBonus,
  evaluateCheckResult,
  evaluateExtendedProgress,
  evaluateGroupCheck,
  extractNatural,
  isResistanceSkill,
  projectSessionForAudience,
  resolveOpposedCheck,
} from "../scripts/t20/rules.mjs";
import { GROUP_CRITERIA, NAT20_RULES } from "../scripts/constants.mjs";

test("isResistanceSkill uses real tormenta20 1.6.x keys (fort, refl, vont)", () => {
  assert.equal(isResistanceSkill("fort"), true);
  assert.equal(isResistanceSkill("refl"), true);
  assert.equal(isResistanceSkill("vont"), true);
  assert.equal(isResistanceSkill("ref"), false);
  assert.equal(isResistanceSkill("perc"), false);
});

test("extractNatural reads only the kept d20 in 1d20, 2d20kh/kl, and ignores bonus dice", () => {
  assert.equal(
    extractNatural([{ faces: 20, results: [{ result: 14, active: true }] }]),
    14,
  );
  assert.equal(
    extractNatural([
      {
        faces: 20,
        results: [
          { result: 3, active: false, discarded: true },
          { result: 19, active: true },
        ],
      },
      { faces: 4, results: [{ result: 4, active: true }] },
    ]),
    19,
  );
  assert.equal(extractNatural([{ faces: 6, results: [{ result: 6, active: true }] }]), null);
});

test("calculateHelpBonus follows Tormenta20 JDA CD 10 progression and nat20/nat1 rules", () => {
  assert.equal(calculateHelpBonus(9), 0);
  assert.equal(calculateHelpBonus(10), 1);
  assert.equal(calculateHelpBonus(19), 1);
  assert.equal(calculateHelpBonus(20), 2);
  assert.equal(calculateHelpBonus(29), 2);
  assert.equal(calculateHelpBonus(30), 3);
  assert.equal(calculateHelpBonus(45), 4);

  // RAW T20 JDA auto-failure on nat 1 even with total >= 10, auto-success min +1 on nat 20
  assert.equal(calculateHelpBonus(22, { natural: 1 }), 0);
  assert.equal(calculateHelpBonus(8, { natural: 20 }), 1);
  assert.equal(calculateHelpBonus(22, { natural: 1, take10: true }), 2);

  assert.throws(() => calculateHelpBonus(Number.NaN), TypeError);
});

test("evaluateCheckResult handles open checks (dc == null) without false success", () => {
  const open = evaluateCheckResult({ total: 18, dc: null, natural: 12 });
  assert.deepEqual(open, {
    success: null,
    margin: null,
    isNat20: false,
    isNat1: false,
    autoOutcome: false,
  });
});

test("evaluateCheckResult defaults to RAW T20 JDA auto 20/1 and supports house-rule highlight-only", () => {
  const rawNat20 = evaluateCheckResult({ total: 22, dc: 35, natural: 20 });
  assert.equal(rawNat20.success, true);
  assert.equal(rawNat20.autoOutcome, true);
  assert.equal(rawNat20.margin, null);

  const rawNat1 = evaluateCheckResult({ total: 28, dc: 15, natural: 1 });
  assert.equal(rawNat1.success, false);
  assert.equal(rawNat1.autoOutcome, true);
  assert.equal(rawNat1.margin, null);

  const houseNat20 = evaluateCheckResult({
    total: 22,
    dc: 35,
    natural: 20,
    isResistance: false,
    nat20Rule: NAT20_RULES.HIGHLIGHT_ONLY,
  });
  assert.equal(houseNat20.success, false);
  assert.equal(houseNat20.isNat20, true);
  assert.equal(houseNat20.autoOutcome, false);
  assert.equal(houseNat20.margin, -13);

  // Resistances always auto-crit even with house rule
  const resNat1 = evaluateCheckResult({
    total: 25,
    dc: 15,
    natural: 1,
    isResistance: true,
    nat20Rule: NAT20_RULES.HIGHLIGHT_ONLY,
  });
  assert.equal(resNat1.success, false);
  assert.equal(resNat1.autoOutcome, true);

  // take10 suppresses natural 20/1
  const take10 = evaluateCheckResult({ total: 24, dc: 20, natural: 20, take10: true });
  assert.equal(take10.isNat20, false);
  assert.equal(take10.autoOutcome, false);
  assert.equal(take10.margin, 4);

  assert.throws(() => evaluateCheckResult({ total: Number.NaN, dc: 15 }), TypeError);
  assert.throws(() => evaluateCheckResult({ total: 15, dc: 15, natural: 21 }), RangeError);
});

test("resolveOpposedCheck breaks ties by static modifier, then requests reroll", () => {
  assert.deepEqual(
    resolveOpposedCheck({ total: 22, modifier: 10 }, { total: 18, modifier: 12 }),
    { winner: "a", reason: "total", margin: 4 },
  );
  assert.deepEqual(
    resolveOpposedCheck({ total: 20, modifier: 14 }, { total: 20, modifier: 10 }),
    { winner: "a", reason: "modifier_tiebreaker", margin: 0 },
  );
  assert.deepEqual(
    resolveOpposedCheck({ total: 20, modifier: 10 }, { total: 20, modifier: 10 }),
    { winner: "tie", reason: "reroll_required", margin: 0 },
  );
  assert.throws(() => resolveOpposedCheck({ total: "20", modifier: 10 }, { total: 20, modifier: 10 }), TypeError);
});

test("evaluateExtendedProgress freezes on the first terminal threshold in event order", () => {
  const wonFirst = evaluateExtendedProgress(
    [
      { success: true },
      { success: false },
      { success: true },
      { success: false },
      { success: true },
      { success: false }, // ignored because targetSuccesses=3 was already reached
    ],
    { targetSuccesses: 3, maxFailures: 3 },
  );
  assert.equal(wonFirst.status, "success");
  assert.equal(wonFirst.successes, 3);
  assert.equal(wonFirst.failures, 2);

  const lostFirst = evaluateExtendedProgress(
    [{ success: false }, { success: false }, { success: false }, { success: true }],
    { targetSuccesses: 3, maxFailures: 3 },
  );
  assert.equal(lostFirst.status, "failure");
  assert.equal(lostFirst.failures, 3);
  assert.equal(lostFirst.successes, 0);

  assert.throws(() => evaluateExtendedProgress([], { targetSuccesses: 0 }), RangeError);
});

test("evaluateGroupCheck handles skipped PJs, strict majority, and empty sets safely", () => {
  // 4 PJs, 1 skipped -> 2/3 passed = strict majority
  const maj = evaluateGroupCheck(
    [{ success: true }, { success: true }, { success: false }, { skipped: true }],
    GROUP_CRITERIA.MAJORITY,
  );
  assert.equal(maj.totalEligible, 3);
  assert.equal(maj.groupSuccess, true);

  // 2/4 tie is NOT strict majority
  const tie = evaluateGroupCheck(
    [{ success: true }, { success: true }, { success: false }, { success: false }],
    GROUP_CRITERIA.MAJORITY,
  );
  assert.equal(tie.groupSuccess, false);

  // Empty eligible set is never vacuously true
  const emptyAll = evaluateGroupCheck([{ skipped: true }], GROUP_CRITERIA.ALL);
  assert.equal(emptyAll.groupSuccess, false);
});

test("projectSessionForAudience strips dc, margin, success, and groupSuccess when hiddenDc is active for players", () => {
  const session = {
    sessionId: "sess-1",
    mode: "individual",
    delivery: "popup",
    phase: "resolved",
    title: "Sentir a emboscada",
    skillKey: "perc",
    attributeKey: "sab",
    dc: 25,
    hiddenDc: true,
    groupSummary: { groupSuccess: false },
    participants: [
      {
        id: "p1",
        actorUuid: "Actor.abc",
        name: "Kael",
        role: "target",
        status: "rolled",
        total: 22,
        natural: 10,
        isNat20: false,
        isNat1: false,
        success: false,
        margin: -3,
        autoOutcome: false,
      },
    ],
  };

  const playerView = projectSessionForAudience(session, { isGM: false });
  const serialized = JSON.stringify(playerView);
  assert.equal("dc" in playerView, false);
  assert.equal("groupSummary" in playerView, false);
  assert.equal("success" in playerView.participants[0], false);
  assert.equal("margin" in playerView.participants[0], false);
  assert.equal(serialized.includes('"dc"'), false);
  assert.equal(serialized.includes('"margin"'), false);
  assert.equal(serialized.includes('"success"'), false);
  assert.equal(playerView.participants[0].total, 22);

  const gmView = projectSessionForAudience(session, { isGM: true });
  assert.equal(gmView.dc, 25);
  assert.equal(gmView.participants[0].success, false);
  assert.equal(gmView.participants[0].margin, -3);
});

test("evaluateGroupCheck: an open group check (dc: null) where everyone rolled has nothing pending", () => {
  const open = (status) => ({ status, success: null });
  const done = evaluateGroupCheck([open("rolled"), open("rolled"), { status: "skipped", skipped: true }], GROUP_CRITERIA.ALL);
  assert.deepEqual(
    [done.totalEligible, done.passed, done.failed, done.pending, done.groupSuccess],
    [2, 0, 0, 0, null],
  );
  const partial = evaluateGroupCheck([open("rolled"), open("pending")], GROUP_CRITERIA.MAJORITY);
  assert.equal(partial.pending, 1);
  assert.equal(partial.groupSuccess, null);
  assert.equal(evaluateGroupCheck([{ rolled: true, success: null }]).pending, 0);
});

test("evaluateGroupCheck: status is authoritative, success is the fallback without one", () => {
  // A pending entry never counts as completed, whatever its success field says.
  const stale = evaluateGroupCheck([{ status: "pending", success: true }, { status: "rolled", success: true }], GROUP_CRITERIA.ALL);
  assert.equal(stale.pending, 1);
  assert.equal(stale.passed, 1);
  assert.equal(stale.groupSuccess, null);
  const decided = evaluateGroupCheck([{ status: "rolled", success: true }, { status: "rolled", success: true }], GROUP_CRITERIA.ALL);
  assert.equal(decided.groupSuccess, true);
  // Legacy entries without status still use the boolean verdict.
  assert.equal(evaluateGroupCheck([{ success: false }, {}], GROUP_CRITERIA.ALL).pending, 1);
});

test("evaluateGroupCheck: status overrides stale rolled/skipped fields", () => {
  // status "pending" stays pending even with a stale rolled flag; status "skipped" leaves the denominator.
  const result = evaluateGroupCheck(
    [
      { status: "pending", rolled: true, success: true },
      { status: "skipped", success: false },
      { status: "rolled", success: true },
    ],
    GROUP_CRITERIA.ALL,
  );
  assert.deepEqual(
    [result.totalEligible, result.passed, result.failed, result.pending, result.groupSuccess],
    [2, 1, 0, 1, null],
  );
  // A stale skipped flag never removes an entry whose status says it rolled.
  const rolled = evaluateGroupCheck([{ status: "rolled", skipped: true, success: false }], GROUP_CRITERIA.ALL);
  assert.deepEqual([rolled.totalEligible, rolled.failed, rolled.groupSuccess], [1, 1, false]);
  // Without status, the legacy skipped/rolled fields still apply.
  const legacy = evaluateGroupCheck([{ skipped: true }, { rolled: true, success: true }], GROUP_CRITERIA.ALL);
  assert.deepEqual([legacy.totalEligible, legacy.pending, legacy.groupSuccess], [1, 0, true]);
});
