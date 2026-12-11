// Authoritative check-session state machine (runs on the active GM). Pure module:
// no Foundry globals, so it is fully covered by node:test.
import {
  CHECK_MODES,
  DELIVERY_MODES,
  GROUP_CRITERIA,
  HELP_BASE_DC,
  NAT20_RULES,
  PARTICIPANT_ROLES,
  PARTICIPANT_STATUS,
  SESSION_PHASES,
} from "./constants.mjs";
import {
  calculateHelpBonus,
  evaluateCheckResult,
  evaluateGroupCheck,
  projectSessionForAudience,
} from "./t20/rules.mjs";
import {
  OPPOSED_WINNERS,
  evaluateOpposedRound,
  getOpposedSides,
  isOpposedSideRole,
  isTiebreakerRound,
  resetParticipantForOpposedRound,
  resolveManualOpposedTie,
  validateOpposedParticipants,
} from "./opposed.mjs";

export { PARTICIPANT_ROLES, PARTICIPANT_STATUS, SESSION_PHASES };

export const GM_ACTIONS = Object.freeze({
  SKIP: "skip",
  ROLL_FOR: "rollFor",
  ADVANCE_HELP: "advanceHelp",
  NEXT_OPPOSED_ROUND: "nextOpposedRound",
  RESOLVE_OPPOSED_TIE: "resolveOpposedTie",
  CANCEL: "cancel",
  CLOSE: "close",
});

export const SESSION_EVENTS = Object.freeze({
  CREATED: "session_created",
  ROLL: "roll",
  SKIP: "skip",
  ROLL_FOR: "rollFor",
  ADVANCE_HELP: "advanceHelp",
  NEXT_OPPOSED_ROUND: "nextOpposedRound",
  RESOLVE_OPPOSED_TIE: "resolveOpposedTie",
  CANCEL: "cancel",
  CLOSE: "close",
  SUPERSEDED: "superseded",
});

export const SESSION_ROLL_MODES = Object.freeze({
  NORMAL: "normal",
  KEEP_HIGHEST: "kh",
  KEEP_LOWEST: "kl",
  TAKE10: "take10",
});

/** A closed or superseded session is terminal for every audience: nothing stays actionable. */
export function isSessionClosed(session) {
  return Boolean(session?.closed || session?.superseded);
}

/** Closed, superseded or cancelled: the session can never become actionable again. */
export function isSessionTerminal(session) {
  return isSessionClosed(session) || Boolean(session?.cancelled) || session?.phase === SESSION_PHASES.CANCELLED;
}

const finiteVersion = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const versionOf = (s) => ({ generation: finiteVersion(s?.generation), seq: finiteVersion(s?.seq) });
const compareVersions = (a, b) => a.generation - b.generation || a.seq - b.seq;

/**
 * Client-side ordering of session snapshots, ordered by (generation, seq). Remembers sessions
 * that ended (terminal snapshot seen, or dropped for `null`/a newer session) so a delayed query
 * response can never resurrect them, even once no session is current.
 */
export class SessionFreshnessGate {
  #latest = null;
  /** sessionId -> highest terminal version seen. */
  #terminal = new Map();
  /** Sessions replaced by `null` or by a newer session: every later snapshot of them is stale. */
  #retired = new Set();
  #floorGeneration = -Infinity;
  #limit;

  constructor({ limit = 100 } = {}) {
    this.#limit = Number.isSafeInteger(limit) && limit > 0 ? limit : 100;
  }

  /** Equal versions are accepted so a GM refetch can replace a player-safe payload of the same state. */
  accepts(projected) {
    if (!projected) return true;
    const id = projected.sessionId;
    if (this.#retired.has(id)) return false;
    const version = versionOf(projected);
    const terminal = this.#terminal.get(id);
    if (terminal && (!isSessionTerminal(projected) || compareVersions(version, terminal) < 0)) return false;
    const latest = this.#latest;
    if (!latest) return version.generation >= this.#floorGeneration;
    if (version.generation !== latest.generation) return version.generation > latest.generation;
    if (id !== latest.sessionId) return false;
    return version.seq >= latest.seq;
  }

  /** Records an applied snapshot (or `null`: no current session). */
  record(projected) {
    const previous = this.#latest;
    if (previous && previous.sessionId !== projected?.sessionId) this.#retire(previous.sessionId);
    if (!projected) {
      this.#latest = null;
      return;
    }
    const id = projected.sessionId;
    const version = versionOf(projected);
    this.#floorGeneration = Math.max(this.#floorGeneration, version.generation);
    if (isSessionTerminal(projected)) {
      const known = this.#terminal.get(id);
      if (!known || compareVersions(version, known) > 0) {
        this.#terminal.delete(id);
        this.#terminal.set(id, version);
        while (this.#terminal.size > this.#limit) this.#terminal.delete(this.#terminal.keys().next().value);
      }
    }
    this.#latest = { sessionId: id, ...version };
  }

  #retire(sessionId) {
    this.#retired.delete(sessionId);
    this.#retired.add(sessionId);
    while (this.#retired.size > this.#limit) this.#retired.delete(this.#retired.values().next().value);
  }
}

/**
 * Whether the authoritative phase lets this participant roll (or be rolled/skipped for) now.
 * Help mode: helpers only while awaiting helpers, the leader only once help is locked.
 */
export function isParticipantRollable(session, participant) {
  if (!session || !participant || participant.status !== PARTICIPANT_STATUS.PENDING) return false;
  if (isSessionClosed(session) || session.cancelled) return false;
  const { phase } = session;
  if (phase !== SESSION_PHASES.AWAITING_HELPERS && phase !== SESSION_PHASES.AWAITING_ROLLS) return false;
  if (session.mode !== CHECK_MODES.HELP) return phase === SESSION_PHASES.AWAITING_ROLLS;
  return phase === SESSION_PHASES.AWAITING_HELPERS
    ? participant.role === PARTICIPANT_ROLES.HELPER
    : participant.role === PARTICIPANT_ROLES.LEADER;
}

export const SITUATIONAL_BONUS_MIN = -30;
export const SITUATIONAL_BONUS_MAX = 30;

const VALID_ROLL_MODES = new Set(Object.values(SESSION_ROLL_MODES));
const ROLL_MODE_ALIASES = Object.freeze({ advantage: "kh", disadvantage: "kl" });
// Session roll modes mapped onto the adapter's d20 vocabulary (take10 is a separate flag).
const EVALUATOR_ROLL_MODES = Object.freeze({
  [SESSION_ROLL_MODES.NORMAL]: "normal",
  [SESSION_ROLL_MODES.KEEP_HIGHEST]: "advantage",
  [SESSION_ROLL_MODES.KEEP_LOWEST]: "disadvantage",
  [SESSION_ROLL_MODES.TAKE10]: "normal",
});

/** GM-defined situational bonus: integer clamped to [-30, 30]; anything non-finite is 0. */
export function normalizeSessionSituationalBonus(value) {
  const n = Math.trunc(Number(value ?? 0));
  if (!Number.isFinite(n)) return 0;
  return Math.max(SITUATIONAL_BONUS_MIN, Math.min(SITUATIONAL_BONUS_MAX, n)) || 0;
}

/** GM-defined roll mode: `normal`, `kh`, `kl` or `take10` (unknown values fall back to `normal`). */
export function normalizeSessionRollMode(value) {
  const key = typeof value === "string" ? (ROLL_MODE_ALIASES[value] ?? value) : null;
  return key && VALID_ROLL_MODES.has(key) ? key : SESSION_ROLL_MODES.NORMAL;
}

/**
 * Session modes. Extended is not a session mode: it is a container (see extended.mjs) whose
 * stages are Individual sessions tagged with `extendedId`.
 */
export const SUPPORTED_MODES = Object.freeze([
  CHECK_MODES.INDIVIDUAL,
  CHECK_MODES.GROUP,
  CHECK_MODES.HELP,
  CHECK_MODES.OPPOSED,
]);

/** Terminal sessions kept in memory; active sessions are never pruned. */
export const TERMINAL_SESSION_LIMIT = 25;
const VALID_ROLES = new Set(Object.values(PARTICIPANT_ROLES));
const VALID_CRITERIA = new Set(Object.values(GROUP_CRITERIA));

export class SessionError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "SessionError";
    this.code = code;
  }
}

function defaultIdGenerator() {
  return globalThis.crypto.randomUUID();
}

function deepClone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function isPending(p) {
  return p.status === PARTICIPANT_STATUS.PENDING;
}

function finiteOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// A participant with its own check keys never inherits session keys (opposed sides are independent).
function checkKeysFor(participant, session) {
  const source = participant.skillKey || participant.attributeKey || participant.oficioKey ? participant : session;
  return {
    skillKey: source.skillKey ?? null,
    attributeKey: source.attributeKey ?? null,
    oficioKey: source.oficioKey ?? null,
  };
}

function nonEmptyStringOr(value, fallback = null) {
  return typeof value === "string" && value ? value : fallback;
}

/** Optional Extended Check link: a trimmed non-empty string, else null. */
export function normalizeExtendedId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeParticipant(raw, mode, index) {
  if (!raw || typeof raw !== "object") {
    throw new SessionError("INVALID_PARTICIPANT", `Fatecast session: participant #${index} must be an object`);
  }
  const id = raw.id ?? raw.actorUuid;
  if (typeof id !== "string" || !id) {
    throw new SessionError("INVALID_PARTICIPANT", `Fatecast session: participant #${index} requires id or actorUuid`);
  }
  const defaultRole = mode === CHECK_MODES.HELP ? PARTICIPANT_ROLES.LEADER : PARTICIPANT_ROLES.PARTICIPANT;
  const rawRole = raw.role === "target" ? PARTICIPANT_ROLES.PARTICIPANT : raw.role;
  const role = rawRole ?? defaultRole;
  if (!VALID_ROLES.has(role)) {
    throw new SessionError("INVALID_PARTICIPANT", `Fatecast session: invalid role "${role}"`);
  }
  if (mode === CHECK_MODES.HELP && role === PARTICIPANT_ROLES.PARTICIPANT) {
    throw new SessionError("INVALID_PARTICIPANT", 'Fatecast session: help mode requires "leader" or "helper" roles');
  }
  if (mode === CHECK_MODES.OPPOSED && !isOpposedSideRole(raw.role)) {
    throw new SessionError("INVALID_PARTICIPANT", 'Fatecast session: opposed mode requires "sideA" or "sideB" roles');
  }
  if (mode !== CHECK_MODES.OPPOSED && isOpposedSideRole(role)) {
    throw new SessionError("INVALID_PARTICIPANT", `Fatecast session: role "${role}" is only valid in opposed mode`);
  }
  return {
    id,
    actorUuid: raw.actorUuid ?? null,
    tokenUuid: raw.tokenUuid ?? null,
    name: String(raw.name ?? ""),
    img: raw.img ?? null,
    role,
    ownerUserIds: Array.isArray(raw.ownerUserIds) ? [...raw.ownerUserIds] : [],
    status: PARTICIPANT_STATUS.PENDING,
    total: null,
    natural: null,
    isNat20: false,
    isNat1: false,
    success: null,
    margin: null,
    autoOutcome: false,
    helpBonus: null,
    // Sheet-modifier preview computed by the GM at session start; replaced by the rolled value.
    baseModifier: finiteOr(raw.baseModifier, null),
    trainedOnlyBlocked: Boolean(raw.trainedOnlyBlocked),
    // Error code when the GM could not prepare this participant's check (e.g. SKILL_NOT_FOUND).
    checkError: typeof raw.checkError === "string" && raw.checkError ? raw.checkError : null,
    // Per-participant check keys (as prepared by the GM); the session-level keys are the fallback.
    skillKey: nonEmptyStringOr(raw.skillKey),
    attributeKey: nonEmptyStringOr(raw.attributeKey),
    oficioKey: nonEmptyStringOr(raw.oficioKey),
    situationalBonus: null,
    helpBonusApplied: null,
    take10: false,
    rollMode: null,
    formula: null,
    rollJSON: null,
    attemptId: null,
    rolledByUserId: null,
    rolledByGM: false,
    // Session `seq` of the commit that recorded this roll (orders rolls across participants).
    rolledAtSeq: null,
  };
}

export class SessionManager {
  #sessions = new Map();
  #queues = new Map();
  // sessionId -> participantId -> Set<attemptId>
  #attempts = new Map();
  #activeSessionId = null;
  #generation;
  #rollEvaluator;
  #idGenerator;
  #now;
  #getNat20Rule;
  #onUpdate;
  #terminalLimit;

  constructor({
    rollEvaluator,
    idGenerator,
    now,
    getNat20Rule,
    onUpdate,
    generationSeed = 0,
    terminalSessionLimit = TERMINAL_SESSION_LIMIT,
  } = {}) {
    // A time-based seed keeps generations increasing across GM reloads.
    this.#generation = Number.isSafeInteger(generationSeed) && generationSeed > 0 ? generationSeed : 0;
    this.#rollEvaluator = rollEvaluator ?? null;
    this.#idGenerator = idGenerator ?? defaultIdGenerator;
    this.#now = now ?? Date.now;
    this.#getNat20Rule = getNat20Rule ?? (() => NAT20_RULES.AUTO_SUCCESS_FAILURE);
    this.#onUpdate = typeof onUpdate === "function" ? onUpdate : null;
    this.#terminalLimit =
      Number.isSafeInteger(terminalSessionLimit) && terminalSessionLimit >= 0 ? terminalSessionLimit : TERMINAL_SESSION_LIMIT;
  }

  createSession(config = {}) {
    const mode = config.mode;
    if (!SUPPORTED_MODES.includes(mode)) {
      throw new SessionError("INVALID_MODE", `Fatecast session: unsupported mode "${mode}"`);
    }
    if (!Array.isArray(config.participants) || config.participants.length === 0) {
      throw new SessionError("INVALID_PARTICIPANTS", "Fatecast session: participants must be a non-empty array");
    }
    const participants = config.participants.map((p, i) => normalizeParticipant(p, mode, i));
    const ids = new Set(participants.map((p) => p.id));
    if (ids.size !== participants.length) {
      throw new SessionError("INVALID_PARTICIPANTS", "Fatecast session: participant ids must be unique");
    }
    if (
      mode === CHECK_MODES.HELP &&
      participants.filter((p) => p.role === PARTICIPANT_ROLES.LEADER).length !== 1
    ) {
      throw new SessionError("INVALID_PARTICIPANTS", "Fatecast session: help mode requires exactly 1 leader");
    }
    const isOpposed = mode === CHECK_MODES.OPPOSED;
    if (isOpposed) {
      const validation = validateOpposedParticipants(participants);
      if (!validation.valid) throw new SessionError("INVALID_PARTICIPANTS", validation.message);
    }

    // Opposed checks compare both totals: any caller-supplied DC is ignored.
    const dc = isOpposed ? null : (config.dc ?? null);
    if (dc !== null && (typeof dc !== "number" || !Number.isFinite(dc))) {
      throw new SessionError("INVALID_DC", `Fatecast session: dc must be null or a finite number (received ${dc})`);
    }
    const groupCriterion = config.groupCriterion ?? GROUP_CRITERIA.INDIVIDUAL;
    if (!VALID_CRITERIA.has(groupCriterion)) {
      throw new SessionError("INVALID_CRITERION", `Fatecast session: invalid group criterion "${groupCriterion}"`);
    }

    const session = {
      sessionId: this.#idGenerator(),
      generation: this.#generation + 1,
      seq: 1,
      createdAt: this.#now(),
      mode,
      delivery: config.delivery ?? DELIVERY_MODES.POPUP,
      phase: SESSION_PHASES.AWAITING_ROLLS,
      title: String(config.title ?? ""),
      skillKey: config.skillKey ?? null,
      attributeKey: config.attributeKey ?? null,
      oficioKey: config.oficioKey ?? null,
      dc,
      // Opposed checks never have a DC, so there is nothing to hide.
      hiddenDc: isOpposed ? false : Boolean(config.hiddenDc),
      // Roll-time parameters are GM-defined here and enforced on every roll.
      situationalBonus: normalizeSessionSituationalBonus(config.situationalBonus),
      rollMode: normalizeSessionRollMode(config.rollMode ?? (config.take10 === true ? SESSION_ROLL_MODES.TAKE10 : null)),
      groupCriterion,
      allowUntrainedOverride: Boolean(config.allowUntrainedOverride),
      closed: false,
      cancelled: false,
      superseded: false,
      helpBonusTotal: 0,
      helpFrozen: false,
      opposedRound: isOpposed ? 1 : null,
      opposedOutcome: null,
      opposedHistory: isOpposed ? [] : null,
      // An Opposed check compares two sides and never feeds an Extended Check.
      extendedId: isOpposed ? null : normalizeExtendedId(config.extendedId),
      participants,
    };

    if (mode === CHECK_MODES.HELP) {
      if (participants.some((p) => p.role === PARTICIPANT_ROLES.HELPER)) {
        session.phase = SESSION_PHASES.AWAITING_HELPERS;
      } else {
        session.helpFrozen = true;
      }
    }
    if (mode === CHECK_MODES.GROUP) session.groupSummary = this.#computeGroupSummary(session);

    if (this.#sessions.has(session.sessionId)) {
      throw new SessionError("DUPLICATE_SESSION", `Fatecast session: id "${session.sessionId}" already exists`);
    }
    this.#generation = session.generation;
    this.#supersedeActive();
    this.#sessions.set(session.sessionId, session);
    this.#attempts.set(session.sessionId, new Map());
    this.#activeSessionId = session.sessionId;
    this.#pruneTerminalSessions();
    this.#emit(session, SESSION_EVENTS.CREATED);
    return session;
  }

  /**
   * `authorize` is forwarded to the roll evaluator so it can check the exact actor it
   * resolves, inside this session's serialized queue, right before rolling.
   */
  submitRoll({ sessionId, participantId, attemptId = null, userId = null, isGM = false, options = {}, authorize = null } = {}) {
    return this.#enqueue(sessionId, () =>
      this.#performRoll(
        { sessionId, participantId, attemptId, userId, isGM, options, authorize },
        SESSION_EVENTS.ROLL,
      ),
    );
  }

  gmAction({ sessionId, action, participantId = null, userId = null, options = {}, authorize = null } = {}) {
    return this.#enqueue(sessionId, async () => {
      switch (action) {
        case GM_ACTIONS.SKIP:
          return this.#skip(sessionId, participantId, options);
        case GM_ACTIONS.ROLL_FOR:
          return this.#performRoll(
            { sessionId, participantId, attemptId: options?.attemptId ?? null, userId, isGM: true, options, authorize },
            SESSION_EVENTS.ROLL_FOR,
          );
        case GM_ACTIONS.ADVANCE_HELP:
          return this.#advanceHelp(sessionId);
        case GM_ACTIONS.NEXT_OPPOSED_ROUND:
          return this.#nextOpposedRound(sessionId, options);
        case GM_ACTIONS.RESOLVE_OPPOSED_TIE:
          return this.#resolveOpposedTie(sessionId, options?.winner, options);
        case GM_ACTIONS.CANCEL:
          return this.#cancel(sessionId);
        case GM_ACTIONS.CLOSE:
          return this.#close(sessionId);
        default:
          throw new SessionError("INVALID_ACTION", `Fatecast session: unknown GM action "${action}"`);
      }
    });
  }

  projectFor(sessionOrId, { isGM = false } = {}) {
    const session = typeof sessionOrId === "string" ? this.#sessions.get(sessionOrId) : sessionOrId;
    if (!session) return null;
    const projected = projectSessionForAudience(session, { isGM });
    const byId = new Map(session.participants.map((p) => [p.id, p]));

    projected.participants = projected.participants.map((base) => {
      const p = byId.get(base.id) ?? {};
      return {
        ...base,
        tokenUuid: p.tokenUuid ?? null,
        img: p.img ?? null,
        ownerUserIds: [...(p.ownerUserIds ?? [])],
        baseModifier: p.baseModifier ?? null,
        situationalBonus: p.situationalBonus ?? null,
        helpBonusApplied: p.helpBonusApplied ?? null,
        take10: Boolean(p.take10),
        rollMode: p.rollMode ?? null,
        formula: p.formula ?? null,
        rollJSON: deepClone(p.rollJSON ?? null),
        attemptId: p.attemptId ?? null,
        rolledByUserId: p.rolledByUserId ?? null,
        rolledByGM: Boolean(p.rolledByGM),
        rolledAtSeq: p.rolledAtSeq ?? null,
        helpBonus: p.helpBonus ?? null,
        trainedOnlyBlocked: Boolean(p.trainedOnlyBlocked),
        checkError: p.checkError ?? null,
        skillKey: p.skillKey ?? null,
        attributeKey: p.attributeKey ?? null,
        oficioKey: p.oficioKey ?? null,
      };
    });

    Object.assign(projected, {
      generation: session.generation,
      seq: session.seq,
      createdAt: session.createdAt,
      oficioKey: session.oficioKey ?? null,
      groupCriterion: session.groupCriterion,
      allowUntrainedOverride: Boolean(session.allowUntrainedOverride),
      helpBonusTotal: session.helpBonusTotal,
      helpFrozen: Boolean(session.helpFrozen),
      closed: Boolean(session.closed),
      cancelled: Boolean(session.cancelled),
      superseded: Boolean(session.superseded),
      // Opposed checks have no DC, so their outcome is public for every audience.
      opposedRound: session.opposedRound ?? null,
      opposedOutcome: deepClone(session.opposedOutcome ?? null),
      opposedHistory: deepClone(session.opposedHistory ?? null),
      extendedId: session.extendedId ?? null,
    });
    // Tiebreaker rounds are fresh rolls: advertise the effective roll mode, never take 10.
    if (isTiebreakerRound(session) && session.rollMode === SESSION_ROLL_MODES.TAKE10) {
      projected.rollMode = SESSION_ROLL_MODES.NORMAL;
    }
    if (projected.groupSummary) projected.groupSummary = deepClone(projected.groupSummary);
    return projected;
  }

  getSession(sessionId) {
    return this.#sessions.get(sessionId) ?? null;
  }

  getActiveSession() {
    return this.#activeSessionId ? this.#sessions.get(this.#activeSessionId) ?? null : null;
  }

  getActiveSessionId() {
    return this.#activeSessionId;
  }

  listSessions() {
    return [...this.#sessions.values()];
  }

  // Keeps only the newest terminal sessions; the active session and live ones are never dropped.
  #pruneTerminalSessions() {
    let excess = [...this.#sessions.values()].filter(
      (s) => s.sessionId !== this.#activeSessionId && isSessionTerminal(s),
    ).length - this.#terminalLimit;
    for (const [id, s] of this.#sessions) {
      if (excess <= 0) break;
      if (id === this.#activeSessionId || !isSessionTerminal(s)) continue;
      this.#sessions.delete(id);
      this.#attempts.delete(id);
      excess -= 1;
    }
  }

  // Chains tasks per sessionId; a rejected task never poisons the ones queued after it.
  #enqueue(sessionId, taskFn) {
    const previous = this.#queues.get(sessionId) ?? Promise.resolve();
    const run = previous.then(() => taskFn());
    const tail = run.catch(() => {});
    this.#queues.set(sessionId, tail);
    tail.then(() => {
      if (this.#queues.get(sessionId) === tail) this.#queues.delete(sessionId);
    });
    return run;
  }

  #requireSession(sessionId) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new SessionError("SESSION_NOT_FOUND", `Fatecast session: "${sessionId}" not found`);
    return session;
  }

  #requireOpen(session) {
    if (session.closed) throw new SessionError("SESSION_CLOSED", "Fatecast session: session is closed");
    if (session.cancelled) throw new SessionError("SESSION_CANCELLED", "Fatecast session: session is cancelled");
  }

  #requireActive(session) {
    this.#requireOpen(session);
    if (session.phase === SESSION_PHASES.RESOLVED) {
      throw new SessionError("SESSION_RESOLVED", "Fatecast session: session is already resolved");
    }
  }

  #requireNotAwaitingTiebreaker(session) {
    if (session.phase === SESSION_PHASES.AWAITING_TIEBREAKER) {
      throw new SessionError("WRONG_PHASE", "Fatecast session: opposed tie awaits the GM (next round or manual resolution)");
    }
  }

  #requireOpposedTiebreaker(session, action) {
    this.#requireOpen(session);
    if (session.mode !== CHECK_MODES.OPPOSED || session.phase !== SESSION_PHASES.AWAITING_TIEBREAKER) {
      throw new SessionError("WRONG_PHASE", `Fatecast session: ${action} requires an opposed session awaiting a tiebreaker`);
    }
  }

  #requirePendingParticipant(session, participantId) {
    const participant = session.participants.find((p) => p.id === participantId);
    if (!participant) {
      throw new SessionError("PARTICIPANT_NOT_FOUND", `Fatecast session: participant "${participantId}" not found`);
    }
    if (!isPending(participant)) {
      throw new SessionError("PARTICIPANT_NOT_PENDING", `Fatecast session: participant "${participantId}" already acted`);
    }
    return participant;
  }

  #supersedeActive() {
    const previous = this.getActiveSession();
    if (!previous || previous.closed) return;
    previous.closed = true;
    previous.superseded = true;
    this.#activeSessionId = null;
    this.#commit(previous, SESSION_EVENTS.SUPERSEDED);
  }

  #hasAttempt(sessionId, participantId, attemptId) {
    return Boolean(this.#attempts.get(sessionId)?.get(participantId)?.has(attemptId));
  }

  #recordAttempt(sessionId, participantId, attemptId) {
    const byParticipant = this.#attempts.get(sessionId);
    if (!byParticipant.has(participantId)) byParticipant.set(participantId, new Set());
    byParticipant.get(participantId).add(attemptId);
  }

  // Stale-intent guard: in an Opposed check, rolls and tiebreaker decisions must name the round
  // they were aimed at (a positive integer), and it must be the current one. `required: false`
  // (skip) only checks a round when one is sent.
  #requireExpectedOpposedRound(session, options, { required = true } = {}) {
    if (session.mode !== CHECK_MODES.OPPOSED) return;
    const expected = options?.opposedRound;
    if (!required && (expected === undefined || expected === null)) return;
    if (!Number.isSafeInteger(expected) || expected < 1) {
      throw new SessionError(
        "WRONG_PHASE",
        `Fatecast session: opposed intents require the current round (received ${expected}, current round is ${session.opposedRound})`,
      );
    }
    if (expected !== session.opposedRound) {
      throw new SessionError(
        "WRONG_PHASE",
        `Fatecast session: intent targets opposed round ${expected}, current round is ${session.opposedRound}`,
      );
    }
  }

  async #performRoll({ sessionId, participantId, attemptId, userId, isGM, options, authorize }, eventType) {
    if (attemptId !== null && attemptId !== undefined && (typeof attemptId !== "string" || !attemptId)) {
      throw new SessionError("INVALID_ATTEMPT", "Fatecast session: attemptId must be a non-empty string");
    }
    attemptId ??= null;
    const session = this.#requireSession(sessionId);
    if (attemptId && this.#hasAttempt(sessionId, participantId, attemptId)) {
      const participant = session.participants.find((p) => p.id === participantId) ?? null;
      return { ok: true, idempotent: true, session, participant };
    }

    this.#requireActive(session);
    this.#requireNotAwaitingTiebreaker(session);
    this.#requireExpectedOpposedRound(session, options);
    const participant = this.#requirePendingParticipant(session, participantId);
    const isHelp = session.mode === CHECK_MODES.HELP;
    const isHelper = participant.role === PARTICIPANT_ROLES.HELPER;

    if (isHelp) {
      if (session.phase === SESSION_PHASES.AWAITING_HELPERS && !isHelper) {
        throw new SessionError("WRONG_PHASE", "Fatecast session: the leader must wait for helpers to finish");
      }
      if (session.phase === SESSION_PHASES.AWAITING_ROLLS && participant.role !== PARTICIPANT_ROLES.LEADER) {
        throw new SessionError("WRONG_PHASE", "Fatecast session: help phase is over; only the leader may roll");
      }
    }
    if (typeof this.#rollEvaluator !== "function") {
      throw new SessionError("NO_EVALUATOR", "Fatecast session: no roll evaluator configured");
    }

    const helpBonusApplied =
      isHelp && participant.role === PARTICIPANT_ROLES.LEADER ? session.helpBonusTotal : 0;
    // T20 JDA: an opposed tiebreaker is a fresh roll, so taking 10 is not allowed.
    const tiebreaker = isTiebreakerRound(session);
    const effectiveRollMode =
      tiebreaker && session.rollMode === SESSION_ROLL_MODES.TAKE10 ? SESSION_ROLL_MODES.NORMAL : session.rollMode;
    // Every roll parameter is defined by the GM on the session; caller-supplied
    // situationalBonus / rollMode / take10 are ignored on purpose.
    const evalOptions = {
      ...checkKeysFor(participant, session),
      situationalBonus: session.situationalBonus,
      rollMode: EVALUATOR_ROLL_MODES[effectiveRollMode],
      take10: effectiveRollMode === SESSION_ROLL_MODES.TAKE10,
      allowUntrainedOverride: Boolean(
        session.allowUntrainedOverride || (isGM && options?.allowUntrainedOverride),
      ),
      helpBonusApplied,
    };
    const result = await this.#rollEvaluator({
      session,
      participant,
      options: evalOptions,
      authorize: typeof authorize === "function" ? authorize : null,
    });
    // Supersede is synchronous and not queued, so re-check after the evaluator yields.
    this.#requireActive(session);
    this.#requireNotAwaitingTiebreaker(session);
    this.#requireExpectedOpposedRound(session, options);
    this.#requirePendingParticipant(session, participantId);

    const total = Number(result?.total);
    if (!Number.isFinite(total)) {
      throw new SessionError("INVALID_ROLL", "Fatecast session: roll evaluator returned a non-finite total");
    }
    const natural = result.natural ?? null;
    const take10 = Boolean(result.take10);
    if (tiebreaker && (take10 || result.rollMode === SESSION_ROLL_MODES.TAKE10)) {
      throw new SessionError("INVALID_TAKE10", "Fatecast session: take 10 is not allowed in opposed tiebreaker rounds");
    }
    const nat20Rule = this.#getNat20Rule();

    let outcome;
    if (isHelp && isHelper) {
      // Resistances always auto-crit on 20/1, for helpers exactly as for the leader.
      const isResistance = Boolean(result.isResistance);
      const helperRule = isResistance ? NAT20_RULES.AUTO_SUCCESS_FAILURE : nat20Rule;
      outcome = evaluateCheckResult({ total, dc: HELP_BASE_DC, natural, isResistance, nat20Rule, take10 });
      participant.helpBonus = calculateHelpBonus(total, { natural, nat20Rule: helperRule, take10 });
    } else {
      outcome = evaluateCheckResult({
        total,
        dc: session.dc,
        natural,
        isResistance: Boolean(result.isResistance),
        nat20Rule,
        take10,
      });
    }

    Object.assign(participant, {
      status: PARTICIPANT_STATUS.ROLLED,
      total,
      natural,
      isNat20: outcome.isNat20,
      isNat1: outcome.isNat1,
      success: outcome.success,
      margin: outcome.margin,
      autoOutcome: outcome.autoOutcome,
      baseModifier: finiteOr(result.baseModifier, participant.baseModifier),
      situationalBonus: finiteOr(result.situationalBonus, session.situationalBonus),
      helpBonusApplied: finiteOr(result.helpBonusApplied, helpBonusApplied),
      take10,
      rollMode: take10 ? SESSION_ROLL_MODES.TAKE10 : effectiveRollMode,
      formula: result.formula ?? null,
      rollJSON: result.rollJSON ?? null,
      attemptId: attemptId ?? null,
      rolledByUserId: userId ?? null,
      rolledByGM: Boolean(isGM),
      rolledAtSeq: session.seq + 1,
    });

    this.#advance(session);
    if (attemptId) this.#recordAttempt(sessionId, participantId, attemptId);
    this.#commit(session, eventType);
    return { ok: true, idempotent: false, session, participant };
  }

  async #skip(sessionId, participantId, options = {}) {
    const session = this.#requireSession(sessionId);
    this.#requireActive(session);
    this.#requireNotAwaitingTiebreaker(session);
    this.#requireExpectedOpposedRound(session, options, { required: false });
    const participant = this.#requirePendingParticipant(session, participantId);
    participant.status = PARTICIPANT_STATUS.SKIPPED;
    this.#advance(session);
    this.#commit(session, SESSION_EVENTS.SKIP);
    return { ok: true, session, participant };
  }

  async #advanceHelp(sessionId) {
    const session = this.#requireSession(sessionId);
    this.#requireActive(session);
    if (session.mode !== CHECK_MODES.HELP || session.phase !== SESSION_PHASES.AWAITING_HELPERS) {
      throw new SessionError("WRONG_PHASE", "Fatecast session: advanceHelp requires a help session awaiting helpers");
    }
    for (const p of session.participants) {
      if (p.role === PARTICIPANT_ROLES.HELPER && isPending(p)) p.status = PARTICIPANT_STATUS.SKIPPED;
    }
    this.#advance(session);
    this.#commit(session, SESSION_EVENTS.ADVANCE_HELP);
    return { ok: true, session };
  }

  // Technical tie: invalidates both rolls and opens a fresh round. Attempt ids are kept so a
  // delayed retry from an earlier round stays an idempotent no-op.
  async #nextOpposedRound(sessionId, options = {}) {
    const session = this.#requireSession(sessionId);
    this.#requireOpposedTiebreaker(session, "nextOpposedRound");
    this.#requireExpectedOpposedRound(session, options);
    session.opposedRound = (session.opposedRound ?? 1) + 1;
    for (const p of session.participants) resetParticipantForOpposedRound(p);
    session.opposedOutcome = null;
    session.phase = SESSION_PHASES.AWAITING_ROLLS;
    this.#commit(session, SESSION_EVENTS.NEXT_OPPOSED_ROUND);
    return { ok: true, session };
  }

  async #resolveOpposedTie(sessionId, winner, options = {}) {
    const session = this.#requireSession(sessionId);
    this.#requireOpposedTiebreaker(session, "resolveOpposedTie");
    this.#requireExpectedOpposedRound(session, options);
    if (!OPPOSED_WINNERS.includes(winner)) {
      throw new SessionError("INVALID_ACTION", `Fatecast session: invalid opposed winner "${winner}"`);
    }
    const { sideA, sideB } = getOpposedSides(session.participants);
    session.opposedOutcome = resolveManualOpposedTie({ winner, sideA, sideB, round: session.opposedRound });
    session.phase = SESSION_PHASES.RESOLVED;
    this.#commit(session, SESSION_EVENTS.RESOLVE_OPPOSED_TIE);
    return { ok: true, session };
  }

  // Resolved sessions are terminal: they can only be closed.
  async #cancel(sessionId) {
    const session = this.#requireSession(sessionId);
    this.#requireActive(session);
    session.phase = SESSION_PHASES.CANCELLED;
    session.cancelled = true;
    this.#commit(session, SESSION_EVENTS.CANCEL);
    return { ok: true, session };
  }

  async #close(sessionId) {
    const session = this.#requireSession(sessionId);
    if (session.closed) throw new SessionError("SESSION_CLOSED", "Fatecast session: session is closed");
    session.closed = true;
    if (this.#activeSessionId === sessionId) this.#activeSessionId = null;
    this.#commit(session, SESSION_EVENTS.CLOSE);
    this.#pruneTerminalSessions();
    return { ok: true, session };
  }

  #computeGroupSummary(session) {
    const entries = session.participants.map((p) => ({
      skipped: p.status === PARTICIPANT_STATUS.SKIPPED,
      status: p.status,
      success: p.status === PARTICIPANT_STATUS.ROLLED ? p.success : undefined,
    }));
    return evaluateGroupCheck(entries, session.groupCriterion);
  }

  #freezeHelp(session) {
    session.helpBonusTotal = session.participants
      .filter((p) => p.role === PARTICIPANT_ROLES.HELPER && p.status === PARTICIPANT_STATUS.ROLLED)
      .reduce((sum, p) => sum + (p.helpBonus ?? 0), 0);
    session.helpFrozen = true;
    session.phase = SESSION_PHASES.AWAITING_ROLLS;
  }

  // Applies phase transitions after any participant changes status.
  #advance(session) {
    if (session.mode === CHECK_MODES.HELP) {
      if (session.phase === SESSION_PHASES.AWAITING_HELPERS) {
        const leaderPending = session.participants.some((p) => p.role === PARTICIPANT_ROLES.LEADER && isPending(p));
        if (!leaderPending) {
          // Without a leader, helper rolls are pointless: skip them and resolve now.
          for (const p of session.participants) {
            if (p.role === PARTICIPANT_ROLES.HELPER && isPending(p)) p.status = PARTICIPANT_STATUS.SKIPPED;
          }
        }
        if (!session.participants.some((p) => p.role === PARTICIPANT_ROLES.HELPER && isPending(p))) {
          this.#freezeHelp(session);
        }
      }
      if (
        session.phase === SESSION_PHASES.AWAITING_ROLLS &&
        !session.participants.some((p) => p.role === PARTICIPANT_ROLES.LEADER && isPending(p))
      ) {
        session.phase = SESSION_PHASES.RESOLVED;
      }
      return;
    }
    if (session.mode === CHECK_MODES.OPPOSED) {
      if (session.participants.some(isPending)) return;
      const { sideA, sideB } = getOpposedSides(session.participants);
      const outcome = evaluateOpposedRound(sideA, sideB, session.opposedRound);
      session.opposedHistory = [...(session.opposedHistory ?? []), outcome];
      session.opposedOutcome = structuredClone(outcome);
      session.phase =
        outcome.winner === "tie" && outcome.reason === "reroll_required"
          ? SESSION_PHASES.AWAITING_TIEBREAKER
          : SESSION_PHASES.RESOLVED;
      return;
    }
    if (session.mode === CHECK_MODES.GROUP) session.groupSummary = this.#computeGroupSummary(session);
    if (!session.participants.some(isPending)) session.phase = SESSION_PHASES.RESOLVED;
  }

  #commit(session, eventType) {
    session.seq += 1;
    this.#emit(session, eventType);
  }

  #emit(session, eventType) {
    if (!this.#onUpdate) return;
    try {
      this.#onUpdate(session, eventType);
    } catch (err) {
      globalThis.console?.error?.("Fatecast | onUpdate listener failed", err);
    }
  }
}
