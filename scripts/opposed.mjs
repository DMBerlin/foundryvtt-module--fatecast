// Opposed check protocol (T20 JDA): two sides, highest total wins, static-modifier tiebreaker,
// technical tie opens a reroll round. Pure module: no Foundry globals, covered by node:test.
import { CHECK_MODES, PARTICIPANT_ROLES, PARTICIPANT_STATUS } from "./constants.mjs";
import { resolveOpposedCheck } from "./t20/rules.mjs";

export const OPPOSED_REASONS = Object.freeze({
  TOTAL: "total",
  MODIFIER_TIEBREAKER: "modifier_tiebreaker",
  REROLL_REQUIRED: "reroll_required",
  OPPONENT_SKIPPED: "opponent_skipped",
  BOTH_SKIPPED: "both_skipped",
  GM_OVERRIDE: "gm_override",
});

export const OPPOSED_WINNERS = Object.freeze(["a", "b", "tie"]);

const OPPOSED_SIDE_ROLES = new Set([PARTICIPANT_ROLES.SIDE_A, PARTICIPANT_ROLES.SIDE_B]);

export function isOpposedSideRole(role) {
  return OPPOSED_SIDE_ROLES.has(role);
}

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function summarizeSide(p) {
  if (!p) return null;
  return {
    id: p.id ?? null,
    name: p.name ?? "",
    status: p.status ?? null,
    total: finiteOrNull(p.total),
    natural: finiteOrNull(p.natural),
    isNat20: Boolean(p.isNat20),
    isNat1: Boolean(p.isNat1),
    baseModifier: finiteOrNull(p.baseModifier),
    take10: Boolean(p.take10),
    skillKey: p.skillKey ?? null,
    attributeKey: p.attributeKey ?? null,
    oficioKey: p.oficioKey ?? null,
  };
}

/** Returns the first `sideA` and `sideB` participants (or `null` when missing). */
export function getOpposedSides(participants) {
  const list = Array.isArray(participants) ? participants : [];
  return {
    sideA: list.find((p) => p?.role === PARTICIPANT_ROLES.SIDE_A) ?? null,
    sideB: list.find((p) => p?.role === PARTICIPANT_ROLES.SIDE_B) ?? null,
  };
}

/** Exactly two participants: one `sideA` and one `sideB`. Never throws. */
export function validateOpposedParticipants(participants) {
  if (!Array.isArray(participants) || participants.length !== 2) {
    const count = Array.isArray(participants) ? participants.length : 0;
    return { valid: false, message: `Fatecast opposed: exactly 2 participants are required (received ${count})` };
  }
  const roles = participants.map((p) => p?.role);
  const countA = roles.filter((r) => r === PARTICIPANT_ROLES.SIDE_A).length;
  const countB = roles.filter((r) => r === PARTICIPANT_ROLES.SIDE_B).length;
  if (countA !== 1 || countB !== 1) {
    return {
      valid: false,
      message: `Fatecast opposed: exactly one "sideA" and one "sideB" are required (received ${roles.join(", ")})`,
    };
  }
  const [first, second] = participants;
  if (sameTargetDocument(first, second)) {
    return { valid: false, message: "Fatecast opposed: Side A and Side B must be different targets" };
  }
  return { valid: true, message: null };
}

/** A positive integer opposed round from a number or a `data-opposed-round` string; else null. */
export function parseOpposedRound(value) {
  if (value === null || value === undefined || value === "") return null;
  const round = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isSafeInteger(round) && round >= 1 ? round : null;
}

const uuidOf = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * Whether two participants point at the same canonical target document: the same token, or the
 * same actor when either side has no token (two unlinked tokens of one actor stay distinct).
 */
export function sameTargetDocument(a, b) {
  const tokenA = uuidOf(a?.tokenUuid);
  const tokenB = uuidOf(b?.tokenUuid);
  if (tokenA && tokenB) return tokenA === tokenB;
  const actorA = uuidOf(a?.actorUuid);
  const actorB = uuidOf(b?.actorUuid);
  return Boolean(actorA && actorB && actorA === actorB);
}

export function isTiebreakerRound(session) {
  return session?.mode === CHECK_MODES.OPPOSED && Number.isInteger(session.opposedRound) && session.opposedRound > 1;
}

/** Resolves one round once both sides acted (rolled or skipped). */
export function evaluateOpposedRound(sideA, sideB, round) {
  if (!sideA || !sideB) throw new TypeError("Fatecast opposed: both sides are required");
  const skippedA = sideA.status === PARTICIPANT_STATUS.SKIPPED;
  const skippedB = sideB.status === PARTICIPANT_STATUS.SKIPPED;
  const rolledA = sideA.status === PARTICIPANT_STATUS.ROLLED;
  const rolledB = sideB.status === PARTICIPANT_STATUS.ROLLED;
  if (!(skippedA || rolledA) || !(skippedB || rolledB)) {
    throw new RangeError("Fatecast opposed: both sides must have rolled or been skipped");
  }
  const base = { round, sideA: summarizeSide(sideA), sideB: summarizeSide(sideB) };

  if (skippedA && skippedB) {
    return { winner: "tie", winnerParticipantId: null, reason: OPPOSED_REASONS.BOTH_SKIPPED, margin: 0, ...base };
  }
  if (skippedA) {
    return { winner: "b", winnerParticipantId: sideB.id, reason: OPPOSED_REASONS.OPPONENT_SKIPPED, margin: null, ...base };
  }
  if (skippedB) {
    return { winner: "a", winnerParticipantId: sideA.id, reason: OPPOSED_REASONS.OPPONENT_SKIPPED, margin: null, ...base };
  }

  const modA = finiteOrNull(sideA.baseModifier);
  const modB = finiteOrNull(sideB.baseModifier);
  // An unknown modifier cannot break a tie: inventing +0 would beat a real negative modifier.
  if (sideA.total === sideB.total && (modA === null || modB === null)) {
    return { winner: "tie", winnerParticipantId: null, reason: OPPOSED_REASONS.REROLL_REQUIRED, margin: 0, ...base };
  }
  // With different totals the modifier is never consulted, so 0 is only a placeholder.
  const { winner, reason, margin } = resolveOpposedCheck(
    { total: sideA.total, modifier: modA ?? 0 },
    { total: sideB.total, modifier: modB ?? 0 },
  );
  return { winner, winnerParticipantId: winnerIdOf(winner, sideA, sideB), reason, margin, ...base };
}

function winnerIdOf(winner, sideA, sideB) {
  if (winner === "a") return sideA?.id ?? null;
  if (winner === "b") return sideB?.id ?? null;
  return null;
}

/** Clears the per-round roll fields in place, keeping identity, role and sheet data. */
export function resetParticipantForOpposedRound(participant) {
  return Object.assign(participant, {
    status: PARTICIPANT_STATUS.PENDING,
    total: null,
    natural: null,
    isNat20: false,
    isNat1: false,
    success: null,
    margin: null,
    autoOutcome: false,
    situationalBonus: null,
    helpBonusApplied: null,
    take10: false,
    rollMode: null,
    formula: null,
    rollJSON: null,
    attemptId: null,
    rolledByUserId: null,
    rolledByGM: false,
    rolledAtSeq: null,
  });
}

/** GM decision on a technical tie: `a`, `b` or `tie` (a draw). */
export function resolveManualOpposedTie({ winner, sideA, sideB, round } = {}) {
  if (!OPPOSED_WINNERS.includes(winner)) {
    throw new RangeError(`Fatecast opposed: invalid winner "${winner}"`);
  }
  return {
    winner,
    winnerParticipantId: winnerIdOf(winner, sideA, sideB),
    reason: OPPOSED_REASONS.GM_OVERRIDE,
    margin: 0,
    round,
    sideA: summarizeSide(sideA),
    sideB: summarizeSide(sideB),
  };
}

/** i18n keys explaining how an opposed round was decided. */
export const OPPOSED_REASON_KEYS = Object.freeze({
  [OPPOSED_REASONS.TOTAL]: "FATECAST.Opposed.Reason.Total",
  [OPPOSED_REASONS.MODIFIER_TIEBREAKER]: "FATECAST.Opposed.Reason.ModifierTiebreaker",
  [OPPOSED_REASONS.REROLL_REQUIRED]: "FATECAST.Opposed.Reason.RerollRequired",
  [OPPOSED_REASONS.OPPONENT_SKIPPED]: "FATECAST.Opposed.Reason.OpponentSkipped",
  [OPPOSED_REASONS.BOTH_SKIPPED]: "FATECAST.Opposed.Reason.BothSkipped",
  [OPPOSED_REASONS.GM_OVERRIDE]: "FATECAST.Opposed.Reason.GmOverride",
});

/**
 * UI state of an Opposed session (shared by the Popup and the Chat card): sides, round, the
 * decided winner (`null` while undecided or awaiting a tiebreaker) and the reason key.
 * Returns null for any other mode.
 */
export function describeOpposedSession(session) {
  if (session?.mode !== CHECK_MODES.OPPOSED) return null;
  const { sideA, sideB } = getOpposedSides(session.participants);
  const outcome = session.opposedOutcome && typeof session.opposedOutcome === "object" ? session.opposedOutcome : null;
  const awaitingTiebreaker = session.phase === "awaiting_tiebreaker";
  const decided = Boolean(outcome) && !awaitingTiebreaker && OPPOSED_WINNERS.includes(outcome.winner);
  const winner = decided ? outcome.winner : null;
  const round = Number.isSafeInteger(session.opposedRound) && session.opposedRound >= 1 ? session.opposedRound : 1;
  return {
    round,
    sideAId: sideA?.id ?? null,
    sideBId: sideB?.id ?? null,
    awaitingTiebreaker,
    decided,
    winner,
    winnerId: winner === "a" ? (sideA?.id ?? null) : winner === "b" ? (sideB?.id ?? null) : null,
    reason: outcome?.reason ?? null,
    reasonKey: outcome?.reason ? (OPPOSED_REASON_KEYS[outcome.reason] ?? null) : null,
    margin: typeof outcome?.margin === "number" && Number.isFinite(outcome.margin) ? outcome.margin : null,
  };
}

/** `"a"`, `"b"` or null for a participant id of a described Opposed session. */
export function opposedSideOf(described, participantId) {
  if (!described || !participantId) return null;
  if (participantId === described.sideAId) return "a";
  if (participantId === described.sideBId) return "b";
  return null;
}

/** `"winner"`, `"loser"`, `"tie"` or null (undecided) for one side of a described Opposed session. */
export function opposedResultOf(described, participantId) {
  const side = opposedSideOf(described, participantId);
  if (!side || !described.decided) return null;
  if (described.winner === "tie") return "tie";
  return described.winner === side ? "winner" : "loser";
}
