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
import { closeOrphanSessionCards, initChatHooks, publishSessionCard, updateSessionCard } from "./chat.mjs";
import { closePopup, ownsParticipant, playRollVisual, syncPopupSession } from "./apps/roll-popup.mjs";
import { shouldPlayDsnFallback } from "./apps/popup-audience.mjs";
import { animateRoll3D, isDsnAvailable } from "./dice/dsn-bridge.mjs";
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

async function handleSessionUpdate(session, eventType, { hydrate = false } = {}) {
  if (!session) {
    closePopup();
    return;
  }

  if (isActiveGMUser()) {
    publishChatCard(session.sessionId, eventType);
    if (session.extendedId) recordExtendedStages(session.sessionId);
  }

  // Collected before any await so concurrent snapshots never claim the same attempt twice.
  const freshRolls = visualAttempts.collect(session, { hydrate });
  // The popup reconciles its own lifetime (closed / superseded / other delivery / newer session).
  await syncPopupSession(session, eventType);
  // Closed, superseded or cancelled sessions never start a new 3D/Popup roll.
  if (isSessionTerminal(session)) return;

  // Trigger visual roll animation once per newly rolled attemptId.
  for (const p of freshRolls) {
    const visualEvent = {
      sessionId: session.sessionId,
      participantId: p.id,
      attemptId: p.attemptId,
      rollJSON: p.rollJSON ?? p.rollJson ?? null,
      rollerUserId: p.rolledByUserId ?? p.rollerUserId ?? null,
      take10: Boolean(p.take10 || p.rollMode === "take10"),
      participant: p,
      session,
    };
    const claimedByPopup = session.delivery === DELIVERY_MODES.POPUP ? await playRollVisual(visualEvent) : false;
    const fallback = shouldPlayDsnFallback({
      session,
      participant: p,
      claimedByPopup,
      isGM: Boolean(game.user?.isGM),
      owns: ownsParticipant,
      rollerUserId: visualEvent.rollerUserId,
      userId: game.user?.id ?? null,
    });
    if (fallback && !visualEvent.take10 && visualEvent.rollJSON && isDsnAvailable()) {
      animateRoll3D(visualEvent.rollJSON, { rollerUserId: visualEvent.rollerUserId }).catch(() => {});
    }
  }
}

Hooks.once("init", () => {
  registerSettings();
  initChatHooks();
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
