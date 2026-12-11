import { CHECK_MODES, HELP_BASE_DC, MODULE_ID, SETTINGS, THEMES } from "../constants.mjs";
import { calculateHelpBonus, extractNatural } from "../t20/rules.mjs";
import { gmAction, requestRoll } from "../socket.mjs";
import { playSfx, unlockAudio } from "../audio.mjs";
import { animateRoll3D, isDsnAvailable } from "../dice/dsn-bridge.mjs";
import {
  animateNativeD20,
  prefersReducedMotion,
  renderNativeD20Html,
  setNativeD20State,
} from "../dice/native-d20.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const PART_IDS = Object.freeze(["header", "stage", "controls", "gmbar"]);
const SITUATIONAL_MIN = -30;
const SITUATIONAL_MAX = 30;
const ROLL_MODES = Object.freeze([
  { key: "normal", label: "FATECAST.Popup.RollMode.Normal" },
  { key: "kh", label: "FATECAST.Popup.RollMode.Advantage" },
  { key: "kl", label: "FATECAST.Popup.RollMode.Disadvantage" },
  { key: "take10", label: "FATECAST.Popup.RollMode.Take10" },
]);
const ROLL_MODE_KEYS = new Set(ROLL_MODES.map((m) => m.key));
const MODE_LABELS = Object.freeze({
  [CHECK_MODES.INDIVIDUAL]: "FATECAST.Modes.Individual",
  [CHECK_MODES.GROUP]: "FATECAST.Modes.Group",
  [CHECK_MODES.HELP]: "FATECAST.Modes.Help",
  [CHECK_MODES.OPPOSED]: "FATECAST.Modes.Opposed",
  [CHECK_MODES.EXTENDED]: "FATECAST.Modes.Extended",
});
const HELP_PHASE_HELPERS = new Set(["help", "helpers"]);
const HELP_PHASE_LEADER = new Set(["leader", "main"]);
const CLOSED_PHASES = new Set(["closed", "cancelled", "canceled", "aborted"]);
const PENDING_STATUSES = new Set(["pending", "waiting", "awaiting", "ready"]);
const ROLLING_STATUSES = new Set(["rolling", "submitted", "processing"]);
const LAYOUT_WIDTH = Object.freeze({ hero: 540, help: 780, grid: 780 });
const MINIMIZED_WIDTH = 320;
const VISUAL_GRACE_MS = 1800;
const SUBMIT_SAFETY_MS = 12000;
const SEEN_VISUALS_MAX = 200;
const VIEWPORT_MARGIN = 24;
const STEP_DELAY_MS = 420;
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

function clampSituational(value) {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim() || 0);
  if (!Number.isFinite(n)) return 0;
  return Math.max(SITUATIONAL_MIN, Math.min(SITUATIONAL_MAX, Math.trunc(n)));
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

const isHelper = (p) => p?.role === "helper";
const isSkipped = (p) => p?.status === "skipped";
const isPending = (p) =>
  Boolean(p) && !isSkipped(p) && num(p.total) === null && (PENDING_STATUSES.has(p.status) || p.status == null);

function ownsParticipant(p) {
  const userId = game.user?.id;
  if (!p || !userId) return false;
  if (Array.isArray(p.ownerIds) && p.ownerIds.includes(userId)) return true;
  if (p.userId && p.userId === userId) return true;
  const doc = resolveDoc(p.actorUuid);
  return Boolean((doc?.actor ?? doc)?.isOwner);
}

function canUserRoll(p) {
  return isPending(p) && (isGM() || ownsParticipant(p));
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

function verdictFor({ success, isNat20, isNat1, neutral }) {
  if (neutral || typeof success !== "boolean") {
    return { key: "recorded", cue: "recorded", cls: "is-recorded", label: L("FATECAST.Verdict.Recorded") };
  }
  if (success && isNat20) {
    return { key: "critSuccess", cue: "nat20", cls: "is-crit-success", label: L("FATECAST.Verdict.CriticalSuccess") };
  }
  if (success) return { key: "success", cue: "success", cls: "is-success", label: L("FATECAST.Verdict.Success") };
  if (isNat1) {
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
 * Normalizes a roll visual event. Expected (all optional except ids):
 * { sessionId, participantId, roll|rollJson, rollerUserId|userId, natural, total,
 *   baseModifier|modifier, helpBonus, situational, rollMode, take10, isNat20, isNat1, success }
 */
function normalizeVisual(evt, { fallbackHelp = 0 } = {}) {
  const roll = evt.roll ?? evt.rollJson ?? null;
  const rollData = parseRollData(roll);
  const take10 = Boolean(evt.take10 ?? evt.rollMode === "take10");
  let natural = Number.isInteger(evt.natural) ? evt.natural : extractNatural(rollData?.terms);
  if (take10 && natural === null) natural = 10;
  const total = num(evt.total) ?? num(rollData?.total);
  const help = num(evt.helpBonus) ?? fallbackHelp ?? 0;
  const situational = num(evt.situational) ?? 0;
  let base = num(evt.baseModifier) ?? num(evt.modifier);
  if (base === null && total !== null && natural !== null) base = total - natural - help - situational;
  const attemptId = evt.attemptId ?? null;
  return {
    participantId: evt.participantId,
    attemptId,
    key: attemptId ? `a:${attemptId}` : `v:${evt.phase ?? ""}:${evt.revision ?? ""}:${total ?? ""}`,
    roll,
    rollerUserId: evt.rollerUserId ?? evt.userId ?? null,
    natural,
    total,
    base: base ?? 0,
    help,
    situational,
    take10,
    isNat20: !take10 && (typeof evt.isNat20 === "boolean" ? evt.isNat20 : natural === 20),
    isNat1: !take10 && (typeof evt.isNat1 === "boolean" ? evt.isNat1 : natural === 1),
    success: typeof evt.success === "boolean" ? evt.success : null,
  };
}

function freshState(sessionId = null) {
  return {
    sessionId,
    situational: 0,
    rollMode: "normal",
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
    graceTimers: new Map(),
    lastVisual: new Map(),
    lastPhase: null,
    synced: false,
    disposed: false,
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

function disposeState(st) {
  st.disposed = true;
  invalidateVisuals(st);
  clearTimeout(st.submitTimer);
  st.submitTimer = null;
  for (const timer of st.graceTimers.values()) clearTimeout(timer);
  st.graceTimers.clear();
}

/* -------------------------------------------- */
/*  View model                                  */
/* -------------------------------------------- */

function resultOf(p, st) {
  const visual = st.lastVisual.get(p.id);
  if (num(p.total) !== null) {
    return {
      key: participantKey(p),
      total: p.total,
      natural: Number.isInteger(p.natural) ? p.natural : (visual?.natural ?? null),
      isNat20: Boolean(p.isNat20 ?? visual?.isNat20),
      isNat1: Boolean(p.isNat1 ?? visual?.isNat1),
      take10: Boolean(p.take10 ?? visual?.take10),
      success: typeof p.success === "boolean" ? p.success : (visual?.success ?? null),
    };
  }
  if (visual && visual.total !== null) return { ...visual };
  return null;
}

function d20For({ result, revealed, rolling, neutral, skipped }) {
  if (skipped) return renderNativeD20Html({ value: "—" });
  if (revealed && result) {
    let state = "settled";
    if (result.take10) state = "take10";
    else if (!neutral && result.isNat20) state = "nat20";
    else if (!neutral && result.isNat1) state = "nat1";
    return renderNativeD20Html({ value: result.take10 ? 10 : (result.natural ?? "?"), state });
  }
  return renderNativeD20Html({ value: "?", state: rolling ? "rolling" : "idle" });
}

function statusOf(p, { revealed, rolling }) {
  if (isSkipped(p)) return { cls: "is-skipped", label: L("FATECAST.Popup.Status.Skipped") };
  if (revealed) return { cls: "is-rolled", label: L("FATECAST.Popup.Status.Rolled") };
  if (rolling) return { cls: "is-rolling", label: L("FATECAST.Popup.Status.Rolling") };
  return { cls: "is-pending", label: L("FATECAST.Popup.Status.Pending") };
}

function buildView(session, st) {
  const gm = isGM();
  const mode = session.mode ?? CHECK_MODES.INDIVIDUAL;
  const participants = Array.isArray(session.participants) ? session.participants : [];
  const secret = Boolean(session.hiddenDc) && !gm;
  const dc = secret ? null : num(session.dc);
  const neutral = secret || dc === null;
  const isHelpMode = mode === CHECK_MODES.HELP;
  const helpPhase1 = isHelpMode && HELP_PHASE_HELPERS.has(session.phase);
  const helpers = isHelpMode ? participants.filter(isHelper) : [];
  const leader = isHelpMode ? (participants.find((p) => !isHelper(p)) ?? null) : null;

  let layout = "grid";
  let heroParticipant = null;
  if (isHelpMode) {
    layout = helpPhase1 ? "help" : "hero";
    heroParticipant = helpPhase1 ? null : leader;
  } else if (mode === CHECK_MODES.INDIVIDUAL && participants.length <= 1) {
    layout = "hero";
    heroParticipant = participants[0] ?? null;
  }
  if (layout === "hero" && !heroParticipant) layout = "grid";

  const cardFor = (p) => {
    const result = resultOf(p, st);
    const revealed = Boolean(result) && st.revealed.get(p.id) === result.key;
    const rolling = !revealed && (st.animating.has(p.id) || st.submitting === p.id || Boolean(result) || ROLLING_STATUSES.has(p.status));
    const status = statusOf(p, { revealed, rolling });
    const rollable = canUserRoll(p);
    const helper = isHelper(p);
    // Helpers roll against the public Help DC, but a hidden-DC audience still gets the strict
    // neutral policy: no crit styling, no success/failure cues, only a "Recorded" verdict.
    const cardNeutral = helper ? secret : neutral;
    const contribution = helper && revealed ? helperContribution(p) : null;
    let verdict = null;
    if (revealed && (!helper || secret)) verdict = verdictFor({ ...result, neutral: cardNeutral });
    let cue = verdict?.cue ?? null;
    if (helper && !secret && contribution !== null) cue = contribution > 0 ? "success" : "failure";
    return {
      id: p.id,
      name: p.name ?? "",
      img: portraitOf(p),
      modifier: modifierOf(p),
      modifierText: signed(modifierOf(p)),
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
      d20Html: d20For({ result, revealed, rolling, neutral: cardNeutral, skipped: isSkipped(p) }),
      canRoll: rollable && !st.submitting && !st.animating.has(p.id),
      showRoll: rollable,
      canGm: gm && isPending(p),
      pending: isPending(p),
    };
  };

  const cards = layout === "hero" ? [] : (layout === "help" ? helpers : participants).map(cardFor);
  const helperCards = isHelpMode ? helpers.map(cardFor) : [];

  const contributions = new Map(helpers.map((h) => [h.id, helperContribution(h) ?? 0]));
  const revealedHelp = helperCards.reduce((sum, c) => sum + (c.revealed ? contributions.get(c.id) : 0), 0);
  const fullHelp = num(session.helpBonusTotal) ?? [...contributions.values()].reduce((a, b) => a + b, 0);
  const helpTotal = helpPhase1 ? revealedHelp : fullHelp;

  const checkLabel = resolveCheckLabel(session);
  let dcBadge;
  if (layout === "help") dcBadge = { kind: "dc", label: L("FATECAST.Popup.Badge.DC"), value: String(HELP_BASE_DC) };
  else if (secret) dcBadge = { kind: "sealed", sealed: true, label: L("FATECAST.Popup.Badge.Sealed"), value: "?" };
  else if (dc === null) dcBadge = { kind: "open", label: L("FATECAST.Popup.Badge.Open"), value: "—" };
  else dcBadge = { kind: "dc", label: L("FATECAST.Popup.Badge.DC"), value: String(dc) };

  let hero = null;
  if (layout === "hero") {
    const card = cardFor(heroParticipant);
    const visual = st.lastVisual.get(heroParticipant.id);
    const result = card.result;
    const base = visual?.base ?? card.modifier;
    const help = visual?.help ?? (isHelpMode ? helpTotal : 0);
    const situational = visual?.situational ?? num(heroParticipant.situational) ?? 0;
    const show = card.revealed;
    const helpBadges = helperCards
      .filter((c) => contributions.get(c.id) > 0)
      .map((c) => ({ name: c.name, text: signed(contributions.get(c.id)) }));
    hero = {
      ...card,
      hasHelp: isHelpMode,
      helpBadges,
      helpTotalText: signed(helpTotal),
      helpTotal,
      stack: [
        { key: "natural", label: L("FATECAST.Popup.Stack.Natural"), valueText: show ? String(result.take10 ? 10 : (result.natural ?? "?")) : "", visible: show },
        { key: "base", label: L("FATECAST.Popup.Stack.Base"), valueText: show ? signed(base) : "", visible: show && base !== null },
        { key: "help", label: L("FATECAST.Popup.Stack.Help"), valueText: show ? signed(help) : "", visible: show && help !== 0 },
        { key: "situational", label: L("FATECAST.Popup.Stack.Situational"), valueText: show ? signed(situational) : "", visible: show && situational !== 0 },
        { key: "total", label: L("FATECAST.Popup.Stack.Total"), valueText: show ? String(result.total) : "", visible: show },
      ],
    };
  }

  // Focus participant drives the primary CTA and GM bar.
  const pool = layout === "hero" ? [heroParticipant] : layout === "help" ? helpers : participants;
  const pendingPool = pool.filter(isPending);
  const focus = pendingPool.find((p) => !gm && ownsParticipant(p)) ?? pendingPool.find(canUserRoll) ?? pendingPool[0] ?? null;
  const focusRollable = focus ? canUserRoll(focus) : false;
  const busy = Boolean(st.submitting) || (focus ? st.animating.has(focus.id) : false);

  const done = participants.filter((p) => isSkipped(p) || num(p.total) !== null).length;
  const progressText = F("FATECAST.Popup.Progress", { done, total: participants.length });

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

  const title = session.title || checkLabel || L("FATECAST.Title");
  const header = {
    title,
    modeLabel: L(MODE_LABELS[mode] ?? MODE_LABELS[CHECK_MODES.INDIVIDUAL]),
    phaseLabel: isHelpMode ? L(helpPhase1 ? "FATECAST.Popup.Help.Phase1" : "FATECAST.Popup.Help.Phase2") : "",
    progressText,
    minimized: st.minimized,
    toggleLabel: L(st.minimized ? "FATECAST.Popup.Restore" : "FATECAST.Popup.Minimize"),
    toggleIcon: st.minimized ? "fa-window-maximize" : "fa-window-minimize",
  };

  const stage = {
    layout,
    isHero: layout === "hero",
    isHelp: layout === "help",
    isGrid: layout !== "hero",
    checkLabel,
    dcBadge,
    hero,
    cards,
    groupSummary,
    helpTotalText: signed(helpTotal),
    helpDcText: F("FATECAST.Popup.Help.HelperDc", { dc: HELP_BASE_DC }),
    leader: layout === "help" && leader ? { name: leader.name ?? "", img: portraitOf(leader), modifierText: signed(modifierOf(leader)) } : null,
    noHelpers: layout === "help" && helpers.length === 0,
  };

  const waitingText = focus
    ? F("FATECAST.Popup.Waiting", { name: focus.name ?? "" })
    : L(done >= participants.length && participants.length ? "FATECAST.Popup.Complete" : "FATECAST.Popup.Spectating");
  const controls = {
    showRoll: focusRollable,
    focusId: focus?.id ?? "",
    focusName: focus?.name ?? "",
    disabled: !focusRollable || busy,
    busy,
    ctaLabel: L(busy ? "FATECAST.Popup.Rolling" : st.rollMode === "take10" ? "FATECAST.Popup.Take10Action" : "FATECAST.Popup.Roll"),
    waitingText,
    inputId: `fatecast-situational-${session.sessionId}`,
    situational: st.situational,
    atMin: st.situational <= SITUATIONAL_MIN,
    atMax: st.situational >= SITUATIONAL_MAX,
    min: SITUATIONAL_MIN,
    max: SITUATIONAL_MAX,
    modes: ROLL_MODES.map((m) => ({ key: m.key, label: L(m.label), active: st.rollMode === m.key })),
  };

  const gmbar = {
    focusId: focus?.id ?? "",
    canSkip: Boolean(focus),
    canRollFor: Boolean(focus),
    showAdvance: helpPhase1,
    helpersDone: helpPhase1 && helpers.every((h) => !isPending(h)),
  };

  return { layout, heroId: heroParticipant?.id ?? null, focusId: focus?.id ?? null, helpTotal, isHelpMode, neutral, header, stage, controls, gmbar };
}

function partSignature(partId, view) {
  if (!view) return "";
  if (partId === "controls") {
    const { situational, atMin, atMax, modes, ctaLabel, ...rest } = view.controls;
    return JSON.stringify(rest);
  }
  return JSON.stringify(view[partId] ?? null);
}

/* -------------------------------------------- */
/*  Application                                 */
/* -------------------------------------------- */

export class FatecastRollPopup extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "fatecast-roll-popup-{id}",
    classes: ["fatecast", "fatecast-popup"],
    tag: "section",
    window: {
      title: "FATECAST.Title",
      icon: "fa-solid fa-dice-d20",
      resizable: false,
      minimizable: false,
    },
    position: { width: LAYOUT_WIDTH.hero, height: "auto", top: 90 },
    actions: {
      roll: FatecastRollPopup.#onRoll,
      situationalStep: FatecastRollPopup.#onSituationalStep,
      setRollMode: FatecastRollPopup.#onSetRollMode,
      toggleMinimize: FatecastRollPopup.#onToggleMinimize,
      gmSkip: FatecastRollPopup.#onGmSkip,
      gmRollFor: FatecastRollPopup.#onGmRollFor,
      gmAdvanceHelp: FatecastRollPopup.#onGmAdvanceHelp,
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
    // Rebuilt per render so local inputs (situational, roll mode) are always current.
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
    this.#bindSituationalInput();
  }

  _onClose(options) {
    super._onClose(options);
    this.#closed = true;
    if (!this.#programmaticClose && this.fcState.sessionId) dismissedSessionId = this.fcState.sessionId;
    disposeState(this.fcState);
    if (popup === this) popup = null;
  }

  /** True once this window started closing; a closed popup is never re-rendered or reused. */
  get isClosed() {
    return this.#closed;
  }

  async closeQuietly() {
    this.#programmaticClose = true;
    this.#closed = true;
    disposeState(this.fcState);
    try {
      await this.close({ animate: false });
    } catch {
      // already closed
    }
  }

  #bindSituationalInput() {
    const input = this.element?.querySelector("[data-fc-situational]");
    if (!input || input.dataset.fcBound) return;
    input.dataset.fcBound = "1";
    input.addEventListener("input", () => {
      const n = input.valueAsNumber;
      if (Number.isFinite(n)) this.fcState.situational = clampSituational(n);
    });
    input.addEventListener("change", () => {
      const n = input.valueAsNumber;
      this.#setSituational(Number.isFinite(n) ? n : input.value);
    });
  }

  #setSituational(value) {
    const st = this.fcState;
    st.situational = clampSituational(value);
    const root = this.element;
    if (!root) return;
    const input = root.querySelector("[data-fc-situational]");
    if (input) input.value = String(st.situational);
    const dec = root.querySelector('[data-action="situationalStep"][data-step="-1"]');
    const inc = root.querySelector('[data-action="situationalStep"][data-step="1"]');
    if (dec) dec.disabled = st.situational <= SITUATIONAL_MIN;
    if (inc) inc.disabled = st.situational >= SITUATIONAL_MAX;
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
  async #refresh({ forceParts = [] } = {}) {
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

    if (!this.#everRendered) {
      this.#everRendered = true;
      for (const partId of PART_IDS) this.#signatures[partId] = partSignature(partId, view);
      this.#mountedStageKey = stageKey;
      await this.render({ force: true, position: { width: this.#targetWidth() } });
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
      const inflight = withStage ? this.#captureInflightCards() : null;
      await this.render({ parts });
      if (this.#closed || this.fcState !== st) return;
      if (withStage) {
        this.#mountedStageKey = stageKey;
        this.#restoreInflightCards(inflight);
      }
    }
    this.#syncPosition();
  }

  #captureInflightCards() {
    const st = this.fcState;
    const map = new Map();
    const root = this.element;
    if (!root || st.heroLock) return map;
    for (const pid of st.animating) {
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
    for (const pid of pids) {
      const current = this.#participant(pid);
      const visual = st.lastVisual.get(pid);
      if (participantKey(current) !== null) st.revealed.set(pid, participantKey(current));
      else if (visual && visual.total !== null) st.revealed.set(pid, visual.key);
    }
  }

  /* ---------- Session sync ---------- */

  async applySession(projected, { minimized = false } = {}) {
    if (this.#closed) return;
    const isNew = this.fcState.sessionId !== projected.sessionId;
    if (isNew) {
      disposeState(this.fcState);
      this.fcState = freshState(projected.sessionId);
      this.fcState.minimized = minimized;
      this.#signatures = {};
    }
    const st = this.fcState;
    const previousPhase = st.lastPhase;
    this.session = projected;
    st.lastPhase = projected.phase ?? null;

    const participants = Array.isArray(projected.participants) ? projected.participants : [];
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
      HELP_PHASE_HELPERS.has(previousPhase) &&
      HELP_PHASE_LEADER.has(projected.phase)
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
   */
  async playVisual(evt) {
    const st = this.fcState;
    if (this.#closed || st.disposed || !this.rendered || !this.session) return false;
    if (!evt?.participantId || evt.sessionId !== st.sessionId) return false;
    const identity = visualIdentity(evt);
    if (st.seenVisuals.has(identity)) return true;
    st.seenVisuals.add(identity);
    if (st.seenVisuals.size > SEEN_VISUALS_MAX) st.seenVisuals.delete(st.seenVisuals.values().next().value);
    try {
      await this.#runVisual(evt, st);
    } catch (err) {
      console.error(`${MODULE_ID} | roll visual failed`, err);
    }
    return true;
  }

  async #runVisual(evt, st) {
    const pid = evt.participantId;
    const view = buildView(this.session, st);
    const isHero = view.layout === "hero" && view.heroId === pid;
    const data = normalizeVisual(evt, { fallbackHelp: isHero && view.isHelpMode ? view.helpTotal : 0 });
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

    st.revealed.delete(pid);
    await this.#refresh({ forceParts: ["stage"] });
    if (isStale()) return;

    // The mounted stage must actually show this participant before animating it.
    const stageEl = this.element?.querySelector("[data-fc-stage]");
    const target = isHero
      ? stageEl?.querySelector(`[data-fc-hero="${cssEscape(pid)}"]`)
      : stageEl?.querySelector(`[data-fc-card="${cssEscape(pid)}"]`);
    if (!target || (isHero && this.#view?.heroId !== pid)) {
      this.#finishVisual(st, pid, data, token);
      await this.#refresh({ forceParts: ["stage"] });
      return;
    }

    st.animating.add(pid);
    if (isHero) st.heroLock = pid;
    let completed = false;
    try {
      const ctx = { isStale, showCrit, signal: abort.signal };
      completed = isHero ? await this.#animateHero(target, data, ctx) : await this.#animateCard(target, data, ctx);
    } finally {
      this.#finishVisual(st, pid, data, token);
    }
    if (!completed || isStale()) return;

    await this.#refresh({ forceParts: ["stage"] });
    if (isStale()) return;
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
      if (matchesVisual(current, data)) st.revealed.set(pid, participantKey(current));
      // A newer authoritative result landed mid-animation: give it its own reveal.
      else this.#scheduleReveals([current], false);
    } else if (data.total !== null) {
      st.revealed.set(pid, data.key);
    }
  }

  /**
   * One animated die path: Dice So Nice! when it can play (the inline die waits calmly and then
   * settles without tumbling), otherwise the native tumble — never both, never twice.
   */
  async #rollDie(diceEl, data, { isStale, showCrit, signal, durationMs }) {
    const final = {
      natural: data.natural,
      isNat20: showCrit && data.isNat20,
      isNat1: showCrit && data.isNat1,
      take10: data.take10,
    };
    if (!data.take10 && data.roll && !prefersReducedMotion() && isDsnAvailable()) {
      setNativeD20State(diceEl, { state: "waiting" });
      const res = await animateRoll3D(data.roll, { rollerUserId: data.rollerUserId });
      if (isStale()) return false;
      if (res.played) {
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

  async #animateHero(heroEl, data, { isStale, showCrit, signal }) {
    const diceEl = heroEl.querySelector("[data-fc-dice]");
    const stackEl = heroEl.querySelector("[data-fc-stack]");
    const verdictEl = heroEl.querySelector("[data-fc-verdict]");
    if (verdictEl) verdictEl.hidden = true;
    stackEl?.querySelectorAll("[data-fc-step]").forEach((step) => step.classList.remove("is-visible", "is-pop"));

    playSfx("roll");
    if (!(await this.#rollDie(diceEl, data, { isStale, showCrit, signal, durationMs: 1100 }))) return false;

    const steps = [
      { key: "natural", text: String(data.take10 ? 10 : (data.natural ?? "?")) },
      { key: "base", text: signed(data.base) },
      data.help ? { key: "help", text: signed(data.help) } : null,
      data.situational ? { key: "situational", text: signed(data.situational) } : null,
      { key: "total", text: data.total === null ? "?" : String(data.total) },
    ].filter(Boolean);

    if (prefersReducedMotion()) {
      for (const step of steps) this.#showStep(stackEl, step, false);
      playSfx("tick", { stepIndex: steps.length - 1 });
      return !isStale();
    }
    for (const [index, step] of steps.entries()) {
      if (isStale()) return false;
      this.#showStep(stackEl, step, true);
      playSfx("tick", { stepIndex: index });
      await delay(STEP_DELAY_MS, signal);
    }
    return !isStale();
  }

  #showStep(stackEl, { key, text }, pop) {
    const el = stackEl?.querySelector(`[data-fc-step="${key}"]`);
    if (!el) return;
    const value = el.querySelector("[data-fc-step-value]");
    if (value) value.textContent = text;
    el.classList.remove("is-pop");
    void el.offsetWidth;
    el.classList.add("is-visible");
    if (pop) el.classList.add("is-pop");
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

  async submitRoll(participantId) {
    const st = this.fcState;
    if (this.#closed || st.disposed) return;
    const participant = this.#participant(participantId);
    if (!participant || !canUserRoll(participant) || st.submitting || st.animating.has(participantId)) return;
    unlockAudio();
    // Locked until the authoritative snapshot/visual resolves it, or the request is rejected.
    st.submitting = participantId;
    await this.#refresh();
    let failure = null;
    try {
      const response = await requestRoll({
        sessionId: st.sessionId,
        participantId,
        attemptId: foundry.utils.randomID(),
        situational: clampSituational(st.situational),
        rollMode: ROLL_MODE_KEYS.has(st.rollMode) ? st.rollMode : "normal",
        take10: st.rollMode === "take10",
      });
      if (response && response.ok === false) failure = response.error ?? "rejected";
    } catch (err) {
      failure = err;
    }
    if (failure !== null) {
      console.warn(`${MODULE_ID} | roll request failed`, failure);
      ui.notifications?.warn(L("FATECAST.Popup.Errors.RequestFailed"));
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

  async sendGmAction(action, participantId, target = null) {
    const st = this.fcState;
    if (!isGM() || !st.sessionId || this.#closed) return;
    const key = `${action}:${participantId ?? ""}`;
    if (st.gmPending.has(key)) return;
    st.gmPending.add(key);
    const button = target && "disabled" in target ? target : null;
    if (button) button.disabled = true;
    try {
      const response = await gmAction({ sessionId: st.sessionId, action, participantId: participantId || undefined });
      if (response && response.ok === false) {
        console.warn(`${MODULE_ID} | GM action "${action}" rejected`, response.error ?? response);
        ui.notifications?.warn(L("FATECAST.Popup.Errors.ActionFailed"));
      }
    } catch (err) {
      console.warn(`${MODULE_ID} | GM action "${action}" failed`, err);
      ui.notifications?.warn(L("FATECAST.Popup.Errors.ActionFailed"));
    } finally {
      st.gmPending.delete(key);
      if (button?.isConnected) button.disabled = false;
    }
  }

  static async #onRoll(event, target) {
    const participantId = target?.dataset?.participantId || this.#view?.focusId;
    if (participantId) await this.submitRoll(participantId);
  }

  static #onSituationalStep(event, target) {
    const step = Number.parseInt(target?.dataset?.step, 10) || 0;
    const amount = event?.shiftKey ? step * 5 : step;
    this.#setSituational(this.fcState.situational + amount);
  }

  static #onSetRollMode(event, target) {
    const mode = target?.dataset?.mode;
    if (!ROLL_MODE_KEYS.has(mode)) return;
    this.fcState.rollMode = mode;
    const root = this.element;
    root?.querySelectorAll('[data-action="setRollMode"]').forEach((pill) => {
      const active = pill.dataset.mode === mode;
      pill.classList.toggle("is-active", active);
      pill.setAttribute("aria-pressed", String(active));
    });
    const label = root?.querySelector("[data-fc-cta-label]");
    if (label && !this.fcState.submitting) {
      label.textContent = L(mode === "take10" ? "FATECAST.Popup.Take10Action" : "FATECAST.Popup.Roll");
    }
  }

  static async #onToggleMinimize() {
    this.fcState.minimized = !this.fcState.minimized;
    this.element?.classList.toggle("is-minimized", this.fcState.minimized);
    await this.#refresh();
    this.#syncPosition();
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
export function syncPopupSession(projectedSession) {
  return enqueue(async () => {
    const projected = projectedSession;
    if (!projected?.sessionId) return;
    if (CLOSED_PHASES.has(projected.phase)) return closeInternal(projected.sessionId);
    if (projected.delivery === "chat") return;

    let minimized = false;
    if (!popup || popup.sessionId !== projected.sessionId) {
      if (dismissedSessionId === projected.sessionId) {
        const ownsPending = (projected.participants ?? []).some((p) => isPending(p) && ownsParticipant(p));
        if (!ownsPending) return;
        minimized = true;
      }
    }
    if (popup?.isClosed) popup = null;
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
 * DSN bridge without risking a duplicate 3D roll.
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

export function closePopup() {
  return enqueue(() => closeInternal());
}
