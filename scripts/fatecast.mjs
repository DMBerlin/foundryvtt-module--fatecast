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
import { closePopup, playRollVisual, syncPopupSession } from "./apps/roll-popup.mjs";
import { animateRoll3D, isDsnAvailable } from "./dice/dsn-bridge.mjs";
import { SESSION_EVENTS, isSessionClosed } from "./session.mjs";

const seenVisualAttempts = new Set();

function isActiveGMUser() {
  const activeGM = game.users?.activeGM;
  return Boolean(game.user?.isGM && activeGM && activeGM.id === game.user.id);
}

// Chat cards are written only from the active GM's own authoritative SessionManager state,
// never from whatever payload reached this listener.
function publishChatCard(sessionId, eventType) {
  const manager = getSessionManager();
  const authoritative = manager.getSession(sessionId);
  if (!authoritative || authoritative.delivery !== DELIVERY_MODES.CHAT) return;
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
  if (isSessionClosed(session)) return;

  // Trigger visual roll animation once per newly rolled attemptId.
  for (const p of session.participants ?? []) {
    if (p.status !== "rolled" || !p.attemptId || seenVisualAttempts.has(p.attemptId)) continue;
    seenVisualAttempts.add(p.attemptId);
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
    if (!claimedByPopup && !visualEvent.take10 && visualEvent.rollJSON && isDsnAvailable()) {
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
