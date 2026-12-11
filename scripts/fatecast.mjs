import { DELIVERY_MODES, MODULE_ID } from "./constants.mjs";
import { registerSettings } from "./settings.mjs";
import * as rules from "./t20/rules.mjs";
import * as adapter from "./t20/adapter.mjs";
import {
  getActiveSession,
  getLatestSession,
  getSessionManager,
  gmAction,
  initTransport,
  requestRoll,
  startSession,
} from "./socket.mjs";
import { openRequester } from "./apps/requester.mjs";
import { initChatHooks, publishSessionCard, updateSessionCard } from "./chat.mjs";
import { closePopup, ownsParticipant, playRollVisual, syncPopupSession } from "./apps/roll-popup.mjs";
import { shouldPlayDsnFallback } from "./apps/popup-audience.mjs";
import { animateRoll3D, isDsnAvailable } from "./dice/dsn-bridge.mjs";
import { SESSION_EVENTS, isSessionTerminal } from "./session.mjs";

// Insertion-ordered so the oldest attempts are pruned first.
const seenVisualAttempts = new Set();
const SEEN_VISUAL_LIMIT = 200;

/** Marks a roll attempt as visualized; false when it already was. */
function claimVisualAttempt(sessionId, participantId, attemptId) {
  const key = `${sessionId}:${participantId}:${attemptId}`;
  if (seenVisualAttempts.has(key)) return false;
  seenVisualAttempts.add(key);
  while (seenVisualAttempts.size > SEEN_VISUAL_LIMIT) seenVisualAttempts.delete(seenVisualAttempts.values().next().value);
  return true;
}

function isActiveGMUser() {
  const activeGM = game.users?.activeGM;
  return Boolean(game.user?.isGM && activeGM && activeGM.id === game.user.id);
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

async function handleSessionUpdate(session, eventType) {
  if (!session) {
    closePopup();
    return;
  }

  if (isActiveGMUser()) publishChatCard(session.sessionId, eventType);

  // The popup reconciles its own lifetime (closed / superseded / other delivery / newer session).
  await syncPopupSession(session, eventType);
  // Closed, superseded or cancelled sessions never start a new 3D/Popup roll.
  if (isSessionTerminal(session)) return;

  // Trigger visual roll animation once per newly rolled attemptId.
  for (const p of session.participants ?? []) {
    if (p.status !== "rolled" || !p.attemptId) continue;
    if (!claimVisualAttempt(session.sessionId, p.id, p.attemptId)) continue;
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

  game.keybindings.register(MODULE_ID, "openRequester", {
    name: "FATECAST.Controls.OpenRequester",
    editable: [{ key: "KeyR", modifiers: ["Alt"] }],
    restricted: true,
    onDown: () => {
      if (!game.user?.isGM) return false;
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
    });
  }
});

Hooks.on("getSceneControlButtons", (controls) => {
  if (!game.user?.isGM) return;
  const tokenControls = controls?.tokens;
  if (!tokenControls?.tools) return;
  tokenControls.tools[MODULE_ID] = {
    name: MODULE_ID,
    title: "FATECAST.Controls.OpenRequester",
    icon: "fa-solid fa-dice-d20",
    order: 99,
    button: true,
    visible: game.user.isGM,
    onChange: () => openRequester(),
  };
});

Hooks.once("ready", () => {
  initTransport({ onUpdate: handleSessionUpdate });

  if (!game.user?.isGM) {
    getActiveSession().catch(() => {});
  }

  console.log(`${MODULE_ID} | Ready (Foundry ${game.version}, Tormenta20 ${game.system.version})`);
});
