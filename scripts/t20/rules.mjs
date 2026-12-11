import {
  EXTENDED_DEFAULT_MAX_FAILURES,
  HELP_BASE_DC,
  NAT20_RULES,
  T20_RESISTANCES,
} from "../constants.mjs";

/**
 * Tormenta20 JDA Help rule (CD 10):
 * - total < 10 -> +0
 * - 10..19 -> +1, 20..29 -> +2, 30..39 -> +3, etc.
 */
export function calculateHelpBonus(total) {
  if (!Number.isFinite(total) || total < HELP_BASE_DC) return 0;
  return 1 + Math.floor((total - HELP_BASE_DC) / 10);
}

/**
 * Returns whether a skill key corresponds to a Tormenta20 resistance check.
 */
export function isResistanceSkill(skillKey) {
  return T20_RESISTANCES.includes(skillKey);
}

/**
 * Evaluates a single Tormenta20 check against a DC.
 * Resistances always treat natural 20 as auto-success and natural 1 as auto-failure.
 * Skills/attributes follow the world `nat20Rule` setting (RAW = highlight only).
 */
export function evaluateCheckResult({
  total,
  dc,
  natural = null,
  isResistance = false,
  nat20Rule = NAT20_RULES.HIGHLIGHT_ONLY,
  take10 = false,
}) {
  const isNat20 = !take10 && natural === 20;
  const isNat1 = !take10 && natural === 1;
  const autoCritApplies = isResistance || nat20Rule === NAT20_RULES.AUTO_SUCCESS_FAILURE;

  let success;
  if (autoCritApplies && isNat20) success = true;
  else if (autoCritApplies && isNat1) success = false;
  else success = total >= dc;

  const margin = total - dc;
  return {
    success,
    margin,
    isNat20,
    isNat1,
    autoOutcome: autoCritApplies && (isNat20 || isNat1),
  };
}

/**
 * Resolves a Tormenta20 opposed check between side A and side B.
 * Tiebreaker (T20 JDA): higher total modifier wins; if still tied, technical tie (reroll).
 */
export function resolveOpposedCheck(sideA, sideB) {
  if (sideA.total > sideB.total) return { winner: "a", reason: "total", margin: sideA.total - sideB.total };
  if (sideB.total > sideA.total) return { winner: "b", reason: "total", margin: sideB.total - sideA.total };

  if (sideA.modifier > sideB.modifier) return { winner: "a", reason: "modifier_tiebreaker", margin: 0 };
  if (sideB.modifier > sideA.modifier) return { winner: "b", reason: "modifier_tiebreaker", margin: 0 };

  return { winner: "tie", reason: "reroll_required", margin: 0 };
}

/**
 * Evaluates the current status of a Tormenta20 Extended Check.
 */
export function evaluateExtendedProgress({
  successes,
  failures,
  targetSuccesses,
  maxFailures = EXTENDED_DEFAULT_MAX_FAILURES,
}) {
  if (successes >= targetSuccesses) return "success";
  if (failures >= maxFailures) return "failure";
  return "in_progress";
}
