// Tormenta20 Extended Check (Teste Estendido) state on the GM: an ordered stage event log whose
// progress (successes / failures / status) is always derived from `evaluateExtendedProgress`.
// Pure module (no Foundry globals at import time), covered by tests/extended.test.mjs.
//
// API contract:
// - `recordStageResult` / `undoLastStage` never throw for "nothing to do" situations; they return
//   `{ recorded|undone: boolean, reason, state }` so callers can stay idempotent. They throw an
//   `ExtendedCheckError` only for programming errors (unknown id, malformed entry).
// - Every returned state is a deep clone: callers can never mutate the manager's internals.
// - Persistence lives on the GM's own User flag (never a world setting). User documents are
//   replicated to every client, so with `hiddenDc` on the flag only carries a player-safe redacted
//   snapshot; the DC and the per-stage verdicts and totals go to GM browser-local storage (`localStorage`,
//   never replicated). Players only ever receive `projectExtendedForAudience` output.

import { EXTENDED_DEFAULT_MAX_FAILURES, MODULE_ID } from "./constants.mjs";
import { evaluateExtendedProgress } from "./t20/rules.mjs";

export const EXTENDED_FLAG_KEY = "activeExtendedCheck";
export const EXTENDED_SECRETS_KEY = `${MODULE_ID}.extendedSecrets`;

export const EXTENDED_STATUSES = Object.freeze({
  IN_PROGRESS: "in_progress",
  SUCCESS: "success",
  FAILURE: "failure",
  CANCELLED: "cancelled",
});

export const EXTENDED_DEFAULT_TARGET_SUCCESSES = 3;

const TERMINAL_STATUSES = new Set([EXTENDED_STATUSES.SUCCESS, EXTENDED_STATUSES.FAILURE, EXTENDED_STATUSES.CANCELLED]);
const KNOWN_STATUSES = new Set(Object.values(EXTENDED_STATUSES));
const MAX_ID_ATTEMPTS = 8;

export class ExtendedCheckError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ExtendedCheckError";
    this.code = code;
  }
}

export function isExtendedTerminal(state) {
  return TERMINAL_STATUSES.has(state?.status);
}

const clone = (value) => (value === undefined ? undefined : structuredClone(value));
const isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";
const optionalString = (value) => (isNonEmptyString(value) ? value : null);
const finiteOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function defaultIdFactory() {
  const randomID = globalThis.foundry?.utils?.randomID;
  if (typeof randomID === "function") return randomID(16);
  return globalThis.crypto?.randomUUID?.() ?? `fc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function assertPositiveInt(value, field) {
  if (!Number.isInteger(value) || value < 1) {
    throw new ExtendedCheckError("INVALID_CONFIG", `Fatecast extended: "${field}" must be a positive integer (received ${value})`);
  }
}

function assertDc(dc) {
  if (dc !== null && !(typeof dc === "number" && Number.isFinite(dc))) {
    throw new ExtendedCheckError("INVALID_DC", `Fatecast extended: dc must be null or a finite number (received ${dc})`);
  }
}

/**
 * Normalizes a stage entry into the persisted event shape. Unknown fields (e.g. `dc`, `margin`,
 * roll JSON) are dropped so nothing secret can ride along in the log.
 */
function normalizeEvent(entry, { id, timestamp, allowUnknownSuccess = false }) {
  if (!entry || typeof entry !== "object") {
    throw new ExtendedCheckError("INVALID_ENTRY", "Fatecast extended: stage entry must be an object");
  }
  const skipped = entry.skipped === true;
  const unknownSuccess = allowUnknownSuccess && entry.success == null;
  if (!skipped && !unknownSuccess && typeof entry.success !== "boolean") {
    throw new ExtendedCheckError("INVALID_ENTRY", 'Fatecast extended: a non-skipped stage requires a boolean "success"');
  }
  if (entry.total != null && finiteOrNull(entry.total) === null) {
    throw new ExtendedCheckError("INVALID_ENTRY", `Fatecast extended: total must be a finite number (received ${entry.total})`);
  }
  if (entry.id != null && !isNonEmptyString(entry.id)) {
    throw new ExtendedCheckError("INVALID_ENTRY", "Fatecast extended: entry id must be a non-empty string");
  }
  if (entry.sessionId != null && !isNonEmptyString(entry.sessionId)) {
    throw new ExtendedCheckError("INVALID_ENTRY", "Fatecast extended: entry sessionId must be a non-empty string");
  }
  return {
    id,
    sessionId: optionalString(entry.sessionId),
    actorUuid: optionalString(entry.actorUuid),
    name: typeof entry.name === "string" ? entry.name : "",
    skillKey: optionalString(entry.skillKey),
    label: typeof entry.label === "string" ? entry.label : "",
    total: finiteOrNull(entry.total),
    success: skipped || unknownSuccess ? null : entry.success,
    skipped,
    timestamp: finiteOrNull(entry.timestamp) ?? timestamp,
  };
}

/**
 * Same stage result already logged: identical non-null `id`, or the same non-null `sessionId`
 * unless both sides carry distinct non-null actors (one result per actor per stage session,
 * whatever ids the caller sends; an actorless retry of a session is always a duplicate).
 */
function findDuplicate(events, entry) {
  const id = optionalString(entry.id);
  const sessionId = optionalString(entry.sessionId);
  const actorUuid = optionalString(entry.actorUuid);
  return (
    events.find((evt) => {
      if (id && evt.id === id) return true;
      if (!sessionId || evt.sessionId !== sessionId) return false;
      return !actorUuid || !evt.actorUuid || evt.actorUuid === actorUuid;
    }) ?? null
  );
}

/** Recomputes the derived progress; a cancellation is a GM decision and survives recomputation. */
function applyProgress(state) {
  const progress = evaluateExtendedProgress(state.events, {
    targetSuccesses: state.targetSuccesses,
    maxFailures: state.maxFailures,
  });
  state.successes = progress.successes;
  state.failures = progress.failures;
  if (state.status !== EXTENDED_STATUSES.CANCELLED) state.status = progress.status;
  return state;
}

/**
 * Validates and rebuilds a persisted snapshot; throws on anything malformed. The log is replayed
 * with the same invariants as `recordStageResult`: duplicates are dropped and nothing past the
 * first success / failure threshold is kept (so undo stays coherent). A stored cancellation only
 * survives when the replayed log is still in progress. `allowUnknownSuccess` accepts neutral
 * stages (redacted hidden-DC snapshot without its secret record).
 */
function hydrateState(raw, { now, allowUnknownSuccess = false }) {
  if (!raw || typeof raw !== "object") throw new ExtendedCheckError("INVALID_STATE", "Fatecast extended: empty state");
  if (!isNonEmptyString(raw.extendedId)) throw new ExtendedCheckError("INVALID_STATE", "Fatecast extended: missing extendedId");
  if (!Array.isArray(raw.events)) throw new ExtendedCheckError("INVALID_STATE", "Fatecast extended: events must be an array");
  if (raw.status != null && !KNOWN_STATUSES.has(raw.status)) {
    throw new ExtendedCheckError("INVALID_STATE", `Fatecast extended: unknown status "${raw.status}"`);
  }
  const dc = raw.dc ?? null;
  assertDc(dc);
  assertPositiveInt(raw.targetSuccesses, "targetSuccesses");
  const maxFailures = raw.maxFailures ?? EXTENDED_DEFAULT_MAX_FAILURES;
  assertPositiveInt(maxFailures, "maxFailures");
  const timestamp = now();
  const state = applyProgress({
    extendedId: raw.extendedId,
    title: typeof raw.title === "string" ? raw.title : "",
    dc,
    hiddenDc: Boolean(raw.hiddenDc),
    targetSuccesses: raw.targetSuccesses,
    maxFailures,
    events: [],
    successes: 0,
    failures: 0,
    status: EXTENDED_STATUSES.IN_PROGRESS,
    createdAt: finiteOrNull(raw.createdAt) ?? timestamp,
    updatedAt: finiteOrNull(raw.updatedAt) ?? timestamp,
  });
  for (const evt of raw.events) {
    if (isExtendedTerminal(state) && !continuesTerminalBatch(state, evt)) break;
    if (!isNonEmptyString(evt?.id)) throw new ExtendedCheckError("INVALID_STATE", "Fatecast extended: events need ids");
    if (findDuplicate(state.events, evt)) continue;
    state.events.push(normalizeEvent(evt, { id: evt.id, timestamp, allowUnknownSuccess }));
    applyProgress(state);
  }
  if (raw.status === EXTENDED_STATUSES.CANCELLED && !isExtendedTerminal(state)) state.status = EXTENDED_STATUSES.CANCELLED;
  return state;
}

/**
 * A resolved stage session is recorded as one atomic batch (all its participants), so the events
 * logged after the one that crossed a threshold still belong to that batch (same `sessionId`).
 */
function continuesTerminalBatch(state, evt) {
  const last = state.events.at(-1);
  return isNonEmptyString(last?.sessionId) && evt?.sessionId === last.sessionId;
}

/** Player-safe status: a hidden-DC check never reveals its terminal verdict. */
function redactedStatus(status) {
  return status === EXTENDED_STATUSES.CANCELLED ? EXTENDED_STATUSES.CANCELLED : EXTENDED_STATUSES.IN_PROGRESS;
}

/**
 * Without `withVerdict` (hidden DC, unrevealed) both the verdict and the roll total are omitted:
 * totals next to the public stage count would let players bracket the secret DC.
 */
function projectEvent(evt, { withVerdict }) {
  const projected = {
    id: evt?.id ?? null,
    sessionId: evt?.sessionId ?? null,
    actorUuid: evt?.actorUuid ?? null,
    name: evt?.name ?? "",
    skillKey: evt?.skillKey ?? null,
    label: evt?.label ?? "",
    skipped: evt?.skipped === true,
    timestamp: finiteOrNull(evt?.timestamp),
  };
  if (withVerdict) {
    projected.total = finiteOrNull(evt?.total);
    projected.success = typeof evt?.success === "boolean" ? evt.success : null;
  }
  return projected;
}

/**
 * Snapshot safe for the replicated User flag: redacted whenever `hiddenDc` is on. It always has
 * the same full key set (secrets explicitly `null`), because `Document#setFlag` merges into the
 * stored object: writing every key replaces an earlier snapshot without a separate unset.
 */
function publicSnapshot(state) {
  if (!state.hiddenDc) return { ...clone(state), hiddenDc: false };
  return {
    extendedId: state.extendedId,
    title: state.title,
    dc: null,
    hiddenDc: true,
    targetSuccesses: state.targetSuccesses,
    maxFailures: state.maxFailures,
    events: state.events.map((evt) => ({ ...projectEvent(evt, { withVerdict: false }), total: null, success: null })),
    successes: null,
    failures: null,
    status: redactedStatus(state.status),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
}

function isStorage(value) {
  return Boolean(value) && ["getItem", "setItem", "removeItem"].every((fn) => typeof value[fn] === "function");
}

/** Injected storage, else the browser `localStorage` (guarded: absent or throwing in Node). */
function resolveSecretStorage(options) {
  if (isStorage(options?.secretStorage)) return options.secretStorage;
  try {
    const storage = globalThis.localStorage;
    return isStorage(storage) ? storage : null;
  } catch {
    return null;
  }
}

function secretKey() {
  const worldId = globalThis.game?.world?.id;
  return isNonEmptyString(worldId) ? `${EXTENDED_SECRETS_KEY}.${worldId}` : EXTENDED_SECRETS_KEY;
}

function readSecret(storage, extendedId) {
  if (!storage) return null;
  try {
    const record = JSON.parse(storage.getItem(secretKey()) ?? "null");
    return record && typeof record === "object" && record.extendedId === extendedId ? record : null;
  } catch {
    return null;
  }
}

function writeSecret(storage, record) {
  if (!storage) return false;
  try {
    storage.setItem(secretKey(), JSON.stringify(record));
    return true;
  } catch (err) {
    console.warn(`${MODULE_ID} | could not store the hidden extended check secrets`, err);
    return false;
  }
}

function clearSecret(storage) {
  try {
    storage?.removeItem(secretKey());
  } catch {
    // best-effort
  }
}

/** Re-attaches the GM-only DC and verdicts of a redacted snapshot (neutral when absent). */
function mergeSecret(payload, secret) {
  const records = (Array.isArray(secret?.eventVerdicts) ? secret.eventVerdicts : []).filter((v) => isNonEmptyString(v?.id));
  const verdicts = new Map(records.filter((v) => typeof v.success === "boolean").map((v) => [v.id, v.success]));
  const totals = new Map(records.map((v) => [v.id, finiteOrNull(v.total)]));
  const merged = {
    ...payload,
    dc: secret ? (secret.dc ?? null) : null,
    events: payload.events.map((evt) => ({
      ...evt,
      total: totals.get(evt?.id) ?? null,
      success: evt?.skipped === true ? null : (verdicts.get(evt?.id) ?? null),
    })),
  };
  if (secret?.status === EXTENDED_STATUSES.CANCELLED) merged.status = EXTENDED_STATUSES.CANCELLED;
  return merged;
}

function isGMContext(user) {
  if (user?.isGM !== true) return false;
  const current = globalThis.game?.user;
  return !current || current.isGM === true;
}

/**
 * Audience projection. Always a fresh deep clone built from a whitelist. With `hiddenDc` on, a
 * player receives no `dc`, no `successes` / `failures`, no per-stage `success` / `total` and never
 * a terminal success / failure (`status` is `cancelled` or `in_progress`); `verdictsHidden` flags
 * it and `completedStages` counts the non-skipped stages. Stage sessions are recorded as whole
 * batches, so the number of public entries never depends on when a secret threshold was crossed.
 */
export function projectExtendedForAudience(state, { isGM = false } = {}) {
  if (!state || typeof state !== "object") return null;
  const reveal = Boolean(isGM) || !state.hiddenDc;
  const events = Array.isArray(state.events) ? state.events : [];
  const projected = {
    extendedId: state.extendedId,
    title: state.title,
    hiddenDc: Boolean(state.hiddenDc),
    verdictsHidden: !reveal,
    targetSuccesses: state.targetSuccesses,
    maxFailures: state.maxFailures,
    events: events.map((evt) => projectEvent(evt, { withVerdict: reveal })),
    completedStages: events.filter((evt) => evt?.skipped !== true).length,
    status: reveal ? state.status : redactedStatus(state.status),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
  if (reveal) {
    projected.dc = finiteOrNull(state.dc);
    projected.successes = state.successes;
    projected.failures = state.failures;
  }
  return clone(projected);
}

export class ExtendedCheckManager {
  #checks = new Map();
  #activeId = null;
  #now;
  #idFactory;

  /** `now` / `idFactory` are injectable for deterministic tests. */
  constructor({ now = () => Date.now(), idFactory = defaultIdFactory } = {}) {
    this.#now = now;
    this.#idFactory = idFactory;
  }

  createExtended({
    extendedId = null,
    title = "",
    dc = null,
    hiddenDc = false,
    targetSuccesses = EXTENDED_DEFAULT_TARGET_SUCCESSES,
    maxFailures = EXTENDED_DEFAULT_MAX_FAILURES,
  } = {}) {
    if (typeof title !== "string") throw new ExtendedCheckError("INVALID_CONFIG", "Fatecast extended: title must be a string");
    assertDc(dc);
    assertPositiveInt(targetSuccesses, "targetSuccesses");
    assertPositiveInt(maxFailures, "maxFailures");
    if (extendedId != null && !isNonEmptyString(extendedId)) {
      throw new ExtendedCheckError("INVALID_CONFIG", "Fatecast extended: extendedId must be a non-empty string");
    }
    const id = extendedId ?? this.#idFactory();
    if (this.#checks.has(id)) throw new ExtendedCheckError("DUPLICATE_EXTENDED", `Fatecast extended: "${id}" already exists`);
    const now = this.#now();
    const state = applyProgress({
      extendedId: id,
      title,
      dc,
      hiddenDc: Boolean(hiddenDc),
      targetSuccesses,
      maxFailures,
      events: [],
      successes: 0,
      failures: 0,
      status: EXTENDED_STATUSES.IN_PROGRESS,
      createdAt: now,
      updatedAt: now,
    });
    this.#checks.set(id, state);
    this.#activeId = id;
    return clone(state);
  }

  /**
   * Appends one stage result. Returns `{ recorded, reason, state }` where `reason` is
   * `"duplicate"` (same id, or same sessionId + actor) or `"terminal"` (success / failure /
   * cancelled freeze the log) when nothing was recorded.
   */
  recordStageResult(extendedId, entry) {
    const state = this.#require(extendedId);
    if (isExtendedTerminal(state)) return { recorded: false, reason: "terminal", state: clone(state) };
    if (entry && typeof entry === "object" && findDuplicate(state.events, entry)) {
      return { recorded: false, reason: "duplicate", state: clone(state) };
    }
    const now = this.#now();
    const event = normalizeEvent(entry, { id: optionalString(entry?.id) ?? this.#generateEventId(state), timestamp: now });
    state.events.push(event);
    state.updatedAt = now;
    applyProgress(state);
    return { recorded: true, reason: null, state: clone(state) };
  }

  /**
   * Records every result of one resolved stage session atomically: all non-duplicate entries are
   * appended (even past a threshold crossed inside the batch) and progress is recomputed once, so
   * the public log never stops mid-batch and leaks a hidden verdict. Returns
   * `{ recorded, results: [{ id, recorded, reason }], state }`; a batch on an already terminal
   * check records nothing (`reason: "terminal"`). Malformed entries throw before anything changes.
   */
  recordStageBatch(extendedId, entries) {
    const state = this.#require(extendedId);
    if (!Array.isArray(entries)) throw new ExtendedCheckError("INVALID_ENTRY", "Fatecast extended: batch entries must be an array");
    if (isExtendedTerminal(state)) {
      const results = entries.map((entry) => ({ id: optionalString(entry?.id), recorded: false, reason: "terminal" }));
      return { recorded: false, results, state: clone(state) };
    }
    const now = this.#now();
    const pending = [];
    const results = [];
    for (const entry of entries) {
      const known = [...state.events, ...pending];
      if (entry && typeof entry === "object" && findDuplicate(known, entry)) {
        results.push({ id: optionalString(entry.id), recorded: false, reason: "duplicate" });
        continue;
      }
      const id = optionalString(entry?.id) ?? this.#generateEventId({ events: known });
      pending.push(normalizeEvent(entry, { id, timestamp: now }));
      results.push({ id, recorded: true, reason: null });
    }
    if (pending.length) {
      state.events.push(...pending);
      state.updatedAt = now;
      applyProgress(state);
    }
    return { recorded: pending.length > 0, results, state: clone(state) };
  }

  /**
   * Removes the latest stage and recomputes progress, so a success/failure reached by that stage
   * reverts to in_progress. Refused (`reason: "cancelled"`) on a cancelled check, which is never
   * silently un-cancelled; `reason: "empty"` when there is nothing to undo.
   */
  undoLastStage(extendedId) {
    const state = this.#require(extendedId);
    if (state.status === EXTENDED_STATUSES.CANCELLED) {
      return { undone: false, reason: "cancelled", removed: null, state: clone(state) };
    }
    if (!state.events.length) return { undone: false, reason: "empty", removed: null, state: clone(state) };
    const removed = state.events.pop();
    state.updatedAt = this.#now();
    applyProgress(state);
    return { undone: true, reason: null, removed: clone(removed), state: clone(state) };
  }

  /** Cancels an in-progress check (freezing it); already terminal checks are returned unchanged. */
  cancelExtended(extendedId) {
    const state = this.#require(extendedId);
    if (!isExtendedTerminal(state)) {
      state.status = EXTENDED_STATUSES.CANCELLED;
      state.updatedAt = this.#now();
    }
    return clone(state);
  }

  /** Forgets the check; returns whether it existed. Clears the active pointer when it matches. */
  closeExtended(extendedId) {
    const existed = this.#checks.delete(extendedId);
    if (this.#activeId === extendedId) this.#activeId = null;
    return existed;
  }

  getActive() {
    return this.#activeId ? clone(this.#checks.get(this.#activeId) ?? null) : null;
  }

  getById(extendedId) {
    return clone(this.#checks.get(extendedId) ?? null);
  }

  projectForAudience(state, options = {}) {
    return projectExtendedForAudience(state, options);
  }

  /**
   * Persists the active check on the GM's own User flag (or clears it). With `hiddenDc` on, the
   * replicated flag only gets the redacted snapshot and `{ extendedId, dc, eventVerdicts, status }`
   * (verdicts and totals per stage)
   * goes to `options.secretStorage` (default: browser `localStorage`). Non-GM users are refused.
   */
  async saveToGMFlag(user, options = {}) {
    if (!isGMContext(user) || typeof user.setFlag !== "function") return false;
    const storage = resolveSecretStorage(options);
    const snapshot = this.getActive();
    // Only a genuinely empty slot (no active check: explicit close) clears the flag. A replacement
    // is a single setFlag write of a full-shape snapshot, so an F5 between two writes can never
    // find the flag empty while a check is active.
    if (!snapshot) {
      if (typeof user.unsetFlag === "function") await user.unsetFlag(MODULE_ID, EXTENDED_FLAG_KEY);
      else await user.setFlag(MODULE_ID, EXTENDED_FLAG_KEY, null);
      clearSecret(storage);
      return true;
    }
    if (snapshot.hiddenDc) {
      writeSecret(storage, {
        extendedId: snapshot.extendedId,
        dc: snapshot.dc,
        eventVerdicts: snapshot.events.map((evt) => ({ id: evt.id, success: evt.success, total: evt.total })),
        status: snapshot.status,
      });
    } else {
      clearSecret(storage);
    }
    await user.setFlag(MODULE_ID, EXTENDED_FLAG_KEY, publicSnapshot(snapshot));
    return true;
  }

  /**
   * Restores the check stored on the GM flag as the active one, re-attaching the hidden-DC secret
   * record from `options.secretStorage` / `localStorage` (neutral stages and `dc: null` when it is
   * missing). Progress is replayed from the event log. Returns the hydrated snapshot, or null when
   * the user is not a GM or the flag is missing / corrupted.
   */
  loadFromGMFlag(user, options = {}) {
    if (!isGMContext(user) || typeof user.getFlag !== "function") return null;
    let state;
    try {
      const raw = user.getFlag(MODULE_ID, EXTENDED_FLAG_KEY);
      if (!raw) return null;
      let payload = clone(raw);
      const redacted = payload?.hiddenDc === true;
      if (redacted && Array.isArray(payload.events) && isNonEmptyString(payload.extendedId)) {
        payload = mergeSecret(payload, readSecret(resolveSecretStorage(options), payload.extendedId));
      }
      state = hydrateState(payload, { now: this.#now, allowUnknownSuccess: redacted });
    } catch (err) {
      console.warn(`${MODULE_ID} | ignoring corrupted extended check flag`, err);
      return null;
    }
    this.#checks.set(state.extendedId, state);
    this.#activeId = state.extendedId;
    return clone(state);
  }

  /** Factory id that is guaranteed not to collide with an id already in the log. */
  #generateEventId(state) {
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      const id = this.#idFactory();
      if (isNonEmptyString(id) && !state.events.some((evt) => evt.id === id)) return id;
    }
    throw new ExtendedCheckError("ID_COLLISION", "Fatecast extended: could not generate a unique stage id");
  }

  #require(extendedId) {
    const state = this.#checks.get(extendedId);
    if (!state) throw new ExtendedCheckError("EXTENDED_NOT_FOUND", `Fatecast extended: "${extendedId}" not found`);
    return state;
  }
}
