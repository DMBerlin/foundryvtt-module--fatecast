import {
  CHECK_MODES,
  HELP_BASE_DC,
  MODULE_ID,
  PARTICIPANT_ROLES,
  SESSION_PHASES,
  SETTINGS,
  THEMES,
} from "../constants.mjs";
import { calculateHelpBonus, extractNatural } from "../t20/rules.mjs";
import { SESSION_EVENTS, isParticipantRollable, isSessionTerminal } from "../session.mjs";
import { describeOpposedSession, opposedResultOf, opposedSideOf, parseOpposedRound } from "../opposed.mjs";
import { gmAction, requestRoll } from "../socket.mjs";
import { localizeError } from "../errors.mjs";
import { userOwnsParticipant } from "../ownership.mjs";
import {
  isPersonalIndividualSession,
  scopedProgress,
  selectFocusedParticipant,
  shouldOpenPopup,
  shouldRestoreDismissedPopup,
} from "./popup-audience.mjs";
import { playSfx, unlockAudio } from "../audio.mjs";
import {
  animateRoll3D,
  canConfineToStage,
  isDsnAvailable,
  releaseDsnConfinement,
  updateDsnConfinement,
} from "../dice/dsn-bridge.mjs";
import { mountDsnPreview } from "../dice/dsn-preview.mjs";
import { revealGate, revealRound } from "../reveal-gate.mjs";
import { rollMotionPlan } from "../dice/motion-policy.mjs";
import {
  animateNativeD20,
  prefersReducedMotion,
  renderNativeD20Html,
  setNativeD20State,
  setNativeD20Value,
} from "../dice/native-d20.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const PART_IDS = Object.freeze(["header", "stage", "controls", "gmbar"]);
/** Read-only medal labels for the GM-defined roll mode (players never choose it). */
const ROLL_MODE_MEDALS = Object.freeze({
  kh: { label: "FATECAST.Popup.RollMode.Advantage", icon: "fa-angles-up" },
  kl: { label: "FATECAST.Popup.RollMode.Disadvantage", icon: "fa-angles-down" },
  take10: { label: "FATECAST.Popup.RollMode.Take10", icon: "fa-hand-holding" },
});
const MODE_LABELS = Object.freeze({
  [CHECK_MODES.INDIVIDUAL]: "FATECAST.Modes.Individual",
  [CHECK_MODES.GROUP]: "FATECAST.Modes.Group",
  [CHECK_MODES.HELP]: "FATECAST.Modes.Help",
  [CHECK_MODES.OPPOSED]: "FATECAST.Modes.Opposed",
  [CHECK_MODES.EXTENDED]: "FATECAST.Modes.Extended",
});
/** Events that end the popup's lifetime regardless of the snapshot they carry. */
const TERMINAL_EVENTS = new Set([SESSION_EVENTS.CLOSE, SESSION_EVENTS.SUPERSEDED, "session_closed"]);
const PENDING_STATUSES = new Set(["pending", "waiting", "awaiting", "ready"]);
const ROLLING_STATUSES = new Set(["rolling", "submitted", "processing"]);
const LAYOUT_WIDTH = Object.freeze({ hero: 460, help: 780, grid: 780 });
const MINIMIZED_WIDTH = 320;
const VISUAL_GRACE_MS = 1800;
const SUBMIT_SAFETY_MS = 12000;
const SEEN_VISUALS_MAX = 200;
/** A personal Popup keeps a freshly revealed result on stage this long before moving to the next owned hero. */
const RESULT_HOLD_MS = 3500;
/** Upper bound a cancelled/closed personal Popup waits for its in-flight reveal before closing. */
const SETTLE_MAX_MS = 6000;
const VIEWPORT_MARGIN = 24;
const STEP_DELAY_MS = 380;
const COUNT_UP_MS = 320;
const DEFAULT_PORTRAIT = "icons/svg/mystery-man.svg";

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

const L = (key) => game.i18n?.localize(key) ?? key;
const F = (key, data) => game.i18n?.format(key, data) ?? key;
const isGM = () => Boolean(game.user?.isGM);
const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const signed = (value) => (num(value) === null ? "—" : value >= 0 ? `+${value}` : `${value}`);
const cssEscape = (value) => (globalThis.CSS?.escape ? CSS.escape(String(value)) : String(value).replace(/["\\]/g, "\\$&"));

/** Abortable delay: resolves early (never rejects) when `signal` aborts. */
function delay(ms, signal = null) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", done);
      resolve();
    }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

/** Reveal identity of an authoritative participant result (attempt id, else revision/total). */
function participantKey(p) {
  if (num(p?.total) === null) return null;
  if (p.attemptId) return `a:${p.attemptId}`;
  if (p.revision != null) return `r:${p.revision}:${p.total}`;
  return `t:${p.total}`;
}

/** Whether an authoritative participant result is the one a roll visual animated. */
function matchesVisual(p, data) {
  if (!data || num(p?.total) === null) return false;
  if (p.attemptId && data.attemptId) return p.attemptId === data.attemptId;
  return p.total === data.total;
}

/** Dedup identity of a roll visual event: attempt id, else a composite of its coordinates. */
function visualIdentity(evt) {
  const base = `${evt.sessionId}|${evt.participantId}`;
  if (evt.attemptId) return `${base}|a:${evt.attemptId}`;
  const total = num(evt.total) ?? num(parseRollData(evt.roll ?? evt.rollJson)?.total);
  return `${base}|p:${evt.phase ?? ""}|r:${evt.revision ?? ""}|t:${total ?? ""}`;
}

function safeSetting(key) {
  try {
    return game.settings?.get(MODULE_ID, key);
  } catch {
    return undefined;
  }
}

function resolveDoc(uuid) {
  if (!uuid) return null;
  try {
    const fromUuidSync = foundry.utils?.fromUuidSync ?? globalThis.fromUuidSync;
    return fromUuidSync?.(uuid) ?? null;
  } catch {
    return null;
  }
}

function portraitOf(p) {
  if (p?.img) return p.img;
  const doc = resolveDoc(p?.actorUuid);
  return doc?.texture?.src ?? doc?.actor?.img ?? doc?.img ?? DEFAULT_PORTRAIT;
}

function modifierOf(p) {
  return num(p?.modifier) ?? num(p?.baseModifier) ?? num(p?.mod);
}

const isHelper = (p) => p?.role === PARTICIPANT_ROLES.HELPER;
const isSkipped = (p) => p?.status === "skipped";
const isPending = (p) =>
  Boolean(p) && !isSkipped(p) && num(p.total) === null && (PENDING_STATUSES.has(p.status) || p.status == null);

/** tokenUuid-first ownership of the exact participant document (same rule as the Chat card and the GM). */
export function ownsParticipant(p) {
  return userOwnsParticipant(game.user, p, resolveDoc);
}

/** Pending, allowed by the authoritative phase (Help: helpers first, then the leader), and owned. */
/** Whose Dice So Nice! appearance the hero preview wears: the local owner, else a player owner. */
function previewUserId(p) {
  if (!p) return null;
  if (!isGM() && ownsParticipant(p)) return game.user?.id ?? null;
  if (p.userId) return p.userId;
  const owners = [...(p.ownerUserIds ?? []), ...(p.ownerIds ?? [])];
  return owners.find((id) => game.users?.get?.(id) && !game.users.get(id).isGM) ?? owners[0] ?? null;
}

/**
 * Hands the altar to the live 3D d20 (`on`) or back to the SVG d20. While hidden, the SVG die
 * leaves the tab order and the accessibility tree so the preview stays the single control.
 */
function setAltarPreview(altar, on) {
  if (!altar?.classList) return;
  altar.classList.toggle("has-dsn-preview", on);
  const die = altar.querySelector?.(".fc-hero__die");
  if (!die) return;
  const saved = die.dataset.fcDsnTabindex;
  if (on) {
    if (saved === undefined) die.dataset.fcDsnTabindex = die.getAttribute("tabindex") ?? "";
    die.tabIndex = -1;
    die.setAttribute("aria-hidden", "true");
  } else if (saved !== undefined) {
    if (saved === "") die.removeAttribute("tabindex");
    else die.setAttribute("tabindex", saved);
    die.removeAttribute("aria-hidden");
    delete die.dataset.fcDsnTabindex;
  }
}

function canUserRoll(p, session) {
  return isPending(p) && isParticipantRollable(session, p) && (isGM() || ownsParticipant(p));
}

function localizeConfigLabel(entry) {
  const raw = typeof entry === "string" ? entry : (entry?.label ?? entry?.name);
  return raw ? L(raw) : null;
}

function resolveCheckLabel(session) {
  if (session.label) return session.label;
  if (session.checkLabel) return session.checkLabel;
  const T20 = globalThis.CONFIG?.T20;
  if (session.skillKey) return localizeConfigLabel(T20?.pericias?.[session.skillKey]) ?? session.skillKey;
  if (session.attributeKey) return localizeConfigLabel(T20?.atributos?.[session.attributeKey]) ?? session.attributeKey;
  return "";
}

function helperContribution(p) {
  const explicit = num(p?.helpBonus) ?? num(p?.contribution);
  if (explicit !== null) return explicit;
  if (num(p?.total) === null) return null;
  try {
    const nat20Rule = safeSetting(SETTINGS.NAT20_RULE);
    const natural = Number.isInteger(p.natural) ? p.natural : null;
    return calculateHelpBonus(p.total, { natural, take10: Boolean(p.take10), ...(nat20Rule ? { nat20Rule } : {}) });
  } catch {
    return null;
  }
}

/** Critical verdicts require an automatic outcome (RAW 20/1), exactly like the chat card. */
function verdictFor({ success, isNat20, isNat1, autoOutcome, neutral }) {
  if (neutral || typeof success !== "boolean") {
    return { key: "recorded", cue: "recorded", cls: "is-recorded", label: L("FATECAST.Verdict.Recorded") };
  }
  if (success && isNat20 && autoOutcome) {
    return { key: "critSuccess", cue: "nat20", cls: "is-crit-success", label: L("FATECAST.Verdict.CriticalSuccess") };
  }
  if (success) return { key: "success", cue: "success", cls: "is-success", label: L("FATECAST.Verdict.Success") };
  if (isNat1 && autoOutcome) {
    return { key: "critFailure", cue: "nat1", cls: "is-crit-failure", label: L("FATECAST.Verdict.CriticalFailure") };
  }
  return { key: "failure", cue: "failure", cls: "is-failure", label: L("FATECAST.Verdict.Failure") };
}

function parseRollData(roll) {
  if (!roll) return null;
  if (typeof roll === "string") {
    try {
      return JSON.parse(roll);
    } catch {
      return null;
    }
  }
  return typeof roll.toJSON === "function" ? roll.toJSON() : roll;
}

/**
 * Normalizes a roll visual event. The authoritative participant snapshot carried by the event
 * (`evt.participant`) wins over loose top-level fields, so the die never falls back to "?"/"+0".
 * Accepts { sessionId, participantId, attemptId, roll|rollJson|rollJSON, rollerUserId, participant,
 * natural, total, baseModifier, helpBonus, situationalBonus, rollMode, take10, isNat20, isNat1, success }.
 */
function normalizeVisual(evt, { fallbackHelp = 0, session = null } = {}) {
  const p = evt.participant && typeof evt.participant === "object" ? evt.participant : {};
  const roll = evt.roll ?? evt.rollJson ?? evt.rollJSON ?? p.rollJSON ?? null;
  const rollData = parseRollData(roll);
  const rollMode = p.rollMode ?? evt.rollMode ?? session?.rollMode ?? "normal";
  const take10 = Boolean(p.take10 ?? evt.take10 ?? rollMode === "take10");
  let natural = Number.isInteger(evt.natural) ? evt.natural : Number.isInteger(p.natural) ? p.natural : extractNatural(rollData?.terms);
  if (take10 && natural === null) natural = 10;
  const total = num(evt.total) ?? num(p.total) ?? num(rollData?.total);
  const help = num(evt.helpBonus) ?? num(p.helpBonusApplied) ?? fallbackHelp ?? 0;
  const situational = num(evt.situationalBonus) ?? num(p.situationalBonus) ?? num(session?.situationalBonus) ?? 0;
  let base = num(evt.baseModifier) ?? num(p.baseModifier) ?? num(evt.modifier);
  if (base === null && total !== null && natural !== null) base = total - natural - help - situational;
  const attemptId = evt.attemptId ?? p.attemptId ?? null;
  const flag = (key) => (typeof evt[key] === "boolean" ? evt[key] : typeof p[key] === "boolean" ? p[key] : null);
  const success = flag("success");
  return {
    participantId: evt.participantId,
    attemptId,
    key: attemptId ? `a:${attemptId}` : `v:${evt.phase ?? ""}:${evt.revision ?? ""}:${total ?? ""}`,
    roll,
    rollerUserId: evt.rollerUserId ?? p.rolledByUserId ?? evt.userId ?? null,
    natural,
    total,
    base: base ?? 0,
    help,
    situational,
    rollMode: take10 ? "take10" : rollMode,
    take10,
    isNat20: !take10 && (flag("isNat20") ?? natural === 20),
    isNat1: !take10 && (flag("isNat1") ?? natural === 1),
    autoOutcome: flag("autoOutcome") === true,
    success,
  };
}

function freshState(sessionId = null) {
  return {
    sessionId,
    /** Last Opposed round seen, to drop the previous round's dice when a tiebreaker round opens. */
    opposedRound: null,
    minimized: false,
    seq: 0,
    /** Bumped whenever every in-flight visual must be invalidated (stage change, close, replacement). */
    epoch: 0,
    tokens: new Map(),
    aborts: new Map(),
    animating: new Set(),
    /** Participant whose hero sequence currently owns the stage (only the hero path locks it). */
    heroLock: null,
    seenVisuals: new Set(),
    submitting: null,
    submitTimer: null,
    gmPending: new Set(),
    revealed: new Map(),
    /** Participants revealed since the last stage paint: their verdict plays its one-shot entrance. */
    landing: new Set(),
    graceTimers: new Map(),
    lastVisual: new Map(),
    lastPhase: null,
    synced: false,
    disposed: false,
    /** A live DSN preview failed for this session: keep the native d20 instead of retrying every render. */
    dsnPreviewFailed: false,
    /** Personal Popup: hero currently on stage, and freshly revealed results still held on display. */
    focusId: null,
    resultHold: new Set(),
    holdTimers: new Map(),
  };
}

/** Invalidates every in-flight visual of this state (tokens, native dice timers, delays). */
function invalidateVisuals(st) {
  st.epoch += 1;
  for (const ctrl of st.aborts.values()) ctrl.abort();
  st.aborts.clear();
  st.tokens.clear();
  st.animating.clear();
  st.heroLock = null;
}

/** Monotonic id tying a stage's `.is-dsn-rolling` to the roll that set it. */
let dsnRollSeq = 0;

function disposeState(st) {
  st.disposed = true;
  invalidateVisuals(st);
  clearTimeout(st.submitTimer);
  st.submitTimer = null;
  for (const timer of st.graceTimers.values()) clearTimeout(timer);
  st.graceTimers.clear();
  for (const timer of st.holdTimers.values()) clearTimeout(timer);
  st.holdTimers.clear();
  st.resultHold.clear();
}

/** Participants a personal Popup must not leave yet: submitting, animating, unrevealed or held results. */
function heldParticipantIds(participants, st) {
  const held = new Set([...st.animating, ...st.resultHold]);
  if (st.submitting) held.add(st.submitting);
  for (const p of participants) {
    const key = participantKey(p);
    if (key !== null && st.revealed.get(p.id) !== key) held.add(p.id);
  }
  return held;
}

/* -------------------------------------------- */
/*  View model                                  */
/* -------------------------------------------- */

function resultOf(p, st) {
  const visual = st.lastVisual.get(p.id);
  if (num(p.total) !== null) {
    // Authoritative snapshot first: a rolled participant always shows its real breakdown.
    const take10 = Boolean(p.take10 ?? visual?.take10);
    return {
      key: participantKey(p),
      total: p.total,
      natural: Number.isInteger(p.natural) ? p.natural : (visual?.natural ?? (take10 ? 10 : null)),
      base: num(p.baseModifier) ?? visual?.base ?? null,
      help: num(p.helpBonusApplied) ?? visual?.help ?? 0,
      situational: num(p.situationalBonus) ?? visual?.situational ?? 0,
      rollMode: take10 ? "take10" : (p.rollMode ?? visual?.rollMode ?? "normal"),
      isNat20: Boolean(p.isNat20 ?? visual?.isNat20),
      isNat1: Boolean(p.isNat1 ?? visual?.isNat1),
      take10,
      autoOutcome: typeof p.autoOutcome === "boolean" ? p.autoOutcome : Boolean(visual?.autoOutcome),
      success: typeof p.success === "boolean" ? p.success : (visual?.success ?? null),
    };
  }
  if (visual && visual.total !== null) return { ...visual };
  return null;
}

function d20StateFor(result, neutral) {
  if (result.take10) return "take10";
  if (!neutral && result.isNat20) return "nat20";
  if (!neutral && result.isNat1) return "nat1";
  return "settled";
}

/** Grid dice show the natural face; the hero die settles on the final total (BG3 style). */
function d20For({ result, revealed, rolling, neutral, skipped, showTotal = false }) {
  if (skipped) return renderNativeD20Html({ value: "—" });
  if (revealed && result) {
    const value = showTotal ? result.total : result.take10 ? 10 : (result.natural ?? "?");
    return renderNativeD20Html({ value, state: d20StateFor(result, neutral) });
  }
  return renderNativeD20Html({ value: rolling ? "…" : "20", state: rolling ? "waiting" : "idle" });
}

function statusOf(p, { revealed, rolling }) {
  if (isSkipped(p)) return { cls: "is-skipped", label: L("FATECAST.Popup.Status.Skipped") };
  if (revealed) return { cls: "is-rolled", label: L("FATECAST.Popup.Status.Rolled") };
  if (rolling) return { cls: "is-rolling", label: L("FATECAST.Popup.Status.Rolling") };
  return { cls: "is-pending", label: L("FATECAST.Popup.Status.Pending") };
}

function situationalMedal(value) {
  if (!num(value)) return null;
  return {
    key: "situational",
    cls: value > 0 ? "is-bonus" : "is-penalty",
    icon: value > 0 ? "fa-arrow-trend-up" : "fa-arrow-trend-down",
    label: L(value > 0 ? "FATECAST.Popup.Medal.Bonus" : "FATECAST.Popup.Medal.Penalty"),
    valueText: signed(value),
  };
}

function rollModeMedal(rollMode) {
  const entry = ROLL_MODE_MEDALS[rollMode];
  if (!entry) return null;
  return { key: "mode", cls: `is-mode is-mode-${rollMode}`, icon: entry.icon, label: L(entry.label), valueText: "" };
}

/** Opposed verdict per side once both results are on stage. */
function opposedVerdict(result) {
  if (result === "winner") return { key: "opposedWin", cue: "success", cls: "is-success", label: L("FATECAST.Opposed.Winner") };
  if (result === "loser") return { key: "opposedLoss", cue: "failure", cls: "is-failure", label: L("FATECAST.Opposed.Loser") };
  if (result === "tie") return { key: "opposedTie", cue: "recorded", cls: "is-recorded", label: L("FATECAST.Verdict.Tie") };
  return null;
}

function buildView(session, st) {
  const gm = isGM();
  const mode = session.mode ?? CHECK_MODES.INDIVIDUAL;
  const opposedState = describeOpposedSession(session);
  const rawParticipants = Array.isArray(session.participants) ? session.participants : [];
  // Opposed: Side A always renders first, then Side B (the VS badge sits between them).
  const participants = opposedState
    ? [...rawParticipants].sort((a, b) => (opposedSideOf(opposedState, a.id) ?? "z").localeCompare(opposedSideOf(opposedState, b.id) ?? "z"))
    : rawParticipants;
  const secret = Boolean(session.hiddenDc) && !gm;
  const dc = secret ? null : num(session.dc);
  const neutral = secret || dc === null;
  const isHelpMode = mode === CHECK_MODES.HELP;
  const helpPhase1 = isHelpMode && session.phase === SESSION_PHASES.AWAITING_HELPERS;
  const helpers = isHelpMode ? participants.filter(isHelper) : [];
  const leader = isHelpMode ? (participants.find((p) => !isHelper(p)) ?? null) : null;
  const sessionRollMode = typeof session.rollMode === "string" ? session.rollMode : "normal";
  const sessionSituational = num(session.situationalBonus) ?? 0;
  const take10Session = sessionRollMode === "take10";

  // Multi-PJ Individual: each player gets a single-hero Popup for their own character(s).
  const personal = !gm && isPersonalIndividualSession(session);
  let layout = "grid";
  let heroParticipant = null;
  if (personal) {
    layout = "hero";
    heroParticipant = selectFocusedParticipant(session, {
      owns: ownsParticipant,
      stickyId: st.focusId,
      holdIds: heldParticipantIds(participants, st),
    });
  } else if (isHelpMode) {
    layout = helpPhase1 ? "help" : "hero";
    heroParticipant = helpPhase1 ? null : leader;
  } else if (mode === CHECK_MODES.INDIVIDUAL && participants.length <= 1) {
    layout = "hero";
    heroParticipant = participants[0] ?? null;
  }
  if (layout === "hero" && !heroParticipant) layout = "grid";

  const ctaLabelFor = (busy) => L(busy ? "FATECAST.Popup.Rolling" : take10Session ? "FATECAST.Popup.Take10Action" : "FATECAST.Popup.Roll");
  const ctaIcon = take10Session ? "fa-hand-holding" : "fa-dice-d20";

  const cardFor = (p, { showTotal = false } = {}) => {
    const result = resultOf(p, st);
    const revealed = Boolean(result) && st.revealed.get(p.id) === result.key;
    const rolling = !revealed && (st.animating.has(p.id) || st.submitting === p.id || Boolean(result) || ROLLING_STATUSES.has(p.status));
    const status = statusOf(p, { revealed, rolling });
    const rollable = canUserRoll(p, session);
    const helper = isHelper(p);
    // Helpers roll against the public Help DC, but a hidden-DC audience still gets the strict
    // neutral policy: no crit styling, no success/failure cues, only a "Recorded" verdict.
    const cardNeutral = helper ? secret : neutral;
    const contribution = helper && revealed ? helperContribution(p) : null;
    let verdict = null;
    if (revealed && (!helper || secret)) verdict = verdictFor({ ...result, neutral: cardNeutral });
    let cue = verdict?.cue ?? null;
    if (helper && !secret && contribution !== null) cue = contribution > 0 ? "success" : "failure";
    const modifier = revealed && result.base !== null ? result.base : modifierOf(p);
    const busy = st.submitting === p.id || st.animating.has(p.id);
    return {
      id: p.id,
      name: p.name ?? "",
      img: portraitOf(p),
      modifier,
      modifierText: signed(modifier),
      result,
      revealed,
      rolling,
      statusCls: status.cls,
      statusLabel: status.label,
      totalText: revealed ? String(result.total) : "",
      verdict,
      contribution,
      contributionText: contribution === null ? "" : F("FATECAST.Popup.Help.Contribution", { bonus: contribution }),
      contributionCls: secret ? "is-neutral" : contribution > 0 ? "is-success" : "is-failure",
      cue,
      showCrit: !cardNeutral,
      d20Html: d20For({ result, revealed, rolling, neutral: cardNeutral, skipped: isSkipped(p), showTotal }),
      canRoll: rollable && !st.submitting && !st.animating.has(p.id),
      showRoll: rollable,
      ctaLabel: ctaLabelFor(busy),
      ctaIcon,
      canGm: gm && isPending(p) && isParticipantRollable(session, p),
      pending: isPending(p),
      landing: revealed && st.landing.has(p.id),
      side: opposedSideOf(opposedState, p.id),
      opposedCls: "",
    };
  };

  const cards = layout === "hero" ? [] : (layout === "help" ? helpers : participants).map((p) => cardFor(p));
  const helperCards = isHelpMode ? helpers.map((p) => cardFor(p)) : [];

  let opposed = null;
  if (opposedState) {
    // The winner is only announced once both dice are on stage (no spoiler mid-animation).
    const onStage = cards.length > 0 && cards.every((c) => c.revealed || isSkipped(participants.find((p) => p.id === c.id)));
    const announce = opposedState.decided && onStage;
    for (const [index, card] of cards.entries()) {
      card.sideLabel = L(card.side === "b" ? "FATECAST.Opposed.SideB" : "FATECAST.Opposed.SideA");
      card.vsAfter = index === 0 && cards.length > 1;
      const result = announce ? opposedResultOf(opposedState, card.id) : null;
      card.opposedCls = result ? `is-opposed-${result}` : "";
      if (result) {
        card.verdict = opposedVerdict(result);
        card.cue = card.verdict.cue;
      }
    }
    const winnerCard = cards.find((c) => c.id === opposedState.winnerId) ?? null;
    let resultText = "";
    if (announce) {
      resultText = opposedState.winner === "tie"
        ? L("FATECAST.Opposed.TieResult")
        : F("FATECAST.Opposed.WinnerResult", { name: winnerCard?.name ?? "" });
    }
    opposed = {
      roundText: F("FATECAST.Opposed.Round", { round: opposedState.round }),
      vsLabel: L("FATECAST.Opposed.Vs"),
      awaitingTiebreaker: opposedState.awaitingTiebreaker && onStage,
      tieNotice: L("FATECAST.Opposed.TieNotice"),
      resultText,
      reasonText: announce && opposedState.reasonKey ? L(opposedState.reasonKey) : "",
    };
  }

  const contributions = new Map(helpers.map((h) => [h.id, helperContribution(h) ?? 0]));
  const revealedHelp = helperCards.reduce((sum, c) => sum + (c.revealed ? contributions.get(c.id) : 0), 0);
  const fullHelp = num(session.helpBonusTotal) ?? [...contributions.values()].reduce((a, b) => a + b, 0);
  const helpTotal = helpPhase1 ? revealedHelp : fullHelp;

  const checkLabel = resolveCheckLabel(session);

  // Session-wide GM-defined modifiers, shown read-only on every layout.
  const sessionMedals = [situationalMedal(sessionSituational), rollModeMedal(sessionRollMode)].filter(Boolean);

  let hero = null;
  if (layout === "hero") {
    const card = cardFor(heroParticipant, { showTotal: true });
    const result = card.revealed ? card.result : null;
    const help = result ? result.help : isHelpMode ? helpTotal : 0;
    const situational = result ? result.situational : sessionSituational;
    const rollMode = result ? result.rollMode : sessionRollMode;
    const helpNames = helperCards
      .filter((c) => contributions.get(c.id) > 0)
      .map((c) => `${c.name} ${signed(contributions.get(c.id))}`)
      .join(" · ");
    const medals = [
      {
        key: "base",
        cls: "is-base",
        icon: "fa-scroll",
        label: checkLabel || L("FATECAST.Popup.Badge.Modifier"),
        valueText: card.modifierText,
      },
      help
        ? { key: "help", cls: "is-help", icon: "fa-handshake-angle", label: L("FATECAST.Popup.Medal.Help"), valueText: signed(help), tooltip: helpNames }
        : null,
      situationalMedal(situational),
      rollModeMedal(rollMode),
    ].filter(Boolean);
    const busy = st.submitting === card.id || st.animating.has(card.id);
    let naturalLabel = "";
    let naturalText = "";
    if (result) {
      naturalLabel = L(result.take10 ? "FATECAST.Popup.RollMode.Take10" : "FATECAST.Popup.Medal.Natural");
      naturalText = result.take10 ? "" : String(result.natural ?? "?");
    }
    hero = {
      ...card,
      rollable: card.showRoll && !card.revealed,
      busy,
      medals,
      hasHelp: isHelpMode,
      naturalLabel,
      naturalText,
      showNatural: Boolean(result),
    };
  }

  // Focus participant drives the status line and the GM bar.
  const pool = layout === "hero" ? [heroParticipant] : layout === "help" ? helpers : participants;
  const pendingPool = pool.filter(isPending);
  const focus =
    pendingPool.find((p) => !gm && ownsParticipant(p)) ?? pendingPool.find((p) => canUserRoll(p, session)) ?? pendingPool[0] ?? null;
  const focusRollable = focus ? canUserRoll(focus, session) : false;
  const focusActionable = Boolean(focus) && isParticipantRollable(session, focus);

  const { done, total: progressTotal } = scopedProgress(session, { isGM: gm, owns: ownsParticipant });
  const progressText = F("FATECAST.Popup.Progress", { done, total: progressTotal });

  let groupSummary = null;
  if (!secret && session.groupSummary && !isHelpMode) {
    const gs = session.groupSummary;
    const result = typeof gs.groupSuccess === "boolean" ? verdictFor({ success: gs.groupSuccess, neutral: false }) : null;
    groupSummary = {
      passedText: F("FATECAST.Popup.Group.Passed", { count: gs.passed ?? 0 }),
      failedText: F("FATECAST.Popup.Group.Failed", { count: gs.failed ?? 0 }),
      pendingText: F("FATECAST.Popup.Group.Pending", { count: gs.pending ?? 0 }),
      result,
    };
  }

  let dcBadge;
  if (layout === "help") dcBadge = { kind: "dc", value: String(HELP_BASE_DC) };
  else if (secret) dcBadge = { kind: "sealed", sealed: true, value: "??" };
  else if (dc === null) dcBadge = { kind: "open", open: true, value: L("FATECAST.Popup.Badge.Open") };
  else dcBadge = { kind: "dc", value: String(dc) };
  dcBadge.label = L("FATECAST.Popup.DifficultyClass");

  const title = session.title || checkLabel || L("FATECAST.Title");
  const header = {
    title,
    checkLabel: session.title && checkLabel ? checkLabel : "",
    modeLabel: L(MODE_LABELS[mode] ?? MODE_LABELS[CHECK_MODES.INDIVIDUAL]),
    phaseLabel: isHelpMode
      ? L(helpPhase1 ? "FATECAST.Popup.Help.Phase1" : "FATECAST.Popup.Help.Phase2")
      : (opposed?.roundText ?? ""),
    progressText,
    minimized: st.minimized,
    toggleLabel: L(st.minimized ? "FATECAST.Popup.Restore" : "FATECAST.Popup.Minimize"),
    toggleIcon: st.minimized ? "fa-window-maximize" : "fa-window-minimize",
    closeLabel: L("FATECAST.Popup.Close"),
    dcBadge,
    portrait: heroParticipant && layout === "hero" ? { img: portraitOf(heroParticipant), name: heroParticipant.name ?? "" } : null,
  };

  const stage = {
    layout,
    isHero: layout === "hero",
    isHelp: layout === "help",
    isGrid: layout !== "hero",
    checkLabel,
    hero,
    cards,
    sessionMedals: layout === "hero" ? [] : sessionMedals,
    groupSummary,
    helpTotalText: signed(helpTotal),
    helpDcText: F("FATECAST.Popup.Help.HelperDc", { dc: HELP_BASE_DC }),
    leader: layout === "help" && leader ? { name: leader.name ?? "", img: portraitOf(leader), modifierText: signed(modifierOf(leader)) } : null,
    noHelpers: layout === "help" && helpers.length === 0,
    opposed,
    isOpposed: Boolean(opposed),
    // Stamped on every control so a click always names the round it was rendered for.
    opposedRound: opposedState?.round ?? "",
  };

  let waitingText;
  if (focus && focusRollable && !gm) waitingText = F("FATECAST.Popup.YourTurn", { name: focus.name ?? "" });
  else if (focus) waitingText = F("FATECAST.Popup.Waiting", { name: focus.name ?? "" });
  else waitingText = L(done >= progressTotal && progressTotal ? "FATECAST.Popup.Complete" : "FATECAST.Popup.Spectating");
  const controls = { waitingText, yourTurn: Boolean(focus && focusRollable && !gm) };

  const gmbar = {
    focusId: focus?.id ?? "",
    canSkip: focusActionable,
    canRollFor: focusActionable,
    showAdvance: helpPhase1,
    helpersDone: helpPhase1 && helpers.every((h) => !isPending(h)),
    showOpposedTiebreak: Boolean(opposedState?.awaitingTiebreaker),
    // The outcome is not announced while any roll of the session is still tumbling.
    tiebreakLocked: isRevealPending(session, st),
    opposedRound: opposedState?.round ?? null,
    sideAName: opposedState ? (participants.find((p) => p.id === opposedState.sideAId)?.name ?? "") : "",
    sideBName: opposedState ? (participants.find((p) => p.id === opposedState.sideBId)?.name ?? "") : "",
  };

  const landingIds = [...(hero?.landing ? [hero.id] : []), ...cards.filter((c) => c.landing).map((c) => c.id)];

  return {
    layout,
    personal,
    heroId: heroParticipant?.id ?? null,
    focusId: focus?.id ?? null,
    helpTotal,
    isHelpMode,
    neutral,
    landingIds,
    header,
    stage,
    controls,
    gmbar,
  };
}

// `landing` only gates a one-shot entrance animation; it must never force a re-render by itself.
const signatureReplacer = (key, value) => (key === "landing" ? undefined : value);

/** A roll of this session is still animating here (Popup stage or held Chat reveal). */
function isRevealPending(session, st) {
  return Boolean(st.heroLock) || st.animating.size > 0 || revealGate.hasHeldForSession(session?.sessionId);
}

function partSignature(partId, view) {
  if (!view) return "";
  return JSON.stringify(view[partId] ?? null, signatureReplacer);
}

/* -------------------------------------------- */
/*  Application                                 */
/* -------------------------------------------- */

export class FatecastRollPopup extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "fatecast-roll-popup-{id}",
    classes: ["fatecast", "fatecast-popup", "fc-chromeless"],
    tag: "section",
    // The framed window keeps ApplicationV2 positioning/lifecycle intact; its native header is
    // hidden via CSS and replaced by the ornate header part (custom drag handle + close).
    window: {
      title: "FATECAST.Title",
      icon: "fa-solid fa-dice-d20",
      resizable: false,
      minimizable: false,
    },
    position: { width: LAYOUT_WIDTH.hero, height: "auto" },
    actions: {
      roll: FatecastRollPopup.#onRoll,
      toggleMinimize: FatecastRollPopup.#onToggleMinimize,
      closeLocal: FatecastRollPopup.#onCloseLocal,
      gmSkip: FatecastRollPopup.#onGmSkip,
      gmRollFor: FatecastRollPopup.#onGmRollFor,
      gmAdvanceHelp: FatecastRollPopup.#onGmAdvanceHelp,
      gmNextOpposedRound: FatecastRollPopup.#onGmNextOpposedRound,
      gmResolveOpposedTie: FatecastRollPopup.#onGmResolveOpposedTie,
      gmCloseAll: FatecastRollPopup.#onGmCloseAll,
    },
  };

  static PARTS = {
    header: { template: `modules/${MODULE_ID}/templates/popup-header.hbs` },
    stage: { template: `modules/${MODULE_ID}/templates/roll-popup.hbs` },
    controls: { template: `modules/${MODULE_ID}/templates/popup-controls.hbs` },
    gmbar: { template: `modules/${MODULE_ID}/templates/popup-gmbar.hbs` },
  };

  /** Latest audience-projected session (already stripped of secrets by the GM). */
  session = null;

  /** Per-session local UI state. */
  fcState = freshState();

  #view = null;
  #signatures = {};
  #programmaticClose = false;
  #closed = false;
  #everRendered = false;
  #mountedStageKey = null;
  /** Scopes this popup's Dice So Nice! confinements. */
  #dsnOwner = Symbol("fatecast-popup-dsn");
  /** Live 3D d20 on the hero altar while the hero roll is pending: { handle, container, participantId, st, ready }. */
  #dsnPreview = null;

  get sessionId() {
    return this.fcState.sessionId;
  }

  /* ---------- Rendering ---------- */

  _configureRenderParts(options) {
    const parts = super._configureRenderParts(options);
    if (!isGM()) delete parts.gmbar;
    return parts;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    if (this.session) this.#view = buildView(this.session, this.fcState);
    return Object.assign(context, { isGM: isGM() });
  }

  async _preparePartContext(partId, context, options) {
    const ctx = await super._preparePartContext(partId, context, options);
    return Object.assign(ctx, this.#view?.[partId] ?? {});
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const el = this.element;
    if (!el) return;
    const native = safeSetting(SETTINGS.THEME) === THEMES.NATIVE;
    el.classList.toggle("fatecast-theme-native", native);
    el.classList.toggle("fatecast-theme-dark-fantasy", !native);
    el.classList.toggle("fc-reduced-motion", prefersReducedMotion());
    el.classList.toggle("is-minimized", this.fcState.minimized);
    for (const layout of Object.keys(LAYOUT_WIDTH)) {
      el.classList.toggle(`fc-layout-${layout}`, this.#view?.layout === layout);
    }
    this.#bindDragHandle();
    this.#syncDsnPreview();
  }

  async _preClose(options) {
    this.#destroyDsnPreview();
    this.#releaseDsnStage();
    await super._preClose?.(options);
  }

  _onClose(options) {
    super._onClose(options);
    this.#closed = true;
    this.#destroyDsnPreview();
    this.#releaseDsnStage();
    if (!this.#programmaticClose && this.fcState.sessionId) dismissedSessionId = this.fcState.sessionId;
    disposeState(this.fcState);
    this.#flushCompletions();
    if (popup === this) popup = null;
  }

  /** A minimized window has no altar to show: the live preview goes right away. */
  async minimize(...args) {
    this.#destroyDsnPreview();
    return super.minimize(...args);
  }

  /** True once this window started closing; a closed popup is never re-rendered or reused. */
  get isClosed() {
    return this.#closed;
  }

  async closeQuietly() {
    this.#programmaticClose = true;
    this.#closed = true;
    this.#destroyDsnPreview();
    this.#releaseDsnStage();
    disposeState(this.fcState);
    this.#flushCompletions();
    try {
      await this.close({ animate: false });
    } catch {
      // already closed
    }
  }

  /** Drags the window by the ornate header (the native Foundry header is hidden). */
  #bindDragHandle() {
    const handle = this.element?.querySelector("[data-fc-drag]");
    if (!handle || handle.dataset.fcBound) return;
    handle.dataset.fcBound = "1";
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.target.closest("button, a, input, select")) return;
      const { left, top } = this.position ?? {};
      if (!Number.isFinite(left) || !Number.isFinite(top)) return;
      event.preventDefault();
      const origin = { x: event.clientX, y: event.clientY, left, top };
      let frame = null;
      let last = null;
      const move = (e) => {
        last = e;
        frame ??= requestAnimationFrame(() => {
          frame = null;
          if (!last || this.#closed || !this.rendered) return;
          this.setPosition({ left: origin.left + last.clientX - origin.x, top: origin.top + last.clientY - origin.y });
          const rollingStage = this.element?.querySelector("[data-fc-dsn-stage].is-dsn-rolling");
          if (rollingStage) updateDsnConfinement(this.#dsnOwner, rollingStage, this.element);
        });
      };
      const end = (e) => {
        handle.releasePointerCapture?.(e.pointerId);
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        handle.classList.remove("is-dragging");
      };
      handle.setPointerCapture?.(event.pointerId);
      handle.classList.add("is-dragging");
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    });
  }

  #targetWidth() {
    const layout = this.#view?.layout;
    const width = this.fcState.minimized ? MINIMIZED_WIDTH : (LAYOUT_WIDTH[layout] ?? LAYOUT_WIDTH.hero);
    const viewport = Number(globalThis.innerWidth);
    if (!Number.isFinite(viewport) || viewport <= 0) return width;
    return Math.max(Math.min(MINIMIZED_WIDTH, viewport), Math.min(width, viewport - VIEWPORT_MARGIN));
  }

  #syncPosition() {
    if (!this.rendered || this.#closed || !this.#view) return;
    const width = this.#targetWidth();
    if (this.position?.width !== width) this.setPosition({ width, height: "auto" });
  }

  #participant(pid) {
    return this.session?.participants?.find((p) => p.id === pid) ?? null;
  }

  /**
   * Re-renders only the parts whose view model changed. A hero sequence locks the stage
   * (re-rendering would reset its CSS animations); grid stages keep re-rendering and
   * in-flight cards are carried over so each card animates independently.
   * When the stage itself changes (layout / Help phase / hero), in-flight visuals are
   * superseded and the stage is re-rendered immediately.
   */
  async #refresh({ forceParts = [], fresh = null } = {}) {
    const st = this.fcState;
    if (!this.session || this.#closed || st.disposed) return;
    let view = buildView(this.session, st);
    const stageKey = `${view.layout}|${view.heroId ?? ""}`;
    const stageChanged = this.#mountedStageKey !== null && stageKey !== this.#mountedStageKey;
    if (stageChanged && (st.animating.size || st.heroLock)) {
      this.#supersedeVisuals();
      view = buildView(this.session, st);
    }
    this.#view = view;
    st.focusId = view.personal ? view.heroId : null;

    if (!this.#everRendered) {
      this.#everRendered = true;
      for (const partId of PART_IDS) this.#signatures[partId] = partSignature(partId, view);
      this.#mountedStageKey = stageKey;
      await this.render({ force: true, position: { width: this.#targetWidth() } });
      this.#markPainted(st);
      // Catch up on anything that changed while the first render was in flight.
      if (this.rendered && !this.#closed) await this.#refresh();
      return;
    }
    // Closing, closed, or first render still in flight: never force-(re)open the window.
    if (!this.rendered) return;

    const parts = [];
    for (const partId of PART_IDS) {
      if (partId === "gmbar" && !isGM()) continue;
      const sig = partSignature(partId, view);
      const forced = forceParts.includes(partId) || (partId === "stage" && stageChanged);
      if (sig === this.#signatures[partId] && !forced) continue;
      if (partId === "stage" && st.heroLock && !forced) continue;
      this.#signatures[partId] = sig;
      parts.push(partId);
    }
    if (parts.length) {
      const withStage = parts.includes("stage");
      const inflight = withStage ? this.#captureInflightCards(fresh) : null;
      const previousStage = withStage ? this.element?.querySelector?.("[data-fc-dsn-stage]") : null;
      await this.render({ parts });
      if (this.#closed || this.fcState !== st) return;
      if (withStage) {
        // A replaced hero altar must not keep confining the dice to a detached stage.
        if (previousStage && !previousStage.isConnected) this.#releaseDsnStage();
        this.#mountedStageKey = stageKey;
        this.#restoreInflightCards(inflight);
        this.#markPainted(st);
      }
    }
    this.#syncPosition();
  }

  /** Entrance animations already painted (per the render-time view) must not replay on later re-renders. */
  #markPainted(st) {
    for (const pid of this.#view?.landingIds ?? []) st.landing.delete(pid);
  }

  /** `fresh` is a participant just claimed for a visual: it gets a newly rendered card, not the old one. */
  #captureInflightCards(fresh = null) {
    const st = this.fcState;
    const map = new Map();
    const root = this.element;
    if (!root || st.heroLock) return map;
    for (const pid of st.animating) {
      if (pid === fresh) continue;
      const el = root.querySelector(`[data-fc-card="${cssEscape(pid)}"]`);
      if (el) map.set(pid, el);
    }
    return map;
  }

  #restoreInflightCards(inflight) {
    if (!inflight?.size) return;
    const root = this.element;
    for (const [pid, previous] of inflight) {
      if (!this.fcState.animating.has(pid)) continue;
      const fresh = root?.querySelector(`[data-fc-card="${cssEscape(pid)}"]`);
      if (fresh && fresh !== previous) fresh.replaceWith(previous);
    }
  }

  /** Cancels every in-flight visual and reveals whatever result each one was animating. */
  #supersedeVisuals() {
    const st = this.fcState;
    const pids = [...st.animating];
    invalidateVisuals(st);
    this.#releaseDsnStage();
    for (const pid of pids) {
      this.#flushCompletions({ participantId: pid });
      const current = this.#participant(pid);
      const visual = st.lastVisual.get(pid);
      if (participantKey(current) !== null) st.revealed.set(pid, participantKey(current));
      else if (visual && visual.total !== null) st.revealed.set(pid, visual.key);
      else continue;
      st.landing.add(pid);
    }
  }

  /* ---------- Session sync ---------- */

  async applySession(projected, { minimized = false } = {}) {
    if (this.#closed) return;
    const isNew = this.fcState.sessionId !== projected.sessionId;
    if (isNew) {
      this.#destroyDsnPreview();
      this.#releaseDsnStage();
      disposeState(this.fcState);
      this.#flushCompletions();
      this.fcState = freshState(projected.sessionId);
      this.fcState.minimized = minimized;
      this.#signatures = {};
    }
    const st = this.fcState;
    const previousPhase = st.lastPhase;
    this.session = projected;
    st.lastPhase = projected.phase ?? null;

    const participants = Array.isArray(projected.participants) ? projected.participants : [];
    // A new opposed round resets both sides: forget the previous round's dice on stage.
    if (projected.mode === CHECK_MODES.OPPOSED) {
      const round = num(projected.opposedRound);
      if (st.opposedRound != null && round !== st.opposedRound) {
        for (const p of participants) {
          if (num(p.total) !== null) continue;
          st.lastVisual.delete(p.id);
          st.revealed.delete(p.id);
        }
      }
      st.opposedRound = round;
    }
    if (st.submitting) {
      const submitted = participants.find((p) => p.id === st.submitting);
      if (!submitted || !isPending(submitted)) this.#clearSubmitting();
    }
    this.#scheduleReveals(participants, !st.synced);
    const firstSync = !st.synced;
    st.synced = true;

    await this.#refresh();
    if (this.#closed || this.fcState !== st) return;

    if (firstSync) playSfx("open");
    else if (
      projected.mode === CHECK_MODES.HELP &&
      previousPhase === SESSION_PHASES.AWAITING_HELPERS &&
      projected.phase === SESSION_PHASES.AWAITING_ROLLS
    ) {
      playSfx("helpLock");
    }
  }

  #scheduleReveals(participants, immediate) {
    const st = this.fcState;
    for (const p of participants) {
      const key = participantKey(p);
      if (key === null || st.revealed.get(p.id) === key || st.animating.has(p.id)) continue;
      const visual = st.lastVisual.get(p.id);
      const alreadyShown = Boolean(visual) && st.revealed.get(p.id) === visual.key && matchesVisual(p, visual);
      if (immediate || alreadyShown) {
        // First sync, or the visual already revealed this exact attempt: adopt its authoritative identity.
        clearTimeout(st.graceTimers.get(p.id));
        st.graceTimers.delete(p.id);
        st.revealed.set(p.id, key);
        continue;
      }
      if (st.graceTimers.has(p.id)) continue;
      // Hold the result briefly so a matching roll visual can animate it first.
      const timer = setTimeout(() => {
        st.graceTimers.delete(p.id);
        if (this.fcState !== st || st.disposed || this.#closed || st.animating.has(p.id)) return;
        const currentKey = participantKey(this.#participant(p.id));
        if (currentKey === null) return;
        st.revealed.set(p.id, currentKey);
        st.landing.add(p.id);
        this.#holdResult(st, p.id);
        this.#refresh().catch((err) => console.error(`${MODULE_ID} | popup refresh failed`, err));
      }, VISUAL_GRACE_MS);
      st.graceTimers.set(p.id, timer);
    }
  }

  #clearSubmitting() {
    clearTimeout(this.fcState.submitTimer);
    this.fcState.submitTimer = null;
    this.fcState.submitting = null;
  }

  /* ---------- Roll visuals ---------- */

  /**
   * Claims and plays one roll visual. Resolves `false` only when the event was not claimed
   * (closed popup, other session, malformed); once claimed (including duplicates of an
   * already-claimed attempt) it resolves `true`, even if later superseded or closed.
   * A claimed event's optional `evt.onComplete` runs exactly once, when its reveal lands or is
   * cancelled, superseded, closed or fails; an unclaimed event never calls it.
   * Optional `evt.isCurrent()` discards stale work (claimed, nothing animates); optional
   * `evt.onBeginPlayback()` runs right before the dice animate and aborts them when `false`.
   */
  async playVisual(evt) {
    const st = this.fcState;
    if (this.#closed || st.disposed || !this.rendered || !this.session) return false;
    if (!evt?.participantId || evt.sessionId !== st.sessionId) return false;
    const complete = this.#trackCompletion(evt.onComplete, evt.participantId);
    try {
      // Stale work (newer attempt or round, torn down): consumed without touching the
      // participant's active stage, and never handed back as an unclaimed visual.
      if (!this.#isVisualCurrent(evt)) return true;
      const identity = visualIdentity(evt);
      if (st.seenVisuals.has(identity)) return true;
      st.seenVisuals.add(identity);
      if (st.seenVisuals.size > SEEN_VISUALS_MAX) st.seenVisuals.delete(st.seenVisuals.values().next().value);
      // Opened after the roll (first sync already revealed it): show the settled result, never replay.
      const current = this.#participant(evt.participantId);
      const settledKey = participantKey(current);
      if (evt.attemptId && current?.attemptId === evt.attemptId && settledKey && st.revealed.get(current.id) === settledKey) {
        return true;
      }
      // A newer attempt supersedes this participant's previous visual: never leave its Chat
      // reveal waiting on a stale (possibly still awaiting 3D dice) sequence.
      this.#flushCompletions({ participantId: evt.participantId, except: complete });
      try {
        await this.#runVisual(evt, st);
      } catch (err) {
        console.error(`${MODULE_ID} | roll visual failed`, err);
      }
      return true;
    } finally {
      complete();
    }
  }

  /**
   * The event still targets the latest attempt and round of the mounted session, and its
   * optional `evt.isCurrent()` (the orchestrator's authority) agrees.
   */
  #isVisualCurrent(evt) {
    if (typeof evt.isCurrent === "function" && !evt.isCurrent()) return false;
    const current = this.#participant(evt.participantId);
    if (evt.attemptId && current && current.attemptId !== evt.attemptId) return false;
    if (evt.session?.mode === CHECK_MODES.OPPOSED && this.session?.mode === CHECK_MODES.OPPOSED) {
      if (revealRound(evt.session) !== revealRound(this.session)) return false;
    }
    return true;
  }

  /** Repaints the reveal-dependent controls (RevealGate change listener). */
  refreshRevealState() {
    if (this.#closed || this.fcState.disposed || !this.rendered) return;
    this.#refresh().catch((err) => console.error(`${MODULE_ID} | popup refresh failed`, err));
  }

  /** In-flight `onComplete` callbacks -> participantId, flushed when superseded or the popup closes. */
  #completions = new Map();

  /**
   * Wraps `callback` so it runs at most once: on completion, or when its visual is superseded,
   * its session replaced, or the popup closes.
   */
  #trackCompletion(callback, participantId = null) {
    if (typeof callback !== "function") return () => {};
    const complete = () => {
      if (!this.#completions.delete(complete)) return;
      try {
        callback();
      } catch (err) {
        console.error(`${MODULE_ID} | roll visual completion failed`, err);
      }
    };
    this.#completions.set(complete, participantId);
    return complete;
  }

  /** Runs pending completions (all, or one participant's except `except`). */
  #flushCompletions({ participantId = null, except = null } = {}) {
    for (const [complete, pid] of [...this.#completions]) {
      if (complete === except || (participantId !== null && pid !== participantId)) continue;
      complete();
    }
  }

  async #runVisual(evt, st) {
    const pid = evt.participantId;
    const view = buildView(this.session, st);
    const isHero = view.layout === "hero" && view.heroId === pid;
    const data = normalizeVisual(evt, { fallbackHelp: isHero && view.isHelpMode ? view.helpTotal : 0, session: this.session });
    const secret = Boolean(this.session.hiddenDc) && !isGM();
    const neutral = isHelper(this.#participant(pid)) ? secret : view.neutral;
    if (view.neutral) data.success = null;
    const showCrit = !neutral;
    const onStage = isHero || (view.layout !== "hero" && view.stage.cards.some((c) => c.id === pid));

    clearTimeout(st.graceTimers.get(pid));
    st.graceTimers.delete(pid);
    if (st.submitting === pid) this.#clearSubmitting();
    st.lastVisual.set(pid, data);

    // Supersede any previous visual of this participant.
    st.aborts.get(pid)?.abort();
    st.animating.delete(pid);
    if (st.heroLock === pid) st.heroLock = null;
    const token = ++st.seq;
    const epoch = st.epoch;
    const abort = new AbortController();
    st.tokens.set(pid, token);
    st.aborts.set(pid, abort);
    const isStale = () =>
      this.#closed || st.disposed || this.fcState !== st || st.epoch !== epoch || st.tokens.get(pid) !== token || !this.rendered;

    if (!onStage) {
      // Not on the mounted stage (e.g. a late helper roll after the Help lock): record it only.
      this.#finishVisual(st, pid, data, token);
      await this.#refresh();
      return;
    }

    // Claim the target before yielding to render, so concurrent refreshes treat it as in flight.
    st.animating.add(pid);
    if (isHero) st.heroLock = pid;
    st.revealed.delete(pid);
    let completed = false;
    try {
      await this.#refresh({ forceParts: ["stage"], fresh: pid });
      if (isStale()) return;

      // The mounted stage must actually show this participant before animating it.
      const stageEl = this.element?.querySelector("[data-fc-stage]");
      const target = isHero
        ? stageEl?.querySelector(`[data-fc-hero="${cssEscape(pid)}"]`)
        : stageEl?.querySelector(`[data-fc-card="${cssEscape(pid)}"]`);
      if (!target || (isHero && this.#view?.heroId !== pid)) return;
      // Revalidated after the render, then the Chat hold starts playing right as the dice move.
      if (!this.#isVisualCurrent(evt)) return;
      if (typeof evt.onBeginPlayback === "function" && !evt.onBeginPlayback()) return;

      const ctx = { isStale, showCrit, signal: abort.signal };
      completed = isHero ? await this.#animateHero(target, data, ctx) : await this.#animateCard(target, data, ctx);
    } finally {
      // Always settle from the authoritative snapshot, even if the animation or a render failed.
      const owned = this.fcState === st && st.tokens.get(pid) === token;
      this.#finishVisual(st, pid, data, token);
      if (owned && !this.#closed && !st.disposed) {
        await this.#refresh({ forceParts: ["stage"] }).catch((err) => console.error(`${MODULE_ID} | popup refresh failed`, err));
      }
    }
    if (!completed || isStale()) return;

    const card = isHero ? this.#view?.stage.hero : this.#view?.stage.cards.find((c) => c.id === pid);
    if (card?.revealed && card.cue) {
      const volume = isHero ? 0.7 : card.contribution !== null ? 0.4 : 0.45;
      playSfx(card.cue, { volume });
    }
  }

  /** Ends a visual (if still current) and reconciles it with the latest projected result. */
  #finishVisual(st, pid, data, token) {
    if (this.fcState !== st || st.tokens.get(pid) !== token) return;
    st.animating.delete(pid);
    st.aborts.delete(pid);
    if (st.heroLock === pid) st.heroLock = null;
    const current = this.#participant(pid);
    if (participantKey(current) !== null) {
      if (matchesVisual(current, data)) {
        st.revealed.set(pid, participantKey(current));
        st.landing.add(pid);
        this.#holdResult(st, pid);
      }
      // A newer authoritative result landed mid-animation: give it its own reveal.
      else this.#scheduleReveals([current], false);
    } else if (data.total !== null) {
      st.revealed.set(pid, data.key);
      st.landing.add(pid);
      this.#holdResult(st, pid);
    }
  }

  /**
   * Personal Popup: keeps a just-revealed hero result on stage for a moment, so the player reads
   * their verdict before the Popup moves on to their next pending character.
   */
  #holdResult(st, pid) {
    if (this.fcState !== st || st.disposed || !this.#view?.personal || this.#view.heroId !== pid) return;
    clearTimeout(st.holdTimers.get(pid));
    st.resultHold.add(pid);
    st.holdTimers.set(
      pid,
      setTimeout(() => {
        st.holdTimers.delete(pid);
        st.resultHold.delete(pid);
        if (this.fcState !== st || st.disposed || this.#closed) return;
        this.#refresh().catch((err) => console.error(`${MODULE_ID} | popup refresh failed`, err));
      }, RESULT_HOLD_MS),
    );
  }

  /** Resolves once no visual is in flight (or after `maxMs`), so a closing Popup can finish its reveal. */
  async whenVisualsSettled(maxMs = SETTLE_MAX_MS) {
    const deadline = Date.now() + maxMs;
    const busy = () => {
      const st = this.fcState;
      return !this.#closed && !st.disposed && (Boolean(st.heroLock) || st.animating.size > 0);
    };
    while (busy() && Date.now() < deadline) await delay(100);
  }

  /**
   * One animated die path: Dice So Nice! when it can play (the inline die waits calmly and then
   * settles without tumbling), otherwise the native tumble — never both, never twice.
   */
  async #rollDie(diceEl, data, { isStale, showCrit, signal, durationMs, stageElement = null }) {
    const final = {
      natural: data.natural,
      isNat20: showCrit && data.isNat20,
      isNat1: showCrit && data.isNat1,
      take10: data.take10,
    };
    // A hero stage that cannot hold the 3D dice keeps the native d20 rather than a blank altar.
    const plan = rollMotionPlan({
      take10: data.take10,
      hasRoll: Boolean(data.roll),
      dsnAvailable: isDsnAvailable(),
      reducedMotion: prefersReducedMotion(),
    });
    const useDsn = plan.dsn && !this.fcState.minimized && (!stageElement || canConfineToStage(stageElement));
    // The live preview yields the altar: hidden while the 3D throw plays there, gone for a native tumble.
    const previewAtStart = this.#dsnPreview;
    if (stageElement) {
      if (useDsn) this.#dsnPreview?.handle.setHidden(true);
      else this.#destroyDsnPreview();
    }
    if (useDsn) {
      setNativeD20State(diceEl, { state: "waiting" });
      const rollToken = String(++dsnRollSeq);
      if (stageElement) {
        stageElement.dataset.fcDsnToken = rollToken;
        stageElement.classList.add("is-dsn-rolling");
      }
      let res;
      try {
        res = await animateRoll3D(data.roll, {
          rollerUserId: data.rollerUserId,
          stageElement,
          popupElement: this.element,
          owner: this.#dsnOwner,
          requireConfinement: Boolean(stageElement),
        });
      } finally {
        if (stageElement?.dataset.fcDsnToken === rollToken) {
          stageElement.classList.remove("is-dsn-rolling");
          delete stageElement.dataset.fcDsnToken;
        }
        // A late roll must never tear down a preview mounted after it started.
        if (stageElement && !isStale() && this.#dsnPreview === previewAtStart) this.#destroyDsnPreview();
      }
      if (isStale()) return false;
      // On timeout the 3D throw may still be in flight: settle quietly instead of a second tumble.
      if (res.played || res.timedOut) {
        let state = "settled";
        if (final.isNat20) state = "nat20";
        else if (final.isNat1) state = "nat1";
        setNativeD20State(diceEl, { value: final.natural ?? "?", state });
        return true;
      }
    }
    await animateNativeD20(diceEl, { ...final, durationMs, signal });
    return !isStale();
  }

  /**
   * BG3 cadence: the die lands on its natural face, then each read-only modifier medal pulses
   * in turn (rising ticks) while the die numeral counts up to the authoritative total.
   */
  async #animateHero(heroEl, data, { isStale, showCrit, signal }) {
    const diceEl = heroEl.querySelector("[data-fc-dice]");
    const stageElement = heroEl.querySelector("[data-fc-dsn-stage]") ?? heroEl.querySelector(".fc-hero__altar");
    const verdictEl = heroEl.querySelector("[data-fc-verdict]");
    const naturalEl = heroEl.querySelector("[data-fc-natural]");
    if (verdictEl) verdictEl.hidden = true;
    if (naturalEl) naturalEl.hidden = true;
    heroEl.classList.add("is-rolling");
    const medal = (key) => heroEl.querySelector(`[data-fc-medal="${key}"]`);
    const reduced = prefersReducedMotion();

    const modeMedal = medal("mode");
    if (modeMedal) this.#pulse(modeMedal);
    playSfx("roll");
    if (!(await this.#rollDie(diceEl, data, { isStale, showCrit, signal, durationMs: 1100, stageElement }))) return false;

    let running = data.take10 ? 10 : (data.natural ?? 0);
    if (naturalEl) {
      const value = naturalEl.querySelector("[data-fc-natural-value]");
      const label = naturalEl.querySelector("[data-fc-natural-label]");
      if (label) label.textContent = L(data.take10 ? "FATECAST.Popup.RollMode.Take10" : "FATECAST.Popup.Medal.Natural");
      if (value) value.textContent = data.take10 ? "" : String(data.natural ?? "?");
      naturalEl.hidden = false;
    }
    playSfx("tick", { stepIndex: 0 });
    if (!reduced) await delay(STEP_DELAY_MS, signal);

    const steps = [
      { key: "base", value: data.base },
      { key: "help", value: data.help },
      { key: "situational", value: data.situational },
    ].filter((step) => step.key === "base" || step.value);

    for (const [index, step] of steps.entries()) {
      if (isStale()) return false;
      const el = medal(step.key);
      if (el) this.#pulse(el);
      playSfx("tick", { stepIndex: index + 1 });
      const target = running + (step.value ?? 0);
      if (reduced) setNativeD20Value(diceEl, target);
      else await this.#countUp(diceEl, running, target, signal);
      running = target;
      if (!reduced) await delay(STEP_DELAY_MS / 2, signal);
    }
    if (isStale()) return false;
    // The authoritative total always wins over the local sum.
    if (data.total !== null) setNativeD20Value(diceEl, data.total, { pop: true });
    heroEl.classList.remove("is-rolling");
    return !isStale();
  }

  /**
   * Keeps the hero altar's live DSN d20 in step with the view: mounted for an idle pending hero,
   * carried over to a re-rendered altar while that roll is in flight, destroyed otherwise.
   */
  #syncDsnPreview() {
    const st = this.fcState;
    const view = this.#view;
    const hero = view?.layout === "hero" ? (view.stage?.hero ?? null) : null;
    const altar = hero ? this.element?.querySelector?.(`[data-fc-hero="${cssEscape(hero.id)}"] .fc-hero__altar`) : null;
    const keep =
      Boolean(altar) &&
      !this.#closed &&
      !st.disposed &&
      !st.minimized &&
      !st.dsnPreviewFailed &&
      !hero.revealed &&
      // A skipped (or otherwise settled) hero must not keep an idle die over its result.
      Boolean(hero.pending || hero.rolling) &&
      !hero.result?.take10 &&
      this.session?.rollMode !== "take10" &&
      !prefersReducedMotion() &&
      isDsnAvailable();
    const current = this.#dsnPreview;
    if (current && (!keep || current.participantId !== hero.id || current.st !== st)) this.#destroyDsnPreview();
    if (!keep) return;
    if (!this.#dsnPreview) {
      if (!hero.pending || hero.rolling) return;
      this.#mountDsnPreview(altar, hero);
    }
    const preview = this.#dsnPreview;
    if (!preview) return;
    if (hero.rolling) preview.handle.setHidden(true);
    if (preview.container.parentNode !== altar) altar.appendChild(preview.container);
    setAltarPreview(altar, preview.ready);
    preview.handle.setInteractive(Boolean(hero.rollable && hero.canRoll));
  }

  #mountDsnPreview(altar, hero) {
    const st = this.fcState;
    const container = document.createElement("div");
    container.className = "fc-hero__dsn-preview";
    altar.appendChild(container);
    const record = { container, participantId: hero.id, st, ready: false, handle: null };
    this.#dsnPreview = record;
    const giveUp = () => {
      if (this.#dsnPreview !== record) return;
      st.dsnPreviewFailed = true;
      this.#destroyDsnPreview();
    };
    record.handle = mountDsnPreview(container, {
      userId: previewUserId(this.#participant(hero.id)),
      reducedMotion: prefersReducedMotion(),
      label: hero.ctaLabel,
      onClick: () => {
        this.submitRoll(record.participantId).catch((err) => console.error(`${MODULE_ID} | roll request failed`, err));
      },
      // A preview dying at runtime (lost WebGL context) hands the altar straight back to the SVG d20.
      onFailure: giveUp,
    });
    record.handle.ready.then((ok) => {
      if (this.#dsnPreview !== record) return;
      if (!ok) return giveUp();
      record.ready = true;
      setAltarPreview(record.container.parentNode, true);
    });
  }

  /** Idempotent: tears the live preview down and hands the altar back to the native d20. */
  #destroyDsnPreview() {
    const record = this.#dsnPreview;
    if (!record) return;
    this.#dsnPreview = null;
    setAltarPreview(record.container.parentNode, false);
    record.handle?.destroy();
    record.container.remove();
    for (const el of this.element?.querySelectorAll?.(".fc-hero__altar.has-dsn-preview") ?? []) setAltarPreview(el, false);
  }

  /** Drops the stage's DSN rolling state and restores Dice So Nice!'s normal play area. */
  #releaseDsnStage() {
    for (const el of this.element?.querySelectorAll?.("[data-fc-dsn-stage]") ?? []) {
      el.classList.remove("is-dsn-rolling");
      delete el.dataset.fcDsnToken;
    }
    releaseDsnConfinement(this.#dsnOwner);
  }

  #pulse(el) {
    el.classList.remove("is-pulse");
    void el.offsetWidth;
    el.classList.add("is-pulse", "is-lit");
  }

  async #countUp(diceEl, from, to, signal) {
    const distance = Math.abs(to - from);
    if (!distance) {
      setNativeD20Value(diceEl, to, { pop: true });
      return;
    }
    const frames = Math.min(distance, 10);
    for (let i = 1; i <= frames; i++) {
      if (signal?.aborted) return;
      setNativeD20Value(diceEl, Math.round(from + ((to - from) * i) / frames), { pop: i === frames });
      await delay(COUNT_UP_MS / frames, signal);
    }
  }

  async #animateCard(cardEl, data, { isStale, showCrit, signal }) {
    cardEl.classList.add("is-rolling");
    playSfx("roll", { volume: 0.4 });
    const diceEl = cardEl.querySelector("[data-fc-dice]");
    if (!(await this.#rollDie(diceEl, data, { isStale, showCrit, signal, durationMs: 700 }))) return false;
    const totalEl = cardEl.querySelector("[data-fc-card-total]");
    if (totalEl) {
      totalEl.textContent = data.total === null ? "?" : String(data.total);
      totalEl.classList.add("is-pop");
    }
    playSfx("tick", { stepIndex: 2, volume: 0.4 });
    if (!prefersReducedMotion()) await delay(260, signal);
    return !isStale();
  }

  /* ---------- Actions ---------- */

  /** `opposedRound`: the round stamped on the clicked control (defaults to the rendered round). */
  async submitRoll(participantId, { opposedRound = null } = {}) {
    const st = this.fcState;
    if (this.#closed || st.disposed) return;
    // Captured before any await: a newer round arriving meanwhile must not retarget this intent.
    const roundOption = this.#opposedRoundOption(opposedRound);
    const participant = this.#participant(participantId);
    if (!participant || !canUserRoll(participant, this.session) || st.submitting || st.animating.has(participantId)) return;
    unlockAudio();
    // Locked until the authoritative snapshot/visual resolves it, or the request is rejected.
    st.submitting = participantId;
    await this.#refresh();
    let failure = null;
    try {
      // Intent only: bonus and roll mode are GM-defined on the session and enforced by the GM.
      const response = await requestRoll({
        sessionId: st.sessionId,
        participantId,
        attemptId: foundry.utils.randomID(),
        // Opposed: the GM refuses a roll aimed at a round that already moved on.
        ...roundOption,
      });
      if (response && response.ok === false) failure = response.error ?? "rejected";
    } catch (err) {
      failure = err;
    }
    if (failure !== null) {
      console.warn(`${MODULE_ID} | roll request failed`, failure);
      ui.notifications?.warn(F("FATECAST.Popup.Errors.RequestFailed", { error: localizeError(failure) }));
    }
    if (this.#closed || this.fcState !== st || st.disposed || st.submitting !== participantId) return;
    if (failure !== null) {
      this.#clearSubmitting();
      await this.#refresh();
      return;
    }
    // Accepted: the snapshot should follow; this only rescues a lost broadcast.
    clearTimeout(st.submitTimer);
    st.submitTimer = setTimeout(() => {
      if (this.fcState !== st || st.disposed || st.submitting !== participantId) return;
      this.#clearSubmitting();
      this.#refresh().catch(() => {});
    }, SUBMIT_SAFETY_MS);
  }

  /**
   * `{ opposedRound }` for Opposed sessions, `{}` otherwise: the round stamped on the clicked
   * control when valid, else the currently rendered round. Call it before any await.
   */
  #opposedRoundOption(stamped = null) {
    if (this.session?.mode !== CHECK_MODES.OPPOSED) return {};
    const round = parseOpposedRound(stamped) ?? parseOpposedRound(this.session.opposedRound);
    return round ? { opposedRound: round } : {};
  }

  async sendGmAction(action, participantId, target = null, extra = {}) {
    const st = this.fcState;
    if (!isGM() || !st.sessionId || this.#closed) return;
    const roundOption = this.#opposedRoundOption(target?.dataset?.opposedRound);
    const key = `${action}:${participantId ?? ""}:${extra?.winner ?? ""}`;
    if (st.gmPending.has(key)) return;
    st.gmPending.add(key);
    const button = target && "disabled" in target ? target : null;
    if (button) button.disabled = true;
    try {
      const response = await gmAction({
        sessionId: st.sessionId,
        action,
        participantId: participantId || undefined,
        // Rolling on behalf of a PC is an explicit GM decision, so it may override trained-only.
        ...(action === "rollFor" ? { attemptId: foundry.utils.randomID(), allowUntrainedOverride: true } : {}),
        ...roundOption,
        ...extra,
      });
      if (response && response.ok === false) {
        console.warn(`${MODULE_ID} | GM action "${action}" rejected`, response.error ?? response);
        ui.notifications?.warn(F("FATECAST.Popup.Errors.ActionFailed", { error: localizeError(response) }));
      }
    } catch (err) {
      console.warn(`${MODULE_ID} | GM action "${action}" failed`, err);
      ui.notifications?.warn(F("FATECAST.Popup.Errors.ActionFailed", { error: localizeError(err) }));
    } finally {
      st.gmPending.delete(key);
      if (button?.isConnected) button.disabled = false;
    }
  }

  static async #onRoll(event, target) {
    const participantId = target?.dataset?.participantId || this.#view?.focusId;
    if (participantId) await this.submitRoll(participantId, { opposedRound: target?.dataset?.opposedRound });
  }

  static async #onToggleMinimize() {
    this.fcState.minimized = !this.fcState.minimized;
    if (this.fcState.minimized) {
      this.#destroyDsnPreview();
      this.#releaseDsnStage();
    }
    this.element?.classList.toggle("is-minimized", this.fcState.minimized);
    await this.#refresh();
    this.#syncDsnPreview();
    this.#syncPosition();
  }

  static async #onCloseLocal() {
    await this.close();
  }

  static async #onGmSkip(event, target) {
    await this.sendGmAction("skip", target?.dataset?.participantId || this.#view?.focusId, target);
  }

  static async #onGmRollFor(event, target) {
    await this.sendGmAction("rollFor", target?.dataset?.participantId || this.#view?.focusId, target);
  }

  static async #onGmAdvanceHelp(event, target) {
    await this.sendGmAction("advanceHelp", null, target);
  }

  /** Tiebreaker decisions wait until every roll of the session has landed. */
  #tiebreakLocked() {
    return isRevealPending(this.session, this.fcState);
  }

  static async #onGmNextOpposedRound(event, target) {
    if (this.#tiebreakLocked()) return;
    await this.sendGmAction("nextOpposedRound", null, target);
  }

  static async #onGmResolveOpposedTie(event, target) {
    const winner = target?.dataset?.winner;
    if (!["a", "b", "tie"].includes(winner) || this.#tiebreakLocked()) return;
    await this.sendGmAction("resolveOpposedTie", null, target, { winner });
  }

  static async #onGmCloseAll(event, target) {
    await this.sendGmAction("close", null, target);
  }
}

/* -------------------------------------------- */
/*  Module API                                  */
/* -------------------------------------------- */

let popup = null;
let dismissedSessionId = null;
let queue = Promise.resolve();

function enqueue(task) {
  const run = queue.then(task);
  queue = run.catch((err) => console.error(`${MODULE_ID} | popup task failed`, err));
  return run;
}

function ensureStylesheet() {
  try {
    const href = `modules/${MODULE_ID}/styles/popup.css`;
    if (document.querySelector(`link[href$="${href}"]`)) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.appendChild(link);
  } catch {
    // styles are cosmetic
  }
}

async function closeInternal(sessionId = null) {
  const current = popup;
  if (!current) return;
  if (sessionId && current.sessionId && current.sessionId !== sessionId) return;
  popup = null;
  await current.closeQuietly();
}

/**
 * Applies an audience-projected session (output of `projectSessionForAudience`) to the popup,
 * opening it for new sessions and re-rendering only the parts that changed.
 */
export function syncPopupSession(projectedSession, eventType = null) {
  return enqueue(async () => {
    const projected = projectedSession;
    if (!projected?.sessionId) return;
    if (popup?.isClosed) popup = null;
    // Closed / superseded / cancelled sessions (or a terminal event) end this session's popup.
    if (isSessionTerminal(projected) || TERMINAL_EVENTS.has(eventType)) {
      // A personal Popup lets the player's own in-flight reveal land before it goes away; a
      // cancelled check has nothing left to reveal and closes right away.
      const cancelled = Boolean(projected.cancelled) || projected.phase === SESSION_PHASES.CANCELLED;
      if (popup?.sessionId === projected.sessionId && isPersonalIndividualSession(projected) && !projected.superseded && !cancelled) {
        await popup.whenVisualsSettled();
      }
      return closeInternal(projected.sessionId);
    }
    // Another delivery mode (e.g. Chat), or an audience that follows this session in Chat
    // (GM and spectators of a multi-PJ Individual check), replaces whatever popup is mounted.
    if (!shouldOpenPopup(projected, { isGM: isGM(), owns: ownsParticipant })) return closeInternal();
    // A newer session supersedes the mounted popup: close it instead of reusing its window.
    if (popup && popup.sessionId && popup.sessionId !== projected.sessionId) await closeInternal();

    let minimized = false;
    if (!popup || popup.sessionId !== projected.sessionId) {
      if (dismissedSessionId === projected.sessionId) {
        const restore = shouldRestoreDismissedPopup(projected, {
          owns: ownsParticipant,
          isRollable: (p) => isPending(p) && isParticipantRollable(projected, p),
        });
        if (!restore) return;
        minimized = true;
      }
    }
    if (!popup) {
      ensureStylesheet();
      popup = new FatecastRollPopup();
    }
    if (popup.sessionId !== projected.sessionId) dismissedSessionId = null;
    await popup.applySession(projected, { minimized });
  });
}

/**
 * Plays the cinematic roll sequence for one participant. Resolves `true` whenever the popup
 * claimed the event (including duplicates of an already-claimed attempt, or playback later
 * superseded/closed), and `false` only when no popup handled it — callers may then use the
 * DSN bridge without risking a duplicate 3D roll. When claimed, the optional
 * `rollVisualEvent.onComplete` runs exactly once as the reveal lands (or is cancelled,
 * superseded, closed or fails); when not claimed it is never called.
 */
export function playRollVisual(rollVisualEvent) {
  return new Promise((resolve) => {
    enqueue(() => {
      const current = popup;
      // Not awaited: the queue must keep applying session syncs while dice animate.
      resolve(current?.rendered && !current.isClosed ? current.playVisual(rollVisualEvent) : false);
    }).catch(() => resolve(false));
  });
}

revealGate.onChange((sessionId) => {
  if (popup && !popup.isClosed && popup.sessionId === sessionId) popup.refreshRevealState();
});

export function closePopup() {
  return enqueue(() => closeInternal());
}
