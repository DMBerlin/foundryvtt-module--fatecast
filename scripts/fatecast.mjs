import { DELIVERY_MODES, MODULE_ID } from "./constants.mjs";
import { registerSettings } from "./settings.mjs";
import * as rules from "./t20/rules.mjs";
import * as adapter from "./t20/adapter.mjs";
import {
  autoRecordExtendedSession,
  broadcastResync,
  closeExtendedCheck,
  getActiveExtended,
  getActiveSession,
  getLatestSession,
  getSessionManager,
  gmAction,
  hydrateExtendedFromFlag,
  initTransport,
  onExtendedEvent,
  requestRoll,
  startExtendedCheck,
  startSession,
  syncActiveExtended,
  undoExtendedStage,
} from "./socket.mjs";
import { openRequester } from "./apps/requester.mjs";
import { closeExtendedTracker, syncExtendedTracker } from "./apps/extended-tracker.mjs";
import { parseFatecastTag, registerFatecastEnricher } from "./enricher.mjs";
import { localizeError } from "./errors.mjs";
import {
  closeOrphanSessionCards,
  configureChatReveal,
  initChatHooks,
  markChatLive,
  publishSessionCard,
  updateSessionCard,
} from "./chat.mjs";
import { closePopup, ownsParticipant, playRollVisual, syncPopupSession } from "./apps/roll-popup.mjs";
import { shouldOpenPopup, shouldPlayDsnFallback } from "./apps/popup-audience.mjs";
import { animateRoll3D, isDsnAvailable } from "./dice/dsn-bridge.mjs";
import { prefersReducedMotion } from "./dice/native-d20.mjs";
import { rollMotionPlan } from "./dice/motion-policy.mjs";
import { revealGate } from "./reveal-gate.mjs";
import { createChatRowPredictor, createSessionVisualHandler } from "./reveal-orchestrator.mjs";
import { SESSION_EVENTS, isSessionTerminal } from "./session.mjs";
import { VisualAttemptTracker } from "./visual-tracker.mjs";

// Hydration snapshots (initial load, F5, reconnect) seed their rolls without replaying their dice.
const visualAttempts = new VisualAttemptTracker();

// A GM that just connected may still be initializing (no query handlers yet): retry once.
const HYDRATION_RETRY_MS = 1500;

async function hydrateFromGM({ retry = false } = {}) {
  const response = await getActiveSession({ hydrate: true }).catch((err) => ({ ok: false, error: err }));
  if (response?.ok || !retry) return response;
  await new Promise((resolve) => setTimeout(resolve, HYDRATION_RETRY_MS));
  return getActiveSession({ hydrate: true }).catch((err) => ({ ok: false, error: err }));
}

/** Only the active GM runs sessions; assistant or secondary GMs would get NOT_ACTIVE_GM. */
function isActiveGMUser() {
  const activeGM = game.users?.activeGM;
  return Boolean(game.user?.isGM && activeGM && activeGM === game.user);
}

// Chat cards are written only from the active GM's own authoritative SessionManager state,
// never from whatever payload reached this listener. Every delivery mode gets one: the Chat card
// is the live dashboard where the GM and every player follow all results.
function publishChatCard(sessionId, eventType) {
  const manager = getSessionManager();
  const authoritative = manager.getSession(sessionId);
  if (!authoritative) return;
  const gmView = manager.projectFor(authoritative, { isGM: true });
  const write = eventType === SESSION_EVENTS.CREATED ? publishSessionCard : updateSessionCard;
  write(gmView).catch((err) => console.error(`${MODULE_ID} | chat card write failed`, err));
}

// A resolved stage of an Extended Check feeds the tracker from the GM's authoritative verdicts
// (never from the incoming payload); the transport dedupes by (sessionId, actorUuid).
function recordExtendedStages(sessionId) {
  const manager = getSessionManager();
  const authoritative = manager.getSession(sessionId);
  if (!authoritative?.extendedId) return;
  autoRecordExtendedSession(manager.projectFor(authoritative, { isGM: true })).catch(notifyExtendedError);
}

function notifyExtendedError(err) {
  console.error(`${MODULE_ID} | extended check action failed`, err);
  ui.notifications?.error?.(game.i18n.format("FATECAST.Extended.Errors.ActionFailed", { error: localizeError(err) }));
}

const extendedTrackerHandlers = Object.freeze({
  onRequestNextStage: (ext) => {
    if (!isActiveGMUser() || !ext) return;
    openRequester({
      mode: "individual",
      dc: ext.dc ?? null,
      hiddenDc: Boolean(ext.hiddenDc),
      extendedHiddenDc: Boolean(ext.hiddenDc),
      title: ext.title ?? "",
      extendedId: ext.extendedId,
    });
  },
  onUndoLastStage: (ext) => {
    if (!isActiveGMUser() || !ext) return;
    undoExtendedStage(ext.extendedId).catch(notifyExtendedError);
  },
  onCloseExtended: (ext) => {
    if (!isActiveGMUser()) return;
    closeExtendedCheck(ext?.extendedId ?? null).catch(notifyExtendedError);
  },
});

function handleExtendedUpdate(projected) {
  if (!projected) {
    closeExtendedTracker();
    return;
  }
  syncExtendedTracker(projected, extendedTrackerHandlers);
}

function dsnFallbackAllowed(visualEvent) {
  return shouldPlayDsnFallback({
    session: visualEvent.session,
    participant: visualEvent.participant,
    claimedByPopup: false,
    isGM: Boolean(game.user?.isGM),
    owns: ownsParticipant,
    rollerUserId: visualEvent.rollerUserId,
    userId: game.user?.id ?? null,
  });
}

const motionPlanFor = (visualEvent) =>
  rollMotionPlan({
    take10: visualEvent.take10,
    hasRoll: Boolean(visualEvent.rollJSON),
    dsnAvailable: isDsnAvailable(),
    reducedMotion: prefersReducedMotion(),
  });

/** An unclaimed visual may play as free-floating 3D dice on this client. */
function canPlayDsnFallback(visualEvent) {
  return motionPlanFor(visualEvent).fallback && dsnFallbackAllowed(visualEvent);
}

/**
 * Whether this client is about to animate the roll (Popup or free-floating 3D dice), decided
 * before the Chat card renders so its row is already masked on first paint. A Popup with
 * reduced motion and no 3D dice reveals right away, so there is nothing to wait for.
 */
function willAnimateRoll(visualEvent) {
  const { session } = visualEvent;
  if (session.delivery === DELIVERY_MODES.POPUP && shouldOpenPopup(session, { isGM: Boolean(game.user?.isGM), owns: ownsParticipant })) {
    return motionPlanFor(visualEvent).popup;
  }
  return canPlayDsnFallback(visualEvent);
}

// Chat card rendered a fresh attempt before this client's session refetch: predicts from the
// latest projection whether it animates; a live card of a session this client never fetched
// is masked until its first refetch arrives. Other known sessions are history.
const chatRowPredictor = createChatRowPredictor({
  getLatestSession,
  isTerminal: isSessionTerminal,
  willAnimate: willAnimateRoll,
});

const handleSessionVisuals = createSessionVisualHandler({
  gate: revealGate,
  tracker: visualAttempts,
  isTerminal: isSessionTerminal,
  willAnimate: willAnimateRoll,
  canPlayDsn: canPlayDsnFallback,
  publish: (session, eventType) => {
    if (!isActiveGMUser()) return;
    publishChatCard(session.sessionId, eventType);
    if (session.extendedId) recordExtendedStages(session.sessionId);
  },
  syncPopup: syncPopupSession,
  closePopup,
  playPopupVisual: playRollVisual,
  playDsn: (visualEvent) => animateRoll3D(visualEvent.rollJSON, { rollerUserId: visualEvent.rollerUserId }),
});

function handleSessionUpdate(session, eventType, options) {
  if (session?.sessionId) chatRowPredictor.noteSession(session.sessionId);
  return handleSessionVisuals(session, eventType, options);
}

Hooks.once("init", () => {
  registerSettings();
  initChatHooks();
  configureChatReveal({ mayAnimate: chatRowPredictor.mayAnimate });
  registerFatecastEnricher({ onActivate: (prefill) => openRequester(prefill) });

  game.keybindings.register(MODULE_ID, "openRequester", {
    name: "FATECAST.Controls.OpenRequester",
    editable: [{ key: "KeyR", modifiers: ["Alt"] }],
    restricted: true,
    onDown: () => {
      if (!isActiveGMUser()) return false;
      openRequester();
      return true;
    },
  });

  const mod = game.modules.get(MODULE_ID);
  if (mod) {
    mod.api = Object.freeze({
      rules,
      adapter,
      openRequester,
      startSession,
      requestRoll,
      gmAction,
      getActiveSession,
      getLatestSession,
      getSessionManager,
      startExtendedCheck,
      getActiveExtended,
      closeExtendedCheck,
      parseFatecastTag,
    });
  }
});

Hooks.on("getSceneControlButtons", (controls) => {
  if (!isActiveGMUser()) return;
  const tokenControls = controls?.tokens;
  if (!tokenControls?.tools) return;
  tokenControls.tools[MODULE_ID] = {
    name: MODULE_ID,
    title: "FATECAST.Controls.OpenRequester",
    icon: "fa-solid fa-dice-d20",
    order: 99,
    button: true,
    visible: isActiveGMUser(),
    onChange: () => openRequester(),
  };
});

// A GM that connects after the players becomes the authority: resync the active session from it.
Hooks.on("userConnected", (user, connected) => {
  if (!user?.isGM) return;
  // The active GM may have changed, and with it who gets the Requester button.
  if (game.user?.isGM) ui.controls?.render?.();
  if (!connected || isActiveGMUser()) return;
  hydrateFromGM({ retry: true })
    .then(() => syncActiveExtended())
    .catch(() => {});
});

Hooks.once("ready", () => {
  initTransport({ onUpdate: handleSessionUpdate });
  onExtendedEvent(handleExtendedUpdate);
  // The chat log is hydrated: from now on a Fatecast card rendered for a fresh change is live.
  markChatLive();

  if (isActiveGMUser()) {
    // Sessions live only in this GM's memory: cards from before a reload can no longer be acted on.
    closeOrphanSessionCards().catch((err) => console.warn(`${MODULE_ID} | orphan card sweep failed`, err));
    // Clients that connected before this GM was ready resync against it now.
    broadcastResync();
    // The Extended Check survives an F5 on the GM's own User flag.
    hydrateExtendedFromFlag();
  } else {
    hydrateFromGM().catch(() => {});
    syncActiveExtended().catch(() => {});
  }

  console.log(`${MODULE_ID} | Ready (Foundry ${game.version}, Tormenta20 ${game.system.version})`);
});
