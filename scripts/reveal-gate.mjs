// Anti-spoiler gate between a roll's 3D/Popup visual and its Chat row. Pure module (no Foundry
// globals), covered by node:test.
//
// The Chat card never carries `rolls` (that would duplicate the 3D dice), so Dice So Nice! cannot
// hide it while the die tumbles. Each client holds the rows it is about to animate and the Chat
// masks them until the visual lands. Holds are purely local: no DB writes, no network.
//
// A hold moves through these states:
// - `provisional`: the Chat card rendered a fresh attempt before this client's session refetch
//   arrived; a short bounded mask until the projection decides whether it animates.
// - `queued`: the visual is waiting behind earlier visuals of the same snapshot.
// - `playing`: the visual started; a fresh playback timeout applies.

import { CHECK_MODES } from "./constants.mjs";

export const DEFAULT_REVEAL_TIMEOUT_MS = 9000;
export const PROVISIONAL_REVEAL_TIMEOUT_MS = 2500;
export const MAX_QUEUED_REVEAL_TIMEOUT_MS = 30000;
/** Sessions whose settled attempts are remembered (least recently used are forgotten first). */
const KNOWN_SESSION_LIMIT = 50;

export const REVEAL_STATES = Object.freeze({ PROVISIONAL: "provisional", QUEUED: "queued", PLAYING: "playing" });

const validId = (value) => typeof value === "string" && value.length > 0;
const positiveOr = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
const knownKey = (participantId, attemptKey) => `${participantId}|${attemptKey}`;

/** Round an attempt belongs to: the opposed round, or 0 for every other mode. */
export function revealRound(session) {
  if (session?.mode !== CHECK_MODES.OPPOSED) return 0;
  const round = session.opposedRound;
  return Number.isSafeInteger(round) && round >= 1 ? round : 1;
}

/**
 * Public, non-secret identity of a rolled attempt (`round:attemptId`), shared by the Chat card
 * (`data-attempt-key`) and the session projection. `null` when the participant has no attempt.
 */
export function revealAttemptKey(session, participant) {
  const attemptId = participant?.attemptId;
  if (!validId(attemptId)) return null;
  return `${revealRound(session)}:${attemptId}`;
}

/** Queue deadline of the `position`-th (0-based) visual of one snapshot. */
export function queuedRevealTimeout(position, { slotMs = DEFAULT_REVEAL_TIMEOUT_MS, maxMs = MAX_QUEUED_REVEAL_TIMEOUT_MS } = {}) {
  const index = Number.isSafeInteger(position) && position > 0 ? position : 0;
  return Math.min(maxMs, slotMs * (index + 1));
}

export class RevealGate {
  /** sessionId -> Map(participantId -> { token, timer, state, attemptKey }) */
  #holds = new Map();
  /**
   * sessionId -> Map(`participantId|attemptKey` -> exposed) of attempts this client already
   * settled. `exposed`: its provisional mask expired, so the result is already on screen.
   */
  #known = new Map();
  #listeners = new Set();
  #seq = 0;
  #timeoutMs;
  #setTimeout;
  #clearTimeout;

  constructor({ timeoutMs = DEFAULT_REVEAL_TIMEOUT_MS, setTimeout: set = null, clearTimeout: clear = null } = {}) {
    this.#timeoutMs = positiveOr(timeoutMs, DEFAULT_REVEAL_TIMEOUT_MS);
    this.#setTimeout = set ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.#clearTimeout = clear ?? ((id) => globalThis.clearTimeout(id));
  }

  /**
   * Masks a participant's Chat row until `release` (with the returned token) or the safety
   * timeout. A newer hold for the same row replaces the previous one, so the older visual's
   * completion can never unmask it early. `queued: true` starts it waiting for `beginPlayback`.
   * Returns `null` for invalid ids.
   */
  hold(sessionId, participantId, { timeoutMs, queued = false, attemptKey = null } = {}) {
    const state = queued ? REVEAL_STATES.QUEUED : REVEAL_STATES.PLAYING;
    return this.#acquire(sessionId, participantId, { timeoutMs: positiveOr(timeoutMs, this.#timeoutMs), state, attemptKey });
  }

  /**
   * Short bounded mask for a fresh attempt rendered in Chat before this client's session
   * projection arrived. Never replaces an existing hold and never masks an attempt already settled.
   */
  holdProvisional(sessionId, participantId, attemptKey, { timeoutMs = PROVISIONAL_REVEAL_TIMEOUT_MS } = {}) {
    if (!validId(attemptKey) || this.isHeld(sessionId, participantId) || this.isKnown(sessionId, participantId, attemptKey)) {
      return null;
    }
    return this.#acquire(sessionId, participantId, {
      timeoutMs: positiveOr(timeoutMs, PROVISIONAL_REVEAL_TIMEOUT_MS),
      state: REVEAL_STATES.PROVISIONAL,
      attemptKey,
    });
  }

  /**
   * Records an attempt as settled for this client (hydrated, already animated, or not animated
   * here), so the Chat never masks it provisionally, and drops its provisional hold right away.
   * `exposed: true` also records that its result is already visible, so it is never animated.
   */
  markKnown(sessionId, participantId, attemptKey, { exposed = false } = {}) {
    if (!validId(sessionId) || !validId(participantId) || !validId(attemptKey)) return false;
    let known = this.#known.get(sessionId);
    if (known) this.#known.delete(sessionId);
    else known = new Map();
    this.#known.set(sessionId, known);
    while (this.#known.size > KNOWN_SESSION_LIMIT) this.#known.delete(this.#known.keys().next().value);
    const key = knownKey(participantId, attemptKey);
    known.set(key, Boolean(exposed || known.get(key)));
    const entry = this.#holds.get(sessionId)?.get(participantId);
    if (entry?.state === REVEAL_STATES.PROVISIONAL && entry.attemptKey === attemptKey) {
      this.release(sessionId, participantId, entry.token);
    }
    return true;
  }

  isKnown(sessionId, participantId, attemptKey) {
    return Boolean(this.#known.get(sessionId)?.has(knownKey(participantId, attemptKey)));
  }

  /** The attempt's provisional mask expired: its result is already on screen, never animate it. */
  isExposed(sessionId, participantId, attemptKey) {
    return this.#known.get(sessionId)?.get(knownKey(participantId, attemptKey)) === true;
  }

  /**
   * Starts playback of the active hold identified by `token` with a fresh playback timeout.
   * `false` when the token is no longer active (expired, released, replaced or torn down).
   */
  beginPlayback(sessionId, participantId, token, { timeoutMs = this.#timeoutMs } = {}) {
    const entry = this.#entry(sessionId, participantId, token);
    if (!entry) return false;
    entry.state = REVEAL_STATES.PLAYING;
    this.#arm(sessionId, participantId, entry, positiveOr(timeoutMs, this.#timeoutMs));
    return true;
  }

  /** Restarts the safety timeout of the active hold identified by `token`; stale tokens are ignored. */
  extend(sessionId, participantId, token, { timeoutMs } = {}) {
    const entry = this.#entry(sessionId, participantId, token);
    if (!entry) return false;
    this.#arm(sessionId, participantId, entry, positiveOr(timeoutMs, this.#timeoutMs));
    return true;
  }

  isTokenActive(sessionId, participantId, token) {
    return this.#entry(sessionId, participantId, token) !== null;
  }

  /** State of the row's active hold (`provisional` / `queued` / `playing`), or `null`. */
  stateOf(sessionId, participantId) {
    return this.#holds.get(sessionId)?.get(participantId)?.state ?? null;
  }

  /** Attempt key of the row's active hold, or `null`. */
  attemptKeyOf(sessionId, participantId) {
    return this.#holds.get(sessionId)?.get(participantId)?.attemptKey ?? null;
  }

  /** Unmasks a row. A provided token must match the active hold (stale releases are ignored). */
  release(sessionId, participantId, token) {
    const session = this.#holds.get(sessionId);
    const entry = session?.get(participantId);
    if (!entry) return false;
    if (token !== undefined && token !== entry.token) return false;
    this.#clearTimeout(entry.timer);
    session.delete(participantId);
    if (!session.size) this.#holds.delete(sessionId);
    this.#notify(sessionId);
    return true;
  }

  /** Unmasks every row of a session (cancelled / removed sessions) and forgets its settled attempts. */
  releaseSession(sessionId) {
    this.#known.delete(sessionId);
    const session = this.#holds.get(sessionId);
    if (!session) return false;
    for (const entry of session.values()) this.#clearTimeout(entry.timer);
    this.#holds.delete(sessionId);
    this.#notify(sessionId);
    return true;
  }

  /** Unmasks every row of every session. */
  releaseAll() {
    const sessionIds = [...this.#holds.keys()];
    for (const sessionId of sessionIds) this.releaseSession(sessionId);
    this.#known.clear();
    return sessionIds.length > 0;
  }

  isHeld(sessionId, participantId) {
    return Boolean(this.#holds.get(sessionId)?.has(participantId));
  }

  hasHeldForSession(sessionId) {
    return (this.#holds.get(sessionId)?.size ?? 0) > 0;
  }

  /** `listener(sessionId)` runs whenever that session's holds change. Returns an unsubscribe function. */
  onChange(listener) {
    if (typeof listener !== "function") return () => {};
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Drops every hold and listener without notifying (tests / teardown). */
  destroy() {
    for (const session of this.#holds.values()) {
      for (const entry of session.values()) this.#clearTimeout(entry.timer);
    }
    this.#holds.clear();
    this.#known.clear();
    this.#listeners.clear();
  }

  #acquire(sessionId, participantId, { timeoutMs, state, attemptKey }) {
    if (!validId(sessionId) || !validId(participantId)) return null;
    let session = this.#holds.get(sessionId);
    if (!session) {
      session = new Map();
      this.#holds.set(sessionId, session);
    }
    const previous = session.get(participantId);
    if (previous) this.#clearTimeout(previous.timer);
    const entry = { token: `reveal-${++this.#seq}`, timer: null, state, attemptKey: validId(attemptKey) ? attemptKey : null };
    session.set(participantId, entry);
    this.#arm(sessionId, participantId, entry, timeoutMs);
    // Replacing a hold keeps the row masked: no change to announce.
    if (!previous) this.#notify(sessionId);
    return entry.token;
  }

  #entry(sessionId, participantId, token) {
    const entry = this.#holds.get(sessionId)?.get(participantId);
    return entry && token != null && token === entry.token ? entry : null;
  }

  /** A stuck or lost animation must never hide a Chat row forever. */
  #arm(sessionId, participantId, entry, ms) {
    this.#clearTimeout(entry.timer);
    entry.timer = this.#setTimeout(() => {
      // An expired provisional mask exposed the result before any visual: settle it as exposed,
      // so later renders never mask it again and a late refetch never animates it.
      if (entry.state === REVEAL_STATES.PROVISIONAL && entry.attemptKey) {
        if (this.release(sessionId, participantId, entry.token)) {
          this.markKnown(sessionId, participantId, entry.attemptKey, { exposed: true });
        }
        return;
      }
      this.release(sessionId, participantId, entry.token);
    }, ms);
  }

  #notify(sessionId) {
    for (const listener of [...this.#listeners]) {
      try {
        listener(sessionId);
      } catch (err) {
        console.error("Fatecast | reveal gate listener failed", err);
      }
    }
  }
}

export const revealGate = new RevealGate();
export default revealGate;
