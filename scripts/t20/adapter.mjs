// Tormenta20 1.6.6–1.6.7 adapter. Foundry globals are only touched at call time so
// this module stays importable from node:test.
import { T20_ATTRIBUTES, T20_RESISTANCES } from "../constants.mjs";
import { extractNatural, isResistanceSkill } from "./rules.mjs";

export const SITUATIONAL_BONUS_MIN = -30;
export const SITUATIONAL_BONUS_MAX = 30;

export const ROLL_MODES = Object.freeze({
  NORMAL: "normal",
  ADVANTAGE: "advantage",
  DISADVANTAGE: "disadvantage",
});

const D20_TERMS = Object.freeze({
  [ROLL_MODES.NORMAL]: "1d20",
  [ROLL_MODES.ADVANTAGE]: "2d20kh",
  [ROLL_MODES.DISADVANTAGE]: "2d20kl",
});

const OFICIO_GENERIC_KEY = "ofic";
const OFICIO_LABEL_PATTERN = /of[ií]cio/i;
// Concrete T20 JDA craft keys (e.g. `alqu`, `arme`); custom crafts are recognized by
// CONFIG.T20.oficios, an explicit `oficio` flag, an `ofi<n>` key or an "Ofício (...)" label.
const KNOWN_OFICIO_KEYS = Object.freeze(
  new Set(["alfa", "alqu", "arme", "arte", "carp", "cozi", "escr", "faze", "ferr", "joal", "mine", "pesc"]),
);
const OFICIO_KEY_PATTERN = /^ofi(?!c$)\w+$/;

function toFiniteInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function clone(value) {
  if (value === null || value === undefined) return value;
  if (typeof globalThis.structuredClone === "function") {
    try {
      return globalThis.structuredClone(value);
    } catch {
      // Fall through for non-cloneable values (e.g. class instances with functions).
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function clampSituationalBonus(value) {
  const n = toFiniteInt(value);
  return Math.min(SITUATIONAL_BONUS_MAX, Math.max(SITUATIONAL_BONUS_MIN, n));
}

function t20Config() {
  return globalThis.CONFIG?.T20 ?? null;
}

export function getT20Skills() {
  const pericias = t20Config()?.pericias;
  return pericias && typeof pericias === "object" ? pericias : {};
}

export function getT20Resistances() {
  const resistencias = t20Config()?.resistencias;
  if (Array.isArray(resistencias) && resistencias.length) return [...resistencias];
  if (resistencias && typeof resistencias === "object") {
    const keys = Object.keys(resistencias);
    if (keys.length) return keys;
  }
  return [...T20_RESISTANCES];
}

export function getT20Attributes() {
  const atributos = t20Config()?.atributos;
  if (Array.isArray(atributos) && atributos.length) return [...atributos];
  if (atributos && typeof atributos === "object") {
    const keys = Object.keys(atributos);
    if (keys.length) return keys;
  }
  return [...T20_ATTRIBUTES];
}

function isActorLike(obj) {
  return Boolean(obj && typeof obj === "object" && (obj.system || obj.documentName === "Actor"));
}

/** Resolves an Actor from a UUID, TokenDocument (synthetic actor) or Actor instance. */
export async function resolveActor(uuidOrDoc) {
  if (!uuidOrDoc) return null;
  let doc = uuidOrDoc;
  if (typeof uuidOrDoc === "string") {
    if (typeof globalThis.fromUuid !== "function") return null;
    try {
      doc = await globalThis.fromUuid(uuidOrDoc);
    } catch {
      return null;
    }
  }
  if (!doc || typeof doc !== "object") return null;
  if (doc.documentName === "Actor") return doc;
  if (doc.actor) return doc.actor;
  return isActorLike(doc) ? doc : null;
}

function isConcreteOficioEntry(key, entry) {
  if (typeof key !== "string" || !key || key === OFICIO_GENERIC_KEY) return false;
  if (!entry || typeof entry !== "object") return false;
  const configOficios = t20Config()?.oficios;
  const label = typeof entry.label === "string" ? entry.label : "";
  return (
    KNOWN_OFICIO_KEYS.has(key) ||
    OFICIO_KEY_PATTERN.test(key) ||
    entry.oficio === true ||
    OFICIO_LABEL_PATTERN.test(label) ||
    Boolean(configOficios && typeof configOficios === "object" && Object.hasOwn(configOficios, key))
  );
}

function ownPericias(actor) {
  const pericias = actor?.system?.pericias;
  return pericias && typeof pericias === "object" ? pericias : null;
}

/** Lists concrete Oficio entries present on an actor (the generic `ofic` key is ignored). */
export function getActorOficios(actor) {
  const pericias = ownPericias(actor);
  if (!pericias) return [];
  const result = [];
  for (const [key, entry] of Object.entries(pericias)) {
    if (!isConcreteOficioEntry(key, entry)) continue;
    const label = typeof entry.label === "string" ? entry.label : "";
    result.push({
      key,
      label: label || key,
      st: Boolean(entry.st),
      treinado: Boolean(entry.treinado),
      value: toFiniteInt(entry.value),
    });
  }
  return result;
}

export function isTrainedOnlyBlocked(skillData) {
  return Boolean(skillData?.st && !skillData?.treinado);
}

function resolveSkillKey(actor, skillKey, oficioKey) {
  const pericias = ownPericias(actor);
  if (typeof skillKey !== "string" || !pericias || !Object.hasOwn(pericias, skillKey)) {
    throw codedError("SKILL_NOT_FOUND", `Fatecast adapter: skill "${skillKey}" not found on actor`);
  }
  if (skillKey !== OFICIO_GENERIC_KEY) return skillKey;
  const oficios = getActorOficios(actor);
  if (oficioKey) {
    if (
      typeof oficioKey === "string" &&
      Object.hasOwn(pericias, oficioKey) &&
      isConcreteOficioEntry(oficioKey, pericias[oficioKey])
    ) {
      return oficioKey;
    }
    throw codedError("OFICIO_UNRESOLVED", `Fatecast adapter: "${oficioKey}" is not a concrete Oficio on actor`);
  }
  if (oficios.length === 1) return oficios[0].key;
  throw codedError(
    "OFICIO_UNRESOLVED",
    `Fatecast adapter: generic "ofic" requires an explicit oficioKey (${oficios.length} candidates)`,
  );
}

function requireAttribute(actor, attributeKey) {
  const atributos = actor?.system?.atributos;
  if (
    typeof attributeKey !== "string" ||
    !atributos ||
    typeof atributos !== "object" ||
    !Object.hasOwn(atributos, attributeKey) ||
    !atributos[attributeKey] ||
    typeof atributos[attributeKey] !== "object"
  ) {
    throw codedError("ATTRIBUTE_NOT_FOUND", `Fatecast adapter: attribute "${attributeKey}" not found on actor`);
  }
  return atributos[attributeKey];
}

function requireFiniteModifier(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw codedError("INVALID_MODIFIER", `Fatecast adapter: "${label}" has a non-finite modifier (${value})`);
  }
  return Math.trunc(value);
}

/** Computes the static modifier for a check without mutating the actor. */
export function prepareActorCheck(actor, { skillKey = null, attributeKey = null, oficioKey = null } = {}) {
  if (skillKey) {
    const resolvedSkillKey = resolveSkillKey(actor, skillKey, oficioKey);
    if (attributeKey) requireAttribute(actor, attributeKey);
    let skillData;
    if (typeof actor?.system?.prepareSkill === "function") {
      skillData = actor.system.prepareSkill(resolvedSkillKey, attributeKey ? { atributo: attributeKey } : {});
    } else {
      skillData = clone(actor.system.pericias[resolvedSkillKey]);
      if (attributeKey && skillData?.atributo !== attributeKey) {
        throw codedError(
          "ALTERNATE_ATTRIBUTE_UNSUPPORTED",
          `Fatecast adapter: cannot apply attribute "${attributeKey}" to "${resolvedSkillKey}" without prepareSkill`,
        );
      }
    }
    if (!skillData || typeof skillData !== "object") {
      throw codedError("SKILL_NOT_FOUND", `Fatecast adapter: skill "${resolvedSkillKey}" not found on actor`);
    }
    return {
      skillKey: resolvedSkillKey,
      attributeKey: skillData.atributo ?? attributeKey ?? null,
      baseModifier: requireFiniteModifier(skillData.value, resolvedSkillKey),
      trainedOnly: Boolean(skillData.st),
      trained: Boolean(skillData.treinado),
      trainedOnlyBlocked: isTrainedOnlyBlocked(skillData),
      isResistance: isResistanceSkill(resolvedSkillKey, getT20Resistances()),
      label: skillData.label ?? resolvedSkillKey,
      skillData,
    };
  }

  if (attributeKey) {
    const attribute = requireAttribute(actor, attributeKey);
    return {
      skillKey: null,
      attributeKey,
      baseModifier: requireFiniteModifier(attribute.value, attributeKey),
      trainedOnly: false,
      trained: true,
      trainedOnlyBlocked: false,
      isResistance: false,
      label: attributeKey,
      skillData: null,
    };
  }

  throw codedError("CHECK_UNDEFINED", "Fatecast adapter: a skillKey or attributeKey is required");
}

function safeRollMode(rollMode) {
  return typeof rollMode === "string" && Object.hasOwn(D20_TERMS, rollMode) ? rollMode : ROLL_MODES.NORMAL;
}

function appendTerm(formula, value) {
  if (!value) return formula;
  return value > 0 ? `${formula} + ${value}` : `${formula} - ${Math.abs(value)}`;
}

/** Builds a clean Foundry Roll formula string, e.g. "1d20 + 8 + 2" or "2d20kh - 1". */
export function buildCheckFormula({
  baseModifier = 0,
  situationalBonus = 0,
  helpBonusApplied = 0,
  rollMode = ROLL_MODES.NORMAL,
  take10 = false,
} = {}) {
  const base = take10 === true ? "10" : D20_TERMS[safeRollMode(rollMode)];
  let formula = base;
  formula = appendTerm(formula, toFiniteInt(baseModifier));
  formula = appendTerm(formula, clampSituationalBonus(situationalBonus));
  formula = appendTerm(formula, toFiniteInt(helpBonusApplied));
  return formula;
}

/**
 * Evaluates a single Foundry Roll for an actor check. Never calls actor.rollPericia /
 * actor.rollAtributo (they may open dialogs or spend PM).
 */
export async function evaluateActorRoll(actor, options = {}) {
  const {
    skillKey = null,
    attributeKey = null,
    oficioKey = null,
    situationalBonus = 0,
    helpBonusApplied = 0,
    rollMode = ROLL_MODES.NORMAL,
    take10 = false,
    allowUntrainedOverride = false,
    RollClass = globalThis.Roll,
  } = options;

  if (typeof take10 !== "boolean") {
    throw codedError("INVALID_TAKE10", "Fatecast adapter: take10 must be a boolean");
  }
  const prepared = prepareActorCheck(actor, { skillKey, attributeKey, oficioKey });
  if (prepared.trainedOnlyBlocked && !allowUntrainedOverride) {
    throw codedError("TRAINED_ONLY_BLOCKED", `Fatecast adapter: "${prepared.label}" requires training`);
  }
  if (typeof RollClass !== "function") {
    throw codedError("ROLL_UNAVAILABLE", "Fatecast adapter: Roll class is unavailable");
  }

  const safeMode = safeRollMode(rollMode);
  const clampedSituational = clampSituationalBonus(situationalBonus);
  const safeHelpBonus = toFiniteInt(helpBonusApplied);
  const formula = buildCheckFormula({
    baseModifier: prepared.baseModifier,
    situationalBonus: clampedSituational,
    helpBonusApplied: safeHelpBonus,
    rollMode: safeMode,
    take10,
  });

  const roll = new RollClass(formula);
  await roll.evaluate();
  const total = Number(roll.total);
  if (!Number.isFinite(total)) {
    throw codedError("INVALID_ROLL", `Fatecast adapter: roll "${formula}" produced a non-finite total`);
  }

  return {
    roll,
    rollJSON: typeof roll.toJSON === "function" ? roll.toJSON() : null,
    formula,
    total,
    natural: take10 ? null : extractNatural(roll.terms),
    baseModifier: prepared.baseModifier,
    situationalBonus: clampedSituational,
    helpBonusApplied: safeHelpBonus,
    take10,
    rollMode: take10 ? "take10" : safeMode,
    isResistance: prepared.isResistance,
    skillKey: prepared.skillKey,
    attributeKey: prepared.attributeKey,
  };
}

export function canUserRollForActor(actor, user) {
  return Boolean(user?.isGM || actor?.testUserPermission?.(user, "OWNER"));
}

function localizeText(keyOrText) {
  if (!keyOrText) return "";
  const i18n = globalThis.game?.i18n;
  if (i18n?.has?.(keyOrText)) return i18n.localize(keyOrText);
  return String(keyOrText);
}

export function listSkillChoices() {
  const skills = getT20Skills();
  const resistanceKeys = new Set(getT20Resistances());
  return Object.entries(skills)
    .filter(([key]) => key !== "ofic")
    .map(([key, def]) => ({
      key,
      label: localizeText(def?.label ?? key),
      defaultAttribute: def?.atributo ?? null,
      isResistance: resistanceKeys.has(key),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
}

export function listAttributeChoices() {
  const attrs = getT20Attributes();
  return Object.entries(attrs).map(([key, def]) => ({
    key,
    label: localizeText(typeof def === "string" ? def : def?.label ?? key.toUpperCase()),
  }));
}

export function getSelectableTargets() {
  const game = globalThis.game;
  const canvas = globalThis.canvas;
  const results = [];
  const seenActorIds = new Set();
  const seenIds = new Set();

  const controlled = canvas?.tokens?.controlled ?? [];
  const controlledActorIds = new Set(controlled.map((t) => t.actor?.id).filter(Boolean));

  const getOwners = (actor) => {
    if (!actor || !game?.users) return [];
    const ids = [];
    for (const u of game.users) {
      if (u.isGM) continue;
      if (typeof actor.testUserPermission === "function" && actor.testUserPermission(u, "OWNER")) {
        ids.push(u.id);
      }
    }
    return ids;
  };

  const isConnectedOwner = (ownerIds) =>
    ownerIds.some((id) => Boolean(game?.users?.get?.(id)?.active));

  for (const token of controlled) {
    const doc = token.document;
    const actor = token.actor;
    if (!doc || !actor) continue;
    const isLinked = Boolean(doc.actorLink);
    const id = isLinked ? actor.uuid : doc.uuid;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    if (isLinked) seenActorIds.add(actor.id);
    const ownerUserIds = getOwners(actor);
    results.push({
      id,
      actorUuid: actor.uuid,
      tokenUuid: isLinked ? null : doc.uuid,
      name: doc.name || actor.name || "?",
      img: doc.texture?.src || actor.img || "icons/svg/mystery-man.svg",
      isPC: actor.type === "character" && (actor.hasPlayerOwner || ownerUserIds.length > 0),
      isConnected: isConnectedOwner(ownerUserIds),
      isSelected: true,
      ownerUserIds,
    });
  }

  for (const actor of game?.actors ?? []) {
    if (actor.type !== "character") continue;
    if (seenActorIds.has(actor.id)) continue;
    const ownerUserIds = getOwners(actor);
    if (!actor.hasPlayerOwner && ownerUserIds.length === 0) continue;
    seenActorIds.add(actor.id);
    seenIds.add(actor.uuid);
    results.push({
      id: actor.uuid,
      actorUuid: actor.uuid,
      tokenUuid: null,
      name: actor.name || "?",
      img: actor.img || "icons/svg/mystery-man.svg",
      isPC: true,
      isConnected: isConnectedOwner(ownerUserIds),
      isSelected: controlledActorIds.has(actor.id),
      ownerUserIds,
    });
  }

  return results;
}

export async function previewParticipantModifier(target, { checkType = "skill", skillKey = null, attributeKey = null } = {}) {
  const actor = await resolveActor(target?.tokenUuid || target?.actorUuid || target?.id);
  if (!actor) return null;
  const effectiveSkill = checkType === "attribute" ? null : skillKey;
  const prepared = prepareActorCheck(actor, {
    skillKey: effectiveSkill,
    attributeKey: attributeKey || null,
  });
  return {
    total: prepared.baseModifier,
    attributeKey: prepared.attributeKey,
    untrainedBlocked: prepared.untrainedBlocked,
    label: prepared.label,
  };
}
