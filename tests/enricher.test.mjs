import test from "node:test";
import assert from "node:assert/strict";
import {
  ENRICHER_ID,
  FATECAST_TAG_PATTERN,
  buildPrefillFromTag,
  createFatecastEnricherElement,
  createFatecastTagPattern,
  isActiveGM,
  parseBoolean,
  parseFatecastTag,
  registerFatecastEnricher,
  tokenizeFatecastArgs,
} from "../scripts/enricher.mjs";

// Minimal DOM: no innerHTML/outerHTML/insertAdjacentHTML, so any HTML-string usage throws.
class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.textContent = "";
    this.isContentEditable = false;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((n) => classes.add(n)),
      contains: (n) => classes.has(n),
      toggle: (n, force) => (force ?? !classes.has(n) ? classes.add(n) : classes.delete(n)),
      values: () => [...classes],
    };
  }
  set innerHTML(_) {
    throw new Error("innerHTML is forbidden");
  }
  get innerHTML() {
    throw new Error("innerHTML is forbidden");
  }
  set outerHTML(_) {
    throw new Error("outerHTML is forbidden");
  }
  get outerHTML() {
    throw new Error("outerHTML is forbidden");
  }
  insertAdjacentHTML() {
    throw new Error("insertAdjacentHTML is forbidden");
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  closest(selector) {
    assert.equal(selector, ".fc-enricher-btn[data-fatecast-args]");
    for (let el = this; el; el = el.parentNode) {
      if (el.classList?.contains("fc-enricher-btn") && typeof el.dataset?.fatecastArgs === "string") return el;
    }
    return null;
  }
  get allText() {
    return [this.textContent, ...this.children.map((c) => c.allText)].join("");
  }
}

function fakeDocument() {
  const listeners = [];
  return {
    listeners,
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
    removeEventListener: (type, fn) => {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    dispatch(type, event) {
      for (const l of listeners.filter((x) => x.type === type)) l.fn(event);
    },
  };
}

const gmUser = { id: "gm", isGM: true };
const assistant = { id: "gm2", isGM: true };
const player = { id: "pl", isGM: false };

function withFoundry(fn, { user = gmUser, activeGM = gmUser, theme = "dark-fantasy" } = {}) {
  const saved = { game: globalThis.game, CONFIG: globalThis.CONFIG, document: globalThis.document };
  const doc = fakeDocument();
  globalThis.document = doc;
  globalThis.CONFIG = { TextEditor: { enrichers: [] } };
  globalThis.game = {
    user,
    users: { activeGM },
    settings: { get: (_m, key) => (key === "theme" ? theme : undefined) },
    i18n: {
      localize: (k) => k,
      format: (k, data) => `${k}:${JSON.stringify(data)}`,
    },
  };
  return Promise.resolve()
    .then(() => fn({ doc }))
    .finally(() => {
      Object.assign(globalThis, saved);
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k];
    });
}

const matchOf = (text) => [...text.matchAll(createFatecastTagPattern())][0];

test("module imports cleanly and is inert without Foundry globals", () => {
  assert.equal(globalThis.game, undefined);
  assert.equal(isActiveGM(), false);
  assert.equal(createFatecastEnricherElement(matchOf("@Fatecast[cd=10]")), null);
  const unregister = registerFatecastEnricher({ onActivate: () => {} });
  assert.equal(typeof unregister, "function");
  unregister();
});

test("prompt example 1: perception, popup, all targets, quoted title", () => {
  const prefill = buildPrefillFromTag('pericia=percepcao cd=25 modo=popup alvos=todos titulo="Sentir a emboscada"');
  assert.deepEqual(prefill, {
    delivery: "popup",
    checkType: "skill",
    skillKey: "perc",
    dc: 25,
    targetMode: "all",
    title: "Sentir a emboscada",
  });
});

test("prompt example 2: reflex resistance via chat for selected tokens", () => {
  assert.deepEqual(buildPrefillFromTag("resistencia=ref cd=22 modo=chat alvos=selecionados"), {
    delivery: "chat",
    checkType: "skill",
    skillKey: "refl",
    resistance: "refl",
    dc: 22,
    targetMode: "selected",
  });
});

test("prompt example 3: attribute check with hidden DC and brackets inside the title", () => {
  const text = '@Fatecast[atributo=for cd=18 oculta=true titulo="Arrombar a porta [pesada]"]';
  const match = matchOf(text);
  assert.equal(match[0], text);
  assert.deepEqual(buildPrefillFromTag(match[1]), {
    checkType: "attribute",
    attributeKey: "for",
    dc: 18,
    hiddenDc: true,
    title: "Arrombar a porta [pesada]",
  });
});

test("prompt example 4: extended check exposes top-level and nested progress targets", () => {
  const prefill = buildPrefillFromTag('tipo=estendido sucessos=4 falhas=3 cd=20 titulo="Atravessar a tempestade"');
  assert.equal(prefill.mode, "extended");
  assert.equal(prefill.dc, 20);
  assert.equal(prefill.targetSuccesses, 4);
  assert.equal(prefill.maxFailures, 3);
  assert.deepEqual(prefill.extended, { targetSuccesses: 4, maxFailures: 3 });
  assert.equal(prefill.title, "Atravessar a tempestade");
});

test("prompt example 5: opposed stealth check", () => {
  assert.deepEqual(buildPrefillFromTag('tipo=oposto pericia=furtividade titulo="Passar pelos guardas"'), {
    mode: "opposed",
    checkType: "skill",
    skillKey: "furt",
    title: "Passar pelos guardas",
  });
});

test("pattern: multiple tags per paragraph, labels, no swallowing of text between tags", () => {
  const text =
    'Ao entrar, @Fatecast[pericia=perc cd=15]{Olhar em volta} e depois @Fatecast[atributo=for titulo="Porta [pesada]"] para seguir. ' +
    "Fim [não é tag].";
  const matches = [...text.matchAll(createFatecastTagPattern())];
  assert.equal(matches.length, 2);
  assert.equal(matches[0][0], "@Fatecast[pericia=perc cd=15]{Olhar em volta}");
  assert.equal(matches[0][2], "Olhar em volta");
  assert.equal(matches[1][0], '@Fatecast[atributo=for titulo="Porta [pesada]"]');
  assert.equal(matches[1][2], undefined);
  assert.ok(FATECAST_TAG_PATTERN.global);
});

test("pattern: unclosed quotes do not match and adversarial input stays linear", () => {
  assert.equal(matchOf('@Fatecast[titulo="sem fim]'), undefined);
  const evil = `@Fatecast[${'a"\\"'.repeat(5000)}`;
  const start = performance.now();
  assert.equal([...evil.matchAll(createFatecastTagPattern())].length, 0);
  const evil2 = `@Fatecast[${"\\x".repeat(20000)} `;
  assert.equal([...evil2.matchAll(createFatecastTagPattern())].length, 0);
  assert.ok(performance.now() - start < 500);
});

test("tokenizer: quotes, escapes, '=' and extra whitespace", () => {
  const { tokens, warnings } = tokenizeFatecastArgs(
    `   titulo="a = b [c] \\"d\\" \\\\ e"   alt='it\\'s "ok"'  oculta   cd=10 `,
  );
  assert.deepEqual(tokens, [
    { key: "titulo", value: 'a = b [c] "d" \\ e' },
    { key: "alt", value: `it's "ok"` },
    { key: "oculta", value: null },
    { key: "cd", value: "10" },
  ]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(tokenizeFatecastArgs(""), { tokens: [], warnings: [] });
  assert.deepEqual(tokenizeFatecastArgs(undefined), { tokens: [], warnings: [] });
  assert.deepEqual(tokenizeFatecastArgs("= =x"), { tokens: [], warnings: ["emptyKey"] });
});

test("parser: unclosed quote is graceful, duplicates keep the last valid value, unknown keys ignored", () => {
  const unclosed = parseFatecastTag('cd=12 titulo="Sem fechamento');
  assert.equal(unclosed.dc, 12);
  assert.equal(unclosed.title, "Sem fechamento");
  assert.ok(unclosed.warnings.includes("unclosedQuote"));

  const dup = parseFatecastTag("cd=10 cd=15 cd=abc foo=bar");
  assert.equal(dup.dc, 15);
  assert.deepEqual(dup.unknownKeys, ["foo"]);
  assert.ok(dup.invalid.includes("dc"));
  assert.doesNotThrow(() => parseFatecastTag(null));
  assert.doesNotThrow(() => parseFatecastTag({}));
});

test("parser accepts a full tag string with label", () => {
  const parsed = parseFatecastTag('@Fatecast[pericia=perc titulo="x"]{Meu Rótulo}');
  assert.equal(parsed.skill, "perc");
  assert.equal(parsed.label, "Meu Rótulo");
});

test("key aliases: PT/EN, accents and mixed case", () => {
  const cases = [
    ["Perícia=perc", "skill", "perc"],
    ["SKILL=perc", "skill", "perc"],
    ["Resistência=fort", "resistance", "fort"],
    ["resistance=fort", "resistance", "fort"],
    ["res=fort", "resistance", "fort"],
    ["attribute=des", "attribute", "des"],
    ["attr=des", "attribute", "des"],
    ["Ofício=alqu", "oficio", "alqu"],
    ["craft=alqu", "oficio", "alqu"],
    ["type=grupo", "mode", "group"],
    ["checkMode=ajuda", "mode", "help"],
    ["delivery=chat", "delivery", "chat"],
    ["targets=all", "targets", "all"],
    ["target=selected", "targets", "selected"],
    ["Título=X", "title", "X"],
    ["title=X", "title", "X"],
    ["DC=12", "dc", 12],
    ["oculto=sim", "hiddenDc", true],
    ["hiddenDc=yes", "hiddenDc", true],
    ["hidden=1", "hiddenDc", true],
    ["untrained=true", "allowUntrained", true],
    ["allowUntrained=não", "allowUntrained", false],
    ["Bônus=-5", "bonus", -5],
    ["successes=5", "successes", 5],
    ["failures=2", "failures", 2],
    ["Critério=maioria", "criterion", "majority"],
    ["criterion=all", "criterion", "all"],
    ["rolagem=vantagem", "rollMode", "kh"],
    ["rollMode=disadvantage", "rollMode", "kl"],
  ];
  for (const [input, field, expected] of cases) assert.equal(parseFatecastTag(input)[field], expected, input);
  assert.equal(parseFatecastTag("mode=popup").delivery, null);
});

test("skill and resistance value aliases map to tormenta20 1.6.7 keys", () => {
  const skills = {
    perc: ["percepcao", "Percepção", "PERC"],
    refl: ["reflexos", "ref", "refl"],
    fort: ["fortitude", "fort"],
    vont: ["vontade", "vont"],
    furt: ["furtividade", "furt"],
    dipl: ["diplomacia", "dipl"],
    inti: ["intimidacao", "Intimidação", "inti"],
    inve: ["investigacao", "investigação", "inve"],
    ladi: ["ladinagem", "ladi"],
    mist: ["misticismo", "mist"],
    atle: ["atletismo", "atle"],
    acro: ["acrobacia", "acro"],
    cura: ["cura"],
    sobr: ["sobrevivencia", "sobrevivência", "sobr"],
    reli: ["religiao", "religião", "reli"],
    nobr: ["nobreza", "nobr"],
    conh: ["conhecimento", "conh"],
    intu: ["intuicao", "intuição", "intu"],
    enga: ["enganacao", "enganação", "enga"],
    guer: ["guerra", "guer"],
    ades: ["adestramento", "ades"],
    atua: ["atuacao", "atuação", "atua"],
    cava: ["cavalgar", "cava"],
    inic: ["iniciativa", "inic"],
    joga: ["jogatina", "joga"],
    luta: ["luta"],
    pont: ["pontaria", "pont"],
    pilo: ["pilotagem", "pilo"],
    ofic: ["ofic", "oficio"],
  };
  for (const [key, aliases] of Object.entries(skills)) {
    for (const alias of aliases) assert.equal(parseFatecastTag(`pericia=${alias}`).skill, key, alias);
  }
  assert.equal(parseFatecastTag("pericia=alqu").skill, "alqu");
  assert.equal(parseFatecastTag("pericia=nada-disso").skill, null);
  assert.equal(parseFatecastTag("resistencia=Reflexos").resistance, "refl");
  assert.equal(parseFatecastTag("resistencia=perc").resistance, null);
  assert.deepEqual(buildPrefillFromTag("resistencia=perc"), {});
  assert.deepEqual(buildPrefillFromTag("pericia=vontade"), { checkType: "skill", skillKey: "vont", resistance: "vont" });
});

test("crafts and skill + alternate attribute", () => {
  assert.deepEqual(buildPrefillFromTag("oficio=alqu"), { checkType: "skill", skillKey: "ofic", oficioKey: "alqu" });
  assert.deepEqual(buildPrefillFromTag("pericia=ofic craft=Alqu"), { checkType: "skill", skillKey: "ofic", oficioKey: "alqu" });
  assert.deepEqual(buildPrefillFromTag("pericia=atle atributo=forca"), {
    checkType: "skill",
    skillKey: "atle",
    attributeKey: "for",
  });
});

test("attribute, mode, delivery, target, criterion and roll-mode value aliases", () => {
  const attrs = {
    for: ["forca", "força", "str", "for"],
    des: ["destreza", "dex", "des"],
    con: ["constituicao", "constituição", "con"],
    int: ["inteligencia", "Inteligência", "int"],
    sab: ["sabedoria", "wis", "sab"],
    car: ["carisma", "cha", "car"],
  };
  for (const [key, aliases] of Object.entries(attrs)) {
    for (const alias of aliases) assert.equal(parseFatecastTag(`atributo=${alias}`).attribute, key, alias);
  }
  const modes = { individual: ["individual"], group: ["grupo", "group"], help: ["ajuda", "help"], opposed: ["oposto", "opposed"], extended: ["estendido", "EXTENDED"] };
  for (const [key, aliases] of Object.entries(modes)) {
    for (const alias of aliases) assert.equal(parseFatecastTag(`tipo=${alias}`).mode, key, alias);
  }
  assert.equal(parseFatecastTag("modo=POPUP").delivery, "popup");
  assert.equal(parseFatecastTag("modo=chat").delivery, "chat");
  assert.equal(parseFatecastTag("modo=email").delivery, null);
  assert.equal(parseFatecastTag("alvos=todos").targets, "all");
  assert.equal(parseFatecastTag("alvos=selecionados").targets, "selected");
  assert.equal(parseFatecastTag("alvos=ninguem").targets, null);
  for (const [alias, key] of [["individual", "individual"], ["maioria", "majority"], ["majority", "majority"], ["todos", "all"], ["all", "all"]]) {
    assert.equal(parseFatecastTag(`criterio=${alias}`).criterion, key, alias);
  }
  for (const [alias, key] of [["normal", "normal"], ["vantagem", "kh"], ["advantage", "kh"], ["desvantagem", "kl"], ["disadvantage", "kl"], ["escolher10", "take10"], ['"escolher 10"', "take10"], ["take10", "take10"]]) {
    assert.equal(parseFatecastTag(`rolagem=${alias}`).rollMode, key, alias);
  }
  assert.deepEqual(buildPrefillFromTag("tipo=grupo criterio=maioria rolagem=vantagem"), {
    mode: "group",
    groupCriterion: "majority",
    rollMode: "kh",
  });
});

test("booleans: only explicit values, invalid ones are ignored (never truthy)", () => {
  for (const v of ["true", "sim", "yes", "1", "SIM"]) assert.equal(parseFatecastTag(`oculta=${v}`).hiddenDc, true, v);
  for (const v of ["false", "nao", "não", "no", "0"]) assert.equal(parseFatecastTag(`oculta=${v}`).hiddenDc, false, v);
  assert.equal(parseFatecastTag("oculta=talvez").hiddenDc, null);
  assert.equal(parseFatecastTag("oculta").hiddenDc, true);
  assert.deepEqual(buildPrefillFromTag("oculta=talvez st=banana"), {});
  assert.deepEqual(buildPrefillFromTag("oculta=nao st=sim"), { hiddenDc: false, allowUntrainedOverride: true });
});

test("numbers: strict integers within bounds", () => {
  const ok = [
    ["cd", "dc", 1], ["cd", "dc", 100], ["bonus", "situationalBonus", -30], ["bonus", "situationalBonus", 30],
    ["sucessos", "targetSuccesses", 1], ["sucessos", "targetSuccesses", 20], ["falhas", "maxFailures", 1], ["falhas", "maxFailures", 10],
  ];
  for (const [key, field, value] of ok) assert.equal(buildPrefillFromTag(`${key}=${value}`)[field], value, `${key}=${value}`);
  assert.equal(buildPrefillFromTag("bonus=+5").situationalBonus, 5);
  const bad = [
    "cd=0", "cd=101", "cd=-5", "cd=20.5", "cd=NaN", "cd=Infinity", "cd=20px", "cd=25abc", "cd=1e1", "cd=", "cd=0x10",
    "bonus=31", "bonus=-31", "sucessos=0", "sucessos=21", "falhas=0", "falhas=11",
  ];
  for (const input of bad) assert.deepEqual(buildPrefillFromTag(input), {}, input);
  assert.deepEqual(buildPrefillFromTag("cd=aberto"), { dc: null });
  assert.deepEqual(buildPrefillFromTag({ dc: 999, bonus: Infinity, successes: 2.5 }), {});
});

test("security: prototype keys are ignored and never pollute objects", () => {
  const parsed = parseFatecastTag("__proto__=x constructor=y prototype=z __proto__.polluted=1 cd=10");
  assert.equal(parsed.dc, 10);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.x, undefined);
  const prefill = buildPrefillFromTag("__proto__=x constructor=y prototype=z");
  assert.deepEqual(prefill, {});
  assert.equal(Object.getPrototypeOf(prefill), Object.prototype);
  assert.ok(!Object.hasOwn(prefill, "__proto__"));
});

test("security: XSS payloads stay plain text and titles are capped", () => {
  const payload = '<img src=x onerror=alert(1)>';
  assert.equal(buildPrefillFromTag(`titulo="${payload}"`).title, payload);
  assert.equal(buildPrefillFromTag(`titulo='" onclick="alert(1)'`).title, '" onclick="alert(1)');
  assert.equal(buildPrefillFromTag(`titulo="${"x".repeat(500)}"`).title.length, 120);
  const emoji = "🎲".repeat(130);
  assert.equal(Array.from(buildPrefillFromTag(`titulo="${emoji}"`).title).length, 120);
});

function assertRedacted(el) {
  assert.ok(el instanceof FakeElement, "truthy element so Foundry replaces the raw tag");
  assert.equal(el.tagName, "SPAN");
  assert.equal(el.getAttribute("hidden"), "");
  assert.equal(el.getAttribute("aria-hidden"), "true");
  assert.ok(el.classList.contains("fc-enricher-redacted"));
  assert.equal(el.allText, "");
  assert.equal(el.children.length, 0);
  assert.deepEqual(Object.keys(el.dataset), []);
  assert.ok(![...el.attributes.keys()].some((k) => k.startsWith("data-fatecast")));
}

test("enricher: non-GM and non-active GM get an empty hidden span (raw tag redacted)", async () => {
  const text = "@Fatecast[pericia=percepcao cd=25 oculta=true]";
  for (const opts of [{ user: player }, { user: assistant }, { activeGM: null }]) {
    await withFoundry(() => assertRedacted(createFatecastEnricherElement(matchOf(text))), opts);
  }
});

test("enricher: active GM gets a safe DOM button built with textContent only", async () => {
  await withFoundry(() => {
    const text = '@Fatecast[pericia=perc cd=25 oculta=sim titulo="<img src=x onerror=alert(1)>"]';
    const el = createFatecastEnricherElement(matchOf(text));
    assert.ok(el instanceof FakeElement);
    assert.equal(el.tagName, "A");
    assert.ok(el.classList.contains("fc-enricher-btn"));
    assert.ok(el.classList.contains("fatecast-theme-dark-fantasy"));
    assert.equal(el.getAttribute("role"), "button");
    assert.equal(el.getAttribute("tabindex"), "0");
    assert.equal(el.dataset.fatecastArgs, 'pericia=perc cd=25 oculta=sim titulo="<img src=x onerror=alert(1)>"');
    const [icon, label, badge] = el.children;
    assert.equal(icon.tagName, "I");
    assert.equal(label.textContent, "<img src=x onerror=alert(1)>");
    assert.equal(badge.textContent, 'FATECAST.Chat.DC.HiddenValue:{"dc":25}');
    assert.equal(createFatecastEnricherElement(matchOf("@Fatecast[pericia=perc]{Rótulo}")).children[1].textContent, "Rótulo");
  });
  await withFoundry(
    () => assert.ok(createFatecastEnricherElement(matchOf("@Fatecast[cd=10]")).classList.contains("fatecast-theme-native")),
    { theme: "native" },
  );
});

test("registration is idempotent and the click handler revalidates the active GM", async () => {
  await withFoundry(async ({ doc }) => {
    const calls = [];
    const unregister = registerFatecastEnricher({ onActivate: () => calls.push("old") });
    const again = registerFatecastEnricher({ onActivate: (prefill) => calls.push(prefill) });
    assert.equal(unregister, again);
    assert.equal(globalThis.CONFIG.TextEditor.enrichers.length, 1);
    assert.equal(globalThis.CONFIG.TextEditor.enrichers[0].id, ENRICHER_ID);
    assert.equal(doc.listeners.filter((l) => l.type === "click").length, 1);

    const [entry] = globalThis.CONFIG.TextEditor.enrichers;
    const text = "@Fatecast[atributo=for cd=18]";
    const button = await entry.enricher([...text.matchAll(entry.pattern)][0], {});
    const event = (target, extra = {}) => ({
      target,
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {},
      ...extra,
    });

    // Shift+Click never auto-fires: it opens the Requester like a plain click.
    const shift = event(button.children[1], { shiftKey: true, ctrlKey: true });
    doc.dispatch("click", shift);
    assert.ok(shift.prevented);
    assert.deepEqual(calls, [{ checkType: "attribute", attributeKey: "for", dc: 18 }]);

    doc.dispatch("keydown", event(button, { key: "Enter" }));
    doc.dispatch("keydown", event(button, { key: "a" }));
    assert.equal(calls.length, 2);

    // Unrelated clicks are untouched.
    const other = event(new FakeElement("p"));
    doc.dispatch("click", other);
    assert.equal(other.prevented, false);

    // Tampered args are re-parsed on click, never trusted.
    button.dataset.fatecastArgs = "cd=999 __proto__=x";
    doc.dispatch("click", event(button));
    assert.deepEqual(calls[2], {});

    // Losing active-GM status between render and click blocks activation.
    globalThis.game.users.activeGM = assistant;
    doc.dispatch("click", event(button));
    assert.equal(calls.length, 3);

    unregister();
    assert.equal(globalThis.CONFIG.TextEditor.enrichers.length, 0);
    assert.equal(doc.listeners.length, 0);
  });
});

test("enricher entry returns null for players", async () => {
  await withFoundry(
    async () => {
      const unregister = registerFatecastEnricher({ onActivate: () => {} });
      const [entry] = globalThis.CONFIG.TextEditor.enrichers;
      assertRedacted(await entry.enricher(matchOf("@Fatecast[cd=10 oculta=true]"), {}));
      unregister();
    },
    { user: player },
  );
});

test("booleans: strict literals only, signs and junk are rejected", () => {
  for (const v of ["true", " TRUE ", "sim", "yes", "1"]) assert.equal(parseBoolean(v), true, v);
  for (const v of ["false", "não", "NAO", "no", "0"]) assert.equal(parseBoolean(v), false, v);
  for (const v of ["-1", "+1", "2", "maybe", "", "s", "n", "t-r-u-e", null, undefined, 1]) assert.equal(parseBoolean(v), null, String(v));
  assert.equal(parseFatecastTag("st=-1").allowUntrained, null);
  assert.ok(parseFatecastTag("st=-1").invalid.includes("allowUntrained"));
});

test("whitespace around '=' binds the value, never a bare flag", () => {
  assert.equal(parseFatecastTag("oculta= true").hiddenDc, true);
  assert.equal(parseFatecastTag("oculta = false").hiddenDc, false);
  assert.equal(parseFatecastTag("oculta =false cd=10").hiddenDc, false);
  assert.equal(parseFatecastTag("oculta = false cd=10").dc, 10);
  assert.deepEqual(tokenizeFatecastArgs('titulo = "a b" oculta').tokens, [
    { key: "titulo", value: "a b" },
    { key: "oculta", value: null },
  ]);
});

test("tokenizer: closing quote must be followed by whitespace or end", () => {
  const { tokens, warnings } = tokenizeFatecastArgs('titulo="a"cd=10 oculta="true"x pericia=perc');
  assert.deepEqual(tokens, [
    { key: "titulo", value: "" },
    { key: "oculta", value: "" },
    { key: "pericia", value: "perc" },
  ]);
  assert.deepEqual(warnings, ["junkAfterQuote", "junkAfterQuote"]);
  const parsed = parseFatecastTag('oculta="true"x cd=10');
  assert.equal(parsed.invalidPrivacy, true);
});

test("fail closed: invalid privacy, truncation and empty args are blocked", async () => {
  const talvez = parseFatecastTag("cd=25 oculta=talvez");
  assert.equal(talvez.invalidPrivacy, true);
  assert.equal(parseFatecastTag("cd=25 oculta=nao").invalidPrivacy, false);
  const long = `cd=25 titulo="${"x".repeat(2100)}"`;
  assert.equal(parseFatecastTag(long).truncated, true);
  assert.equal(parseFatecastTag("cd=25").truncated, false);
  assert.equal(matchOf("@Fatecast[]"), undefined);

  await withFoundry(async ({ doc }) => {
    const calls = [];
    const unregister = registerFatecastEnricher({ onActivate: (p) => calls.push(p) });
    for (const text of ["@Fatecast[cd=25 oculta=talvez]", `@Fatecast[${long}]`, "@Fatecast[   ]", '@Fatecast[cd=25 oculta="sim"x]']) {
      const el = createFatecastEnricherElement(matchOf(text));
      assert.ok(el, text);
      assert.ok(el.classList.contains("fc-enricher-blocked"), text);
      assert.equal(el.getAttribute("aria-disabled"), "true");
      assert.equal(el.dataset.fatecastArgs, undefined);
      doc.dispatch("click", { target: el.children[1], preventDefault() {}, stopPropagation() {} });
    }
    // Even a tampered actionable button re-parses and refuses blocked args.
    const button = createFatecastEnricherElement(matchOf("@Fatecast[cd=25]"));
    button.dataset.fatecastArgs = "cd=25 oculta=-1";
    doc.dispatch("click", { target: button, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(calls, []);
    unregister();
  });
});

test("pattern: unclosed tags never swallow the next tag and stay linear", () => {
  const text = "@Fatecast[pericia=perc e depois @Fatecast[cd=10] fim";
  const matches = [...text.matchAll(createFatecastTagPattern())];
  assert.equal(matches.length, 1);
  assert.equal(matches[0][0], "@Fatecast[cd=10]");

  const many = `${"@Fatecast[pericia=perc ".repeat(2000)}@Fatecast[cd=12]`;
  const start = performance.now();
  const found = [...many.matchAll(createFatecastTagPattern())];
  assert.ok(performance.now() - start < 500);
  assert.equal(found.length, 1);
  assert.equal(found[0][1], "cd=12");
  const bare = "@Fatecast[".repeat(5000);
  assert.equal([...bare.matchAll(createFatecastTagPattern())].length, 0);
});

test("craft value aliases map to tormenta20 craft keys", () => {
  const crafts = {
    alfa: ["alfaiate"],
    alqu: ["alquimia"],
    arme: ["armeiro"],
    arte: ["artesanato", "arte"],
    carp: ["carpinteiro", "carpintaria"],
    cozi: ["cozinheiro", "culinaria", "Culinária"],
    escr: ["escriba"],
    faze: ["fazendeiro"],
    ferr: ["ferreiro", "ferraria"],
    joal: ["joalheiro", "joalheria"],
    mine: ["minerador", "mineracao", "Mineração"],
    pesc: ["pescador", "pesca"],
  };
  for (const [key, aliases] of Object.entries(crafts)) {
    for (const alias of aliases) assert.equal(parseFatecastTag(`oficio=${alias}`).oficio, key, alias);
  }
  assert.deepEqual(buildPrefillFromTag("oficio=Ferreiro"), { checkType: "skill", skillKey: "ofic", oficioKey: "ferr" });
});

test("accessibility: visible text is the accessible name, icons are decorative", async () => {
  await withFoundry(() => {
    const el = createFatecastEnricherElement(matchOf("@Fatecast[pericia=perc cd=25]"));
    assert.equal(el.getAttribute("aria-label"), null);
    assert.equal(el.getAttribute("title"), "FATECAST.Controls.OpenRequester");
    const [icon, label, badge] = el.children;
    assert.equal(icon.getAttribute("aria-hidden"), "true");
    assert.equal(label.textContent, "PERC");
    assert.equal(badge.textContent, 'FATECAST.Chat.DC.Value:{"dc":25}');
  });
});

test("keyboard: repeats and editable targets are ignored", async () => {
  await withFoundry(async ({ doc }) => {
    const calls = [];
    const unregister = registerFatecastEnricher({ onActivate: (p) => calls.push(p) });
    const button = createFatecastEnricherElement(matchOf("@Fatecast[cd=10]"));
    const key = (target, extra = {}) => ({ key: "Enter", target, preventDefault() {}, stopPropagation() {}, ...extra });

    doc.dispatch("keydown", key(button, { repeat: true }));
    const editableChild = new FakeElement("span");
    editableChild.isContentEditable = true;
    button.appendChild(editableChild);
    doc.dispatch("keydown", key(editableChild));
    const input = new FakeElement("input");
    button.appendChild(input);
    doc.dispatch("keydown", key(input));
    assert.equal(calls.length, 0);

    doc.dispatch("keydown", key(button, { key: " " }));
    assert.equal(calls.length, 1);
    unregister();
  });
});
