import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateActorRoll,
  evaluateArithmetic,
  getAttributeCheckBonus,
  getSelectableTargets,
  isConfigOficio,
  listSkillChoices,
  prepareActorCheck,
  previewParticipantModifier,
  resolveCraftPrefill,
} from "../scripts/t20/adapter.mjs";

/** Runs `fn` with temporary Foundry globals, always restoring the previous ones. */
async function withGlobals(globals, fn) {
  const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, globalThis[k]]));
  Object.assign(globalThis, globals);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
}

function attributeActor(bonuses = {}, { getRollData = null } = {}) {
  const actor = {
    documentName: "Actor",
    system: {
      atributos: {
        for: { value: 2 },
        des: { value: 1 },
        con: { value: 0 },
        int: { value: 3 },
        sab: { value: 1 },
        car: { value: -1 },
      },
      modificadores: { atributos: bonuses },
    },
  };
  if (getRollData) actor.getRollData = getRollData;
  return actor;
}

class RecordingRoll {
  static last = null;
  constructor(formula) {
    this.formula = formula;
    this.terms = [{ faces: 20, results: [{ result: 12, active: true }] }];
    RecordingRoll.last = this;
  }
  async evaluate(options) {
    this.evaluateOptions = options;
    this.total = 12;
    return this;
  }
}

// ---------- Attribute check bonuses (tormenta20 1.6.7 rollAtributo) ----------

test("attribute bonus: geral applies to every attribute", () => {
  const actor = attributeActor({ geral: 2 });
  for (const key of ["for", "des", "con", "int", "sab", "car"]) {
    assert.equal(getAttributeCheckBonus(actor, key).value, 2, key);
  }
  assert.equal(prepareActorCheck(actor, { attributeKey: "int" }).baseModifier, 5);
});

test("attribute bonus: fisicos only for for/des/con, mentais only for int/sab/car", () => {
  const actor = attributeActor({ fisicos: 3, mentais: 1 });
  assert.equal(getAttributeCheckBonus(actor, "for").value, 3);
  assert.equal(getAttributeCheckBonus(actor, "des").value, 3);
  assert.equal(getAttributeCheckBonus(actor, "con").value, 3);
  assert.equal(getAttributeCheckBonus(actor, "int").value, 1);
  assert.equal(getAttributeCheckBonus(actor, "sab").value, 1);
  assert.equal(getAttributeCheckBonus(actor, "car").value, 1);
  // fisicos never reaches a mental attribute and vice versa.
  assert.equal(prepareActorCheck(actor, { attributeKey: "int" }).baseModifier, 3 + 1);
  assert.equal(prepareActorCheck(actor, { attributeKey: "for" }).baseModifier, 2 + 3);
});

test("attribute bonus: per-attribute bonuses stack with categories and only hit their key", () => {
  const actor = attributeActor({ geral: 1, fisicos: 1, for: [2, "1"], int: 4 });
  assert.equal(getAttributeCheckBonus(actor, "for").value, 1 + 1 + 3);
  assert.equal(getAttributeCheckBonus(actor, "des").value, 1 + 1);
  assert.equal(getAttributeCheckBonus(actor, "int").value, 1 + 4);
  assert.equal(getAttributeCheckBonus(actor, "sab").value, 1);
});

test("attribute bonus: @ references resolve through getRollData, with a fallback without it", () => {
  const withRollData = attributeActor(
    { geral: "@nivel / 2", for: "@sab + 1" },
    { getRollData: () => ({ nivel: 6, sab: 2 }) },
  );
  assert.equal(getAttributeCheckBonus(withRollData, "for").value, 3 + 3);

  // Minimal mocks without getRollData still resolve attribute values and system paths.
  const minimal = attributeActor({ mentais: "@int", geral: "@missing" });
  assert.equal(getAttributeCheckBonus(minimal, "sab").value, 3);
});

test("attribute bonus: @atributo/@fisicos/@mentais from getRollData replace bonuses.* without double counting", () => {
  // rollData mirrors the bonuses (official 1.6.7 shape): each category is counted exactly once.
  const mirrored = attributeActor(
    { geral: 2, fisicos: [1, "1"], mentais: "3" },
    { getRollData: () => ({ atributo: 2, fisicos: [1, "1"], mentais: "3" }) },
  );
  assert.equal(getAttributeCheckBonus(mirrored, "for").value, 2 + 2);
  assert.equal(getAttributeCheckBonus(mirrored, "int").value, 2 + 3);

  // rollData overrides the raw bonuses when it defines the alias.
  const overridden = attributeActor(
    { geral: 10, fisicos: 10, mentais: 10 },
    { getRollData: () => ({ atributo: 1, fisicos: "@nivel", mentais: 0, nivel: 4 }) },
  );
  assert.equal(getAttributeCheckBonus(overridden, "des").value, 1 + 4);
  assert.equal(getAttributeCheckBonus(overridden, "sab").value, 1);

  // rollData supplies the aliases even when bonuses are absent.
  const provided = attributeActor({}, { getRollData: () => ({ atributo: "1", fisicos: 2, mentais: [3] }) });
  assert.equal(getAttributeCheckBonus(provided, "con").value, 1 + 2);
  assert.equal(getAttributeCheckBonus(provided, "car").value, 1 + 3);

  // Without the alias in rollData, bonuses.* are the fallback; per-attribute bonuses still stack.
  const fallback = attributeActor(
    { geral: [1, "1"], mentais: "2", int: 1 },
    { getRollData: () => ({ fisicos: 5 }) },
  );
  assert.equal(getAttributeCheckBonus(fallback, "for").value, 2 + 5);
  assert.equal(getAttributeCheckBonus(fallback, "int").value, 2 + 2 + 1);
});

test("attribute bonus: fractional contributions are summed before truncating", () => {
  assert.equal(getAttributeCheckBonus(attributeActor({ geral: [0.5, 0.5] }), "for").value, 1);
  const actor = attributeActor({ geral: "@nivel / 2", for: 0.5 }, { getRollData: () => ({ nivel: 3 }) });
  assert.equal(getAttributeCheckBonus(actor, "for").value, 2);
  assert.equal(getAttributeCheckBonus(attributeActor({ geral: [-0.5, -0.75] }), "des").value, -1);
});

test("attribute bonus: dice parts become formula terms instead of static modifiers", async () => {
  const actor = attributeActor({ geral: ["1d4", 2], fisicos: "-1d6" });
  const bonus = getAttributeCheckBonus(actor, "for");
  assert.equal(bonus.value, 2);
  assert.deepEqual(bonus.extraParts, ["1d4", "-1d6"]);
  const result = await evaluateActorRoll(actor, { attributeKey: "for", RollClass: RecordingRoll });
  assert.equal(result.formula, "1d20 + 4 + 1d4 - 1d6");
  assert.equal(result.baseModifier, 4);
  // Unsafe text is never injected into a formula.
  assert.deepEqual(getAttributeCheckBonus(attributeActor({ geral: "1d4; alert(1)" }), "for").extraParts, []);
});

test("attribute bonus: skills ignore modificadores.atributos and absent bonuses add nothing", () => {
  const actor = attributeActor({ geral: 5 });
  actor.system.pericias = { atle: { label: "Atletismo", value: 4, atributo: "for", st: false, treinado: false } };
  assert.equal(prepareActorCheck(actor, { skillKey: "atle" }).baseModifier, 4);
  const bare = attributeActor();
  delete bare.system.modificadores;
  assert.deepEqual(getAttributeCheckBonus(bare, "for"), { value: 0, extraParts: [] });
});

test("evaluateArithmetic: deterministic arithmetic only", () => {
  assert.equal(evaluateArithmetic("(6) / 2 + -1"), 2);
  assert.equal(evaluateArithmetic("2 * (3 + 1)"), 8);
  assert.equal(evaluateArithmetic("1d4"), null);
  assert.equal(evaluateArithmetic("2 +"), null);
  assert.equal(evaluateArithmetic("1/0"), null);
});

// ---------- Roll evaluation ----------

test("evaluateActorRoll never waits on interactive dice resolvers", async () => {
  await evaluateActorRoll(attributeActor(), { attributeKey: "des", RollClass: RecordingRoll });
  assert.deepEqual(RecordingRoll.last.evaluateOptions, { allowInteractive: false });
});

// ---------- Ofícios & trained-only metadata ----------

test("isConfigOficio supports the tormenta20 1.6.7 Set plus array and object fallbacks", async () => {
  for (const oficios of [new Set(["ofi1"]), ["ofi1"], { ofi1: "Ofício (Ferreiro)" }]) {
    await withGlobals({ CONFIG: { T20: { oficios } } }, () => {
      assert.equal(isConfigOficio("ofi1"), true);
      assert.equal(isConfigOficio("atle"), false);
      assert.equal(isConfigOficio("toString"), false);
    });
  }
  await withGlobals({ CONFIG: {} }, () => assert.equal(isConfigOficio("ofi1"), false));
});

test("listSkillChoices exposes isCraft and st (trained-only) metadata", async () => {
  const pericias = {
    atle: { label: "Atletismo", atributo: "for" },
    mist: { label: "Misticismo", atributo: "int", st: true },
    ofic: { label: "Ofício", atributo: "int", st: true },
    cozi: { label: "Culinária", atributo: "sab" },
    lega: { label: "Legado", atributo: "int", trainedOnly: true },
  };
  await withGlobals({ CONFIG: { T20: { pericias, oficios: new Set(["cozi"]) } }, game: undefined }, () => {
    const byKey = Object.fromEntries(listSkillChoices().map((s) => [s.key, s]));
    assert.equal(byKey.ofic, undefined);
    assert.equal(byKey.atle.isCraft, false);
    assert.equal(byKey.atle.st, false);
    assert.equal(byKey.mist.st, true);
    assert.equal(byKey.cozi.isCraft, true);
    assert.equal(byKey.lega.st, true);
  });
});

test("resolveCraftPrefill maps generic ofic + oficioKey onto the matching craft choice", async () => {
  const choices = [
    { key: "ofi1", isCraft: true },
    { key: "atle", isCraft: false },
  ];
  assert.deepEqual(resolveCraftPrefill("ofic", "ofi1", choices), { skillKey: "ofi1", oficioKey: null });
  // Unknown or non-craft keys and non-generic skills are left untouched.
  assert.deepEqual(resolveCraftPrefill("ofic", "atle", choices), { skillKey: "ofic", oficioKey: "atle" });
  assert.deepEqual(resolveCraftPrefill("ofic", "ofi9", choices), { skillKey: "ofic", oficioKey: "ofi9" });
  assert.deepEqual(resolveCraftPrefill("ofic", null, choices), { skillKey: "ofic", oficioKey: null });
  assert.deepEqual(resolveCraftPrefill("atle", "ofi1", choices), { skillKey: "atle", oficioKey: "ofi1" });
  // Defaults to the live skill choices.
  const pericias = { ofic: { label: "Ofício" }, cozi: { label: "Culinária", atributo: "sab" } };
  await withGlobals({ CONFIG: { T20: { pericias, oficios: new Set(["cozi"]) } }, game: undefined }, () => {
    assert.deepEqual(resolveCraftPrefill("ofic", "cozi"), { skillKey: "cozi", oficioKey: null });
  });
});

test("previewParticipantModifier reports trainedOnlyBlocked and honors oficioKey", async () => {
  const actor = {
    documentName: "Actor",
    system: {
      atributos: { int: { value: 2 } },
      pericias: {
        mist: { label: "Misticismo", value: 2, atributo: "int", st: true, treinado: false },
        ofic: { label: "Ofício", value: 0, st: true, treinado: false },
        ofi1: { label: "Ofício (Ferreiro)", value: 7, st: true, treinado: true },
        ofi2: { label: "Ofício (Alquimista)", value: 1, st: true, treinado: false },
      },
    },
  };
  const target = { id: "Actor.a", actorUuid: "Actor.a" };
  await withGlobals({ fromUuid: async (uuid) => (uuid === "Actor.a" ? actor : null) }, async () => {
    const preview = await previewParticipantModifier(target, { skillKey: "mist" });
    assert.equal(preview.trainedOnlyBlocked, true);
    assert.equal("untrainedBlocked" in preview, false);
    const craft = await previewParticipantModifier(target, { skillKey: "ofic", oficioKey: "ofi1" });
    assert.equal(craft.total, 7);
    assert.equal(craft.trainedOnlyBlocked, false);
    await assert.rejects(previewParticipantModifier(target, { skillKey: "ofic" }), { code: "OFICIO_UNRESOLVED" });
    await assert.rejects(previewParticipantModifier({ actorUuid: "Actor.gone" }, { skillKey: "mist" }), {
      code: "ACTOR_NOT_FOUND",
    });
  });
});

// ---------- Target selection ----------

test("getSelectableTargets: an unlinked synthetic token never selects its base world Actor", async () => {
  const owner = { id: "u1", isGM: false, active: true };
  const users = Object.assign([owner], { get: (id) => (id === owner.id ? owner : undefined) });
  const makeActorDoc = (id) => ({
    id,
    uuid: `Actor.${id}`,
    type: "character",
    name: id,
    hasPlayerOwner: true,
    testUserPermission: (u) => u.id === owner.id,
  });
  const hero = makeActorDoc("hero");
  const linked = makeActorDoc("linked");
  const synthetic = { ...hero, uuid: "Scene.s.Token.t1.Actor.hero" };
  const controlled = [
    { actor: synthetic, document: { uuid: "Scene.s.Token.t1", name: "Hero Copy", actorLink: false } },
    { actor: linked, document: { uuid: "Scene.s.Token.t2", name: "Linked", actorLink: true } },
  ];
  await withGlobals({ canvas: { tokens: { controlled } }, game: { users, actors: [hero, linked] } }, () => {
    const targets = getSelectableTargets();
    const byId = Object.fromEntries(targets.map((t) => [t.id, t]));
    assert.equal(byId["Scene.s.Token.t1"].isSelected, true);
    assert.equal(byId["Scene.s.Token.t1"].tokenUuid, "Scene.s.Token.t1");
    // The world Actor is listed, but not selected just because its synthetic copy is.
    assert.equal(byId["Actor.hero"].isSelected, false);
    // A linked token stands for its world Actor, which is not listed twice.
    assert.equal(byId["Actor.linked"].isSelected, true);
    assert.equal(targets.filter((t) => t.actorUuid === "Actor.linked").length, 1);
  });
});
