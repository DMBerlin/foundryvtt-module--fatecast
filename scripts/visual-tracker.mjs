// Decides which rolls still need a 3D/Popup visual. Pure module, covered by node:test.

/**
 * Tracks visualized roll attempts per session. Hydration snapshots (initial load, F5, reconnect
 * refetch) only seed the rolls they carry, so they are never replayed; live snapshots yield each
 * newly rolled attempt exactly once — even when a live snapshot is the first one seen for its
 * session. Memory is bounded by session count, so a large active session is never partially
 * forgotten (which would replay its rolls).
 */
export class VisualAttemptTracker {
  /** sessionId -> Set of `${participantId}:${attemptId}`; insertion order = least recently used first. */
  #sessions = new Map();
  #sessionLimit;

  constructor({ sessionLimit = 50 } = {}) {
    this.#sessionLimit = Number.isSafeInteger(sessionLimit) && sessionLimit > 0 ? sessionLimit : 50;
  }

  #touch(sessionId) {
    let seen = this.#sessions.get(sessionId);
    if (seen) this.#sessions.delete(sessionId);
    else seen = new Set();
    this.#sessions.set(sessionId, seen);
    while (this.#sessions.size > this.#sessionLimit) this.#sessions.delete(this.#sessions.keys().next().value);
    return seen;
  }

  /** Returns the rolled participants of `session` whose visual should play now. */
  collect(session, { hydrate = false } = {}) {
    const sessionId = session?.sessionId;
    if (!sessionId) return [];
    const seen = this.#touch(sessionId);
    const fresh = [];
    for (const p of session.participants ?? []) {
      if (p?.status !== "rolled" || !p.attemptId) continue;
      const key = `${p.id}:${p.attemptId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!hydrate) fresh.push(p);
    }
    return fresh;
  }
}
