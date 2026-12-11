// Maps transport, session and adapter error codes to friendly i18n messages. Pure module: the
// i18n service is injected (defaults to game.i18n), so it is covered by node:test.

export const ERROR_MESSAGES = Object.freeze({
  // Transport
  NOT_ACTIVE_GM: "FATECAST.Errors.NotActiveGM",
  NO_ACTIVE_GM: "FATECAST.Errors.NoActiveGM",
  GM_UNREACHABLE: "FATECAST.Errors.GMUnreachable",
  PERMISSION_DENIED: "FATECAST.Errors.NotAuthorized",
  NOT_AUTHORIZED: "FATECAST.Errors.NotAuthorized",
  ACTOR_NOT_FOUND: "FATECAST.Errors.ActorNotFound",
  // Session
  INVALID_MODE: "FATECAST.Errors.InvalidMode",
  INVALID_PARTICIPANT: "FATECAST.Errors.InvalidParticipants",
  INVALID_PARTICIPANTS: "FATECAST.Errors.InvalidParticipants",
  INVALID_DC: "FATECAST.Errors.InvalidDC",
  INVALID_CRITERION: "FATECAST.Errors.InvalidCriterion",
  DUPLICATE_SESSION: "FATECAST.Errors.DuplicateSession",
  INVALID_ACTION: "FATECAST.Errors.InvalidAction",
  INVALID_ATTEMPT: "FATECAST.Errors.InvalidAttempt",
  SESSION_NOT_FOUND: "FATECAST.Errors.SessionNotFound",
  SESSION_CLOSED: "FATECAST.Errors.SessionClosed",
  SESSION_CANCELLED: "FATECAST.Errors.SessionCancelled",
  SESSION_RESOLVED: "FATECAST.Errors.SessionResolved",
  PARTICIPANT_NOT_FOUND: "FATECAST.Errors.ParticipantNotFound",
  PARTICIPANT_NOT_PENDING: "FATECAST.Errors.ParticipantNotPending",
  WRONG_PHASE: "FATECAST.Errors.WrongPhase",
  NO_EVALUATOR: "FATECAST.Errors.RollUnavailable",
  // Extended Checks
  EXTENDED_NOT_ACTIVE: "FATECAST.Errors.ExtendedNotActive",
  EXTENDED_PERSIST_FAILED: "FATECAST.Errors.ExtendedPersistFailed",
  // Adapter
  TRAINED_ONLY_BLOCKED: "FATECAST.Errors.TrainedOnlyBlocked",
  SKILL_NOT_FOUND: "FATECAST.Errors.SkillNotFound",
  OFICIO_UNRESOLVED: "FATECAST.Errors.OficioUnresolved",
  ATTRIBUTE_NOT_FOUND: "FATECAST.Errors.AttributeNotFound",
  ALTERNATE_ATTRIBUTE_UNSUPPORTED: "FATECAST.Errors.AlternateAttributeUnsupported",
  INVALID_MODIFIER: "FATECAST.Errors.InvalidModifier",
  CHECK_UNDEFINED: "FATECAST.Errors.CheckUndefined",
  INVALID_TAKE10: "FATECAST.Errors.InvalidRoll",
  INVALID_ROLL: "FATECAST.Errors.InvalidRoll",
  ROLL_UNAVAILABLE: "FATECAST.Errors.RollUnavailable",
});

export const UNKNOWN_ERROR_KEY = "FATECAST.Errors.Unknown";

/** Error code of a thrown error, a `{ ok: false, error }` response or a bare code string. */
export function errorCodeOf(source) {
  if (typeof source === "string") return source || null;
  if (!source || typeof source !== "object") return null;
  if (typeof source.code === "string" && source.code) return source.code;
  if (typeof source.error === "string" && source.error) return source.error;
  return null;
}

export function errorMessageKey(code) {
  return (typeof code === "string" && Object.hasOwn(ERROR_MESSAGES, code) && ERROR_MESSAGES[code]) || UNKNOWN_ERROR_KEY;
}

/** Friendly localized message for any error source; unknown codes keep the code for diagnosis. */
export function localizeError(source, i18n = globalThis.game?.i18n) {
  const code = errorCodeOf(source);
  const key = errorMessageKey(code);
  const detail = code ?? (source instanceof Error ? source.message : null) ?? "?";
  if (typeof i18n?.format === "function") return i18n.format(key, { code: detail });
  return key;
}
