// Journal enricher: `@Fatecast[pericia=percepcao cd=25 titulo="..."]{Rótulo opcional}`.
// Renders a GM-only inline button that opens the Requester prefilled (never auto-fires a check).
// Pure parsing helpers stay importable in Node: no top-level access to CONFIG, game or document.
import {
  CHECK_MODES,
  DELIVERY_MODES,
  GROUP_CRITERIA,
  MODULE_ID,
  SETTINGS,
  T20_ATTRIBUTES,
  T20_RESISTANCES,
  THEMES,
} from "./constants.mjs";

export const ENRICHER_ID = `${MODULE_ID}-check`;
export const ENRICHER_SELECTOR = ".fc-enricher-btn[data-fatecast-args]";

export const MAX_RAW_ARGS_LENGTH = 2000;
// Matches `maxlength="120"` on the Requester title input (templates/requester.hbs).
export const MAX_TITLE_LENGTH = 120;
const MAX_LABEL_LENGTH = 120;

/*
 * Tag pattern. Each alternative inside `[...]` starts with a distinct character class
 * (plain char, backslash escape, double quote, single quote), so the scanner cannot backtrack
 * catastrophically. Unquoted `[` and `]` are both excluded, so an unclosed `@Fatecast[...` stops
 * at the next `@Fatecast[` instead of swallowing it. Quoted strings are balanced, so
 * `titulo="Porta [pesada]"` does not end the tag at the inner `]`. Arguments must be non-empty.
 * Group 1 = raw args, group 2 = optional `{label}`.
 */
const TAG_SOURCE =
  String.raw`@Fatecast\[((?:[^\[\]"'\\\n]|\\.|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')+)\]` +
  String.raw`(?:\{([^{}\n]{1,${MAX_LABEL_LENGTH}})\})?`;

/** Global pattern for Foundry's enricher registry (stateful `lastIndex`: prefer {@link createFatecastTagPattern}). */
export const FATECAST_TAG_PATTERN = new RegExp(TAG_SOURCE, "g");

/** Fresh global pattern instance, safe for independent `exec`/`matchAll` loops. */
export function createFatecastTagPattern() {
  return new RegExp(TAG_SOURCE, "g");
}

const ANCHORED_TAG_PATTERN = new RegExp(`^${TAG_SOURCE}$`);

/** NFD + strip combining marks + lowercase + trim: `Percepção` → `percepcao`. */
export function normalizeToken(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim();
}

// Enum values additionally ignore spaces, `_` and `-` (`escolher 10`, `take_10`).
const normalizeEnum = (value) => normalizeToken(value).replace(/[\s_-]+/g, "");

const aliasMap = (groups) => {
  const map = new Map();
  for (const [canonical, aliases] of Object.entries(groups)) {
    map.set(normalizeEnum(canonical), canonical);
    for (const alias of aliases) map.set(normalizeEnum(alias), canonical);
  }
  return map;
};

const KEY_ALIASES = aliasMap({
  skill: ["pericia", "perícia", "skill"],
  resistance: ["resistencia", "resistência", "resistance", "res"],
  attribute: ["atributo", "attribute", "attr"],
  oficio: ["oficio", "ofício", "craft"],
  mode: ["tipo", "type", "checkmode"],
  delivery: ["modo", "delivery"],
  targets: ["alvos", "targets", "target"],
  title: ["titulo", "título", "title"],
  dc: ["cd", "dc"],
  hiddenDc: ["oculta", "oculto", "hiddendc", "hidden"],
  allowUntrained: ["st", "untrained", "allowuntrained"],
  bonus: ["bonus", "bônus"],
  successes: ["sucessos", "successes"],
  failures: ["falhas", "failures"],
  criterion: ["criterio", "critério", "criterion"],
  rollMode: ["rolagem", "rollmode"],
});
// The internal field name "mode" is not a tag key: `mode=popup` would be ambiguous with `modo=`.
KEY_ALIASES.delete("mode");

// Verified against tormenta20 1.6.6 / 1.6.7 `CONFIG.T20.pericias` keys.
const SKILL_ALIASES = aliasMap({
  perc: ["percepcao", "percepção"],
  refl: ["reflexos", "ref"],
  fort: ["fortitude"],
  vont: ["vontade"],
  furt: ["furtividade"],
  dipl: ["diplomacia"],
  inti: ["intimidacao", "intimidação"],
  inve: ["investigacao", "investigação"],
  ladi: ["ladinagem"],
  mist: ["misticismo"],
  atle: ["atletismo"],
  acro: ["acrobacia"],
  cura: [],
  sobr: ["sobrevivencia", "sobrevivência"],
  reli: ["religiao", "religião"],
  nobr: ["nobreza"],
  conh: ["conhecimento"],
  intu: ["intuicao", "intuição"],
  enga: ["enganacao", "enganação"],
  guer: ["guerra"],
  ades: ["adestramento"],
  atua: ["atuacao", "atuação"],
  cava: ["cavalgar"],
  inic: ["iniciativa"],
  joga: ["jogatina"],
  luta: [],
  pont: ["pontaria"],
  pilo: ["pilotagem"],
  ofic: ["oficio", "ofício", "craft"],
});

const ATTRIBUTE_ALIASES = aliasMap({
  for: ["forca", "força", "str"],
  des: ["destreza", "dex"],
  con: ["constituicao", "constituição"],
  int: ["inteligencia", "inteligência"],
  sab: ["sabedoria", "wis"],
  car: ["carisma", "cha"],
});

const MODE_ALIASES = aliasMap({
  [CHECK_MODES.INDIVIDUAL]: [],
  [CHECK_MODES.GROUP]: ["grupo"],
  [CHECK_MODES.HELP]: ["ajuda"],
  [CHECK_MODES.OPPOSED]: ["oposto", "oposta"],
  [CHECK_MODES.EXTENDED]: ["estendido", "estendida"],
});

const DELIVERY_ALIASES = aliasMap({ [DELIVERY_MODES.POPUP]: [], [DELIVERY_MODES.CHAT]: [] });

const TARGET_ALIASES = aliasMap({
  all: ["todos", "todas"],
  selected: ["selecionados", "selecionado", "selecionadas"],
});

const CRITERION_ALIASES = aliasMap({
  [GROUP_CRITERIA.INDIVIDUAL]: [],
  [GROUP_CRITERIA.MAJORITY]: ["maioria"],
  [GROUP_CRITERIA.ALL]: ["todos"],
});

// Values match `SESSION_ROLL_MODES` in session.mjs.
const ROLL_MODE_ALIASES = aliasMap({
  normal: [],
  kh: ["vantagem", "advantage"],
  kl: ["desvantagem", "disadvantage"],
  take10: ["escolher10", "escolha10"],
});

// Verified against tormenta20 1.6.6 / 1.6.7 craft keys (`KNOWN_OFICIO_KEYS` in scripts/t20/adapter.mjs).
const OFICIO_ALIASES = aliasMap({
  alfa: ["alfaiate"],
  alqu: ["alquimia"],
  arme: ["armeiro"],
  arte: ["artesanato"],
  carp: ["carpinteiro", "carpintaria"],
  cozi: ["cozinheiro", "culinaria", "culinária"],
  escr: ["escriba"],
  faze: ["fazendeiro"],
  ferr: ["ferreiro", "ferraria"],
  joal: ["joalheiro", "joalheria"],
  mine: ["minerador", "mineracao", "mineração"],
  pesc: ["pescador", "pesca"],
});

const BOOLEAN_ALIASES = new Map([
  ...["true", "sim", "yes", "1"].map((v) => [v, true]),
  ...["false", "nao", "no", "0"].map((v) => [v, false]),
]);

const OPEN_DC_VALUES = new Set(["aberto", "aberta", "open", "nenhuma", "none"]);

const NUMBER_BOUNDS = Object.freeze({
  dc: [1, 100],
  bonus: [-30, 30],
  successes: [1, 20],
  failures: [1, 10],
});

const BOOLEAN_KEYS = new Set(["hiddenDc", "allowUntrained"]);
const PRIVACY_KEYS = new Set(["hiddenDc"]);
const SKILL_KEY_SHAPE = /^[a-z][a-z0-9]{3}$/;
const OFICIO_KEY_SHAPE = /^[a-z0-9_-]{2,32}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Strict integer: rejects `25abc`, `20.5`, `NaN`, `Infinity`, `1e2` and out-of-range values. */
export function parseStrictInteger(value, [min, max] = [-Infinity, Infinity]) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return null;
    return value >= min && value <= max ? value : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^[+-]?\d{1,6}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * `true`/`sim`/`yes`/`1` → true, `false`/`não`/`no`/`0` → false, anything else → null (never truthy-coerced).
 * Only trims, lowercases and strips diacritics: signs and punctuation are kept, so `-1`/`+1` are rejected.
 */
export function parseBoolean(raw) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return null;
  const result = BOOLEAN_ALIASES.get(normalizeToken(raw));
  return result === undefined ? null : result;
}

export const parseBooleanValue = parseBoolean;

const stripControl = (text) => String(text).replace(/[\u0000-\u001f\u007f]+/g, " ");

const cleanText = (text, max) => {
  const clean = stripControl(text).replace(/\s+/g, " ").trim();
  return clean ? [...clean].slice(0, max).join("") : null;
};

/**
 * Hand-written scanner: `key=value`, `key="quoted value"`, `key='quoted'` or a bare `key` (flag).
 * Whitespace around `=` is allowed (`oculta = false` is `oculta`→`false`, never a bare flag).
 * Quoted values keep spaces, `=`, `[` and `]`; `\"`, `\'` and `\\` are unescaped inside quotes.
 * A closing quote must be followed by whitespace or end-of-input; trailing junk is dropped and
 * reported as `junkAfterQuote`. An unclosed quote consumes the rest of the input and is reported
 * in `warnings` (never throws).
 * @returns {{ tokens: Array<{key: string, value: string|null}>, warnings: string[] }}
 */
export function tokenizeFatecastArgs(input) {
  const text = typeof input === "string" ? input.slice(0, MAX_RAW_ARGS_LENGTH) : "";
  const tokens = [];
  const warnings = [];
  const isSpace = (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\u00a0";
  let i = 0;

  const readQuoted = () => {
    const quote = text[i++];
    let out = "";
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        const next = text[i + 1];
        out += next === quote || next === "\\" || next === '"' || next === "'" ? next : ch + next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        i++;
        return out;
      }
      out += ch;
      i++;
    }
    warnings.push("unclosedQuote");
    return out;
  };

  const readBare = (stopAtEquals) => {
    let out = "";
    while (i < text.length && !isSpace(text[i]) && !(stopAtEquals && text[i] === "=")) out += text[i++];
    return out;
  };

  const isQuote = (ch) => ch === '"' || ch === "'";
  const skipSpaces = () => {
    while (i < text.length && isSpace(text[i])) i++;
  };
  // After a closing quote only whitespace/end (or `=` after a quoted key) may follow.
  const dropJunk = (allowEquals) => {
    if (i >= text.length || isSpace(text[i]) || (allowEquals && text[i] === "=")) return false;
    while (i < text.length && !isSpace(text[i])) i++;
    warnings.push("junkAfterQuote");
    return true;
  };

  while (i < text.length) {
    if (isSpace(text[i])) {
      i++;
      continue;
    }
    const quotedKey = isQuote(text[i]);
    const key = quotedKey ? readQuoted() : readBare(true);
    if (quotedKey && dropJunk(true)) continue;
    const afterKey = i;
    skipSpaces();
    let value = null;
    if (text[i] === "=") {
      i++;
      skipSpaces();
      if (isQuote(text[i])) {
        value = readQuoted();
        // Junk after the closing quote invalidates the value (fail closed for privacy keys).
        if (dropJunk(false)) value = "";
      } else {
        value = readBare(false);
      }
    } else {
      i = afterKey;
    }
    if (key) tokens.push({ key, value });
    else if (value !== null) warnings.push("emptyKey");
  }
  return { tokens, warnings };
}

function emptyParsed() {
  return {
    skill: null,
    resistance: null,
    attribute: null,
    oficio: null,
    mode: null,
    delivery: null,
    targets: null,
    title: null,
    dc: undefined,
    hiddenDc: null,
    allowUntrained: null,
    bonus: null,
    successes: null,
    failures: null,
    criterion: null,
    rollMode: null,
    label: null,
    truncated: false,
    invalidPrivacy: false,
    empty: false,
    unknownKeys: [],
    invalid: [],
    warnings: [],
  };
}

function resolveSkill(value) {
  const norm = normalizeEnum(value);
  const alias = SKILL_ALIASES.get(norm);
  if (alias) return alias;
  return SKILL_KEY_SHAPE.test(norm) ? norm : null;
}

function interpretValue(field, value) {
  if (BOOLEAN_KEYS.has(field)) return value === null ? true : parseBoolean(value);
  if (value === null) return null;
  switch (field) {
    case "skill":
      return resolveSkill(value);
    case "resistance": {
      const key = resolveSkill(value);
      return T20_RESISTANCES.includes(key) ? key : null;
    }
    case "attribute":
      return ATTRIBUTE_ALIASES.get(normalizeEnum(value)) ?? null;
    case "oficio": {
      const alias = OFICIO_ALIASES.get(normalizeEnum(value));
      if (alias) return alias;
      const key = normalizeToken(value);
      return OFICIO_KEY_SHAPE.test(key) ? key : null;
    }
    case "mode":
      return MODE_ALIASES.get(normalizeEnum(value)) ?? null;
    case "delivery":
      return DELIVERY_ALIASES.get(normalizeEnum(value)) ?? null;
    case "targets":
      return TARGET_ALIASES.get(normalizeEnum(value)) ?? null;
    case "criterion":
      return CRITERION_ALIASES.get(normalizeEnum(value)) ?? null;
    case "rollMode":
      return ROLL_MODE_ALIASES.get(normalizeEnum(value)) ?? null;
    case "title":
      return cleanText(value, MAX_TITLE_LENGTH);
    case "dc":
      if (OPEN_DC_VALUES.has(normalizeEnum(value))) return { open: true };
      return parseStrictInteger(value, NUMBER_BOUNDS.dc);
    case "bonus":
    case "successes":
    case "failures":
      return parseStrictInteger(value, NUMBER_BOUNDS[field]);
    default:
      return null;
  }
}

/**
 * Parses the inside of `@Fatecast[...]` (or a full `@Fatecast[...]{label}` tag).
 * Keys and enum values are case/diacritic-insensitive and accept PT/EN aliases. Unknown keys are
 * ignored (listed in `unknownKeys`), invalid values are ignored (listed in `invalid`). For duplicated
 * keys the last *valid* occurrence wins. Never throws.
 * Fail-closed flags: `truncated` (args over {@link MAX_RAW_ARGS_LENGTH}), `invalidPrivacy` (an
 * unparseable `oculta`/`hidden`/`hiddendc` value) and `empty` (no tokens); see {@link isBlockedTag}.
 */
export function parseFatecastTag(rawArgs, { label = null } = {}) {
  const parsed = emptyParsed();
  let args = typeof rawArgs === "string" ? rawArgs : "";
  let tagLabel = label;
  const trimmed = args.trim();
  if (trimmed.startsWith("@Fatecast[")) {
    const full = ANCHORED_TAG_PATTERN.exec(trimmed);
    if (full) {
      args = full[1];
      tagLabel ??= full[2] ?? null;
    }
  }
  if (args.length > MAX_RAW_ARGS_LENGTH) {
    parsed.truncated = true;
    parsed.warnings.push("truncated");
  }

  const { tokens, warnings } = tokenizeFatecastArgs(args);
  parsed.warnings.push(...warnings);
  parsed.empty = tokens.length === 0;
  const values = new Map();
  for (const { key, value } of tokens) {
    const rawKey = normalizeToken(key);
    const field = FORBIDDEN_KEYS.has(rawKey) ? undefined : KEY_ALIASES.get(normalizeEnum(key));
    if (!field) {
      if (parsed.unknownKeys.length < 20) parsed.unknownKeys.push(cleanText(key, 40) ?? "");
      continue;
    }
    const result = interpretValue(field, value);
    if (result === null || result === undefined) {
      parsed.invalid.push(field);
      if (PRIVACY_KEYS.has(field)) parsed.invalidPrivacy = true;
      continue;
    }
    values.set(field, result);
  }

  for (const [field, result] of values) {
    if (field === "dc") parsed.dc = result?.open ? null : result;
    else parsed[field] = result;
  }
  // `pericia=fort` is a resistance as well.
  if (!parsed.resistance && T20_RESISTANCES.includes(parsed.skill)) parsed.resistance = parsed.skill;
  if (tagLabel !== null && tagLabel !== undefined) parsed.label = cleanText(tagLabel, MAX_LABEL_LENGTH);
  return parsed;
}

/** A tag that must never become an actionable button (truncated, ambiguous privacy or empty). */
export function isBlockedTag(parsed) {
  return Boolean(!parsed || parsed.truncated || parsed.invalidPrivacy || parsed.empty);
}

/**
 * Plain prefill object for `FatecastRequesterApp#applyPrefill` (and the Extended setup).
 * Accepts a parsed tag or a raw argument string; only explicitly provided fields are emitted.
 */
export function buildPrefillFromTag(parsedOrRaw) {
  const tag =
    typeof parsedOrRaw === "string"
      ? parseFatecastTag(parsedOrRaw)
      : parsedOrRaw && typeof parsedOrRaw === "object"
        ? parsedOrRaw
        : parseFatecastTag("");
  const prefill = {};
  const pick = (value, allowed) => (allowed.includes(value) ? value : null);

  const mode = pick(tag.mode, Object.values(CHECK_MODES));
  if (mode) prefill.mode = mode;
  const delivery = pick(tag.delivery, Object.values(DELIVERY_MODES));
  if (delivery) prefill.delivery = delivery;

  const resistance = pick(tag.resistance, T20_RESISTANCES);
  const attribute = pick(tag.attribute, T20_ATTRIBUTES);
  const skill = typeof tag.skill === "string" && SKILL_KEY_SHAPE.test(tag.skill) ? tag.skill : null;
  const oficio = typeof tag.oficio === "string" && OFICIO_KEY_SHAPE.test(tag.oficio) ? tag.oficio : null;
  if (resistance) {
    prefill.checkType = "skill";
    prefill.skillKey = resistance;
    prefill.resistance = resistance;
  } else if (oficio || skill) {
    prefill.checkType = "skill";
    prefill.skillKey = oficio && (!skill || skill === "ofic") ? "ofic" : skill;
    if (oficio && prefill.skillKey === "ofic") prefill.oficioKey = oficio;
    if (attribute) prefill.attributeKey = attribute;
  } else if (attribute) {
    prefill.checkType = "attribute";
    prefill.attributeKey = attribute;
  }

  if (tag.dc === null) prefill.dc = null;
  else if (parseStrictInteger(tag.dc, NUMBER_BOUNDS.dc) !== null) prefill.dc = tag.dc;
  if (typeof tag.hiddenDc === "boolean") prefill.hiddenDc = tag.hiddenDc;
  if (typeof tag.allowUntrained === "boolean") prefill.allowUntrainedOverride = tag.allowUntrained;
  if (parseStrictInteger(tag.bonus, NUMBER_BOUNDS.bonus) !== null) prefill.situationalBonus = tag.bonus;
  const targetMode = pick(tag.targets, ["all", "selected"]);
  if (targetMode) prefill.targetMode = targetMode;
  const title = typeof tag.title === "string" ? cleanText(tag.title, MAX_TITLE_LENGTH) : null;
  if (title) prefill.title = title;
  const criterion = pick(tag.criterion, Object.values(GROUP_CRITERIA));
  if (criterion) prefill.groupCriterion = criterion;
  const rollMode = pick(tag.rollMode, ["normal", "kh", "kl", "take10"]);
  if (rollMode) prefill.rollMode = rollMode;

  const successes = parseStrictInteger(tag.successes, NUMBER_BOUNDS.successes);
  const failures = parseStrictInteger(tag.failures, NUMBER_BOUNDS.failures);
  if (successes !== null) prefill.targetSuccesses = successes;
  if (failures !== null) prefill.maxFailures = failures;
  if (successes !== null || failures !== null) {
    prefill.extended = {};
    if (successes !== null) prefill.extended.targetSuccesses = successes;
    if (failures !== null) prefill.extended.maxFailures = failures;
  }
  return prefill;
}

/** Strict active-GM check: only the single active GM may see or use enriched check buttons. */
export function isActiveGM() {
  const game = globalThis.game;
  return Boolean(game?.user && game?.users?.activeGM && game.user === game.users.activeGM);
}

function localize(key, data) {
  const i18n = globalThis.game?.i18n;
  try {
    if (data && typeof i18n?.format === "function") return i18n.format(key, data);
    if (typeof i18n?.localize === "function") return i18n.localize(key);
  } catch {
    // Fall through to the raw key.
  }
  return key;
}

const MODE_LABEL_KEYS = Object.freeze({
  [CHECK_MODES.INDIVIDUAL]: "FATECAST.Modes.Individual",
  [CHECK_MODES.GROUP]: "FATECAST.Modes.Group",
  [CHECK_MODES.HELP]: "FATECAST.Modes.Help",
  [CHECK_MODES.OPPOSED]: "FATECAST.Modes.Opposed",
  [CHECK_MODES.EXTENDED]: "FATECAST.Modes.Extended",
});

function configLabel(group, key) {
  const entry = globalThis.CONFIG?.T20?.[group]?.[key];
  const raw = typeof entry === "string" ? entry : entry?.label;
  return typeof raw === "string" && raw ? localize(raw) : null;
}

/** Visible button text: `{label}` > `titulo=` > skill/attribute name > generic requester label. */
export function describeFatecastTag(parsed, prefill = buildPrefillFromTag(parsed)) {
  if (parsed?.label) return parsed.label;
  if (prefill.title) return prefill.title;
  if (prefill.oficioKey) return prefill.oficioKey;
  if (prefill.skillKey) return configLabel("pericias", prefill.skillKey) ?? prefill.skillKey.toUpperCase();
  if (prefill.attributeKey) return configLabel("atributos", prefill.attributeKey) ?? prefill.attributeKey.toUpperCase();
  return localize("FATECAST.Controls.OpenRequester");
}

function badgeText(prefill) {
  const parts = [];
  if (prefill.mode && prefill.mode !== CHECK_MODES.INDIVIDUAL) parts.push(localize(MODE_LABEL_KEYS[prefill.mode]));
  if (prefill.dc === null) parts.push(localize("FATECAST.Chat.DC.Open"));
  else if (Number.isInteger(prefill.dc)) {
    parts.push(localize(prefill.hiddenDc ? "FATECAST.Chat.DC.HiddenValue" : "FATECAST.Chat.DC.Value", { dc: prefill.dc }));
  }
  return parts.join(" · ");
}

function isNativeTheme() {
  try {
    return globalThis.game?.settings?.get?.(MODULE_ID, SETTINGS.THEME) === THEMES.NATIVE;
  } catch {
    return false;
  }
}

function createRedactedElement(doc) {
  const span = doc.createElement("span");
  span.classList.add("fc-enricher-redacted");
  span.setAttribute("hidden", "");
  span.setAttribute("aria-hidden", "true");
  return span;
}

// Non-actionable GM-only marker: no `data-fatecast-args`, so the delegated listener ignores it.
function createBlockedElement(doc, parsed) {
  const span = doc.createElement("span");
  span.classList.add("fc-enricher-btn", "fc-enricher-blocked", isNativeTheme() ? "fatecast-theme-native" : "fatecast-theme-dark-fantasy");
  span.setAttribute("aria-disabled", "true");
  const reason = parsed?.truncated ? "truncated" : parsed?.invalidPrivacy ? "invalidPrivacy" : "empty";
  span.dataset.fatecastBlocked = reason;
  span.setAttribute("title", localize("FATECAST.Errors.InvalidAction"));

  const icon = doc.createElement("i");
  icon.classList.add("fa-solid", "fa-triangle-exclamation", "fc-enricher-icon");
  icon.setAttribute("aria-hidden", "true");
  span.appendChild(icon);

  const label = doc.createElement("span");
  label.classList.add("fc-enricher-label");
  label.textContent = "@Fatecast";
  span.appendChild(label);
  return span;
}

/**
 * Builds the inline button for one regex match.
 * Anyone but the active GM gets an empty hidden `<span>` so Foundry replaces (redacts) the raw
 * `@Fatecast[...]` text; returning `null` would leave the tag, DC included, visible. `null` is only
 * returned when no document is available.
 * Security note: enrichment only redacts rendered output. The raw page source (including every
 * `@Fatecast[...]` tag and its DC) is still replicated to every user who can see the page, and a
 * Foundry `<section class="secret">` block only hides content in the rendered HTML: it does NOT
 * stop an Observer from inspecting the raw page source. Secret DCs must live in GM-only Journal
 * pages, or be left out of tags on pages shared with players.
 * Truncated, privacy-ambiguous or empty tags render a non-actionable marker (fail closed).
 * DOM is built only with createElement/textContent/setAttribute/dataset: user text is never parsed as HTML.
 */
export function createFatecastEnricherElement(match, { doc = globalThis.document } = {}) {
  if (typeof doc?.createElement !== "function") return null;
  if (!isActiveGM()) return createRedactedElement(doc);
  const rawArgs = typeof match?.[1] === "string" ? match[1] : "";
  const parsed = parseFatecastTag(rawArgs, { label: match?.[2] ?? null });
  if (isBlockedTag(parsed)) return createBlockedElement(doc, parsed);
  const prefill = buildPrefillFromTag(parsed);

  const button = doc.createElement("a");
  button.classList.add("fc-enricher-btn", isNativeTheme() ? "fatecast-theme-native" : "fatecast-theme-dark-fantasy");
  button.setAttribute("role", "button");
  button.setAttribute("tabindex", "0");
  button.setAttribute("draggable", "false");
  button.dataset.fatecastArgs = rawArgs;
  if (parsed.label) button.dataset.fatecastLabel = parsed.label;
  // No aria-label: the visible text (`Percepção · CD 25`) is the accessible name.
  button.setAttribute("title", localize("FATECAST.Controls.OpenRequester"));

  const icon = doc.createElement("i");
  icon.classList.add("fa-solid", "fa-dice-d20", "fc-enricher-icon");
  icon.setAttribute("aria-hidden", "true");
  button.appendChild(icon);

  const label = doc.createElement("span");
  label.classList.add("fc-enricher-label");
  label.textContent = describeFatecastTag(parsed, prefill);
  button.appendChild(label);

  const badge = badgeText(prefill);
  if (badge) {
    const badgeEl = doc.createElement("span");
    badgeEl.classList.add("fc-enricher-badge");
    badgeEl.textContent = badge;
    button.appendChild(badgeEl);
  }
  return button;
}

const registry = {
  onActivate: null,
  entry: null,
  doc: null,
  onClick: null,
  onKeydown: null,
  unregister: null,
};

/**
 * Click/keyboard activation. Always re-parses the stored args and re-checks the active GM;
 * modifiers (Shift/Ctrl/Alt) never bypass the Requester confirmation.
 * @returns {boolean} Whether `onActivate` was called.
 */
export function activateFatecastButton(button) {
  if (!button || !isActiveGM()) return false;
  const onActivate = registry.onActivate;
  if (typeof onActivate !== "function") return false;
  const rawArgs = button.dataset?.fatecastArgs;
  if (typeof rawArgs !== "string") return false;
  const parsed = parseFatecastTag(rawArgs);
  if (isBlockedTag(parsed)) return false;
  const prefill = buildPrefillFromTag(parsed);
  try {
    const result = onActivate(prefill);
    if (result && typeof result.catch === "function") {
      result.catch((err) => console.error(`${MODULE_ID} | Journal enricher activation failed`, err));
    }
  } catch (err) {
    console.error(`${MODULE_ID} | Journal enricher activation failed`, err);
  }
  return true;
}

function findButton(event) {
  const target = event?.target;
  return typeof target?.closest === "function" ? target.closest(ENRICHER_SELECTOR) : null;
}

function handleClick(event) {
  const button = findButton(event);
  if (!button) return;
  event.preventDefault?.();
  event.stopPropagation?.();
  activateFatecastButton(button);
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function isEditableTarget(target) {
  return Boolean(target && (target.isContentEditable || EDITABLE_TAGS.has(String(target.tagName ?? "").toUpperCase())));
}

function handleKeydown(event) {
  if (event?.key !== "Enter" && event?.key !== " " && event?.key !== "Spacebar") return;
  if (event.repeat || isEditableTarget(event.target)) return;
  const button = findButton(event);
  if (!button) return;
  event.preventDefault?.();
  event.stopPropagation?.();
  activateFatecastButton(button);
}

/**
 * Registers the `@Fatecast[...]` enricher and one delegated click/keydown listener. Idempotent:
 * repeated calls only update `onActivate` and return the same unregister function.
 * Safe to call in Node (missing CONFIG/document are skipped).
 */
export function registerFatecastEnricher({ onActivate } = {}) {
  if (typeof onActivate === "function") registry.onActivate = onActivate;

  const enrichers = globalThis.CONFIG?.TextEditor?.enrichers;
  if (Array.isArray(enrichers) && !enrichers.some((e) => e === registry.entry || e?.id === ENRICHER_ID)) {
    registry.entry ??= {
      id: ENRICHER_ID,
      pattern: createFatecastTagPattern(),
      enricher: async (match) => createFatecastEnricherElement(match),
    };
    enrichers.push(registry.entry);
  }

  const doc = globalThis.document;
  if (!registry.doc && typeof doc?.addEventListener === "function") {
    registry.doc = doc;
    registry.onClick = handleClick;
    registry.onKeydown = handleKeydown;
    doc.addEventListener("click", handleClick, true);
    doc.addEventListener("keydown", handleKeydown, true);
  }

  registry.unregister ??= () => {
    const list = globalThis.CONFIG?.TextEditor?.enrichers;
    if (Array.isArray(list) && registry.entry) {
      const index = list.indexOf(registry.entry);
      if (index >= 0) list.splice(index, 1);
    }
    if (registry.doc) {
      registry.doc.removeEventListener?.("click", registry.onClick, true);
      registry.doc.removeEventListener?.("keydown", registry.onKeydown, true);
    }
    Object.assign(registry, { onActivate: null, entry: null, doc: null, onClick: null, onKeydown: null, unregister: null });
  };
  return registry.unregister;
}
