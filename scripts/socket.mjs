// Foundry v14 transport: intent travels to the active GM via CONFIG.queries; the GM
// broadcasts only player-safe projections over game.socket.
import { MODULE_ID, NAT20_RULES, SETTINGS, SOCKET_NAME } from "./constants.mjs";
import { SESSION_EVENTS, SessionManager } from "./session.mjs";
import { canUserRollForActor, evaluateActorRoll, prepareActorCheck, resolveActor } from "./t20/adapter.mjs";

export const QUERIES = Object.freeze({
  REQUEST_ROLL: `${MODULE_ID}.requestRoll`,
  GET_ACTIVE_SESSION: `${MODULE_ID}.getActiveSession`,
  GM_ACTION: `${MODULE_ID}.gmAction`,
});

export const SOCKET_EVENTS = Object.freeze({
  SESSION_UPDATE: "session_update",
  SYNC: "sync",
});

let manager = null;
let initialized = false;
let latestSession = null;
// Bumped on every applied update so a delayed `null` refetch cannot clear newer state.
let localUpdateCounter = 0;
const listeners = new Set();

function isActiveGM() {
  const game = globalThis.game;
  return Boolean(game?.user?.isGM && game.users?.activeGM?.id === game.user.id);
}

function getNat20Rule() {
  try {
    return globalThis.game?.settings?.get(MODULE_ID, SETTINGS.NAT20_RULE) ?? NAT20_RULES.AUTO_SUCCESS_FAILURE;
  } catch {
    return NAT20_RULES.AUTO_SUCCESS_FAILURE;
  }
}

function errorResponse(err) {
  return { ok: false, error: err?.code ?? "UNKNOWN_ERROR", message: err?.message ?? String(err) };
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Only Foundry's authenticated sender (queryOptions.user) is trusted; payload fields are
// never used for identity. Local calls on the active GM pass { user: game.user }.
function resolveCaller(queryOptions) {
  const user = queryOptions?.user;
  return user && typeof user === "object" && typeof user.id === "string" ? user : null;
}

// Shared guard for every inbound query: only the active GM may serve, and only for a known caller.
function guardQuery(queryOptions) {
  if (!isActiveGM()) throw codedError("NOT_ACTIVE_GM", "Fatecast transport: this client is not the active GM");
  const caller = resolveCaller(queryOptions);
  if (!caller) throw codedError("PERMISSION_DENIED", "Fatecast transport: missing authenticated caller");
  return caller;
}

async function rollEvaluator({ participant, options, authorize }) {
  const actor = await resolveActor(participant.tokenUuid || participant.actorUuid);
  if (!actor) {
    throw codedError("ACTOR_NOT_FOUND", `Fatecast transport: actor not found for participant "${participant.id}"`);
  }
  if (authorize && !authorize(actor)) {
    throw codedError("PERMISSION_DENIED", "Fatecast transport: user cannot roll for this actor");
  }
  const result = await evaluateActorRoll(actor, options);
  const { roll, ...serializable } = result;
  return serializable;
}

function ensureManager() {
  if (!manager) manager = new SessionManager({ rollEvaluator, getNat20Rule, generationSeed: Date.now() });
  return manager;
}

async function handleRequestRoll(queryData, queryOptions) {
  try {
    const caller = guardQuery(queryOptions);
    const mgr = ensureManager();
    const { sessionId, participantId, attemptId = null, options = {} } = queryData ?? {};
    const isGM = Boolean(caller.isGM);
    const result = await mgr.submitRoll({
      sessionId,
      participantId,
      attemptId,
      userId: caller.id,
      isGM,
      options,
      authorize: (actor) => canUserRollForActor(actor, caller),
    });
    if (!result.idempotent) broadcastSession(result.session, "roll");
    return { ok: true, idempotent: result.idempotent, session: mgr.projectFor(result.session, { isGM }) };
  } catch (err) {
    return errorResponse(err);
  }
}

async function handleGmAction(queryData, queryOptions) {
  try {
    const caller = guardQuery(queryOptions);
    if (!caller.isGM) throw codedError("PERMISSION_DENIED", "Fatecast transport: GM only");
    const mgr = ensureManager();
    const { sessionId, action, participantId = null, options = {} } = queryData ?? {};
    const result = await mgr.gmAction({ sessionId, action, participantId, userId: caller.id, options });
    if (!result.idempotent) broadcastSession(result.session, action);
    return {
      ok: true,
      idempotent: Boolean(result.idempotent),
      session: mgr.projectFor(result.session, { isGM: true }),
    };
  } catch (err) {
    return errorResponse(err);
  }
}

async function handleGetActiveSession(_queryData, queryOptions) {
  try {
    const caller = guardQuery(queryOptions);
    const mgr = ensureManager();
    const active = mgr.getActiveSession();
    return { ok: true, session: active ? mgr.projectFor(active, { isGM: Boolean(caller.isGM) }) : null };
  } catch (err) {
    return errorResponse(err);
  }
}

const HANDLERS = Object.freeze({
  [QUERIES.REQUEST_ROLL]: handleRequestRoll,
  [QUERIES.GET_ACTIVE_SESSION]: handleGetActiveSession,
  [QUERIES.GM_ACTION]: handleGmAction,
});

async function query(queryName, payload) {
  // The active GM handles its own intents directly with its real identity.
  if (isActiveGM()) return HANDLERS[queryName](payload, { user: globalThis.game.user });
  const activeGM = globalThis.game?.users?.activeGM;
  if (!activeGM) throw new Error("Fatecast: no active GM is connected");
  return activeGM.query(queryName, payload);
}

function finiteOrZero(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// Orders updates by (generation, seq). Equal versions are accepted so a GM refetch can
// replace a player-safe payload with the full GM view of the same state.
function isNewer(projected) {
  if (!latestSession) return true;
  const gen = finiteOrZero(projected.generation);
  const latestGen = finiteOrZero(latestSession.generation);
  if (gen !== latestGen) return gen > latestGen;
  if (projected.sessionId !== latestSession.sessionId) return false;
  return finiteOrZero(projected.seq) >= finiteOrZero(latestSession.seq);
}

export function applyLocal(eventType, projectedSession) {
  if (projectedSession && !isNewer(projectedSession)) return;
  localUpdateCounter += 1;
  latestSession = projectedSession ?? null;
  for (const listener of listeners) {
    try {
      listener(projectedSession, eventType);
    } catch (err) {
      console.error("Fatecast | session listener failed", err);
    }
  }
  globalThis.Hooks?.callAll?.(`${MODULE_ID}.sessionUpdate`, projectedSession, eventType);
}

// game.socket is unauthenticated, so it only carries a version notification: no session body.
// Receivers refetch their projection from the active GM over the authenticated query channel.
export function broadcastSession(session, eventType = SOCKET_EVENTS.SESSION_UPDATE) {
  const mgr = ensureManager();
  try {
    globalThis.game?.socket?.emit(SOCKET_NAME, {
      type: eventType,
      sessionId: session.sessionId,
      generation: session.generation,
      seq: session.seq,
    });
  } catch (err) {
    console.error("Fatecast | socket emit failed", err);
  }
  applyLocal(eventType, mgr.projectFor(session, { isGM: Boolean(globalThis.game?.user?.isGM) }));
}

let syncInFlight = null;
let syncRequested = false;

// Coalesces bursts of notifications into at most one in-flight refetch plus one follow-up.
function scheduleSync() {
  syncRequested = true;
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    try {
      while (syncRequested) {
        syncRequested = false;
        try {
          await getActiveSession();
        } catch (err) {
          console.warn("Fatecast | session sync failed", err);
        }
      }
    } finally {
      syncInFlight = null;
    }
  })();
  return syncInFlight;
}

function onSocketMessage(message) {
  if (!message || typeof message !== "object") return;
  // The active GM is the only source of truth: it never adopts state from the socket.
  if (isActiveGM()) return;
  scheduleSync();
}

export function initTransport({ onUpdate } = {}) {
  if (typeof onUpdate === "function") onSessionEvent(onUpdate);
  if (initialized) return manager;
  initialized = true;
  ensureManager();

  const CONFIG = globalThis.CONFIG;
  if (CONFIG) {
    CONFIG.queries ??= {};
    Object.assign(CONFIG.queries, HANDLERS);
  }
  globalThis.game?.socket?.on(SOCKET_NAME, onSocketMessage);
  return manager;
}

// Roll parameters (situational bonus, roll mode, take 10) are GM-defined on the session and
// enforced by the SessionManager, so only non-roll options travel with an intent.
function normalizeActionOptions(args = {}) {
  const nested = args.options && typeof args.options === "object" ? args.options : {};
  const out = {};
  const allowUntrainedOverride = nested.allowUntrainedOverride ?? args.allowUntrainedOverride;
  if (allowUntrainedOverride !== undefined) out.allowUntrainedOverride = Boolean(allowUntrainedOverride);
  const attemptId = nested.attemptId ?? args.attemptId;
  if (typeof attemptId === "string" && attemptId) out.attemptId = attemptId;
  return out;
}

export async function startSession(config) {
  if (!isActiveGM()) throw new Error("Fatecast: only the active GM can start a session");
  const mgr = ensureManager();
  const enriched = { ...config };
  if (Array.isArray(config?.participants)) {
    const checkType = config.checkType ?? (config.skillKey ? "skill" : "attribute");
    const preparedParticipants = [];
    for (const p of config.participants) {
      let baseModifier = p.baseModifier ?? null;
      let untrainedBlocked = Boolean(p.untrainedBlocked);
      let label = enriched.label ?? null;
      try {
        const actor = await resolveActor(p.tokenUuid || p.actorUuid || p.id);
        if (actor) {
          const check = prepareActorCheck(actor, {
            skillKey: checkType === "attribute" ? null : (p.skillKey ?? config.skillKey ?? null),
            attributeKey: p.attributeKey ?? config.attributeKey ?? null,
          });
          if (baseModifier === null) baseModifier = check.baseModifier;
          untrainedBlocked = check.untrainedBlocked;
          if (!label) label = check.label;
        }
      } catch {
        // Keep participant defaults if preview fails for an actor.
      }
      if (label && !enriched.label) enriched.label = label;
      preparedParticipants.push({
        ...p,
        baseModifier: baseModifier ?? 0,
        untrainedBlocked,
      });
    }
    enriched.participants = preparedParticipants;
  }
  const previous = mgr.getActiveSession();
  const session = mgr.createSession(enriched);
  // Announce the supersede first so stale popups and chat cards turn terminal.
  if (previous && previous !== session && previous.superseded) broadcastSession(previous, SESSION_EVENTS.SUPERSEDED);
  broadcastSession(session, SESSION_EVENTS.CREATED);
  return mgr.projectFor(session, { isGM: true });
}

export async function requestRoll(args = {}) {
  const { sessionId, participantId, attemptId = null } = args;
  const options = normalizeActionOptions(args);
  const response = await query(QUERIES.REQUEST_ROLL, {
    sessionId,
    participantId,
    attemptId: attemptId ?? globalThis.crypto?.randomUUID?.() ?? null,
    options,
  });
  if (response?.ok && response.session) applyLocal(SOCKET_EVENTS.SESSION_UPDATE, response.session);
  return response;
}

export async function gmAction(args = {}) {
  const { sessionId, action, participantId = null } = args;
  const options = normalizeActionOptions(args);
  const response = await query(QUERIES.GM_ACTION, { sessionId, action, participantId, options });
  if (response?.ok && response.session) applyLocal(SOCKET_EVENTS.SESSION_UPDATE, response.session);
  return response;
}

export async function getActiveSession() {
  const counterAtRequest = localUpdateCounter;
  const response = await query(QUERIES.GET_ACTIVE_SESSION, {});
  if (response?.ok) {
    if (response.session) applyLocal(SOCKET_EVENTS.SYNC, response.session);
    else if (counterAtRequest === localUpdateCounter) applyLocal(SOCKET_EVENTS.SYNC, null);
  }
  return response;
}

export function getLatestSession() {
  return latestSession;
}

export function getSessionManager() {
  return ensureManager();
}

export function onSessionEvent(listener) {
  if (typeof listener !== "function") return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}
