// Pure audience rules for the cinematic Popup: who opens it, which hero it focuses and who may
// fall back to a free-floating Dice So Nice! roll. No Foundry globals, so it is covered by node:test.
import { CHECK_MODES, DELIVERY_MODES, PARTICIPANT_STATUS } from "../constants.mjs";

const participantsOf = (session) => (Array.isArray(session?.participants) ? session.participants : []);
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

/** Rolled (has an authoritative total) or skipped: this participant has nothing left to do. */
export function isParticipantDone(p) {
  return Boolean(p) && (p.status === PARTICIPANT_STATUS.SKIPPED || isFiniteNumber(p.total));
}

/**
 * Multi-PJ Individual check delivered as a Popup: every targeted player gets a personal
 * single-hero Popup for their own character(s) and the Chat card tracks everyone.
 */
export function isPersonalIndividualSession(session) {
  return (
    session?.delivery === DELIVERY_MODES.POPUP &&
    session?.mode === CHECK_MODES.INDIVIDUAL &&
    participantsOf(session).length > 1
  );
}

/** Participants the local user owns, in session order. `owns` is the client's ownership predicate. */
export function ownedParticipants(session, owns) {
  if (typeof owns !== "function") return [];
  return participantsOf(session).filter((p) => owns(p));
}

/**
 * Whether this client should show a Popup for the session. In a personal (multi-PJ Individual)
 * session the GM and non-owning spectators follow the Chat card instead.
 */
export function shouldOpenPopup(session, { isGM = false, owns = null } = {}) {
  if (session?.delivery !== DELIVERY_MODES.POPUP || !participantsOf(session).length) return false;
  if (!isPersonalIndividualSession(session)) return true;
  if (isGM) return false;
  return ownedParticipants(session, owns).length > 0;
}

/**
 * Hero of a personal Popup. The currently shown hero (`stickyId`) stays while it is still pending
 * or held (`holdIds`: submitting, animating, or its result is still on display); otherwise the
 * first pending owned participant, else the most recently rolled one, else the last owned one.
 */
export function selectFocusedParticipant(session, { owns = null, stickyId = null, holdIds = [] } = {}) {
  const owned = ownedParticipants(session, owns);
  if (!owned.length) return null;
  const held = holdIds instanceof Set ? holdIds : new Set(holdIds ?? []);
  const sticky = stickyId ? owned.find((p) => p.id === stickyId) : null;
  if (sticky && (!isParticipantDone(sticky) || held.has(sticky.id))) return sticky;
  const pending = owned.find((p) => !isParticipantDone(p));
  if (pending) return pending;
  let latest = null;
  for (const p of owned) {
    if (!isFiniteNumber(p.total)) continue;
    // Ties (or snapshots without a roll sequence) prefer the later participant in session order.
    if (!latest || (p.rolledAtSeq ?? -Infinity) >= (latest.rolledAtSeq ?? -Infinity)) latest = p;
  }
  return latest ?? owned.at(-1);
}

/** Progress shown by the Popup: scoped to the player's own characters in a personal session. */
export function scopedProgress(session, { isGM = false, owns = null } = {}) {
  const pool = isPersonalIndividualSession(session) && !isGM ? ownedParticipants(session, owns) : participantsOf(session);
  return { done: pool.filter(isParticipantDone).length, total: pool.length };
}

/**
 * Whether a player who dismissed this session's Popup gets it back (minimized) on a later update:
 * only while they still have a roll to make. A personal Popup stays dismissed — the player keeps
 * the Chat card, and other players' rolls must not bring it back.
 */
export function shouldRestoreDismissedPopup(session, { owns = null, isRollable = null } = {}) {
  if (isPersonalIndividualSession(session)) return false;
  return ownedParticipants(session, owns).some(
    (p) => !isParticipantDone(p) && (typeof isRollable !== "function" || isRollable(p)),
  );
}

/**
 * Whether a client may play the free-floating Dice So Nice! roll for a visual its Popup did not
 * claim. In a personal session only a player who rolled their own character animates it: other
 * players keep their own stage untouched, and the GM (even after "Roll for PC") and spectators
 * read the result in Chat.
 */
export function shouldPlayDsnFallback({
  session,
  participant = null,
  claimedByPopup = false,
  rollerUserId = null,
  userId = null,
  isGM = false,
  owns = null,
} = {}) {
  if (claimedByPopup) return false;
  if (!isPersonalIndividualSession(session)) return true;
  if (isGM || !userId || rollerUserId !== userId) return false;
  return Boolean(participant) && typeof owns === "function" && Boolean(owns(participant));
}
