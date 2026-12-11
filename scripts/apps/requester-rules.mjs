// Pure Requester rules (mode list, prefill normalization, Opposed sides, Extended setup).
// No Foundry globals, so they are covered by node:test.
import { CHECK_MODES, EXTENDED_DEFAULT_MAX_FAILURES } from "../constants.mjs";
import { SUPPORTED_MODES, normalizeExtendedId } from "../session.mjs";

/** Session modes plus Extended, which creates a tracker instead of a session. */
export const REQUESTER_MODES = Object.freeze([...SUPPORTED_MODES, CHECK_MODES.EXTENDED]);

export const EXTENDED_LIMITS = Object.freeze({
  TARGET_SUCCESSES_MIN: 1,
  TARGET_SUCCESSES_MAX: 20,
  TARGET_SUCCESSES_DEFAULT: 3,
  MAX_FAILURES_MIN: 1,
  MAX_FAILURES_MAX: 10,
  MAX_FAILURES_DEFAULT: EXTENDED_DEFAULT_MAX_FAILURES,
});

const PREFILL_TARGET_MODES = Object.freeze(["all", "selected", "manual"]);

function clampInt(value, fallback, min, max) {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function clampTargetSuccesses(value, fallback = EXTENDED_LIMITS.TARGET_SUCCESSES_DEFAULT) {
  return clampInt(value, fallback, EXTENDED_LIMITS.TARGET_SUCCESSES_MIN, EXTENDED_LIMITS.TARGET_SUCCESSES_MAX);
}

export function clampMaxFailures(value, fallback = EXTENDED_LIMITS.MAX_FAILURES_DEFAULT) {
  return clampInt(value, fallback, EXTENDED_LIMITS.MAX_FAILURES_MIN, EXTENDED_LIMITS.MAX_FAILURES_MAX);
}

/**
 * Config for a new Extended Check: trimmed title, integer DC (or null), `hiddenDc` only with a DC,
 * targetSuccesses in [1, 20] (default 3) and maxFailures in [1, 10] (default 3).
 */
export function normalizeExtendedConfig(config = {}) {
  const source = config && typeof config === "object" ? config : {};
  const raw = source.dc;
  const blank = raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "");
  const n = blank ? NaN : Number(raw);
  const dc = Number.isFinite(n) ? Math.trunc(n) : null;
  return {
    title: typeof source.title === "string" ? source.title.trim() : "",
    dc,
    hiddenDc: dc !== null && Boolean(source.hiddenDc),
    targetSuccesses: clampTargetSuccesses(source.targetSuccesses),
    maxFailures: clampMaxFailures(source.maxFailures),
  };
}

/** `targetMode` (enricher) or `targetsMode` alias; `null` when absent or unknown. */
export function prefillTargetMode(prefill) {
  const mode = prefill?.targetMode ?? prefill?.targetsMode;
  return PREFILL_TARGET_MODES.includes(mode) ? mode : null;
}

/**
 * Extended fields of a prefill (top level or nested `extended`), clamped; only the provided ones.
 */
export function prefillExtendedFields(prefill) {
  const out = {};
  const nested = prefill?.extended && typeof prefill.extended === "object" ? prefill.extended : {};
  const successes = prefill?.targetSuccesses ?? nested.targetSuccesses;
  const failures = prefill?.maxFailures ?? nested.maxFailures;
  if (successes !== undefined && successes !== null) out.targetSuccesses = clampTargetSuccesses(successes);
  if (failures !== undefined && failures !== null) out.maxFailures = clampMaxFailures(failures);
  return out;
}

/** `{ present, extendedId }`: whether the prefill sets the Extended link, and its normalized value. */
export function prefillExtendedLink(prefill) {
  if (!prefill || typeof prefill !== "object" || !("extendedId" in prefill)) return { present: false, extendedId: null };
  return { present: true, extendedId: normalizeExtendedId(prefill.extendedId) };
}

/**
 * Draft fields reset by every fresh (non-empty) prefill before it is applied, so a previous
 * linked (possibly hidden-DC) Extended stage can never leak its DC, hidden flag, link or
 * check-dependent alternate attribute into a new check.
 */
export function freshPrefillReset(prefill) {
  if (!prefill || typeof prefill !== "object" || Object.keys(prefill).length === 0) return null;
  return { extendedId: null, extendedHiddenDc: false, hiddenDc: false, dc: null, dcInvalid: false, altAttribute: null };
}

/**
 * Whether the Requester must keep `hiddenDc` on: the draft is a linked stage of a hidden-DC
 * Extended Check. Only unlinking (`extendedId = null`) releases it.
 */
export function isHiddenDcLocked({ mode = null, extendedId = null, extendedHiddenDc = false } = {}) {
  return Boolean(extendedId) && Boolean(extendedHiddenDc) && canLinkExtended(mode);
}

/**
 * Opposed slots from explicit prefill refs (already resolved to target ids, or null) and a
 * fallback ordered selection. An explicit side always keeps its slot; a missing side falls back
 * to the first candidate that is not the other side. When both explicit refs name the same
 * target, Side A keeps it and Side B falls back.
 */
export function resolveOpposedSlots({ explicitA = null, explicitB = null, base = [] } = {}) {
  const candidates = (Array.isArray(base) ? base : []).filter(Boolean);
  const reservedB = explicitB && explicitB !== explicitA ? explicitB : null;
  const sideAId = explicitA ?? candidates.find((id) => id !== reservedB) ?? null;
  const sideBId = (explicitB && explicitB !== sideAId ? explicitB : null)
    ?? candidates.find((id) => id !== sideAId)
    ?? null;
  return { sideAId, sideBId };
}

/** Opposed sides from an ordered selection: the first id is Side A, the next distinct one Side B. */
export function assignOpposedSides(ids = []) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  return { sideAId: unique[0] ?? null, sideBId: unique[1] ?? null };
}

/**
 * Picks a side for a target. Choosing the target already on the other side swaps the sides, so
 * one target can never be both Side A and Side B.
 */
export function pickOpposedSide({ sideAId = null, sideBId = null } = {}, side, id) {
  if (!id || (side !== "a" && side !== "b")) return { sideAId, sideBId };
  if (side === "a") return { sideAId: id, sideBId: sideBId === id ? (sideAId !== id ? sideAId : null) : sideBId };
  return { sideAId: sideAId === id ? (sideBId !== id ? sideBId : null) : sideAId, sideBId: id };
}

/** Requester issue keys for the Opposed sides. */
export function opposedSideIssues({ sideAId = null, sideBId = null } = {}) {
  const issues = [];
  if (!sideAId) issues.push("FATECAST.Requester.Validation.NoSideA");
  if (!sideBId) issues.push("FATECAST.Requester.Validation.NoSideB");
  if (sideAId && sideAId === sideBId) issues.push("FATECAST.Requester.Validation.SameSide");
  return issues;
}

/** Modes whose resolved stage sessions may feed an Extended Check. */
export function canLinkExtended(mode) {
  return mode !== CHECK_MODES.OPPOSED && mode !== CHECK_MODES.EXTENDED;
}
