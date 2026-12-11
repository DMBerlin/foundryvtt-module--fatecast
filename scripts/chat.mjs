import { gmAction, requestRoll } from "./socket.mjs";
import { CHECK_MODES, DELIVERY_MODES, GROUP_CRITERIA, MODULE_ID, SETTINGS } from "./constants.mjs";
import { projectSessionForAudience } from "./t20/rules.mjs";

const TEMPLATE = `modules/${MODULE_ID}/templates/chat-card.hbs`;
const CARD_TYPE = "sessionCard";
const BONUS_MIN = -30;
const BONUS_MAX = 30;
const ROLL_MODES = Object.freeze(["normal", "kh", "kl", "take10"]);

const MODE_LABELS = Object.freeze({
  [CHECK_MODES.INDIVIDUAL]: "FATECAST.Modes.Individual",
  [CHECK_MODES.GROUP]: "FATECAST.Modes.Group",
  [CHECK_MODES.HELP]: "FATECAST.Modes.Help",
  [CHECK_MODES.OPPOSED]: "FATECAST.Modes.Opposed",
  [CHECK_MODES.EXTENDED]: "FATECAST.Modes.Extended",
});

const CRITERION_LABELS = Object.freeze({
  [GROUP_CRITERIA.INDIVIDUAL]: "FATECAST.Chat.Group.Individual",
  [GROUP_CRITERIA.MAJORITY]: "FATECAST.Chat.Group.Majority",
  [GROUP_CRITERIA.ALL]: "FATECAST.Chat.Group.All",
});

const ROLE_LABELS = Object.freeze({
  leader: "FATECAST.Chat.Role.Leader",
  helper: "FATECAST.Chat.Role.Helper",
});

const CANCELLED = new Set(["cancelled", "canceled", "aborted"]);
const COMPLETED = new Set(["completed", "complete", "resolved", "done", "finished", "closed"]);
/** Neutral lifecycle phases that may be persisted publicly; anything else is dropped. */
const PUBLIC_PHASES = new Set(["active", "helpers", "leader", "completed", "cancelled"]);
const CANCEL_LOCK = "__cancel__";

/** sessionId -> ChatMessage id */
const messageIndex = new Map();
/** sessionId -> tail of the serialized publish/update chain */
const cardQueues = new Map();
/** In-flight action locks keyed by `sessionId:participantId` (or `sessionId:__cancel__`). */
const inFlight = new Set();
/** Unsent row inputs keyed by `sessionId:participantId`, restored across card rerenders. */
const rowDrafts = new Map();
/** Rendered card element -> verified { sessionId, messageId }. */
const cardMeta = new WeakMap();
let hooksRegistered = false;

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

export function clampSituationalBonus(value) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return 0;
  return Math.max(BONUS_MIN, Math.min(BONUS_MAX, n));
}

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
  const phase = String(value ?? "").toLowerCase();
  if (CANCELLED.has(phase)) return "cancelled";
  if (COMPLETED.has(phase)) return "completed";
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
  const status = String(p.status ?? "").toLowerCase();
  if (status === "skipped") return "skipped";
  if (p.total !== null && p.total !== undefined) return "rolled";
  if (CANCELLED.has(status)) return "cancelled";
  return "pending";
}

function sessionState(session, participants) {
  const phase = String(session.phase ?? "").toLowerCase();
  const status = String(session.status ?? "").toLowerCase();
  if (CANCELLED.has(phase) || CANCELLED.has(status) || session.cancelled) return "cancelled";
  if (COMPLETED.has(phase) || COMPLETED.has(status) || session.completed) return "completed";
  if (participants.length && participants.every((p) => p.state !== "pending")) return "completed";
  return "active";
}

function verdictFor(p, hiddenDc) {
  if (p.state !== "rolled") return null;
  if (hiddenDc) return { label: "FATECAST.Verdict.Recorded", css: "recorded" };
  if (p.success === true) {
    return p.isNat20 && p.autoOutcome
      ? { label: "FATECAST.Verdict.CriticalSuccess", css: "crit-success" }
      : { label: "FATECAST.Verdict.Success", css: "success" };
  }
  if (p.success === false) {
    return p.isNat1 && p.autoOutcome
      ? { label: "FATECAST.Verdict.CriticalFailure", css: "crit-failure" }
      : { label: "FATECAST.Verdict.Failure", css: "failure" };
  }
  return null;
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
  projected.allowTake10 = Boolean(gmSession.allowTake10);
  projected.groupCriterion = gmSession.groupCriterion ?? GROUP_CRITERIA.INDIVIDUAL;
  // Only lifecycle values are forwarded; any other status string could carry a verdict.
  const lifecycle = String(gmSession.status ?? gmSession.phase ?? "").toLowerCase();
  projected.status = CANCELLED.has(lifecycle) ? "cancelled" : COMPLETED.has(lifecycle) ? "completed" : null;
  projected.phase = sanitizePhase(projected.phase ?? gmSession.phase);
  projected.cancelled = Boolean(gmSession.cancelled);
  projected.completed = Boolean(gmSession.completed);
  projected.participants = projected.participants.map((p) => {
    const raw = rawById.get(p.id) ?? {};
    return { ...p, tokenUuid: raw.tokenUuid ?? null, img: raw.img ?? null };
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
    };
    row.verdict = verdictFor(row, hiddenDc);
    return row;
  });
  const state = sessionState(view, participants);
  const isActive = state === "active";
  for (const p of participants) p.canRoll = isActive && p.isPending;

  let dcBadge;
  if (hiddenDc) dcBadge = { text: game.i18n.localize("FATECAST.Chat.DC.Hidden"), css: "hidden" };
  else if (view.dc === null || view.dc === undefined) dcBadge = { text: game.i18n.localize("FATECAST.Chat.DC.Open"), css: "open" };
  else dcBadge = { text: game.i18n.format("FATECAST.Chat.DC.Value", { dc: view.dc }), css: "value" };

  let groupSummary = null;
  if (!hiddenDc && view.groupSummary) {
    const g = view.groupSummary;
    groupSummary = {
      criterion: CRITERION_LABELS[g.criterion ?? view.groupCriterion] ?? null,
      passed: g.passed ?? 0,
      failed: g.failed ?? 0,
      pending: g.pending ?? 0,
      verdict:
        g.groupSuccess === true
          ? { label: "FATECAST.Verdict.Success", css: "success" }
          : g.groupSuccess === false
            ? { label: "FATECAST.Verdict.Failure", css: "failure" }
            : null,
    };
  }

  return {
    sessionId: view.sessionId,
    title: view.title || game.i18n.localize("FATECAST.Chat.DefaultTitle"),
    checkLabel: checkLabel(view),
    modeLabel: MODE_LABELS[view.mode] ?? null,
    isChatDelivery: view.delivery === DELIVERY_MODES.CHAT,
    hiddenDc,
    allowTake10: Boolean(view.allowTake10),
    dcBadge,
    participants,
    groupSummary,
    isActive,
    isCancelled: state === "cancelled",
    isCompleted: state === "completed",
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
    allowTake10: Boolean(view.allowTake10),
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

/**
 * Ownership of the exact participant document. A token reference is authoritative: if it cannot be
 * resolved or is not owned, access is denied instead of falling back to another (world) Actor.
 */
function userOwnsParticipant(user, actorUuid, tokenUuid) {
  if (!user) return false;
  if (user.isGM) return true;
  if (tokenUuid) {
    const actor = resolveUuidSync(tokenUuid)?.actor ?? null;
    return Boolean(actor?.testUserPermission?.(user, "OWNER"));
  }
  if (actorUuid) {
    const actor = resolveUuidSync(actorUuid);
    return Boolean(actor?.testUserPermission?.(user, "OWNER"));
  }
  return false;
}

function rowPermitted(row) {
  return row.dataset.canRoll === "true"
    && userOwnsParticipant(game.user, row.dataset.actorUuid || null, row.dataset.tokenUuid || null);
}

const ROW_CONTROLS = ".fc-roll-controls input, .fc-roll-controls select, .fc-roll-controls [data-fc-action]";

/** Applies ownership and in-flight lock state to every control of a rendered card. */
function applyCardState(card, sessionId) {
  const isGM = Boolean(game.user?.isGM);
  for (const row of card.querySelectorAll("[data-participant-id]")) {
    const permitted = row.dataset.fcPermitted === "true";
    const locked = inFlight.has(lockKey(sessionId, row.dataset.participantId));
    row.classList.toggle("is-busy", locked);
    for (const el of row.querySelectorAll(ROW_CONTROLS)) {
      const gmAction = el.closest(".fc-gm-actions");
      el.disabled = locked || (gmAction ? !isGM : !permitted);
      if (el.matches("[data-fc-action]")) el.classList.toggle("is-busy", locked);
    }
  }
  const cancel = card.querySelector("[data-fc-action='cancel']");
  if (cancel) {
    const locked = inFlight.has(lockKey(sessionId, CANCEL_LOCK));
    cancel.disabled = locked;
    cancel.classList.toggle("is-busy", locked);
  }
}

function refreshRenderedCards(sessionId) {
  for (const card of document.querySelectorAll(".fatecast-chat-card")) {
    if (cardMeta.get(card)?.sessionId === sessionId) applyCardState(card, sessionId);
  }
}

function pruneDrafts(sessionId, keepKeys = null) {
  const prefix = `${sessionId}:`;
  for (const key of [...rowDrafts.keys()]) {
    if (key.startsWith(prefix) && !keepKeys?.has(key)) rowDrafts.delete(key);
  }
}

function restoreDraft(row, draft) {
  const bonusInput = row.querySelector("[name='situationalBonus']");
  const modeSelect = row.querySelector("[name='rollMode']");
  if (bonusInput && draft.situationalBonus !== undefined) bonusInput.value = draft.situationalBonus;
  if (modeSelect && ROLL_MODES.includes(draft.rollMode) && modeSelect.querySelector(`option[value='${draft.rollMode}']`)) {
    modeSelect.value = draft.rollMode;
  }
}

function adaptCardForViewer(card, sessionId) {
  const isGM = Boolean(game.user?.isGM);
  for (const el of card.querySelectorAll(".fc-gm-only")) {
    if (isGM) el.hidden = false;
    else el.remove();
  }
  const allowTake10 = card.dataset.allowTake10 === "true";
  const isActive = card.classList.contains("fc-state-active");
  const pendingKeys = new Set();
  for (const row of card.querySelectorAll("[data-participant-id]")) {
    const permitted = rowPermitted(row);
    row.dataset.fcPermitted = String(permitted);
    row.classList.toggle("is-actionable", permitted);
    if (!allowTake10) row.querySelector("option[value='take10']")?.remove();
    const controls = row.querySelector(".fc-roll-controls");
    if (controls && !permitted && !isGM) controls.hidden = true;

    const key = lockKey(sessionId, row.dataset.participantId);
    if (isActive && row.dataset.canRoll === "true" && (permitted || isGM)) {
      pendingKeys.add(key);
      const draft = rowDrafts.get(key);
      if (draft) restoreDraft(row, draft);
    }
  }
  pruneDrafts(sessionId, isActive ? pendingKeys : null);
  applyCardState(card, sessionId);
}

function readRowInputs(row) {
  const bonusInput = row?.querySelector("[name='situationalBonus']");
  const modeSelect = row?.querySelector("[name='rollMode']");
  const situationalBonus = clampSituationalBonus(bonusInput?.value ?? 0);
  if (bonusInput) bonusInput.value = String(situationalBonus);
  let rollMode = ROLL_MODES.includes(modeSelect?.value) ? modeSelect.value : "normal";
  const card = row?.closest(".fatecast-chat-card");
  if (rollMode === "take10" && card?.dataset.allowTake10 !== "true") rollMode = "normal";
  return { situationalBonus, rollMode };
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
    ui.notifications.error(
      game.i18n.format("FATECAST.Chat.Errors.ActionFailed", { error: err?.message ?? String(err) }),
    );
  } finally {
    inFlight.delete(key);
    refreshRenderedCards(sessionId);
  }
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
  const row = button.closest("[data-participant-id]");
  const participantId = row?.dataset.participantId ?? null;

  switch (action) {
    case "roll": {
      if (!participantId || !rowPermitted(row)) return;
      const { situationalBonus, rollMode } = readRowInputs(row);
      return runLocked(sessionId, lockKey(sessionId, participantId), () =>
        requestRoll({ sessionId, participantId, situationalBonus, rollMode }),
      );
    }
    case "skip":
    case "rollFor": {
      if (!game.user?.isGM || !participantId || row?.dataset.canRoll !== "true") return;
      const extras = action === "rollFor" ? readRowInputs(row) : {};
      return runLocked(sessionId, lockKey(sessionId, participantId), () =>
        gmAction({ sessionId, action, participantId, ...extras }),
      );
    }
    case "cancel": {
      if (!game.user?.isGM) return;
      return runLocked(sessionId, lockKey(sessionId, CANCEL_LOCK), async () => {
        if (!(await confirmCancel())) return;
        await gmAction({ sessionId, action: "cancel", participantId: null });
      });
    }
  }
}

function onCardInput(event) {
  const el = event.target;
  if (el?.name !== "situationalBonus" && el?.name !== "rollMode") return;
  const sessionId = cardMeta.get(event.currentTarget)?.sessionId;
  const participantId = el.closest("[data-participant-id]")?.dataset.participantId;
  if (!sessionId || !participantId) return;
  const key = lockKey(sessionId, participantId);
  const draft = { ...(rowDrafts.get(key) ?? {}) };
  if (el.name === "situationalBonus") draft.situationalBonus = el.value;
  else draft.rollMode = el.value;
  rowDrafts.set(key, draft);
}

/** Strips interactivity from card-like markup that is not a verified GM session card. */
function neutralizeUntrustedCard(html) {
  for (const card of html.querySelectorAll(".fatecast-chat-card")) {
    for (const el of card.querySelectorAll("[data-fc-action], .fc-roll-controls")) el.remove();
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
  if (card.dataset.fcBound !== "true") {
    card.dataset.fcBound = "true";
    card.addEventListener("click", onCardClick);
    card.addEventListener("input", onCardInput);
    card.addEventListener("change", onCardInput);
  }
}

function onDeleteChatMessage(message) {
  const sessionId = message?.flags?.[MODULE_ID]?.sessionId;
  if (typeof sessionId !== "string" || messageIndex.get(sessionId) !== message.id) return;
  messageIndex.delete(sessionId);
}

/** Registers chat hooks once. */
export function initChatHooks() {
  if (hooksRegistered) return;
  hooksRegistered = true;
  Hooks.on("renderChatMessageHTML", onRenderChatMessageHTML);
  Hooks.on("deleteChatMessage", onDeleteChatMessage);
}
