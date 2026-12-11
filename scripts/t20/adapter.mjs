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

// Attribute-check bonus categories read by tormenta20 1.6.7 `rollAtributo`.
const PHYSICAL_ATTRIBUTES = Object.freeze(new Set(["for", "des", "con"]));
const MENTAL_ATTRIBUTES = Object.freeze(new Set(["int", "sab", "car"]));
const DICE_TERM_PATTERN = /\d*d\d+/i;
const SAFE_DICE_FORMULA = /^[\d\s+\-*/().dkhl]+$/i;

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

/** `CONFIG.T20.oficios` is a `Set` in tormenta20 1.6.7; arrays and plain objects are accepted too. */
export function isConfigOficio(key) {
  const oficios = t20Config()?.oficios;
  if (typeof key !== "string" || !key || !oficios) return false;
  if (typeof oficios.has === "function") return Boolean(oficios.has(key));
  if (Array.isArray(oficios)) return oficios.includes(key);
  return typeof oficios === "object" && Object.hasOwn(oficios, key);
}

function isCraftKey(key, label = "") {
  if (typeof key !== "string" || !key || key === OFICIO_GENERIC_KEY) return false;
  return (
    KNOWN_OFICIO_KEYS.has(key) ||
    OFICIO_KEY_PATTERN.test(key) ||
    isConfigOficio(key) ||
    (typeof label === "string" && OFICIO_LABEL_PATTERN.test(label))
  );
}

function isConcreteOficioEntry(key, entry) {
  if (typeof key !== "string" || !key || key === OFICIO_GENERIC_KEY) return false;
  if (!entry || typeof entry !== "object") return false;
  return entry.oficio === true || isCraftKey(key, typeof entry.label === "string" ? entry.label : "");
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

function getPath(obj, path) {
  return path.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
}

/** Roll data for `@` references; minimal actors without `getRollData` expose system data and attribute values. */
function actorRollData(actor) {
  if (typeof actor?.getRollData === "function") {
    try {
      const data = actor.getRollData();
      if (data && typeof data === "object") return data;
    } catch (err) {
      globalThis.console?.warn?.("Fatecast adapter: getRollData failed", err);
    }
  }
  const system = actor?.system && typeof actor.system === "object" ? actor.system : {};
  const data = { ...system };
  for (const [key, attr] of Object.entries(system.atributos ?? {})) {
    if (!(key in data) && typeof attr?.value === "number") data[key] = attr.value;
  }
  return data;
}

/** Evaluates a deterministic arithmetic expression (+ - * / and parentheses); null otherwise. */
export function evaluateArithmetic(expression) {
  const src = String(expression ?? "").replace(/\s+/g, "");
  if (!src || !/^[\d.+\-*/()]+$/.test(src)) return null;
  let i = 0;
  const fail = () => {
    throw new SyntaxError(src);
  };
  const parseFactor = () => {
    const ch = src[i];
    if (ch === "+" || ch === "-") {
      i += 1;
      const v = parseFactor();
      return ch === "-" ? -v : v;
    }
    if (ch === "(") {
      i += 1;
      const v = parseExpr();
      if (src[i] !== ")") fail();
      i += 1;
      return v;
    }
    const match = /^\d+(?:\.\d+)?/.exec(src.slice(i));
    if (!match) fail();
    i += match[0].length;
    return Number(match[0]);
  };
  const parseTerm = () => {
    let v = parseFactor();
    while (src[i] === "*" || src[i] === "/") {
      const op = src[i++];
      const r = parseFactor();
      v = op === "*" ? v * r : v / r;
    }
    return v;
  };
  const parseExpr = () => {
    let v = parseTerm();
    while (src[i] === "+" || src[i] === "-") {
      const op = src[i++];
      const r = parseTerm();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  try {
    const value = parseExpr();
    return i === src.length && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Folds tormenta20 bonus parts (numbers, `@path` formulas or arrays of them) into a static
 * value; parts that still roll dice after resolving roll data are kept as formula terms.
 */
function collectBonusParts(value, rollData, out) {
  if (value === null || value === undefined || value === "") return out;
  if (Array.isArray(value)) {
    for (const part of value) collectBonusParts(part, rollData, out);
    return out;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) out.value += value;
    return out;
  }
  if (typeof value !== "string") return out;
  const formula = value
    .replace(/@([A-Za-z_][\w.]*)/g, (_m, path) => {
      const resolved = getPath(rollData, path);
      if (typeof resolved === "number" && Number.isFinite(resolved)) return `(${resolved})`;
      if (typeof resolved === "string" && resolved.trim()) return `(${resolved.trim()})`;
      return "0";
    })
    .trim();
  const numeric = evaluateArithmetic(formula);
  if (numeric !== null) out.value += numeric;
  else if (DICE_TERM_PATTERN.test(formula) && SAFE_DICE_FORMULA.test(formula)) out.extraParts.push(formula);
  return out;
}

/** Category aliases tormenta20 1.6.7 `getRollData()` exposes for `modificadores.atributos.*`. */
const ATTRIBUTE_BONUS_ALIASES = Object.freeze([
  { alias: "atributo", source: "geral", applies: () => true },
  { alias: "fisicos", source: "fisicos", applies: (key) => PHYSICAL_ATTRIBUTES.has(key) },
  { alias: "mentais", source: "mentais", applies: (key) => MENTAL_ATTRIBUTES.has(key) },
]);

/**
 * Attribute-check bonuses exactly as tormenta20 1.6.7 `rollAtributo` applies them:
 * `@atributo` always, `@fisicos` for for/des/con, `@mentais` for int/sab/car, plus `bonuses[key]`.
 * Each alias resolves through `getRollData()` when it defines it, otherwise falls back to the
 * matching `bonuses.geral|fisicos|mentais` entry — never both, so nothing is counted twice.
 * Numeric parts are summed before truncating.
 */
export function getAttributeCheckBonus(actor, attributeKey) {
  const out = { value: 0, extraParts: [] };
  const raw = actor?.system?.modificadores?.atributos;
  const bonuses = raw && typeof raw === "object" ? raw : {};
  const rollData = actorRollData(actor);
  for (const { alias, source, applies } of ATTRIBUTE_BONUS_ALIASES) {
    if (!applies(attributeKey)) continue;
    const fromRollData = rollData && Object.hasOwn(rollData, alias) ? rollData[alias] : undefined;
    collectBonusParts(fromRollData ?? bonuses[source], rollData, out);
  }
  if (Object.hasOwn(bonuses, attributeKey)) collectBonusParts(bonuses[attributeKey], rollData, out);
  out.value = Math.trunc(out.value) || 0;
  return out;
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
      extraParts: [],
      skillData,
    };
  }

  if (attributeKey) {
    const attribute = requireAttribute(actor, attributeKey);
    const bonus = getAttributeCheckBonus(actor, attributeKey);
    return {
      skillKey: null,
      attributeKey,
      baseModifier: requireFiniteModifier(attribute.value, attributeKey) + bonus.value,
      trainedOnly: false,
      trained: true,
      trainedOnlyBlocked: false,
      isResistance: false,
      label: attributeKey,
      extraParts: bonus.extraParts,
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

// Extra parts are additive sums, so appending them keeps their value (`a + (-1d4 + 1)` == `a - 1d4 + 1`).
function appendFormulaPart(formula, part) {
  const text = typeof part === "string" ? part.trim() : "";
  if (!text || !SAFE_DICE_FORMULA.test(text)) return formula;
  if (text.startsWith("-") || text.startsWith("+")) return `${formula} ${text[0]} ${text.slice(1).trim()}`;
  return `${formula} + ${text}`;
}

/** Builds a clean Foundry Roll formula string, e.g. "1d20 + 8 + 2" or "2d20kh - 1". */
export function buildCheckFormula({
  baseModifier = 0,
  situationalBonus = 0,
  helpBonusApplied = 0,
  rollMode = ROLL_MODES.NORMAL,
  take10 = false,
  extraParts = [],
} = {}) {
  const base = take10 === true ? "10" : D20_TERMS[safeRollMode(rollMode)];
  let formula = base;
  formula = appendTerm(formula, toFiniteInt(baseModifier));
  for (const part of Array.isArray(extraParts) ? extraParts : []) formula = appendFormulaPart(formula, part);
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
    extraParts: prepared.extraParts,
  });

  const roll = new RollClass(formula);
  // Never wait on manual dice resolvers: the GM session queue is serialized behind this roll.
  await roll.evaluate({ allowInteractive: false });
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
      isCraft: def?.oficio === true || isCraftKey(key, typeof def?.label === "string" ? def.label : ""),
      st: Boolean(def?.st ?? def?.trainedOnly),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
}

/**
 * Maps a generic `ofic` + `oficioKey` prefill onto the concrete craft choice the Requester lists
 * (it never lists `ofic` itself). Anything else is returned unchanged.
 */
export function resolveCraftPrefill(skillKey, oficioKey, choices = null) {
  if (skillKey !== OFICIO_GENERIC_KEY || typeof oficioKey !== "string" || !oficioKey) return { skillKey, oficioKey };
  const list = Array.isArray(choices) ? choices : listSkillChoices();
  const match = list.find((choice) => choice?.key === oficioKey && choice.isCraft);
  return match ? { skillKey: match.key, oficioKey: null } : { skillKey, oficioKey };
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
  // Only linked tokens stand for their world Actor; a synthetic token never selects its base Actor.
  const controlledActorIds = new Set(
    controlled.filter((t) => t.document?.actorLink).map((t) => t.actor?.id).filter(Boolean),
  );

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

export async function previewParticipantModifier(
  target,
  { checkType = "skill", skillKey = null, attributeKey = null, oficioKey = null } = {},
) {
  const actor = await resolveActor(target?.tokenUuid || target?.actorUuid || target?.id);
  if (!actor) throw codedError("ACTOR_NOT_FOUND", `Fatecast adapter: actor not found for "${target?.name ?? "?"}"`);
  const effectiveSkill = checkType === "attribute" ? null : skillKey;
  const prepared = prepareActorCheck(actor, {
    skillKey: effectiveSkill,
    attributeKey: attributeKey || null,
    oficioKey: effectiveSkill ? oficioKey : null,
  });
  return {
    total: prepared.baseModifier,
    attributeKey: prepared.attributeKey,
    trainedOnlyBlocked: prepared.trainedOnlyBlocked,
    extraParts: [...prepared.extraParts],
    label: prepared.label,
  };
}
