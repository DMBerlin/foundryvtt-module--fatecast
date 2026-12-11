// Foundry v14 transport: intent travels to the active GM via CONFIG.queries; the GM
// broadcasts only player-safe projections over game.socket.
import { MODULE_ID, NAT20_RULES, SETTINGS, SOCKET_NAME } from "./constants.mjs";
import { SESSION_EVENTS, SessionFreshnessGate, SessionManager } from "./session.mjs";
import { canUserRollForActor, evaluateActorRoll, prepareActorCheck, resolveActor } from "./t20/adapter.mjs";

export const QUERIES = Object.freeze({
  REQUEST_ROLL: `${MODULE_ID}.requestRoll`,
  GET_ACTIVE_SESSION: `${MODULE_ID}.getActiveSession`,
  GM_ACTION: `${MODULE_ID}.gmAction`,
});

/** A dropped active GM must never hang a client submit or chat lock. */
export const QUERY_TIMEOUT_MS = 10000;

export const SOCKET_EVENTS = Object.freeze({
  SESSION_UPDATE: "session_update",
  SYNC: "sync",
});

let manager = null;
let initialized = false;
let latestSession = null;
// Orders snapshots and remembers ended sessions, so a delayed response cannot reopen them.
const freshness = new SessionFreshnessGate();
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
  if (!activeGM) return errorResponse(codedError("NO_ACTIVE_GM", "Fatecast: no active GM is connected"));
  try {
    return await activeGM.query(queryName, payload, { timeout: QUERY_TIMEOUT_MS });
  } catch (err) {
    return errorResponse(codedError("GM_UNREACHABLE", err?.message ?? String(err)));
  }
}

/**
 * `meta.hydrate` marks snapshots fetched to (re)hydrate this client (initial load, F5, reconnect)
 * as opposed to live updates, so listeners never replay rolls that happened before.
 */
export function applyLocal(eventType, projectedSession, meta = {}) {
  if (!freshness.accepts(projectedSession)) return;
  const info = { hydrate: Boolean(meta?.hydrate) };
  freshness.record(projectedSession ?? null);
  localUpdateCounter += 1;
  latestSession = projectedSession ?? null;
  for (const listener of listeners) {
    try {
      listener(projectedSession, eventType, info);
    } catch (err) {
      console.error("Fatecast | session listener failed", err);
    }
  }
  globalThis.Hooks?.callAll?.(`${MODULE_ID}.sessionUpdate`, projectedSession, eventType, info);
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
// A live refetch waits for an in-flight hydration, so hydration always seeds earlier rolls first.
let hydrationInFlight = null;

// Coalesces bursts of notifications into at most one in-flight refetch plus one follow-up.
function scheduleSync() {
  syncRequested = true;
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    try {
      while (syncRequested) {
        syncRequested = false;
        try {
          if (hydrationInFlight) await hydrationInFlight.catch(() => {});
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

/**
 * Prepares every participant's sheet modifier on the GM. A participant whose check cannot be
 * prepared (missing actor/skill, unresolved Oficio...) is flagged with `checkError` instead of
 * silently rolling `+0`, so the GM is warned on launch.
 */
async function prepareParticipants(config) {
  const checkType = config.checkType ?? (config.skillKey ? "skill" : "attribute");
  const prepared = [];
  let label = config.label ?? null;
  for (const p of config.participants) {
    let baseModifier = typeof p.baseModifier === "number" && Number.isFinite(p.baseModifier) ? p.baseModifier : null;
    let trainedOnlyBlocked = Boolean(p.trainedOnlyBlocked);
    let checkError = null;
    // Resolved once so the roll later uses exactly the check this preview was computed for.
    const skillKey = checkType === "attribute" ? null : (p.skillKey ?? config.skillKey ?? null);
    const keys = {
      skillKey,
      attributeKey: p.attributeKey ?? config.attributeKey ?? null,
      oficioKey: skillKey ? (p.oficioKey ?? config.oficioKey ?? null) : null,
    };
    try {
      const actor = await resolveActor(p.tokenUuid || p.actorUuid || p.id);
      if (!actor) throw codedError("ACTOR_NOT_FOUND", `Fatecast transport: actor not found for "${p.name ?? p.id}"`);
      const check = prepareActorCheck(actor, keys);
      baseModifier ??= check.baseModifier;
      trainedOnlyBlocked = check.trainedOnlyBlocked;
      label ??= check.label;
    } catch (err) {
      checkError = err?.code ?? "UNKNOWN_ERROR";
      console.warn(`Fatecast | check unavailable for participant "${p.name ?? p.id}" (${checkError}): ${err?.message ?? err}`);
    }
    prepared.push({ ...p, ...keys, baseModifier, trainedOnlyBlocked, checkError });
  }
  return { participants: prepared, label };
}

export async function startSession(config) {
  if (!isActiveGM()) throw codedError("NOT_ACTIVE_GM", "Fatecast: only the active GM can start a session");
  const mgr = ensureManager();
  const enriched = { ...config };
  if (Array.isArray(config?.participants)) {
    const { participants, label } = await prepareParticipants(config);
    enriched.participants = participants;
    if (label && !enriched.label) enriched.label = label;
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

/** `hydrate: true` for initial load / reconnect refetches, whose existing rolls must not replay. */
export function getActiveSession(options = {}) {
  const hydrate = Boolean(options?.hydrate);
  const pending = fetchActiveSession(hydrate);
  if (hydrate) {
    const tracked = pending.finally(() => {
      if (hydrationInFlight === tracked) hydrationInFlight = null;
    });
    hydrationInFlight = tracked;
    tracked.catch(() => {});
  }
  return pending;
}

async function fetchActiveSession(hydrate) {
  const counterAtRequest = localUpdateCounter;
  const response = await query(QUERIES.GET_ACTIVE_SESSION, {});
  if (response?.ok) {
    if (response.session) applyLocal(SOCKET_EVENTS.SYNC, response.session, { hydrate });
    else if (counterAtRequest === localUpdateCounter) applyLocal(SOCKET_EVENTS.SYNC, null, { hydrate });
  }
  return response;
}

/**
 * Sent by the active GM once it is ready: clients that connected before it (whose refetch found
 * no authority yet) resync instead of staying stale. Carries no session body, like every notification.
 */
export function broadcastResync() {
  if (!isActiveGM()) return;
  try {
    globalThis.game?.socket?.emit(SOCKET_NAME, { type: SOCKET_EVENTS.SYNC });
  } catch (err) {
    console.error("Fatecast | socket emit failed", err);
  }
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
