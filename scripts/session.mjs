// Authoritative check-session state machine (runs on the active GM). Pure module:
// no Foundry globals, so it is fully covered by node:test.
import { CHECK_MODES, DELIVERY_MODES, GROUP_CRITERIA, HELP_BASE_DC, NAT20_RULES } from "./constants.mjs";
import {
  calculateHelpBonus,
  evaluateCheckResult,
  evaluateGroupCheck,
  projectSessionForAudience,
} from "./t20/rules.mjs";

export const SESSION_PHASES = Object.freeze({
  AWAITING_HELPERS: "awaiting_helpers",
  AWAITING_ROLLS: "awaiting_rolls",
  RESOLVED: "resolved",
  CANCELLED: "cancelled",
});

export const PARTICIPANT_ROLES = Object.freeze({
  LEADER: "leader",
  HELPER: "helper",
  PARTICIPANT: "participant",
});

export const PARTICIPANT_STATUS = Object.freeze({
  PENDING: "pending",
  ROLLED: "rolled",
  SKIPPED: "skipped",
});

export const GM_ACTIONS = Object.freeze({
  SKIP: "skip",
  ROLL_FOR: "rollFor",
  ADVANCE_HELP: "advanceHelp",
  CANCEL: "cancel",
  CLOSE: "close",
});

export const SESSION_EVENTS = Object.freeze({
  CREATED: "session_created",
  ROLL: "roll",
  SKIP: "skip",
  ROLL_FOR: "rollFor",
  ADVANCE_HELP: "advanceHelp",
  CANCEL: "cancel",
  CLOSE: "close",
  SUPERSEDED: "superseded",
});

const SUPPORTED_MODES = new Set([CHECK_MODES.INDIVIDUAL, CHECK_MODES.GROUP, CHECK_MODES.HELP]);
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
    baseModifier: null,
    situationalBonus: null,
    helpBonusApplied: null,
    take10: false,
    rollMode: null,
    formula: null,
    rollJSON: null,
    attemptId: null,
    rolledByUserId: null,
    rolledByGM: false,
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

  constructor({ rollEvaluator, idGenerator, now, getNat20Rule, onUpdate, generationSeed = 0 } = {}) {
    // A time-based seed keeps generations increasing across GM reloads.
    this.#generation = Number.isSafeInteger(generationSeed) && generationSeed > 0 ? generationSeed : 0;
    this.#rollEvaluator = rollEvaluator ?? null;
    this.#idGenerator = idGenerator ?? defaultIdGenerator;
    this.#now = now ?? Date.now;
    this.#getNat20Rule = getNat20Rule ?? (() => NAT20_RULES.AUTO_SUCCESS_FAILURE);
    this.#onUpdate = typeof onUpdate === "function" ? onUpdate : null;
  }

  createSession(config = {}) {
    const mode = config.mode;
    if (!SUPPORTED_MODES.has(mode)) {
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
    if (mode === CHECK_MODES.INDIVIDUAL && participants.length !== 1) {
      throw new SessionError("INVALID_PARTICIPANTS", "Fatecast session: individual mode requires exactly 1 participant");
    }
    if (
      mode === CHECK_MODES.HELP &&
      participants.filter((p) => p.role === PARTICIPANT_ROLES.LEADER).length !== 1
    ) {
      throw new SessionError("INVALID_PARTICIPANTS", "Fatecast session: help mode requires exactly 1 leader");
    }

    const dc = config.dc ?? null;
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
      hiddenDc: Boolean(config.hiddenDc),
      groupCriterion,
      allowUntrainedOverride: Boolean(config.allowUntrainedOverride),
      closed: false,
      cancelled: false,
      superseded: false,
      helpBonusTotal: 0,
      helpFrozen: false,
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
          return this.#skip(sessionId, participantId);
        case GM_ACTIONS.ROLL_FOR:
          return this.#performRoll(
            { sessionId, participantId, attemptId: options?.attemptId ?? null, userId, isGM: true, options, authorize },
            SESSION_EVENTS.ROLL_FOR,
          );
        case GM_ACTIONS.ADVANCE_HELP:
          return this.#advanceHelp(sessionId);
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
        helpBonus: p.helpBonus ?? null,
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
    });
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
    // The check itself is defined by the session; callers only choose roll-time modifiers.
    const evalOptions = {
      skillKey: session.skillKey,
      attributeKey: session.attributeKey,
      oficioKey: session.oficioKey,
      situationalBonus: options?.situationalBonus ?? 0,
      rollMode: options?.rollMode ?? "normal",
      take10: options?.take10 === true,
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
    this.#requirePendingParticipant(session, participantId);

    const total = Number(result?.total);
    if (!Number.isFinite(total)) {
      throw new SessionError("INVALID_ROLL", "Fatecast session: roll evaluator returned a non-finite total");
    }
    const natural = result.natural ?? null;
    const take10 = Boolean(result.take10);
    const nat20Rule = this.#getNat20Rule();

    let outcome;
    if (isHelp && isHelper) {
      outcome = evaluateCheckResult({ total, dc: HELP_BASE_DC, natural, isResistance: false, nat20Rule, take10 });
      participant.helpBonus = calculateHelpBonus(total, { natural, nat20Rule, take10 });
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
      baseModifier: finiteOr(result.baseModifier, null),
      situationalBonus: finiteOr(result.situationalBonus, 0),
      helpBonusApplied: finiteOr(result.helpBonusApplied, helpBonusApplied),
      take10,
      rollMode: result.rollMode ?? (take10 ? "take10" : "normal"),
      formula: result.formula ?? null,
      rollJSON: result.rollJSON ?? null,
      attemptId: attemptId ?? null,
      rolledByUserId: userId ?? null,
      rolledByGM: Boolean(isGM),
    });

    this.#advance(session);
    if (attemptId) this.#recordAttempt(sessionId, participantId, attemptId);
    this.#commit(session, eventType);
    return { ok: true, idempotent: false, session, participant };
  }

  async #skip(sessionId, participantId) {
    const session = this.#requireSession(sessionId);
    this.#requireActive(session);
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
    return { ok: true, session };
  }

  #computeGroupSummary(session) {
    const entries = session.participants.map((p) => ({
      skipped: p.status === PARTICIPANT_STATUS.SKIPPED,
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
