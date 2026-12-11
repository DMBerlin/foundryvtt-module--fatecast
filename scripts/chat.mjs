import { getLatestSession, getSessionManager, gmAction, requestRoll } from "./socket.mjs";
import { gmHiddenDcOverlay, groupSummaryView, verdictFor } from "./chat-verdicts.mjs";
import { localizeError } from "./errors.mjs";
import { userOwnsParticipant } from "./ownership.mjs";
import {
  CHECK_MODES,
  DELIVERY_MODES,
  GROUP_CRITERIA,
  MODULE_ID,
  PARTICIPANT_ROLES,
  PARTICIPANT_STATUS,
  SESSION_PHASES,
  SETTINGS,
} from "./constants.mjs";
import { isParticipantRollable } from "./session.mjs";
import { describeOpposedSession, opposedResultOf, opposedSideOf } from "./opposed.mjs";
import { projectSessionForAudience } from "./t20/rules.mjs";
import { revealAttemptKey, revealGate } from "./reveal-gate.mjs";

const TEMPLATE = `modules/${MODULE_ID}/templates/chat-card.hbs`;
const CARD_TYPE = "sessionCard";

/** Read-only labels for the GM-defined roll mode (players never pick it). */
const ROLL_MODE_LABELS = Object.freeze({
  kh: "FATECAST.Popup.RollMode.Advantage",
  kl: "FATECAST.Popup.RollMode.Disadvantage",
  take10: "FATECAST.Popup.RollMode.Take10",
});

const MODE_LABELS = Object.freeze({
  [CHECK_MODES.INDIVIDUAL]: "FATECAST.Modes.Individual",
  [CHECK_MODES.GROUP]: "FATECAST.Modes.Group",
  [CHECK_MODES.HELP]: "FATECAST.Modes.Help",
  [CHECK_MODES.OPPOSED]: "FATECAST.Modes.Opposed",
  [CHECK_MODES.EXTENDED]: "FATECAST.Modes.Extended",
});

const ROLE_LABELS = Object.freeze({
  leader: "FATECAST.Chat.Role.Leader",
  helper: "FATECAST.Chat.Role.Helper",
  [PARTICIPANT_ROLES.SIDE_A]: "FATECAST.Chat.Role.SideA",
  [PARTICIPANT_ROLES.SIDE_B]: "FATECAST.Chat.Role.SideB",
});

/** Opposed per-side verdicts; an opposed check never carries a DC, so these are always public. */
const OPPOSED_VERDICTS = Object.freeze({
  winner: { label: "FATECAST.Opposed.Winner", css: "success" },
  loser: { label: "FATECAST.Opposed.Loser", css: "failure" },
  tie: { label: "FATECAST.Verdict.Tie", css: "recorded" },
});

/** Authoritative lifecycle phases (never verdicts) may be persisted publicly; anything else is dropped. */
const PUBLIC_PHASES = new Set(Object.values(SESSION_PHASES));
const CANCEL_LOCK = "__cancel__";
const CLOSE_LOCK = "__close__";
const ADVANCE_HELP_LOCK = "__advanceHelp__";
const OPPOSED_LOCK = "__opposed__";
/** Most recent Fatecast cards checked on GM `ready` for sessions that died with a GM reload. */
const ORPHAN_SCAN_LIMIT = 50;
/** Upper bound of chat messages walked backwards to find those cards. */
const ORPHAN_SCAN_MESSAGE_LIMIT = 500;

/** sessionId -> ChatMessage id */
const messageIndex = new Map();
/** sessionId -> tail of the serialized publish/update chain */
const cardQueues = new Map();
/** In-flight action locks keyed by `sessionId:participantId` (or `sessionId:__cancel__`). */
const inFlight = new Set();
/** Rendered card element -> verified { sessionId, messageId }. */
const cardMeta = new WeakMap();
let hooksRegistered = false;

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

const finiteOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const signed = (n) => (n >= 0 ? `+${n}` : `${n}`);

function localizeConfigLabel(entry, fallback) {
  const raw = typeof entry === "string" ? entry : entry?.label;
  return raw ? game.i18n.localize(raw) : String(fallback ?? "").toUpperCase();
}

function checkLabel(session) {
  const skills = globalThis.CONFIG?.T20?.pericias ?? {};
  const attributes = globalThis.CONFIG?.T20?.atributos ?? {};
  if (session.skillKey) {
    const label = localizeConfigLabel(skills[session.skillKey], session.skillKey);
    if (!session.attributeKey) return label;
    return `${label} (${localizeConfigLabel(attributes[session.attributeKey], session.attributeKey)})`;
  }
  if (session.attributeKey) return localizeConfigLabel(attributes[session.attributeKey], session.attributeKey);
  return "";
}

const lockKey = (sessionId, participantId) => `${sessionId}:${participantId}`;

/** Only the active GM (or any GM when none is flagged active) may write session cards. */
function isAuthoritativeGM() {
  const activeGM = game.users?.activeGM;
  return activeGM ? game.user?.id === activeGM.id : Boolean(game.user?.isGM);
}

function sanitizePhase(value) {
  const phase = String(value ?? "");
  return PUBLIC_PHASES.has(phase) ? phase : null;
}

/** A card is trusted only if its flags identify a session and its author is a GM. */
function verifiedSessionId(message) {
  const flags = message?.flags?.[MODULE_ID];
  if (flags?.type !== CARD_TYPE) return null;
  const sessionId = typeof flags.sessionId === "string" ? flags.sessionId.trim() : "";
  if (!sessionId) return null;
  const author = message.author ?? null;
  const authorIsGM = Boolean(author?.isGM || (author?.id && game.users?.get(author.id)?.isGM));
  return authorIsGM ? sessionId : null;
}

function participantState(p) {
  if (p.status === PARTICIPANT_STATUS.SKIPPED) return "skipped";
  if (p.total !== null && p.total !== undefined) return "rolled";
  return "pending";
}

/** Card lifecycle: anything other than "active" is terminal and renders no controls. */
function sessionState(session, participants) {
  if (session.cancelled || session.phase === SESSION_PHASES.CANCELLED) return "cancelled";
  if (session.phase === SESSION_PHASES.RESOLVED) return "completed";
  // Opposed technical tie: every side rolled, but the GM still has to open a new round or decide.
  if (session.phase === SESSION_PHASES.AWAITING_TIEBREAKER && !session.closed && !session.superseded) return "active";
  if (participants.length && participants.every((p) => p.state !== "pending")) return "completed";
  if (session.superseded) return "superseded";
  if (session.closed) return "closed";
  return "active";
}

/** Help bonus locked for the leader, or the sum of the helper contributions rolled so far. */
function accumulatedHelpBonus(gmSession) {
  if (gmSession.helpFrozen) return finiteOrNull(gmSession.helpBonusTotal) ?? 0;
  return (gmSession.participants ?? [])
    .filter((p) => p.role === PARTICIPANT_ROLES.HELPER && p.status === PARTICIPANT_STATUS.ROLLED)
    .reduce((sum, p) => sum + (finiteOrNull(p.helpBonus) ?? 0), 0);
}

/**
 * Builds the audience-safe public view of a GM session. Everything published to a ChatMessage
 * (content and flags) MUST derive from this projection, never from the raw GM session.
 */
function buildPublicView(gmSession) {
  const projected = projectSessionForAudience(gmSession, { isGM: false });
  const rawById = new Map((gmSession.participants ?? []).map((p) => [p.id, p]));
  // Non-secret presentation fields that the rules projection does not carry.
  projected.checkType = gmSession.checkType ?? (gmSession.skillKey ? "skill" : "attribute");
  projected.groupCriterion = gmSession.groupCriterion ?? GROUP_CRITERIA.INDIVIDUAL;
  // Only authoritative lifecycle values are forwarded; any other string could carry a verdict.
  projected.phase = sanitizePhase(gmSession.phase);
  projected.cancelled = Boolean(gmSession.cancelled);
  projected.closed = Boolean(gmSession.closed);
  projected.superseded = Boolean(gmSession.superseded);
  projected.extendedId = typeof gmSession.extendedId === "string" && gmSession.extendedId ? gmSession.extendedId : null;
  if (gmSession.mode === CHECK_MODES.OPPOSED) {
    // Opposed checks have no DC: round, winner and reason are public information.
    const outcome = gmSession.opposedOutcome;
    projected.opposedRound = Number.isSafeInteger(gmSession.opposedRound) ? gmSession.opposedRound : 1;
    projected.opposedOutcome =
      outcome && typeof outcome === "object"
        ? {
            winner: outcome.winner ?? null,
            winnerParticipantId: outcome.winnerParticipantId ?? null,
            reason: outcome.reason ?? null,
            margin: finiteOrNull(outcome.margin),
            round: finiteOrNull(outcome.round),
          }
        : null;
  }
  const isHelp = gmSession.mode === CHECK_MODES.HELP;
  // Help contributions are judged against the public CD 10, so they are never secret.
  const helpBonusTotal = isHelp ? accumulatedHelpBonus(gmSession) : null;
  projected.helpBonusTotal = helpBonusTotal;
  projected.helpFrozen = isHelp && Boolean(gmSession.helpFrozen);
  projected.participants = projected.participants.map((p) => {
    const raw = rawById.get(p.id) ?? {};
    const isLeader = isHelp && raw.role === PARTICIPANT_ROLES.LEADER;
    const isHelperRow = isHelp && raw.role === PARTICIPANT_ROLES.HELPER;
    return {
      ...p,
      tokenUuid: raw.tokenUuid ?? null,
      img: raw.img ?? null,
      baseModifier: finiteOrNull(raw.baseModifier),
      // Before the leader rolls, show the help bonus accumulated so far.
      helpBonusApplied: finiteOrNull(raw.helpBonusApplied) ?? (isLeader ? helpBonusTotal : null),
      helpBonus: isHelperRow && raw.status === PARTICIPANT_STATUS.ROLLED ? finiteOrNull(raw.helpBonus) : null,
      take10: Boolean(raw.take10),
      // Public attempt identity (never a result), so each client can tell a fresh roll from history.
      attemptKey: raw.status === PARTICIPANT_STATUS.ROLLED ? revealAttemptKey(gmSession, raw) : null,
    };
  });
  return projected;
}

function buildCardContext(view) {
  const hiddenDc = Boolean(view.hiddenDc);
  const participants = view.participants.map((p) => {
    const state = participantState(p);
    const row = {
      ...p,
      state,
      isPending: state === "pending",
      isSkipped: state === "skipped",
      isRolled: state === "rolled",
      roleLabel: ROLE_LABELS[p.role] ?? null,
      img: p.img || "icons/svg/mystery-man.svg",
      modifierText: p.baseModifier === null || p.baseModifier === undefined ? null : signed(p.baseModifier),
      // Helpers show their own contribution; the leader shows the help bonus applied to them.
      helpText:
        p.role === PARTICIPANT_ROLES.HELPER
          ? (finiteOrNull(p.helpBonus) === null ? null : signed(p.helpBonus))
          : p.helpBonusApplied ? signed(p.helpBonusApplied) : null,
      // The leader's badge sums the helpers' results, so it is masked while any of them tumbles.
      helpAggregate: p.role !== PARTICIPANT_ROLES.HELPER,
    };
    // Hidden DC: no natural-20/1 styling either, so the public card stays visually neutral.
    if (hiddenDc) {
      row.isNat20 = false;
      row.isNat1 = false;
    }
    row.verdict = verdictFor(row, hiddenDc);
    return row;
  });
  const opposedState = describeOpposedSession(view);
  if (opposedState) {
    // Side A first, then Side B; each side shows winner/loser only once the round is decided.
    participants.sort((a, b) => (opposedSideOf(opposedState, a.id) ?? "z").localeCompare(opposedSideOf(opposedState, b.id) ?? "z"));
    for (const [index, row] of participants.entries()) {
      const result = opposedResultOf(opposedState, row.id);
      row.side = opposedSideOf(opposedState, row.id);
      row.opposedResult = result;
      row.vsAfter = index === 0 && participants.length > 1;
      if (result) row.verdict = row.isRolled || result === "winner" ? OPPOSED_VERDICTS[result] : row.verdict;
    }
  }
  const state = sessionState(view, participants);
  const isActive = state === "active";
  const awaitingHelpers = view.mode === CHECK_MODES.HELP && view.phase === SESSION_PHASES.AWAITING_HELPERS;
  for (const p of participants) {
    p.showControls = isActive && p.isPending;
    // The authoritative phase decides who may act (Help: helpers first, then the leader).
    p.canRoll = p.showControls && isParticipantRollable(view, p);
    p.awaitingHelpers = p.showControls && awaitingHelpers && p.role === PARTICIPANT_ROLES.LEADER;
  }

  let dcBadge;
  if (hiddenDc) dcBadge = { text: game.i18n.localize("FATECAST.Chat.DC.Hidden"), css: "hidden" };
  else if (view.dc === null || view.dc === undefined) dcBadge = { text: game.i18n.localize("FATECAST.Chat.DC.Open"), css: "open" };
  else dcBadge = { text: game.i18n.format("FATECAST.Chat.DC.Value", { dc: view.dc }), css: "value" };

  const groupSummary = hiddenDc ? null : groupSummaryView(view.groupSummary, view.groupCriterion);
  let opposed = null;
  if (opposedState) {
    const winnerRow = participants.find((p) => p.id === opposedState.winnerId) ?? null;
    opposed = {
      round: opposedState.round,
      roundText: game.i18n.format("FATECAST.Opposed.Round", { round: opposedState.round }),
      awaitingTiebreaker: opposedState.awaitingTiebreaker,
      resultText: !opposedState.decided
        ? null
        : opposedState.winner === "tie"
          ? game.i18n.localize("FATECAST.Opposed.TieResult")
          : game.i18n.format("FATECAST.Opposed.WinnerResult", { name: winnerRow?.name ?? "" }),
      reasonText: opposedState.decided && opposedState.reasonKey ? game.i18n.localize(opposedState.reasonKey) : null,
      sideAName: participants.find((p) => p.id === opposedState.sideAId)?.name ?? "",
      sideBName: participants.find((p) => p.id === opposedState.sideBId)?.name ?? "",
    };
  }

  const helpSummary =
    view.mode === CHECK_MODES.HELP
      ? { total: signed(finiteOrNull(view.helpBonusTotal) ?? 0), frozen: Boolean(view.helpFrozen) }
      : null;

  const situationalBonus = Number.isFinite(view.situationalBonus) ? view.situationalBonus : 0;
  const isTake10 = view.rollMode === "take10";
  const modifierBadges = [];
  if (situationalBonus) {
    modifierBadges.push({
      css: situationalBonus > 0 ? "bonus" : "penalty",
      label: game.i18n.localize(situationalBonus > 0 ? "FATECAST.Popup.Medal.Bonus" : "FATECAST.Popup.Medal.Penalty"),
      value: signed(situationalBonus),
    });
  }
  if (ROLL_MODE_LABELS[view.rollMode]) {
    modifierBadges.push({ css: `mode-${view.rollMode}`, label: game.i18n.localize(ROLL_MODE_LABELS[view.rollMode]), value: null });
  }

  return {
    sessionId: view.sessionId,
    title: view.title || game.i18n.localize("FATECAST.Chat.DefaultTitle"),
    checkLabel: checkLabel(view),
    modeLabel: MODE_LABELS[view.mode] ?? null,
    isChatDelivery: view.delivery === DELIVERY_MODES.CHAT,
    hiddenDc,
    dcBadge,
    modifierBadges,
    rollLabel: isTake10 ? "FATECAST.Popup.Take10Action" : "FATECAST.Chat.Controls.Roll",
    rollIcon: isTake10 ? "fa-hand-holding" : "fa-dice-d20",
    participants,
    groupSummary,
    helpSummary,
    opposed,
    isOpposed: Boolean(opposed),
    // GM-only tiebreaker actions (technical tie: new round or manual decision).
    canResolveOpposedTie: isActive && Boolean(opposed?.awaitingTiebreaker),
    // GM-only "lock help and advance" while helpers are still pending.
    canAdvanceHelp: isActive && awaitingHelpers,
    state,
    isActive,
    isCancelled: state === "cancelled",
    isCompleted: state === "completed",
    isSuperseded: state === "superseded",
    isClosed: state === "closed",
    // Lets the GM close players' personal Popups from the Chat once everyone has rolled.
    canClose: state === "completed" && !view.closed && !view.superseded,
    // A hidden DC never gets a success-colored banner, even after completion.
    completedBannerCss: hiddenDc ? "neutral" : "completed",
  };
}

async function renderCard(view) {
  const render = foundry.applications?.handlebars?.renderTemplate ?? globalThis.renderTemplate;
  return render(TEMPLATE, buildCardContext(view));
}

function publicFlags(view) {
  return {
    type: CARD_TYPE,
    sessionId: view.sessionId,
    hiddenDc: Boolean(view.hiddenDc),
    mode: view.mode ?? null,
    phase: sanitizePhase(view.phase),
  };
}

function findSessionMessage(sessionId) {
  const cachedId = messageIndex.get(sessionId);
  const cached = cachedId ? game.messages?.get(cachedId) : null;
  if (cached && verifiedSessionId(cached) === sessionId) return cached;
  if (cachedId) messageIndex.delete(sessionId);
  const messages = game.messages?.contents ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (verifiedSessionId(messages[i]) === sessionId) {
      messageIndex.set(sessionId, messages[i].id);
      return messages[i];
    }
  }
  return null;
}

/** Serializes card writes per sessionId so concurrent publish/update calls never race. */
function enqueue(sessionId, task) {
  const prev = cardQueues.get(sessionId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const tail = next.catch(() => {});
  cardQueues.set(sessionId, tail);
  tail.then(() => {
    if (cardQueues.get(sessionId) === tail) cardQueues.delete(sessionId);
  });
  return next;
}

async function createCard(view, content) {
  content ??= await renderCard(view);
  if (!isAuthoritativeGM()) return null;
  const message = await ChatMessage.implementation.create({
    content,
    speaker: { alias: game.i18n.localize("FATECAST.Title") },
    flags: { [MODULE_ID]: publicFlags(view) },
  });
  if (message) messageIndex.set(view.sessionId, message.id);
  return message;
}

/** Updates the session card, republishing once if the cached message was deleted meanwhile. */
async function writeCard(sessionId, view) {
  const message = findSessionMessage(sessionId);
  const content = await renderCard(view);
  if (!isAuthoritativeGM()) return null;
  if (!message) return createCard(view, content);

  const republish = () => {
    if (messageIndex.get(sessionId) === message.id) messageIndex.delete(sessionId);
    return createCard(view, content);
  };
  if (!game.messages?.get(message.id)) return republish();
  try {
    return await message.update({ content, [`flags.${MODULE_ID}`]: publicFlags(view) });
  } catch (err) {
    if (game.messages?.get(message.id)) throw err;
    return republish();
  }
}

/* -------------------------------------------- */
/*  Public API (active GM only)                 */
/* -------------------------------------------- */

/** Publishes the operational chat card for a session. Executes only on the active GM client. */
export function publishSessionCard(gmSession) {
  if (!isAuthoritativeGM() || !gmSession?.sessionId) return Promise.resolve(null);
  const sessionId = gmSession.sessionId;
  return enqueue(sessionId, async () => {
    if (!isAuthoritativeGM()) return null;
    return writeCard(sessionId, buildPublicView(gmSession));
  });
}

/** Re-renders the chat card of a session (publishing it if missing). Executes only on the active GM client. */
export function updateSessionCard(gmSession) {
  if (!isAuthoritativeGM() || !gmSession?.sessionId) return Promise.resolve(null);
  const sessionId = gmSession.sessionId;
  return enqueue(sessionId, async () => {
    if (!isAuthoritativeGM()) return null;
    return writeCard(sessionId, buildPublicView(gmSession));
  });
}

/* -------------------------------------------- */
/*  Per-viewer rendering                        */
/* -------------------------------------------- */

function resolveUuidSync(uuid) {
  const resolve = foundry.utils?.fromUuidSync ?? globalThis.fromUuidSync;
  if (!uuid || typeof resolve !== "function") return null;
  try {
    return resolve(uuid) ?? null;
  } catch {
    return null;
  }
}

/** Ownership of the exact participant document (tokenUuid first, never falling back to the world Actor). */
function rowOwned(row) {
  const ref = { actorUuid: row.dataset.actorUuid || null, tokenUuid: row.dataset.tokenUuid || null };
  // Without any document reference a rendered row is never owned.
  if (!ref.actorUuid && !ref.tokenUuid) return Boolean(game.user?.isGM);
  return userOwnsParticipant(game.user, ref, resolveUuidSync);
}

/** Ownership plus phase eligibility (data-can-roll is rendered from the authoritative phase). */
function rowPermitted(row) {
  return row.dataset.canRoll === "true" && rowOwned(row);
}

const ROW_CONTROLS = ".fc-roll-controls [data-fc-action]";

/**
 * GM controls that announce or advance the outcome (tiebreaker, closing a completed check):
 * unavailable while any roll of the session is still tumbling on this client. Cancel stays.
 */
const OUTCOME_ACTIONS = new Set(["nextOpposedRound", "resolveOpposedTie", "close"]);

/** Whether `action` must wait for this session's pending reveals before it can run. */
export function isOutcomeActionBlocked(action, sessionId, gate = revealGate) {
  return OUTCOME_ACTIONS.has(action) && gate.hasHeldForSession(sessionId);
}

/** Applies ownership and in-flight lock state to every control of a rendered card. */
function applyCardState(card, sessionId) {
  const isGM = Boolean(game.user?.isGM);
  for (const row of card.querySelectorAll("[data-participant-id]")) {
    const owned = row.dataset.fcOwned === "true";
    const eligible = row.dataset.canRoll === "true";
    const locked = inFlight.has(lockKey(sessionId, row.dataset.participantId));
    row.classList.toggle("is-busy", locked);
    for (const el of row.querySelectorAll(ROW_CONTROLS)) {
      const gmAction = el.closest(".fc-gm-actions");
      el.disabled = locked || !eligible || (gmAction ? !isGM : !owned);
      if (el.matches("[data-fc-action]")) el.classList.toggle("is-busy", locked);
    }
  }
  const cardActions = [
    ["cancel", CANCEL_LOCK],
    ["close", CLOSE_LOCK],
    ["advanceHelp", ADVANCE_HELP_LOCK],
    ["nextOpposedRound", OPPOSED_LOCK],
    ["resolveOpposedTie", OPPOSED_LOCK],
  ];
  const revealing = revealGate.hasHeldForSession(sessionId);
  for (const [action, lock] of cardActions) {
    const locked = inFlight.has(lockKey(sessionId, lock));
    for (const button of card.querySelectorAll(`[data-fc-action='${action}']`)) {
      button.disabled = locked || !isGM || (revealing && OUTCOME_ACTIONS.has(action));
      button.classList.toggle("is-busy", locked);
    }
  }
}

function refreshRenderedCards(sessionId) {
  for (const card of document.querySelectorAll(".fatecast-chat-card")) {
    if (cardMeta.get(card)?.sessionId === sessionId) applyCardState(card, sessionId);
  }
}

function adaptCardForViewer(card, sessionId) {
  const isGM = Boolean(game.user?.isGM);
  for (const el of card.querySelectorAll(".fc-gm-only")) {
    if (isGM) el.hidden = false;
    else el.remove();
  }
  for (const row of card.querySelectorAll("[data-participant-id]")) {
    const owned = rowOwned(row);
    row.dataset.fcOwned = String(owned);
    row.classList.toggle("is-actionable", owned && row.dataset.canRoll === "true");
    // Owners keep their (disabled) Roll button while the phase is not theirs yet.
    const controls = row.querySelector(".fc-roll-controls");
    if (controls && !owned && !isGM) controls.hidden = true;
  }
  applyCardState(card, sessionId);
}

/**
 * Runs an action under a lock acquired synchronously (before any await), so rerenders and repeated
 * clicks cannot start a duplicate request. The lock is released in `finally`.
 */
async function runLocked(sessionId, key, task) {
  if (inFlight.has(key)) return;
  inFlight.add(key);
  refreshRenderedCards(sessionId);
  try {
    await task();
  } catch (err) {
    console.error(`${MODULE_ID} | Chat card action failed`, err);
    ui.notifications.error(game.i18n.format("FATECAST.Chat.Errors.ActionFailed", { error: localizeError(err) }));
  } finally {
    inFlight.delete(key);
    refreshRenderedCards(sessionId);
  }
}

/** Surfaces a `{ ok: false }` rejection from the active GM instead of failing silently. */
function warnIfRejected(response) {
  if (!response || response.ok !== false) return;
  console.warn(`${MODULE_ID} | Chat card action rejected`, response.error ?? response);
  ui.notifications.warn(game.i18n.format("FATECAST.Chat.Errors.Rejected", { error: localizeError(response) }));
}

async function confirmCancel() {
  const DialogV2 = foundry.applications?.api?.DialogV2;
  if (!DialogV2) return true;
  return DialogV2.confirm({
    window: { title: "FATECAST.Chat.Cancel.Title" },
    content: `<p>${game.i18n.localize("FATECAST.Chat.Cancel.Confirm")}</p>`,
    rejectClose: false,
  });
}

/** Re-validates the card against its ChatMessage at click time and returns the trusted sessionId. */
function trustedSessionId(card) {
  const meta = cardMeta.get(card);
  if (!meta) return null;
  const message = game.messages?.get(meta.messageId);
  const sessionId = verifiedSessionId(message);
  return sessionId && sessionId === meta.sessionId ? sessionId : null;
}

function onCardClick(event) {
  const button = event.target.closest("[data-fc-action]");
  if (!button) return;
  const card = event.currentTarget;
  event.preventDefault();
  event.stopPropagation();
  if (button.disabled) return;
  const sessionId = trustedSessionId(card);
  if (!sessionId) return;
  const action = button.dataset.fcAction;
  if (isOutcomeActionBlocked(action, sessionId)) return;
  const row = button.closest("[data-participant-id]");
  const participantId = row?.dataset.participantId ?? null;
  const cardRound = Number(card.dataset.opposedRound);
  // Opposed cards pin the round they render, so a stale click never lands on a newer round.
  const roundOption = Number.isSafeInteger(cardRound) && cardRound >= 1 ? { opposedRound: cardRound } : {};

  switch (action) {
    case "roll": {
      if (!participantId || !rowPermitted(row)) return;
      // Roll parameters are GM-defined on the session; the player only sends intent.
      return runLocked(sessionId, lockKey(sessionId, participantId), async () =>
        warnIfRejected(await requestRoll({ sessionId, participantId, ...roundOption })),
      );
    }
    case "skip":
    case "rollFor": {
      if (!game.user?.isGM || !participantId || row?.dataset.canRoll !== "true") return;
      return runLocked(sessionId, lockKey(sessionId, participantId), async () =>
        warnIfRejected(
          await gmAction({
            sessionId,
            action,
            participantId,
            // Rolling on behalf of a PC is an explicit GM decision, so it may override trained-only.
            ...(action === "rollFor" ? { attemptId: foundry.utils.randomID(), allowUntrainedOverride: true } : {}),
            ...roundOption,
          }),
        ),
      );
    }
    case "cancel": {
      if (!game.user?.isGM) return;
      return runLocked(sessionId, lockKey(sessionId, CANCEL_LOCK), async () => {
        if (!(await confirmCancel())) return;
        warnIfRejected(await gmAction({ sessionId, action: "cancel", participantId: null }));
      });
    }
    case "advanceHelp": {
      if (!game.user?.isGM) return;
      return runLocked(sessionId, lockKey(sessionId, ADVANCE_HELP_LOCK), async () =>
        warnIfRejected(await gmAction({ sessionId, action: "advanceHelp", participantId: null })),
      );
    }
    case "nextOpposedRound":
    case "resolveOpposedTie": {
      if (!game.user?.isGM) return;
      const winner = button.dataset.winner;
      if (action === "resolveOpposedTie" && !["a", "b", "tie"].includes(winner)) return;
      return runLocked(sessionId, lockKey(sessionId, OPPOSED_LOCK), async () =>
        warnIfRejected(
          await gmAction({
            sessionId,
            action,
            participantId: null,
            // The GM rejects a decision aimed at a round that already moved on (stale card).
            ...roundOption,
            ...(action === "resolveOpposedTie" ? { winner } : {}),
          }),
        ),
      );
    }
    case "close": {
      if (!game.user?.isGM) return;
      return runLocked(sessionId, lockKey(sessionId, CLOSE_LOCK), async () =>
        warnIfRejected(await gmAction({ sessionId, action: "close", participantId: null })),
      );
    }
  }
}

/**
 * GM view of the session: the active GM's authoritative state, else (another GM) the latest GM
 * projection received over the authenticated query channel.
 */
function gmSessionView(sessionId) {
  const manager = getSessionManager();
  const authoritative = manager.getSession(sessionId);
  if (authoritative) return manager.projectFor(authoritative, { isGM: true });
  const latest = getLatestSession();
  return latest?.sessionId === sessionId ? latest : null;
}

/**
 * Hidden DC: the public card stays fully redacted, so a GM following the check in Chat gets the
 * real DC, verdicts and margins patched into their own rendered DOM only (never into the message).
 */
function revealHiddenDcForGM(card, sessionId) {
  if (!game.user?.isGM || card.dataset.hiddenDc !== "true") return;
  const overlay = gmHiddenDcOverlay(gmSessionView(sessionId));
  if (!overlay) return;
  const badge = card.querySelector(".fc-badge--dc");
  if (badge && overlay.dc !== null) {
    badge.textContent = game.i18n.format("FATECAST.Chat.DC.HiddenValue", { dc: overlay.dc });
    badge.classList.add("fc-gm-reveal");
  }
  revealGroupSummaryForGM(card, overlay.groupSummary);
  for (const entry of overlay.participants) {
    const row = [...card.querySelectorAll("[data-participant-id]")].find((el) => el.dataset.participantId === entry.id);
    const result = row?.querySelector(".fc-row-result");
    const total = result?.querySelector(".fc-total");
    // Only rows the rendered card already shows as rolled; a newer render will catch up.
    if (!total) continue;
    total.classList.toggle("is-nat20", entry.isNat20);
    total.classList.toggle("is-nat1", entry.isNat1);
    result.querySelector(".fc-margin")?.remove();
    let verdict = result.querySelector(".fc-verdict");
    if (entry.verdict) {
      if (!verdict) {
        verdict = document.createElement("span");
        result.appendChild(verdict);
      }
      verdict.className = `fc-verdict fc-verdict--${entry.verdict.css} fc-gm-reveal`;
      verdict.textContent = game.i18n.localize(entry.verdict.label);
    } else {
      verdict?.remove();
    }
    if (entry.margin !== null) {
      const margin = document.createElement("span");
      margin.className = "fc-margin fc-gm-reveal";
      margin.textContent = game.i18n.format("FATECAST.Chat.Margin", { margin: signed(entry.margin) });
      result.appendChild(margin);
    }
  }
}

/** Hidden DC: the public card has no group block, so the GM gets the secret group verdict locally. */
function revealGroupSummaryForGM(card, summary) {
  if (!summary || card.querySelector(".fc-card-group")) return;
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  };
  const block = el("div", "fc-card-group fc-gm-reveal", "");
  if (summary.criterion) block.append(el("span", "fc-group-criterion", game.i18n.localize(summary.criterion)));
  const passed = game.i18n.localize("FATECAST.Chat.Group.Passed");
  const failed = game.i18n.localize("FATECAST.Chat.Group.Failed");
  block.append(el("span", "fc-group-count fc-group-count--passed", `${passed}: ${summary.passed}`));
  block.append(el("span", "fc-group-count fc-group-count--failed", `${failed}: ${summary.failed}`));
  if (summary.pending) {
    block.append(el("span", "fc-group-count", `${game.i18n.localize("FATECAST.Chat.Group.Pending")}: ${summary.pending}`));
  }
  if (summary.verdict) {
    block.append(el("span", `fc-verdict fc-verdict--${summary.verdict.css}`, game.i18n.localize(summary.verdict.label)));
  }
  card.querySelector(".fc-card-participants")?.after(block);
}

/**
 * Masks the rows whose 3D/Popup dice are still tumbling on this client (total, verdict, crit
 * styling, help contribution, GM hidden-DC overlay) behind a "Rolling…" badge, and the
 * session-level outcome while any of them is held. Purely local DOM: the message is untouched.
 */
export function applyRevealMask(card, sessionId, gate = revealGate) {
  if (!card || !sessionId) return;
  const doc = card.ownerDocument ?? globalThis.document;
  for (const row of card.querySelectorAll(".fc-row[data-participant-id]")) {
    const held = gate.isHeld(sessionId, row.dataset.participantId);
    const wasHeld = row.classList.contains("is-revealing");
    row.classList.toggle("is-revealing", held);
    const result = row.querySelector(".fc-row-result");
    const badge = result?.querySelector("[data-fc-rolling-badge]") ?? null;
    if (held) {
      row.classList.remove("is-unmasked");
      if (result && !badge && doc) {
        const el = doc.createElement("span");
        el.className = "fc-status fc-status--rolling";
        el.dataset.fcRollingBadge = "";
        el.textContent = game.i18n.localize("FATECAST.Chat.Status.Rolling");
        result.appendChild(el);
      }
    } else {
      badge?.remove();
      if (wasHeld) row.classList.add("is-unmasked");
    }
  }
  const sessionHeld = gate.hasHeldForSession(sessionId);
  const wasSessionHeld = card.classList.contains("is-revealing-session");
  card.classList.toggle("is-revealing-session", sessionHeld);
  if (sessionHeld) {
    card.classList.remove("is-unmasked");
    // Re-enabled by applyCardState once every reveal has landed.
    for (const button of card.querySelectorAll("[data-fc-action]")) {
      if (OUTCOME_ACTIONS.has(button.dataset.fcAction)) button.disabled = true;
    }
  } else if (wasSessionHeld) card.classList.add("is-unmasked");
}

/**
 * A live render of a card (not the chat history) showing a fresh attempt this client has not
 * settled yet: its session refetch is still in flight, so mask the row briefly until the
 * projection decides whether it animates here. Never for take-10 rows or terminal cards.
 */
export function holdProvisionalRows(card, sessionId, { live = false, gate = revealGate, mayAnimate = null } = {}) {
  if (!live || !card || !sessionId || typeof mayAnimate !== "function") return 0;
  if (["fc-state-cancelled", "fc-state-closed", "fc-state-superseded"].some((c) => card.classList.contains(c))) return 0;
  let held = 0;
  for (const row of card.querySelectorAll(".fc-row[data-attempt-key]")) {
    const participantId = row.dataset.participantId;
    const attemptKey = row.dataset.attemptKey;
    if (!participantId || !attemptKey || row.dataset.take10 === "true") continue;
    if (gate.isHeld(sessionId, participantId) || gate.isKnown(sessionId, participantId, attemptKey)) continue;
    let animates = false;
    try {
      animates = Boolean(mayAnimate({ sessionId, participantId }));
    } catch (err) {
      console.error(`${MODULE_ID} | reveal prediction failed`, err);
    }
    if (animates && gate.holdProvisional(sessionId, participantId, attemptKey)) held += 1;
  }
  return held;
}

/** Predicts whether this client animates a row (set by the entrypoint; none by default). */
let revealPredictor = null;
/** Server time from which rendered card changes are live rather than chat history; null before ready. */
let liveSince = null;
/** ChatMessage ids created/updated after ready -> server time of that change. */
const liveChanges = new Map();
const LIVE_CHANGE_WINDOW_MS = 10000;

const serverNow = () => {
  const time = globalThis.game?.time?.serverTime;
  return Number.isFinite(time) ? time : Date.now();
};

export function configureChatReveal({ mayAnimate = null } = {}) {
  revealPredictor = typeof mayAnimate === "function" ? mayAnimate : null;
}

/** Called once the module is ready and the chat log hydrated: later card renders are live. */
export function markChatLive() {
  liveSince ??= serverNow();
}

function recordLiveChange(message) {
  if (liveSince === null || !message?.id || !verifiedSessionId(message)) return;
  const now = serverNow();
  liveChanges.set(message.id, now);
  for (const [id, at] of liveChanges) if (now - at > LIVE_CHANGE_WINDOW_MS) liveChanges.delete(id);
}

/** Initial load and scroll-back render history (changed before ready); never masked provisionally. */
function isLiveRender(message) {
  if (liveSince === null) return false;
  const changedAt = liveChanges.get(message?.id);
  if (Number.isFinite(changedAt) && serverNow() - changedAt <= LIVE_CHANGE_WINDOW_MS) return true;
  const modified = message?._stats?.modifiedTime;
  return Number.isFinite(modified) && modified >= liveSince;
}

/** Re-applies the reveal mask to every live card of a session (RevealGate change listener). */
export function refreshChatReveals(sessionId) {
  const cards = globalThis.document?.querySelectorAll?.(".fatecast-chat-card[data-session-id]") ?? [];
  for (const card of cards) {
    if (cardMeta.get(card)?.sessionId !== sessionId) continue;
    applyRevealMask(card, sessionId);
    applyCardState(card, sessionId);
  }
}

function stripCardControls(card) {
  for (const el of card.querySelectorAll("[data-fc-action], .fc-roll-controls")) el.remove();
}

/** Strips interactivity from card-like markup that is not a verified GM session card. */
function neutralizeUntrustedCard(html) {
  for (const card of html.querySelectorAll(".fatecast-chat-card")) {
    stripCardControls(card);
    card.removeAttribute("data-session-id");
  }
}

function onRenderChatMessageHTML(message, html) {
  if (!(html instanceof HTMLElement)) return;
  const sessionId = verifiedSessionId(message);
  if (!sessionId) {
    neutralizeUntrustedCard(html);
    return;
  }
  const card = html.querySelector(".fatecast-chat-card");
  if (!card) return;
  // Its session died with a GM reload: never render live controls for it.
  if (message.flags?.[MODULE_ID]?.ended === true) {
    stripCardControls(card);
    html.classList.add("fatecast-message");
    return;
  }

  card.dataset.sessionId = sessionId;
  if (message.id) messageIndex.set(sessionId, message.id);
  cardMeta.set(card, { sessionId, messageId: message.id });
  html.classList.add("fatecast-message");
  const native = (() => {
    try {
      return game.settings.get(MODULE_ID, SETTINGS.THEME) === "native";
    } catch {
      return false;
    }
  })();
  card.classList.toggle("fatecast-theme-native", native);

  adaptCardForViewer(card, sessionId);
  revealHiddenDcForGM(card, sessionId);
  holdProvisionalRows(card, sessionId, { live: isLiveRender(message), mayAnimate: revealPredictor });
  applyRevealMask(card, sessionId);
  if (card.dataset.fcBound !== "true") {
    card.dataset.fcBound = "true";
    card.addEventListener("click", onCardClick);
  }
}

function onDeleteChatMessage(message) {
  const sessionId = message?.flags?.[MODULE_ID]?.sessionId;
  if (typeof sessionId !== "string" || messageIndex.get(sessionId) !== message.id) return;
  messageIndex.delete(sessionId);
}

/** Card markup with every live control removed (an active card gets an "ended" banner); null if nothing is live. */
function endedCardContent(content) {
  const template = document.createElement("template");
  template.innerHTML = String(content ?? "");
  const card = template.content.querySelector(".fatecast-chat-card");
  if (!card?.querySelector("[data-fc-action]")) return null;
  stripCardControls(card);
  if (card.classList.contains("fc-state-active")) {
    card.classList.replace("fc-state-active", "fc-state-closed");
    const footer = card.querySelector(".fc-card-footer");
    if (footer) {
      const banner = document.createElement("span");
      banner.className = "fc-banner fc-banner--closed";
      banner.textContent = game.i18n.localize("FATECAST.Chat.Status.Ended");
      footer.replaceChildren(banner);
    }
  }
  return template.innerHTML;
}

/**
 * Walks the chat log backwards and returns (oldest first) the last `limit` verified Fatecast
 * cards within the last `messageLimit` messages, so ordinary chat traffic never hides a card.
 */
export function recentSessionCards(messages, { limit = ORPHAN_SCAN_LIMIT, messageLimit = ORPHAN_SCAN_MESSAGE_LIMIT } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const cards = [];
  const stop = Math.max(0, list.length - messageLimit);
  for (let i = list.length - 1; i >= stop && cards.length < limit; i -= 1) {
    const sessionId = verifiedSessionId(list[i]);
    if (sessionId) cards.push({ message: list[i], sessionId });
  }
  return cards.reverse();
}

/**
 * Sessions live only in the active GM's memory, so a GM reload orphans their cards. Marks recent
 * cards whose session is unknown as ended and strips their controls, so no button is left that
 * could only answer SESSION_NOT_FOUND. Active GM only; returns how many cards were closed.
 */
export async function closeOrphanSessionCards({
  limit = ORPHAN_SCAN_LIMIT,
  messageLimit = ORPHAN_SCAN_MESSAGE_LIMIT,
} = {}) {
  if (!isAuthoritativeGM()) return 0;
  const manager = getSessionManager();
  let closed = 0;
  for (const { message, sessionId } of recentSessionCards(game.messages?.contents, { limit, messageLimit })) {
    if (manager.getSession(sessionId) || message.flags?.[MODULE_ID]?.ended === true) continue;
    const content = endedCardContent(message.content);
    if (content === null) continue;
    try {
      await enqueue(sessionId, () => message.update({ content, [`flags.${MODULE_ID}.ended`]: true }));
      closed += 1;
    } catch (err) {
      console.warn(`${MODULE_ID} | failed to close orphan card ${message.id}`, err);
    }
  }
  return closed;
}

/** Registers chat hooks once. */
export function initChatHooks() {
  if (hooksRegistered) return;
  hooksRegistered = true;
  Hooks.on("renderChatMessageHTML", onRenderChatMessageHTML);
  Hooks.on("deleteChatMessage", onDeleteChatMessage);
  Hooks.on("createChatMessage", recordLiveChange);
  Hooks.on("updateChatMessage", recordLiveChange);
  revealGate.onChange(refreshChatReveals);
}
