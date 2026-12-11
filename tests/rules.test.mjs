import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateHelpBonus,
  evaluateCheckResult,
  evaluateExtendedProgress,
  isResistanceSkill,
  resolveOpposedCheck,
} from "../scripts/t20/rules.mjs";
import { NAT20_RULES } from "../scripts/constants.mjs";

test("calculateHelpBonus follows Tormenta20 JDA CD 10 progression", () => {
  assert.equal(calculateHelpBonus(9), 0);
  assert.equal(calculateHelpBonus(10), 1);
  assert.equal(calculateHelpBonus(19), 1);
  assert.equal(calculateHelpBonus(20), 2);
  assert.equal(calculateHelpBonus(29), 2);
  assert.equal(calculateHelpBonus(30), 3);
  assert.equal(calculateHelpBonus(45), 4);
});

test("isResistanceSkill recognizes fort, ref, vont only", () => {
  assert.equal(isResistanceSkill("fort"), true);
  assert.equal(isResistanceSkill("ref"), true);
  assert.equal(isResistanceSkill("vont"), true);
  assert.equal(isResistanceSkill("perc"), false);
});

test("evaluateCheckResult applies auto crit on resistances regardless of setting", () => {
  const nat20Res = evaluateCheckResult({
    total: 21,
    dc: 35,
    natural: 20,
    isResistance: true,
    nat20Rule: NAT20_RULES.HIGHLIGHT_ONLY,
  });
  assert.equal(nat20Res.success, true);
  assert.equal(nat20Res.autoOutcome, true);

  const nat1Res = evaluateCheckResult({
    total: 25,
    dc: 15,
    natural: 1,
    isResistance: true,
    nat20Rule: NAT20_RULES.HIGHLIGHT_ONLY,
  });
  assert.equal(nat1Res.success, false);
  assert.equal(nat1Res.autoOutcome, true);
});

test("evaluateCheckResult respects RAW vs house rule on regular skills", () => {
  const rawSkill = evaluateCheckResult({
    total: 22,
    dc: 30,
    natural: 20,
    isResistance: false,
    nat20Rule: NAT20_RULES.HIGHLIGHT_ONLY,
  });
  assert.equal(rawSkill.success, false);
  assert.equal(rawSkill.isNat20, true);
  assert.equal(rawSkill.autoOutcome, false);

  const houseSkill = evaluateCheckResult({
    total: 22,
    dc: 30,
    natural: 20,
    isResistance: false,
    nat20Rule: NAT20_RULES.AUTO_SUCCESS_FAILURE,
  });
  assert.equal(houseSkill.success, true);
  assert.equal(houseSkill.autoOutcome, true);
});

test("resolveOpposedCheck breaks ties by total modifier, then requests reroll", () => {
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
});

test("evaluateExtendedProgress tracks target successes vs 3 failures", () => {
  assert.equal(evaluateExtendedProgress({ successes: 2, failures: 2, targetSuccesses: 3 }), "in_progress");
  assert.equal(evaluateExtendedProgress({ successes: 3, failures: 2, targetSuccesses: 3 }), "success");
  assert.equal(evaluateExtendedProgress({ successes: 2, failures: 3, targetSuccesses: 3 }), "failure");
});
