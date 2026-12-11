import {
  EXTENDED_DEFAULT_MAX_FAILURES,
  GROUP_CRITERIA,
  HELP_BASE_DC,
  NAT20_RULES,
  T20_RESISTANCES,
} from "../constants.mjs";

function assertFiniteNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`Fatecast rules: "${name}" must be a finite number (received ${value})`);
  }
}

function assertValidNatural(natural) {
  if (natural === null || natural === undefined) return;
  if (!Number.isInteger(natural) || natural < 1 || natural > 20) {
    throw new RangeError(`Fatecast rules: "natural" must be an integer 1..20 or null (received ${natural})`);
  }
}

/**
 * Extracts the active (kept) d20 natural result from an array of die terms.
 * Ignores discarded dice (e.g., 2d20kh / 2d20kl) and non-d20 bonus dice (e.g., 1d4).
 */
export function extractNatural(terms) {
  if (!Array.isArray(terms)) return null;
  for (const term of terms) {
    if (!term || term.faces !== 20 || !Array.isArray(term.results)) continue;
    const kept = term.results.find((r) => r && r.active !== false && !r.discarded);
    if (kept && Number.isInteger(kept.result) && kept.result >= 1 && kept.result <= 20) {
      return kept.result;
    }
  }
  return null;
}

/**
 * Returns whether a skill key corresponds to a Tormenta20 resistance check.
 * Accepts an optional list of keys so callers can inject runtime CONFIG.T20 keys.
 */
export function isResistanceSkill(skillKey, resistanceKeys = T20_RESISTANCES) {
  return resistanceKeys.includes(skillKey);
}

/**
 * Tormenta20 JDA Help rule (CD 10):
 * - total < 10 -> +0
 * - 10..19 -> +1, 20..29 -> +2, 30..39 -> +3, etc.
 * Respects automatic 20/1 natural when enabled (and not take10).
 */
export function calculateHelpBonus(
  total,
  { natural = null, nat20Rule = NAT20_RULES.AUTO_SUCCESS_FAILURE, take10 = false } = {},
) {
  assertFiniteNumber(total, "total");
  assertValidNatural(natural);

  const autoCrit = nat20Rule === NAT20_RULES.AUTO_SUCCESS_FAILURE && !take10;
  if (autoCrit && natural === 1) return 0;
  if (autoCrit && natural === 20) {
    return total < HELP_BASE_DC ? 1 : 1 + Math.floor((total - HELP_BASE_DC) / 10);
  }
  if (total < HELP_BASE_DC) return 0;
  return 1 + Math.floor((total - HELP_BASE_DC) / 10);
}

/**
 * Evaluates a single Tormenta20 check against an optional DC.
 * - If dc is null/undefined (open roll), returns { success: null, margin: null }.
 * - Resistances always treat natural 20/1 as auto-success/auto-failure.
 * - Skills/attributes default to RAW T20 JDA (p. 221: auto-success/failure on 20/1),
 *   with an optional world setting for highlight-only house rules.
 */
export function evaluateCheckResult({
  total,
  dc = null,
  natural = null,
  isResistance = false,
  nat20Rule = NAT20_RULES.AUTO_SUCCESS_FAILURE,
  take10 = false,
}) {
  assertFiniteNumber(total, "total");
  assertValidNatural(natural);

  const isNat20 = !take10 && natural === 20;
  const isNat1 = !take10 && natural === 1;

  if (dc === null || dc === undefined) {
    return {
      success: null,
      margin: null,
      isNat20,
      isNat1,
      autoOutcome: false,
    };
  }

  assertFiniteNumber(dc, "dc");
  const autoCritApplies = isResistance || nat20Rule === NAT20_RULES.AUTO_SUCCESS_FAILURE;

  let success;
  if (autoCritApplies && isNat20) success = true;
  else if (autoCritApplies && isNat1) success = false;
  else success = total >= dc;

  const autoOutcome = autoCritApplies && (isNat20 || isNat1);
  return {
    success,
    margin: autoOutcome ? null : total - dc,
    isNat20,
    isNat1,
    autoOutcome,
  };
}

/**
 * Resolves a Tormenta20 opposed check between side A and side B.
 * Tiebreaker (T20 JDA): higher static skill/attribute modifier wins; if still tied, reroll.
 */
export function resolveOpposedCheck(sideA, sideB) {
  assertFiniteNumber(sideA?.total, "sideA.total");
  assertFiniteNumber(sideA?.modifier, "sideA.modifier");
  assertFiniteNumber(sideB?.total, "sideB.total");
  assertFiniteNumber(sideB?.modifier, "sideB.modifier");

  if (sideA.total > sideB.total) return { winner: "a", reason: "total", margin: sideA.total - sideB.total };
  if (sideB.total > sideA.total) return { winner: "b", reason: "total", margin: sideB.total - sideA.total };

  if (sideA.modifier > sideB.modifier) return { winner: "a", reason: "modifier_tiebreaker", margin: 0 };
  if (sideB.modifier > sideA.modifier) return { winner: "b", reason: "modifier_tiebreaker", margin: 0 };

  return { winner: "tie", reason: "reroll_required", margin: 0 };
}

/**
 * Evaluates a Tormenta20 Extended Check from an ordered event log.
 * Freezes on the first terminal threshold reached (preventing contradictory states).
 */
export function evaluateExtendedProgress(
  events,
  { targetSuccesses, maxFailures = EXTENDED_DEFAULT_MAX_FAILURES },
) {
  if (!Array.isArray(events)) throw new TypeError('Fatecast rules: "events" must be an array');
  if (!Number.isInteger(targetSuccesses) || targetSuccesses < 1) {
    throw new RangeError('Fatecast rules: "targetSuccesses" must be a positive integer');
  }
  if (!Number.isInteger(maxFailures) || maxFailures < 1) {
    throw new RangeError('Fatecast rules: "maxFailures" must be a positive integer');
  }

  let successes = 0;
  let failures = 0;
  let status = "in_progress";

  for (const evt of events) {
    if (status !== "in_progress") break;
    if (evt?.skipped) continue;
    if (evt?.success === true) successes += 1;
    else if (evt?.success === false) failures += 1;

    if (successes >= targetSuccesses) status = "success";
    else if (failures >= maxFailures) status = "failure";
  }

  return { successes, failures, targetSuccesses, maxFailures, status };
}

function hasStatus(e) {
  return typeof e.status === "string" && e.status !== "";
}

/** `status` is authoritative; the legacy `skipped` flag only applies to entries without one. */
function isSkippedEntry(e) {
  return hasStatus(e) ? e.status === "skipped" : e.skipped === true;
}

/**
 * Whether a group entry already rolled. `status` is authoritative: only `"rolled"` is completed
 * (an open check with no DC and `success: null` included), even if stale `rolled`/`success`
 * fields disagree. Entries without a status fall back to `rolled === true` or a boolean `success`.
 */
function isCompletedEntry(e) {
  if (hasStatus(e)) return e.status === "rolled";
  return e.rolled === true || typeof e.success === "boolean";
}

/**
 * Evaluates a Group Effort check with explicit denominator rules:
 * - Skipped/ineligible entries are excluded from the denominator.
 * - Zero eligible entries never return success by vacuity.
 * - Majority is strict (> 50%).
 * - Open checks (completed entries without a boolean verdict) never produce a group verdict.
 */
export function evaluateGroupCheck(entries, criterion = GROUP_CRITERIA.INDIVIDUAL) {
  if (!Array.isArray(entries)) throw new TypeError('Fatecast rules: "entries" must be an array');
  const active = entries.filter((e) => e && !isSkippedEntry(e));
  const completed = active.filter(isCompletedEntry);
  const passed = completed.filter((e) => e.success === true).length;
  const failed = completed.filter((e) => e.success === false).length;
  const pending = active.length - completed.length;
  const decided = pending === 0 && passed + failed === completed.length;

  let groupSuccess = null;
  if (criterion === GROUP_CRITERIA.ALL) {
    if (active.length === 0) groupSuccess = false;
    else if (failed > 0) groupSuccess = false;
    else if (decided) groupSuccess = passed === active.length;
  } else if (criterion === GROUP_CRITERIA.MAJORITY) {
    if (active.length === 0) groupSuccess = false;
    else if (decided) groupSuccess = passed > active.length / 2;
  }

  return {
    criterion,
    totalEligible: active.length,
    passed,
    failed,
    pending,
    groupSuccess,
  };
}

/**
 * Builds an audience-safe projection of a check session.
 * When `hiddenDc` is true and the viewer is not a GM, strictly strips `dc`, `margin`,
 * `success`, `autoOutcome`, and `groupSuccess` so secrets never leak over the wire.
 */
export function projectSessionForAudience(session, { isGM = false } = {}) {
  const hideSecrets = Boolean(session?.hiddenDc) && !isGM;
  const participants = (session?.participants ?? []).map((p) => {
    const base = {
      id: p.id,
      actorUuid: p.actorUuid,
      name: p.name,
      role: p.role,
      status: p.status,
      total: p.total ?? null,
      natural: p.natural ?? null,
      isNat20: Boolean(p.isNat20),
      isNat1: Boolean(p.isNat1),
    };
    if (!hideSecrets) {
      base.success = p.success ?? null;
      base.margin = p.margin ?? null;
      base.autoOutcome = Boolean(p.autoOutcome);
    }
    return base;
  });

  const projected = {
    sessionId: session.sessionId,
    mode: session.mode,
    delivery: session.delivery,
    phase: session.phase,
    title: session.title ?? "",
    skillKey: session.skillKey ?? null,
    attributeKey: session.attributeKey ?? null,
    hiddenDc: Boolean(session.hiddenDc),
    // GM-defined roll parameters are public: players see them as read-only badges.
    situationalBonus: Number.isFinite(session.situationalBonus) ? session.situationalBonus : 0,
    rollMode: session.rollMode ?? "normal",
    // Lifecycle flags are public: every audience must see a closed/superseded check as terminal.
    closed: Boolean(session.closed),
    cancelled: Boolean(session.cancelled),
    superseded: Boolean(session.superseded),
    participants,
  };

  if (!hideSecrets) {
    projected.dc = session.dc ?? null;
    if (session.groupSummary) projected.groupSummary = session.groupSummary;
  }

  return projected;
}
