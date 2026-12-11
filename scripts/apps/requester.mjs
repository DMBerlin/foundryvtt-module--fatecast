import { getLatestExtended, startExtendedCheck, startSession } from "../socket.mjs";
import { localizeError } from "../errors.mjs";
import {
  SESSION_ROLL_MODES,
  SITUATIONAL_BONUS_MAX,
  SITUATIONAL_BONUS_MIN,
  normalizeSessionRollMode,
  normalizeSessionSituationalBonus,
} from "../session.mjs";
import {
  getSelectableTargets,
  listAttributeChoices,
  listSkillChoices,
  previewParticipantModifier,
  resolveCraftPrefill,
} from "../t20/adapter.mjs";
import {
  CHECK_MODES,
  DELIVERY_MODES,
  GROUP_CRITERIA,
  MODULE_ID,
  SETTINGS,
  T20_DC_PRESETS,
  T20_RESISTANCES,
} from "../constants.mjs";
import {
  EXTENDED_LIMITS,
  REQUESTER_MODES,
  assignOpposedSides,
  canLinkExtended,
  clampMaxFailures,
  clampTargetSuccesses,
  normalizeExtendedConfig,
  opposedSideIssues,
  pickOpposedSide,
  freshPrefillReset,
  isHiddenDcLocked,
  prefillExtendedFields,
  prefillExtendedLink,
  resolveOpposedSlots,
  prefillTargetMode,
} from "./requester-rules.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** Warns the GM on launch about participants whose check could not be prepared or who will be blocked. */
function warnUnavailableParticipants(session) {
  const participants = Array.isArray(session?.participants) ? session.participants : [];
  const names = (list) => list.map((p) => p.name || p.id).join(", ");
  const unavailable = participants.filter((p) => p.checkError);
  if (unavailable.length) {
    ui.notifications.warn(game.i18n.format("FATECAST.Requester.Errors.Unavailable", { names: names(unavailable) }));
  }
  if (session?.allowUntrainedOverride) return;
  const blocked = participants.filter((p) => !p.checkError && p.trainedOnlyBlocked);
  if (blocked.length) {
    ui.notifications.warn(game.i18n.format("FATECAST.Requester.Errors.UntrainedBlocked", { names: names(blocked) }));
  }
}

const TEMPLATE = `modules/${MODULE_ID}/templates/requester.hbs`;
const CHECK_TYPES = Object.freeze({ SKILL: "skill", ATTRIBUTE: "attribute" });
const DC_MIN = 0;
const DC_MAX = 99;

const MODE_LABELS = Object.freeze({
  [CHECK_MODES.INDIVIDUAL]: "FATECAST.Modes.Individual",
  [CHECK_MODES.GROUP]: "FATECAST.Modes.Group",
  [CHECK_MODES.HELP]: "FATECAST.Modes.Help",
  [CHECK_MODES.OPPOSED]: "FATECAST.Modes.Opposed",
  [CHECK_MODES.EXTENDED]: "FATECAST.Modes.Extended",
});

const DELIVERY_LABELS = Object.freeze({
  [DELIVERY_MODES.POPUP]: "FATECAST.Delivery.Popup",
  [DELIVERY_MODES.CHAT]: "FATECAST.Delivery.Chat",
});

const CRITERION_LABELS = Object.freeze({
  [GROUP_CRITERIA.INDIVIDUAL]: "FATECAST.Requester.Criteria.Individual",
  [GROUP_CRITERIA.MAJORITY]: "FATECAST.Requester.Criteria.Majority",
  [GROUP_CRITERIA.ALL]: "FATECAST.Requester.Criteria.All",
});

const ROLL_MODE_LABELS = Object.freeze({
  [SESSION_ROLL_MODES.NORMAL]: "FATECAST.Popup.RollMode.Normal",
  [SESSION_ROLL_MODES.KEEP_HIGHEST]: "FATECAST.Popup.RollMode.Advantage",
  [SESSION_ROLL_MODES.KEEP_LOWEST]: "FATECAST.Popup.RollMode.Disadvantage",
  [SESSION_ROLL_MODES.TAKE10]: "FATECAST.Popup.RollMode.Take10",
});

const SKILL_GROUPS = Object.freeze([
  { id: "resistance", label: "FATECAST.Requester.SkillGroups.Resistances" },
  { id: "general", label: "FATECAST.Requester.SkillGroups.General" },
  { id: "craft", label: "FATECAST.Requester.SkillGroups.Crafts" },
]);

const normalizeSearch = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

/** Blank => open check (`dc: null`); non-integer text => `invalid`; numbers are clamped. */
function parseDc(value) {
  if (value === null || value === undefined) return { dc: null, invalid: false };
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return { dc: null, invalid: true };
    return { dc: Math.max(DC_MIN, Math.min(DC_MAX, value)), invalid: false };
  }
  const text = String(value).trim();
  if (text === "") return { dc: null, invalid: false };
  if (!/^[+-]?\d+$/.test(text)) return { dc: null, invalid: true };
  return { dc: Math.max(DC_MIN, Math.min(DC_MAX, Number.parseInt(text, 10))), invalid: false };
}

function normalizeDc(value) {
  return parseDc(value).dc;
}

/** Module-level singleton: set synchronously on construction, cleared on close. */
let activeRequester = null;

function formatModifier(total) {
  const n = Number(total);
  if (!Number.isFinite(n)) return "—";
  return n >= 0 ? `+${n}` : `${n}`;
}

function safeCall(fn, fallback) {
  try {
    return fn() ?? fallback;
  } catch (err) {
    console.error(`${MODULE_ID} | Requester adapter call failed`, err);
    return fallback;
  }
}

function skillGroupOf(skill) {
  const group = String(skill.group ?? "").toLowerCase();
  if (skill.isResistance || T20_RESISTANCES.includes(skill.key) || group.startsWith("resist")) return "resistance";
  if (skill.isCraft || group.startsWith("craft") || group.startsWith("ofic")) return "craft";
  return "general";
}

function attributeFallbackLabel(key) {
  const entry = globalThis.CONFIG?.T20?.atributos?.[key];
  const raw = typeof entry === "string" ? entry : entry?.label;
  return raw ? game.i18n.localize(raw) : String(key).toUpperCase();
}

export class FatecastRequesterApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "fatecast-requester",
    tag: "div",
    classes: ["fatecast", "fatecast-requester-app"],
    window: {
      title: "FATECAST.Requester.WindowTitle",
      icon: "fa-solid fa-dice-d20",
      resizable: true,
      minimizable: true,
    },
    position: { width: 840, height: "auto" },
    actions: {
      pickResistance: FatecastRequesterApp._onPickResistance,
      setMode: FatecastRequesterApp._onSetMode,
      setCheckType: FatecastRequesterApp._onSetCheckType,
      pickSkill: FatecastRequesterApp._onPickSkill,
      pickAttribute: FatecastRequesterApp._onPickAttribute,
      setDc: FatecastRequesterApp._onSetDc,
      clearDc: FatecastRequesterApp._onClearDc,
      stepSituational: FatecastRequesterApp._onStepSituational,
      setRollMode: FatecastRequesterApp._onSetRollMode,
      setDelivery: FatecastRequesterApp._onSetDelivery,
      selectAllPCs: FatecastRequesterApp._onSelectAllPCs,
      selectCanvasTokens: FatecastRequesterApp._onSelectCanvasTokens,
      clearTargets: FatecastRequesterApp._onClearTargets,
      unlinkExtended: FatecastRequesterApp._onUnlinkExtended,
      submit: FatecastRequesterApp._onSubmit,
    },
  };

  // A single template renders every part; each part gets its own `is<Part>` flag.
  static PARTS = {
    check: { template: TEMPLATE, scrollable: [".fc-skill-list"] },
    rules: { template: TEMPLATE },
    targets: { template: TEMPLATE, scrollable: [".fc-target-list"] },
    footer: { template: TEMPLATE },
  };

  /** Form state. Named to avoid ApplicationV2's read-only `state` getter. */
  #formState;

  constructor(prefill = {}, options = {}) {
    super(options);
    this.#formState = {
      title: "",
      mode: CHECK_MODES.INDIVIDUAL,
      delivery: DELIVERY_MODES.POPUP,
      checkType: CHECK_TYPES.SKILL,
      skillKey: null,
      attributeKey: null,
      altAttribute: null,
      dc: null,
      dcInvalid: false,
      hiddenDc: false,
      allowUntrainedOverride: false,
      oficioKey: null,
      situationalBonus: 0,
      rollMode: SESSION_ROLL_MODES.NORMAL,
      groupCriterion: GROUP_CRITERIA.INDIVIDUAL,
      skillFilter: "",
      selectedIds: new Set(),
      leaderId: null,
      helperIds: new Set(),
      sideAId: null,
      sideBId: null,
      targetSuccesses: EXTENDED_LIMITS.TARGET_SUCCESSES_DEFAULT,
      maxFailures: EXTENDED_LIMITS.MAX_FAILURES_DEFAULT,
      // Stage of an active Extended Check: its resolved results are recorded automatically.
      extendedId: null,
      // The linked Extended Check hides its DC: hiddenDc stays on until the stage is unlinked.
      extendedHiddenDc: false,
      submitting: false,
    };
    this._targets = null;
    this._pendingTargetMode = "selected";
    this._pendingTargetIds = null;
    this._pendingHelp = null;
    this._pendingOpposed = null;
    this.applyPrefill(prefill);
  }

  #snapshot() {
    const { skillFilter, submitting, selectedIds, helperIds, ...rest } = this.#formState;
    return JSON.stringify({
      ...rest,
      selectedIds: [...selectedIds],
      helperIds: [...helperIds],
      pendingMode: this._pendingTargetMode,
      pendingIds: this._pendingTargetIds,
      pendingHelp: this._pendingHelp,
      pendingOpposed: this._pendingOpposed,
    });
  }

  /**
   * Merges prefill options (e.g., from journal enrichers or macros) into the form state.
   * @returns {boolean} Whether the form state actually changed.
   */
  applyPrefill(prefill = {}) {
    if (!prefill || typeof prefill !== "object") return false;
    const s = this.#formState;
    const before = this.#snapshot();

    const reset = freshPrefillReset(prefill);
    if (reset) Object.assign(s, reset);
    if (REQUESTER_MODES.includes(prefill.mode)) this.#changeMode(prefill.mode);
    if (Object.values(DELIVERY_MODES).includes(prefill.delivery)) s.delivery = prefill.delivery;
    if (Object.values(GROUP_CRITERIA).includes(prefill.groupCriterion)) s.groupCriterion = prefill.groupCriterion;
    if (typeof prefill.title === "string") s.title = prefill.title;
    if ("dc" in prefill) {
      const { dc, invalid } = parseDc(prefill.dc);
      s.dc = dc;
      s.dcInvalid = invalid;
    }
    if ("hiddenDc" in prefill) s.hiddenDc = Boolean(prefill.hiddenDc);
    if ("allowUntrainedOverride" in prefill) s.allowUntrainedOverride = Boolean(prefill.allowUntrainedOverride);
    if ("oficioKey" in prefill) s.oficioKey = typeof prefill.oficioKey === "string" && prefill.oficioKey ? prefill.oficioKey : null;
    if ("situationalBonus" in prefill) s.situationalBonus = normalizeSessionSituationalBonus(prefill.situationalBonus);
    if ("rollMode" in prefill) s.rollMode = normalizeSessionRollMode(prefill.rollMode);
    else if (prefill.take10 === true) s.rollMode = SESSION_ROLL_MODES.TAKE10;
    Object.assign(s, prefillExtendedFields(prefill));
    const link = prefillExtendedLink(prefill);
    if (link.present) {
      s.extendedId = link.extendedId;
      const active = safeCall(() => getLatestExtended(), null);
      const activeHidden = Boolean(active?.hiddenDc) && active?.extendedId === link.extendedId;
      s.extendedHiddenDc = Boolean(link.extendedId) && (activeHidden || Boolean(prefill.extendedHiddenDc));
    }
    if (isHiddenDcLocked(s)) s.hiddenDc = true;

    const resistance = prefill.resistance ?? (prefill.checkType === "resistance" ? prefill.skillKey : null);
    if (resistance) {
      s.checkType = CHECK_TYPES.SKILL;
      s.skillKey = String(resistance);
      s.altAttribute = null;
    } else if (prefill.checkType === CHECK_TYPES.ATTRIBUTE) {
      s.checkType = CHECK_TYPES.ATTRIBUTE;
      if (prefill.attributeKey) s.attributeKey = String(prefill.attributeKey);
    } else if (prefill.skillKey || prefill.checkType === CHECK_TYPES.SKILL) {
      s.checkType = CHECK_TYPES.SKILL;
      if (prefill.skillKey) {
        s.skillKey = String(prefill.skillKey);
        // A generic "ofic" + oficioKey prefill selects the matching concrete craft chip.
        Object.assign(s, resolveCraftPrefill(s.skillKey, s.oficioKey, this.#skills()));
      }
      if (prefill.attributeKey) s.altAttribute = String(prefill.attributeKey);
    } else if (prefill.attributeKey) {
      s.checkType = CHECK_TYPES.ATTRIBUTE;
      s.attributeKey = String(prefill.attributeKey);
    }

    const targetMode = prefillTargetMode(prefill);
    if (targetMode) this._pendingTargetMode = targetMode;
    if (Array.isArray(prefill.targetIds)) {
      this._pendingTargetIds = prefill.targetIds.map(String);
      this._pendingTargetMode = "manual";
    }
    const hasLeader = prefill.leaderId !== undefined && prefill.leaderId !== null && prefill.leaderId !== "";
    const hasHelpers = Array.isArray(prefill.helperIds);
    if (hasLeader || hasHelpers) {
      this._pendingHelp = {
        leaderId: hasLeader ? String(prefill.leaderId) : null,
        helperIds: hasHelpers ? prefill.helperIds.map(String) : null,
      };
    }
    const hasSideA = prefill.sideAId !== undefined && prefill.sideAId !== null && prefill.sideAId !== "";
    const hasSideB = prefill.sideBId !== undefined && prefill.sideBId !== null && prefill.sideBId !== "";
    if (hasSideA || hasSideB) {
      this._pendingOpposed = {
        sideAId: hasSideA ? String(prefill.sideAId) : null,
        sideBId: hasSideB ? String(prefill.sideBId) : null,
      };
    }
    if (this._targets && (this._pendingTargetMode || this._pendingHelp || this._pendingOpposed)) {
      this.#loadTargets();
      this.#applyPendingTargets();
    }
    return this.#snapshot() !== before;
  }

  /** Single entry point for mode switches (UI and prefill) so Help roles are always rebuilt. */
  #changeMode(mode) {
    const s = this.#formState;
    if (mode === s.mode) return;
    const ids = this.#orderedSelection();
    s.mode = mode;
    this.#setSelection(ids);
  }

  /**
   * Current selection in meaningful order: leader first in Help mode, Side A then Side B in
   * Opposed mode, insertion order otherwise.
   */
  #orderedSelection() {
    const s = this.#formState;
    if (s.mode === CHECK_MODES.HELP) return [s.leaderId, ...s.helperIds].filter(Boolean);
    if (s.mode === CHECK_MODES.OPPOSED) return [s.sideAId, s.sideBId].filter(Boolean);
    return [...s.selectedIds];
  }

  /* -------------------------------------------- */
  /*  Data                                        */
  /* -------------------------------------------- */

  #normalizeTargets(raw) {
    return (Array.isArray(raw) ? raw : [])
      .filter((t) => t && (t.id ?? t.actorUuid))
      .map((t) => ({
        id: String(t.id ?? t.tokenUuid ?? t.actorUuid),
        actorUuid: t.actorUuid ?? null,
        tokenUuid: t.tokenUuid ?? null,
        name: t.name ?? "?",
        img: t.img || "icons/svg/mystery-man.svg",
        isPC: Boolean(t.isPC),
        isConnected: Boolean(t.isConnected),
        isSelected: Boolean(t.isSelected),
        ownerUserIds: Array.isArray(t.ownerUserIds) ? t.ownerUserIds : [],
      }));
  }

  #fetchTargets() {
    return this.#normalizeTargets(safeCall(() => getSelectableTargets(), []));
  }

  #loadTargets(fresh = this.#fetchTargets()) {
    this._targets = fresh;
    const known = new Set(this._targets.map((t) => t.id));
    const s = this.#formState;
    for (const id of [...s.selectedIds]) if (!known.has(id)) s.selectedIds.delete(id);
    for (const id of [...s.helperIds]) if (!known.has(id)) s.helperIds.delete(id);
    if (s.leaderId && !known.has(s.leaderId)) s.leaderId = null;
    if (s.sideAId && !known.has(s.sideAId)) s.sideAId = null;
    if (s.sideBId && !known.has(s.sideBId)) s.sideBId = null;
    return this._targets;
  }

  /** Maps a target id, actor UUID or token UUID to the internal target id. */
  #resolveTargetId(ref) {
    if (ref === null || ref === undefined) return null;
    const t = (this._targets ?? []).find((x) => x.id === ref || x.actorUuid === ref || x.tokenUuid === ref);
    return t?.id ?? null;
  }

  #applyPendingTargets() {
    const mode = this._pendingTargetMode;
    const ids = this._pendingTargetIds;
    const help = this._pendingHelp;
    const opposed = this._pendingOpposed;
    this._pendingTargetMode = null;
    this._pendingTargetIds = null;
    this._pendingHelp = null;
    this._pendingOpposed = null;
    if (!mode && !help && !opposed) return;

    let picked = null;
    if (mode === "all") picked = this._targets.filter((t) => t.isPC && t.isConnected).map((t) => t.id);
    else if (mode === "selected") picked = this._targets.filter((t) => t.isSelected).map((t) => t.id);
    // Explicit ids keep the caller's order (the first one is the Help leader).
    else if (mode === "manual" && ids) picked = ids.map((ref) => this.#resolveTargetId(ref)).filter(Boolean);

    if (help) {
      const base = picked ?? this.#orderedSelection();
      const helpers = help.helperIds ? help.helperIds.map((ref) => this.#resolveTargetId(ref)).filter(Boolean) : null;
      const leader = (help.leaderId ? this.#resolveTargetId(help.leaderId) : null)
        ?? base.find((id) => !helpers?.includes(id))
        ?? null;
      const rest = (helpers ?? base).filter((id) => id !== leader);
      picked = [leader, ...rest].filter(Boolean);
    }
    if (opposed) {
      const slots = resolveOpposedSlots({
        explicitA: opposed.sideAId ? this.#resolveTargetId(opposed.sideAId) : null,
        explicitB: opposed.sideBId ? this.#resolveTargetId(opposed.sideBId) : null,
        base: picked ?? this.#orderedSelection(),
      });
      // Assigned slot by slot: an explicit Side B alone must never shift into Side A.
      if (this.#formState.mode === CHECK_MODES.OPPOSED) {
        const s = this.#formState;
        s.sideAId = slots.sideAId;
        s.sideBId = slots.sideBId;
        s.selectedIds = new Set([slots.sideAId, slots.sideBId].filter(Boolean));
        s.leaderId = null;
        s.helperIds = new Set();
        return;
      }
      picked = [slots.sideAId, slots.sideBId].filter(Boolean);
    }
    if (picked) this.#setSelection([...new Set(picked)]);
  }

  /**
   * In Help mode the first id becomes the leader and the remaining ids become helpers; in Opposed
   * mode the first two ids become Side A and Side B.
   */
  #setSelection(ids) {
    const s = this.#formState;
    s.selectedIds = new Set(ids);
    const sides = s.mode === CHECK_MODES.OPPOSED ? assignOpposedSides(ids) : { sideAId: null, sideBId: null };
    s.sideAId = sides.sideAId;
    s.sideBId = sides.sideBId;
    if (s.mode === CHECK_MODES.OPPOSED) s.selectedIds = new Set([sides.sideAId, sides.sideBId].filter(Boolean));
    if (s.mode === CHECK_MODES.HELP) {
      const [leader, ...helpers] = ids;
      s.leaderId = leader ?? null;
      s.helperIds = new Set(helpers);
    } else {
      s.leaderId = null;
      s.helperIds = new Set();
    }
  }

  #skills() {
    const raw = safeCall(() => listSkillChoices(), []);
    return (Array.isArray(raw) ? raw : []).filter((sk) => sk?.key);
  }

  /** Resistances stay valid when the adapter yields no skill list, since their chips are always shown. */
  #isKnownSkill(key) {
    const skills = this.#skills();
    if (!skills.length) return T20_RESISTANCES.includes(key);
    return skills.some((sk) => sk.key === key);
  }

  #isKnownAttribute(key) {
    return this.#attributes().some((a) => a.key === key);
  }

  #attributes() {
    const raw = safeCall(() => listAttributeChoices(), []);
    const list = (Array.isArray(raw) ? raw : []).filter((a) => a?.key);
    if (list.length) return list;
    return ["for", "des", "con", "int", "sab", "car"].map((key) => ({ key, label: attributeFallbackLabel(key) }));
  }

  /** Attribute key sent to the adapter/session: the override for skills, the chosen attribute otherwise. */
  #effectiveAttributeKey() {
    const s = this.#formState;
    return s.checkType === CHECK_TYPES.ATTRIBUTE ? s.attributeKey : s.altAttribute || null;
  }

  #participants() {
    const s = this.#formState;
    const byId = new Map((this._targets ?? []).map((t) => [t.id, t]));
    const toParticipant = (t, role) => ({
      id: t.id,
      actorUuid: t.actorUuid,
      tokenUuid: t.tokenUuid,
      name: t.name,
      img: t.img,
      role,
    });
    if (s.mode === CHECK_MODES.HELP) {
      const out = [];
      const leader = byId.get(s.leaderId);
      if (leader) out.push(toParticipant(leader, "leader"));
      for (const id of s.helperIds) {
        const t = byId.get(id);
        if (t && id !== s.leaderId) out.push(toParticipant(t, "helper"));
      }
      return out;
    }
    if (s.mode === CHECK_MODES.OPPOSED) {
      const sideA = byId.get(s.sideAId);
      const sideB = s.sideBId !== s.sideAId ? byId.get(s.sideBId) : null;
      return [sideA && toParticipant(sideA, "sideA"), sideB && toParticipant(sideB, "sideB")].filter(Boolean);
    }
    if (s.mode === CHECK_MODES.EXTENDED) return [];
    return [...s.selectedIds]
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((t) => toParticipant(t, "participant"));
  }

  #validation() {
    const s = this.#formState;
    const issues = [];
    // The Extended container only needs its DC; checks and targets are chosen per stage.
    if (s.mode === CHECK_MODES.EXTENDED) {
      if (s.dcInvalid) issues.push("FATECAST.Requester.Validation.InvalidDC");
      return issues;
    }
    if (s.checkType === CHECK_TYPES.SKILL) {
      if (!s.skillKey) issues.push("FATECAST.Requester.Validation.NoSkill");
      else if (!this.#isKnownSkill(s.skillKey)) issues.push("FATECAST.Requester.Validation.InvalidSkill");
      if (s.altAttribute && !this.#isKnownAttribute(s.altAttribute)) {
        issues.push("FATECAST.Requester.Validation.InvalidAttribute");
      }
    } else if (!s.attributeKey) {
      issues.push("FATECAST.Requester.Validation.NoAttribute");
    } else if (!this.#isKnownAttribute(s.attributeKey)) {
      issues.push("FATECAST.Requester.Validation.InvalidAttribute");
    }
    if (s.dcInvalid && s.mode !== CHECK_MODES.OPPOSED) issues.push("FATECAST.Requester.Validation.InvalidDC");
    if (s.mode === CHECK_MODES.OPPOSED) {
      issues.push(...opposedSideIssues(s));
    } else if (s.mode === CHECK_MODES.HELP) {
      if (!s.leaderId) issues.push("FATECAST.Requester.Validation.NoLeader");
      if (![...s.helperIds].some((id) => id !== s.leaderId)) issues.push("FATECAST.Requester.Validation.NoHelpers");
    } else if (!s.selectedIds.size) {
      issues.push("FATECAST.Requester.Validation.NoTargets");
    }
    return issues;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    if (!this._targets) {
      this.#loadTargets();
      this.#applyPendingTargets();
    }
    context.appId = this.id;
    return context;
  }

  async _preparePartContext(partId, context, options) {
    context = await super._preparePartContext(partId, context, options);
    context.isCheck = partId === "check";
    context.isRules = partId === "rules";
    context.isTargets = partId === "targets";
    context.isFooter = partId === "footer";
    context.isHelp = this.#formState.mode === CHECK_MODES.HELP;
    context.isOpposed = this.#formState.mode === CHECK_MODES.OPPOSED;
    context.isExtended = this.#formState.mode === CHECK_MODES.EXTENDED;

    if (partId === "check") this.#prepareCheckContext(context);
    else if (partId === "rules") this.#prepareRulesContext(context);
    else if (partId === "targets") await this.#prepareTargetsContext(context);
    else if (partId === "footer") this.#prepareFooterContext(context);
    return context;
  }

  #prepareCheckContext(context) {
    const s = this.#formState;
    const skills = this.#skills();
    const skillByKey = new Map(skills.map((sk) => [sk.key, sk]));

    context.resistances = T20_RESISTANCES.map((key) => ({
      key,
      label: skillByKey.get(key)?.label ?? key.toUpperCase(),
      active: s.checkType === CHECK_TYPES.SKILL && s.skillKey === key,
    }));
    context.modes = REQUESTER_MODES.map((value) => ({
      value,
      label: MODE_LABELS[value],
      active: s.mode === value,
    }));
    context.isSkill = s.checkType === CHECK_TYPES.SKILL;
    context.isAttribute = s.checkType === CHECK_TYPES.ATTRIBUTE;
    context.skillFilter = s.skillFilter;

    const groups = new Map(SKILL_GROUPS.map((g) => [g.id, { ...g, skills: [] }]));
    for (const sk of skills) {
      groups.get(skillGroupOf(sk)).skills.push({
        key: sk.key,
        label: sk.label ?? sk.key,
        st: Boolean(sk.st),
        search: normalizeSearch(`${sk.label ?? ""} ${sk.key}`),
        active: s.skillKey === sk.key,
      });
    }
    context.skillGroups = [...groups.values()].filter((g) => g.skills.length);

    const attributes = this.#attributes();
    context.attributes = attributes.map((a) => ({
      key: a.key,
      label: a.label ?? a.key,
      active: s.attributeKey === a.key,
    }));
    context.altAttributes = [
      { value: "", label: game.i18n.localize("FATECAST.Requester.Check.DefaultAttribute"), selected: !s.altAttribute },
      ...attributes.map((a) => ({ value: a.key, label: a.label ?? a.key, selected: s.altAttribute === a.key })),
    ];
  }

  #prepareRulesContext(context) {
    const s = this.#formState;
    context.title = s.title;
    context.dc = s.dc ?? "";
    context.isOpenCheck = s.dc === null && !s.dcInvalid;
    context.dcInvalid = s.dcInvalid;
    context.dcMin = DC_MIN;
    context.dcMax = DC_MAX;
    context.dcPresets = T20_DC_PRESETS.map((value) => ({ value, active: s.dc === value }));
    context.hiddenDcLocked = isHiddenDcLocked(s);
    context.hiddenDc = s.hiddenDc || context.hiddenDcLocked;
    context.allowUntrainedOverride = s.allowUntrainedOverride;
    context.situationalBonus = s.situationalBonus;
    context.bonusMin = SITUATIONAL_BONUS_MIN;
    context.bonusMax = SITUATIONAL_BONUS_MAX;
    context.bonusNegative = s.situationalBonus < 0;
    context.bonusAtMin = s.situationalBonus <= SITUATIONAL_BONUS_MIN;
    context.bonusAtMax = s.situationalBonus >= SITUATIONAL_BONUS_MAX;
    context.rollModes = Object.values(SESSION_ROLL_MODES).map((value) => ({
      value,
      label: ROLL_MODE_LABELS[value],
      active: s.rollMode === value,
    }));
    context.isGroup = s.mode === CHECK_MODES.GROUP;
    context.criteria = Object.values(GROUP_CRITERIA).map((value) => ({
      value,
      label: CRITERION_LABELS[value],
      selected: s.groupCriterion === value,
    }));
    context.deliveries = Object.values(DELIVERY_MODES).map((value) => ({
      value,
      label: DELIVERY_LABELS[value],
      active: s.delivery === value,
    }));
    // Opposed checks compare both totals: no DC to set or hide.
    context.showDc = s.mode !== CHECK_MODES.OPPOSED;
    context.showRollRules = s.mode !== CHECK_MODES.EXTENDED;
    context.targetSuccesses = s.targetSuccesses;
    context.maxFailures = s.maxFailures;
    context.successesMin = EXTENDED_LIMITS.TARGET_SUCCESSES_MIN;
    context.successesMax = EXTENDED_LIMITS.TARGET_SUCCESSES_MAX;
    context.failuresMin = EXTENDED_LIMITS.MAX_FAILURES_MIN;
    context.failuresMax = EXTENDED_LIMITS.MAX_FAILURES_MAX;
    context.extendedLinked = Boolean(s.extendedId) && canLinkExtended(s.mode);
  }

  async #prepareTargetsContext(context) {
    const s = this.#formState;
    const isHelp = s.mode === CHECK_MODES.HELP;
    const isOpposed = s.mode === CHECK_MODES.OPPOSED;
    if (s.mode === CHECK_MODES.EXTENDED) {
      context.targets = [];
      context.hasTargets = false;
      return;
    }
    const attributes = this.#attributes();
    const attrLabel = (key) => (key ? (attributes.find((a) => a.key === key)?.label ?? attributeFallbackLabel(key)) : "");
    const hasCheck = s.checkType === CHECK_TYPES.SKILL ? Boolean(s.skillKey) : Boolean(s.attributeKey);
    const query = {
      checkType: s.checkType,
      skillKey: s.checkType === CHECK_TYPES.SKILL ? s.skillKey : null,
      attributeKey: this.#effectiveAttributeKey(),
      oficioKey: s.checkType === CHECK_TYPES.SKILL ? s.oficioKey : null,
    };

    context.targets = await Promise.all(
      (this._targets ?? []).map(async (t) => {
        const isLeader = isHelp && s.leaderId === t.id;
        const isHelper = isHelp && !isLeader && s.helperIds.has(t.id);
        const isSideA = isOpposed && s.sideAId === t.id;
        const isSideB = isOpposed && !isSideA && s.sideBId === t.id;
        const included = isHelp ? isLeader || isHelper : isOpposed ? isSideA || isSideB : s.selectedIds.has(t.id);
        const row = {
          ...t,
          isLeader,
          isHelper,
          isSideA,
          isSideB,
          included,
          preview: null,
          previewError: false,
          previewErrorText: "",
        };
        if (!included || !hasCheck) return row;
        try {
          const preview = await previewParticipantModifier(t, query);
          if (preview) {
            row.preview = {
              modifier: formatModifier(preview.total),
              negative: Number(preview.total) < 0,
              attribute: attrLabel(preview.attributeKey ?? query.attributeKey),
              // The GM override lets untrained characters roll, so the warning would be misleading.
              trainedOnlyBlocked: Boolean(preview.trainedOnlyBlocked) && !s.allowUntrainedOverride,
              tooltip: Array.isArray(preview.breakdown)
                ? preview.breakdown.map((b) => `${b?.label ?? ""} ${formatModifier(b?.value)}`.trim()).join(" · ")
                : (preview.label ?? ""),
            };
          }
        } catch (err) {
          console.warn(`${MODULE_ID} | Modifier preview failed for ${t.name}`, err);
          row.previewError = true;
          row.previewErrorText = localizeError(err);
        }
        return row;
      }),
    );
    context.hasTargets = context.targets.length > 0;
  }

  #prepareFooterContext(context) {
    const s = this.#formState;
    const issues = this.#validation();
    context.participantCount = this.#participants().length;
    context.issues = issues;
    // Multi-PJ Individual Popup: each targeted player gets their own Popup; the Chat tracks everyone.
    context.personalPopupHint =
      s.mode === CHECK_MODES.INDIVIDUAL && s.delivery === DELIVERY_MODES.POPUP && context.participantCount > 1;
    context.canSubmit = !issues.length && !s.submitting;
    context.submitting = s.submitting;
    context.showCount = s.mode !== CHECK_MODES.EXTENDED;
    context.submitLabel = s.mode === CHECK_MODES.EXTENDED
      ? "FATECAST.Requester.Submit.Extended"
      : s.delivery === DELIVERY_MODES.CHAT
        ? "FATECAST.Requester.Submit.Chat"
        : "FATECAST.Requester.Submit.Popup";
    context.submitIcon = s.mode === CHECK_MODES.EXTENDED ? "fa-list-check" : "fa-dice-d20";
  }

  /* -------------------------------------------- */
  /*  Rendering & DOM listeners                   */
  /* -------------------------------------------- */

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    // The application root persists across part renders, so delegate once here.
    this.element.addEventListener("change", this.#onChangeField.bind(this));
    this.element.addEventListener("input", this.#onInputField.bind(this));
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const native = safeCall(() => game.settings.get(MODULE_ID, SETTINGS.THEME), null) === "native";
    this.element.classList.toggle("fatecast-theme-native", native);
    this.#applySkillFilter();
  }

  #renderParts(...parts) {
    return this.render({ parts });
  }

  #applySkillFilter() {
    const root = this.element?.querySelector(".fc-skill-list");
    if (!root) return;
    const needle = normalizeSearch(this.#formState.skillFilter);
    for (const group of root.querySelectorAll("[data-skill-group]")) {
      let visible = 0;
      for (const btn of group.querySelectorAll("[data-search]")) {
        const match = !needle || btn.dataset.search.includes(needle);
        btn.hidden = !match;
        if (match) visible += 1;
      }
      group.hidden = visible === 0;
    }
  }

  #syncDcChips() {
    for (const chip of this.element.querySelectorAll("[data-action='setDc']")) {
      const active = Number(chip.dataset.dc) === this.#formState.dc;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
    }
    const { dc, dcInvalid } = this.#formState;
    this.element.querySelector(".fc-open-check")?.toggleAttribute("hidden", dc !== null || dcInvalid);
    const input = this.element.querySelector("[data-field='dc']");
    input?.classList.toggle("is-invalid", dcInvalid);
    input?.setAttribute("aria-invalid", String(dcInvalid));
  }

  /** Number inputs report non-numeric text as an empty value flagged with `validity.badInput`. */
  #readDcInput(el) {
    const s = this.#formState;
    const wasInvalid = s.dcInvalid;
    const parsed = el.validity?.badInput ? { dc: null, invalid: true } : parseDc(el.value);
    s.dc = parsed.dc;
    s.dcInvalid = parsed.invalid;
    this.#syncDcChips();
    if (wasInvalid !== s.dcInvalid) this.#renderParts("footer");
    return parsed;
  }

  #onInputField(event) {
    const el = event.target;
    switch (el?.dataset?.field) {
      case "title":
        this.#formState.title = el.value;
        break;
      case "dc":
        this.#readDcInput(el);
        break;
      case "skillFilter":
        this.#formState.skillFilter = el.value;
        this.#applySkillFilter();
        break;
      case "situationalBonus":
        // Keep typing intact; the value is normalized on change.
        if (el.value.trim() !== "" && !el.validity?.badInput) this.#setSituational(el.value, { syncInput: false });
        break;
    }
  }

  #setSituational(value, { syncInput = true } = {}) {
    const s = this.#formState;
    s.situationalBonus = normalizeSessionSituationalBonus(value);
    const root = this.element;
    if (!root) return;
    const input = root.querySelector("[data-field='situationalBonus']");
    if (input && syncInput) input.value = String(s.situationalBonus);
    input?.classList.toggle("is-negative", s.situationalBonus < 0);
    const dec = root.querySelector("[data-action='stepSituational'][data-step='-1']");
    const inc = root.querySelector("[data-action='stepSituational'][data-step='1']");
    if (dec) dec.disabled = s.situationalBonus <= SITUATIONAL_BONUS_MIN;
    if (inc) inc.disabled = s.situationalBonus >= SITUATIONAL_BONUS_MAX;
  }

  #onChangeField(event) {
    const el = event.target;
    const s = this.#formState;
    switch (el?.dataset?.field) {
      case "dc": {
        const { invalid } = this.#readDcInput(el);
        // Show the clamped value, but keep invalid text so the GM can correct it.
        if (!invalid) el.value = s.dc ?? "";
        break;
      }
      case "hiddenDc":
        if (!el.checked && isHiddenDcLocked(s)) {
          el.checked = true;
          s.hiddenDc = true;
          ui.notifications?.warn(game.i18n.localize("FATECAST.Requester.Extended.HiddenDcLocked"));
          break;
        }
        s.hiddenDc = el.checked;
        break;
      case "allowUntrainedOverride":
        s.allowUntrainedOverride = el.checked;
        this.#renderParts("targets");
        break;
      case "situationalBonus":
        this.#setSituational(el.validity?.badInput ? 0 : el.value);
        break;
      case "groupCriterion":
        if (Object.values(GROUP_CRITERIA).includes(el.value)) s.groupCriterion = el.value;
        break;
      case "targetSuccesses":
        s.targetSuccesses = clampTargetSuccesses(el.value, s.targetSuccesses);
        el.value = String(s.targetSuccesses);
        break;
      case "maxFailures":
        s.maxFailures = clampMaxFailures(el.value, s.maxFailures);
        el.value = String(s.maxFailures);
        break;
      case "sideA":
      case "sideB":
        if (el.checked) {
          Object.assign(s, pickOpposedSide(s, el.dataset.field === "sideA" ? "a" : "b", el.value));
          s.selectedIds = new Set([s.sideAId, s.sideBId].filter(Boolean));
        }
        this.#renderParts("targets", "footer");
        break;
      case "altAttribute":
        s.altAttribute = el.value || null;
        this.#renderParts("targets");
        break;
      case "target":
        if (el.checked) s.selectedIds.add(el.value);
        else s.selectedIds.delete(el.value);
        this.#renderParts("targets", "footer");
        break;
      case "leader":
        if (el.checked) {
          s.leaderId = el.value;
          s.helperIds.delete(el.value);
        }
        this.#renderParts("targets", "footer");
        break;
      case "helper":
        if (el.value === s.leaderId) {
          el.checked = false;
          break;
        }
        if (el.checked) s.helperIds.add(el.value);
        else s.helperIds.delete(el.value);
        this.#renderParts("targets", "footer");
        break;
    }
  }

  /* -------------------------------------------- */
  /*  Actions (bound to the app instance)         */
  /* -------------------------------------------- */

  static _onPickResistance(_event, target) {
    const key = target.dataset.key;
    if (!T20_RESISTANCES.includes(key)) return;
    Object.assign(this.#formState, { checkType: CHECK_TYPES.SKILL, skillKey: key, altAttribute: null });
    this.#renderParts("check", "targets", "footer");
  }

  static _onSetMode(_event, target) {
    const mode = target.dataset.mode;
    if (!REQUESTER_MODES.includes(mode) || mode === this.#formState.mode) return;
    this.#changeMode(mode);
    this.#renderParts("check", "rules", "targets", "footer");
  }

  static _onSetCheckType(_event, target) {
    const type = target.dataset.type;
    if (!Object.values(CHECK_TYPES).includes(type) || type === this.#formState.checkType) return;
    this.#formState.checkType = type;
    this.#renderParts("check", "targets", "footer");
  }

  static _onPickSkill(_event, target) {
    this.#formState.checkType = CHECK_TYPES.SKILL;
    this.#formState.skillKey = target.dataset.key;
    this.#renderParts("check", "targets", "footer");
  }

  static _onPickAttribute(_event, target) {
    this.#formState.checkType = CHECK_TYPES.ATTRIBUTE;
    this.#formState.attributeKey = target.dataset.key;
    this.#renderParts("check", "targets", "footer");
  }

  static _onSetDc(_event, target) {
    this.#formState.dc = normalizeDc(target.dataset.dc);
    this.#formState.dcInvalid = false;
    this.#renderParts("rules", "footer");
  }

  static _onClearDc() {
    this.#formState.dc = null;
    this.#formState.dcInvalid = false;
    this.#renderParts("rules", "footer");
  }

  static _onStepSituational(event, target) {
    const raw = target.dataset.step;
    if (raw === "reset") return this.#setSituational(0);
    const step = Number.parseInt(raw, 10) || 0;
    this.#setSituational(this.#formState.situationalBonus + (event?.shiftKey ? step * 5 : step));
  }

  static _onSetRollMode(_event, target) {
    const mode = normalizeSessionRollMode(target.dataset.rollMode);
    if (mode === this.#formState.rollMode) return;
    this.#formState.rollMode = mode;
    this.#renderParts("rules");
  }

  static _onSetDelivery(_event, target) {
    const delivery = target.dataset.delivery;
    if (!Object.values(DELIVERY_MODES).includes(delivery)) return;
    this.#formState.delivery = delivery;
    this.#renderParts("rules", "footer");
  }

  static _onSelectAllPCs() {
    this.#loadTargets();
    const picked = this._targets.filter((t) => t.isPC && t.isConnected).map((t) => t.id);
    if (!picked.length) ui.notifications.warn(game.i18n.localize("FATECAST.Requester.Targets.NoConnectedPCs"));
    this.#setSelection(picked);
    this.#renderParts("targets", "footer");
  }

  static _onSelectCanvasTokens() {
    this.#loadTargets();
    const picked = this._targets.filter((t) => t.isSelected).map((t) => t.id);
    if (!picked.length) ui.notifications.warn(game.i18n.localize("FATECAST.Requester.Targets.NoCanvasSelection"));
    this.#setSelection(picked);
    this.#renderParts("targets", "footer");
  }

  static _onClearTargets() {
    this.#setSelection([]);
    this.#renderParts("targets", "footer");
  }

  static _onUnlinkExtended() {
    this.#formState.extendedId = null;
    this.#formState.extendedHiddenDc = false;
    this.#renderParts("rules", "footer");
  }

  /** Extended mode creates the tracker container; the Tracker HUD opens via the transport event. */
  async #submitExtended() {
    const s = this.#formState;
    const issues = this.#validation();
    if (issues.length) {
      ui.notifications.warn(game.i18n.localize(issues[0]));
      return;
    }
    s.submitting = true;
    let started = false;
    try {
      await this.#renderParts("footer");
      await startExtendedCheck(normalizeExtendedConfig({
        title: s.title,
        dc: s.dc,
        hiddenDc: s.hiddenDc,
        targetSuccesses: s.targetSuccesses,
        maxFailures: s.maxFailures,
      }));
      started = true;
    } catch (err) {
      console.error(`${MODULE_ID} | startExtendedCheck failed`, err);
      ui.notifications.error(game.i18n.format("FATECAST.Requester.Errors.StartFailed", { error: localizeError(err) }));
    } finally {
      s.submitting = false;
    }
    if (!started) {
      if (this.rendered) this.#renderParts("footer");
      return;
    }
    try {
      await this.close();
    } catch (err) {
      console.error(`${MODULE_ID} | Failed to close the Requester after starting an extended check`, err);
    }
  }

  /**
   * Re-reads the scene before submitting. Returns the names of selected targets that vanished
   * (after pruning them and re-rendering), or an empty array when the selection is intact.
   */
  #refreshTargetsForSubmit() {
    const previous = new Map((this._targets ?? []).map((t) => [t.id, t]));
    const wanted = this.#orderedSelection();
    const fresh = this.#fetchTargets();
    const known = new Set(fresh.map((t) => t.id));
    const vanished = wanted.filter((id) => !known.has(id));
    this.#loadTargets(fresh);
    if (vanished.length) this.#renderParts("targets", "footer");
    return vanished.map((id) => previous.get(id)?.name ?? id);
  }

  static async _onSubmit() {
    const s = this.#formState;
    if (s.submitting) return;
    if (s.mode === CHECK_MODES.EXTENDED) return this.#submitExtended();

    const vanished = this.#refreshTargetsForSubmit();
    if (vanished.length) {
      ui.notifications.warn(
        game.i18n.format("FATECAST.Requester.Targets.Vanished", { names: vanished.join(", ") }),
      );
      return;
    }

    const issues = this.#validation();
    if (issues.length) {
      ui.notifications.warn(game.i18n.localize(issues[0]));
      return;
    }

    const participants = this.#participants();
    const isOpposed = s.mode === CHECK_MODES.OPPOSED;
    const payload = {
      title: s.title.trim(),
      mode: s.mode,
      delivery: s.delivery,
      checkType: s.checkType,
      skillKey: s.checkType === CHECK_TYPES.SKILL ? s.skillKey : null,
      attributeKey: this.#effectiveAttributeKey(),
      oficioKey: s.checkType === CHECK_TYPES.SKILL ? s.oficioKey : null,
      dc: isOpposed ? null : s.dc,
      hiddenDc: isOpposed ? false : s.hiddenDc || isHiddenDcLocked(s),
      allowUntrainedOverride: s.allowUntrainedOverride,
      situationalBonus: normalizeSessionSituationalBonus(s.situationalBonus),
      rollMode: normalizeSessionRollMode(s.rollMode),
      groupCriterion: s.mode === CHECK_MODES.GROUP ? s.groupCriterion : GROUP_CRITERIA.INDIVIDUAL,
      participants,
    };
    if (s.mode === CHECK_MODES.HELP) {
      payload.leaderId = s.leaderId;
      payload.helperIds = participants.filter((p) => p.role === "helper").map((p) => p.id);
    }
    if (isOpposed) {
      payload.sideAId = s.sideAId;
      payload.sideBId = s.sideBId;
    }
    if (s.extendedId && canLinkExtended(s.mode)) payload.extendedId = s.extendedId;

    s.submitting = true;
    let started = false;
    try {
      await this.#renderParts("footer");
      const session = await startSession(payload);
      started = true;
      warnUnavailableParticipants(session);
    } catch (err) {
      console.error(`${MODULE_ID} | startSession failed`, err);
      ui.notifications.error(game.i18n.format("FATECAST.Requester.Errors.StartFailed", { error: localizeError(err) }));
    } finally {
      s.submitting = false;
    }

    if (!started) {
      if (this.rendered) this.#renderParts("footer");
      return;
    }
    // The session is already live; a close failure must not be reported as a start failure.
    try {
      await this.close();
    } catch (err) {
      console.error(`${MODULE_ID} | Failed to close the Requester after starting a session`, err);
    }
  }

  _onClose(options) {
    super._onClose(options);
    if (activeRequester === this) activeRequester = null;
  }
}

/** Opens (or refocuses) the GM Requester, optionally prefilled. GM only. */
export function openRequester(prefill = {}) {
  if (!game.user?.isGM) {
    ui.notifications.warn(game.i18n.localize("FATECAST.Requester.Errors.GMOnly"));
    return null;
  }
  if (activeRequester) {
    const app = activeRequester;
    const changed = app.applyPrefill(prefill);
    if (changed) renderRequester(app);
    else if (app.rendered) {
      if (app.minimized) app.maximize?.();
      app.bringToFront?.();
    }
    // Otherwise the first render is still in flight and will pick up the current state.
    return app;
  }
  activeRequester = new FatecastRequesterApp(prefill);
  renderRequester(activeRequester);
  return activeRequester;
}

function renderRequester(app) {
  Promise.resolve(app.render({ force: true }))
    .then(() => app.bringToFront?.())
    .catch((err) => {
      console.error(`${MODULE_ID} | Failed to render the Requester`, err);
      if (activeRequester === app && !app.rendered) activeRequester = null;
    });
}
