// Drives each session snapshot's roll visuals (Popup / free-floating 3D dice) and their Chat
// reveal holds. Every Foundry dependency is injected, so the whole flow is covered by node:test.
import { DELIVERY_MODES, PARTICIPANT_STATUS, SESSION_PHASES } from "./constants.mjs";
import { REVEAL_STATES, queuedRevealTimeout, revealAttemptKey, revealRound } from "./reveal-gate.mjs";

const isCancelledSession = (session) => Boolean(session?.cancelled) || session?.phase === SESSION_PHASES.CANCELLED;
const noop = () => {};

/** Visual event of one freshly rolled participant. */
export function visualEventFor(session, p) {
  return {
    sessionId: session.sessionId,
    participantId: p.id,
    attemptId: p.attemptId,
    rollJSON: p.rollJSON ?? p.rollJson ?? null,
    rollerUserId: p.rolledByUserId ?? p.rollerUserId ?? null,
    take10: Boolean(p.take10 || p.rollMode === "take10"),
    participant: p,
    session,
  };
}

/**
 * Returns `handleSessionUpdate(session, eventType, { hydrate })`.
 *
 * deps:
 * - `gate` (RevealGate), `tracker` (VisualAttemptTracker), `isTerminal(session)`
 * - `willAnimate(visualEvent)`: this client animates the roll (decided before the Chat card renders)
 * - `canPlayDsn(visualEvent)`: an unclaimed visual may fall back to free-floating 3D dice
 * - `publish(session, eventType)`: active GM writes the Chat card (sync, before any await)
 * - `syncPopup(session, eventType)`, `closePopup()`, `playPopupVisual(event)`, `playDsn(event)`
 */
export function createSessionVisualHandler(deps) {
  const {
    gate,
    tracker,
    isTerminal,
    willAnimate,
    canPlayDsn,
    publish = noop,
    syncPopup,
    closePopup,
    playPopupVisual,
    playDsn,
    onError = (err) => console.error("Fatecast | roll visual failed", err),
  } = deps;

  // Bumped whenever the session is torn down, so no work queued before it may start afterwards.
  let teardownGeneration = 0;
  let currentSessionId = null;
  /** sessionId -> latest { round, terminal, attempts: Map(participantId -> attemptKey) } */
  const latest = new Map();

  function record(session, terminal) {
    const attempts = new Map();
    for (const p of session.participants ?? []) {
      const key = p?.status === PARTICIPANT_STATUS.ROLLED ? revealAttemptKey(session, p) : null;
      if (key) attempts.set(p.id, key);
    }
    latest.set(session.sessionId, { round: revealRound(session), terminal, attempts });
    if (!terminal) currentSessionId = session.sessionId;
    // Only the current session and the ones still finishing their reveal matter.
    if (latest.size > 20) {
      for (const sessionId of latest.keys()) {
        if (sessionId !== currentSessionId) {
          latest.delete(sessionId);
          break;
        }
      }
    }
  }

  /** The work still targets the latest round, attempt and token of a live, current session. */
  function isCurrent(work) {
    if (work.teardownGeneration !== teardownGeneration || work.sessionId !== currentSessionId) return false;
    const state = latest.get(work.sessionId);
    if (!state || state.terminal || state.round !== work.round) return false;
    if (state.attempts.get(work.participantId) !== work.attemptKey) return false;
    return work.token === null || gate.isTokenActive(work.sessionId, work.participantId, work.token);
  }

  const release = (work) => {
    if (work.token !== null) gate.release(work.sessionId, work.participantId, work.token);
  };

  /** Moves a queued hold to playback right before its dice start; `false` once stale or expired. */
  const beginPlayback = (work) => {
    if (!isCurrent(work)) return false;
    return work.token === null || gate.beginPlayback(work.sessionId, work.participantId, work.token);
  };

  async function run(work) {
    const { visualEvent, sessionId, participantId } = work;
    // Stale, superseded, cancelled, expired while queued or torn down: discarded, never treated
    // as an unclaimed visual.
    if (!isCurrent(work)) return release(work);
    let claimedByPopup = false;
    if (visualEvent.session.delivery === DELIVERY_MODES.POPUP) {
      try {
        // The hold stays queued through the Popup's queue and stage render: the Popup starts
        // playback (or discards stale work, still claiming it) right before the dice move.
        claimedByPopup = await playPopupVisual({
          ...visualEvent,
          onComplete: work.token !== null ? () => release(work) : null,
          isCurrent: () => isCurrent(work),
          onBeginPlayback: () => beginPlayback(work),
        });
      } catch (err) {
        onError(err);
        return release(work);
      }
    }
    // A claimed visual releases its own hold through onComplete.
    if (claimedByPopup) return;
    if (!isCurrent(work)) return release(work);
    if (!canPlayDsn(visualEvent)) return release(work);
    // Expired or superseded right before the 3D dice: never animate an already exposed result.
    if (!beginPlayback(work)) return release(work);
    // The policy predicted no animation but the 3D dice play after all: mask from now on.
    const token = work.token ?? gate.hold(sessionId, participantId, { attemptKey: work.attemptKey });
    Promise.resolve()
      .then(() => playDsn(visualEvent))
      .catch(noop)
      .finally(() => gate.release(sessionId, participantId, token));
  }

  return async function handleSessionUpdate(session, eventType, { hydrate = false } = {}) {
    if (!session) {
      teardownGeneration += 1;
      currentSessionId = null;
      latest.clear();
      gate.releaseAll();
      await closePopup();
      return;
    }
    const sessionId = session.sessionId;
    // A cancelled check has no reveal left to wait for. Completed or closed sessions keep their
    // holds: the final roll's dice may still be tumbling and release their own rows as they land.
    if (isCancelledSession(session)) gate.releaseSession(sessionId);

    // Collected before any await so concurrent snapshots never claim the same attempt twice.
    const freshRolls = tracker.collect(session, { hydrate });
    const terminal = isTerminal(session);
    record(session, terminal);
    const round = revealRound(session);
    const attempts = latest.get(sessionId).attempts;
    // A queued visual whose attempt this snapshot no longer carries (new opposed round, reset)
    // will never play: unmask its row now rather than when the queue reaches it.
    for (const p of session.participants ?? []) {
      if (gate.stateOf(sessionId, p?.id) !== REVEAL_STATES.QUEUED) continue;
      const heldKey = gate.attemptKeyOf(sessionId, p.id);
      if (heldKey && heldKey !== attempts.get(p.id)) gate.release(sessionId, p.id);
    }

    // Masked before the Chat card is written, so even the GM's own first paint never spoils a
    // roll. Each visual waits for the earlier ones of this snapshot, so its deadline scales.
    let position = 0;
    // An attempt whose provisional mask already expired is on screen: never animate it late.
    const playable = terminal ? [] : freshRolls.filter((p) => !gate.isExposed(sessionId, p.id, revealAttemptKey(session, p)));
    const work = playable.map((p) => {
      const visualEvent = visualEventFor(session, p);
      const attemptKey = revealAttemptKey(session, p);
      const token = willAnimate(visualEvent)
        ? gate.hold(sessionId, p.id, { queued: true, attemptKey, timeoutMs: queuedRevealTimeout(position++) })
        : null;
      return { visualEvent, sessionId, participantId: p.id, round, attemptKey, token, teardownGeneration };
    });
    // Every rolled attempt of this snapshot is now settled for this client: the Chat never masks
    // it provisionally again, and the ones that will not animate here unmask right away.
    for (const [participantId, attemptKey] of attempts) gate.markKnown(sessionId, participantId, attemptKey);

    publish(session, eventType);

    try {
      // The popup reconciles its own lifetime (closed / superseded / other delivery / newer session).
      await syncPopup(session, eventType);
    } catch (err) {
      for (const item of work) release(item);
      throw err;
    }
    // Trigger visual roll animation once per newly rolled attemptId, revalidated at execution.
    for (const item of work) await run(item);
  };
}

const SEEN_SESSION_LIMIT = 50;

/**
 * Predicts whether this client animates a Chat row rendered live before its session refetch.
 * - Latest session: asks `willAnimate` (the roll itself is not known yet, so it assumes one).
 * - A session this client never fetched (its first refetch is still in flight): masked, since
 *   the bounded provisional hold settles as soon as the projection arrives.
 * - Any other known session is history and never animates here.
 * `noteSession(sessionId)` records every session the client received.
 */
export function createChatRowPredictor({ getLatestSession, isTerminal, willAnimate }) {
  const seen = new Set();
  return {
    noteSession(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return;
      seen.delete(sessionId);
      seen.add(sessionId);
      if (seen.size > SEEN_SESSION_LIMIT) seen.delete(seen.values().next().value);
    },
    mayAnimate({ sessionId, participantId }) {
      const session = getLatestSession();
      if (session?.sessionId !== sessionId) return !seen.has(sessionId);
      if (isTerminal(session)) return false;
      const participant = session.participants?.find((p) => p.id === participantId);
      if (!participant) return false;
      return Boolean(willAnimate({ ...visualEventFor(session, participant), take10: false, rollJSON: true, rollerUserId: null }));
    },
  };
}
