import test from "node:test";
import assert from "node:assert/strict";
import { CHECK_MODES, GROUP_CRITERIA, NAT20_RULES, SESSION_PHASES, SOCKET_NAME } from "../scripts/constants.mjs";
import {
  SUPPORTED_MODES,
  SessionFreshnessGate,
  SessionManager,
  TERMINAL_SESSION_LIMIT,
  isParticipantRollable,
  isSessionClosed,
  isSessionTerminal,
} from "../scripts/session.mjs";
import {
  buildCheckFormula,
  clampSituationalBonus,
  evaluateActorRoll,
  getActorOficios,
  isTrainedOnlyBlocked,
  prepareActorCheck,
  resolveActor,
} from "../scripts/t20/adapter.mjs";

// ---------- Fixtures ----------

function makeActor({ withPrepareSkill = true } = {}) {
  const pericias = {
    perc: { label: "Percepção", value: 5, atributo: "sab", st: false, treinado: true },
    mist: { label: "Misticismo", value: 2, atributo: "int", st: true, treinado: false },
    refl: { label: "Reflexos", value: 4, atributo: "des", st: false, treinado: false },
    ofic: { label: "Ofício", value: 0, st: true, treinado: false },
    ofi1: { label: "Ofício (Ferreiro)", value: 7, st: true, treinado: true },
    alqu: { label: "Alquimia", oficio: true, value: 3, st: true, treinado: true },
  };
  const actor = {
    documentName: "Actor",
    rollPericiaCalls: 0,
    rollPericia() {
      this.rollPericiaCalls += 1;
    },
    rollAtributo() {
      this.rollPericiaCalls += 1;
    },
    system: {
      atributos: { for: { value: 1 }, des: { value: 3 }, car: { value: 4 } },
      pericias,
    },
  };
  if (withPrepareSkill) {
    actor.system.prepareSkill = (key, { atributo } = {}) => {
      const skill = structuredClone(pericias[key]);
      if (atributo) {
        skill.value = skill.value - (actor.system.atributos[skill.atributo]?.value ?? 0) + actor.system.atributos[atributo].value;
        skill.atributo = atributo;
      }
      return skill;
    };
  }
  return actor;
}

class FakeRoll {
  static instances = [];
  static nextD20 = [15];

  constructor(formula) {
    this.formula = formula;
    this.evaluated = 0;
    FakeRoll.instances.push(this);
  }

  async evaluate() {
    this.evaluated += 1;
    const [die, ...mods] = this.formula.split(" ");
    let total;
    if (die === "10") {
      this.terms = [];
      total = 10;
    } else {
      const results = FakeRoll.nextD20.map((r) => ({ result: r, active: true }));
      if (die.endsWith("kh") || die.endsWith("kl")) {
        const keepHigh = die.endsWith("kh");
        const values = results.map((r) => r.result);
        const kept = keepHigh ? Math.max(...values) : Math.min(...values);
        let marked = false;
        for (const r of results) {
          if (!marked && r.result === kept) marked = true;
          else {
            r.active = false;
            r.discarded = true;
          }
        }
      }
      this.terms = [{ faces: 20, results }];
      total = results.find((r) => r.active).result;
    }
    for (let i = 0; i < mods.length; i += 2) {
      total += (mods[i] === "-" ? -1 : 1) * Number(mods[i + 1]);
    }
    this.total = total;
    return this;
  }

  toJSON() {
    return { formula: this.formula, total: this.total };
  }
}

function scriptedEvaluator(script, { delay = 0 } = {}) {
  const calls = [];
  const evaluator = async ({ participant, options }) => {
    calls.push({ participantId: participant.id, options });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const entry = script[participant.id] ?? { natural: 10, modifier: 0 };
    const take10 = Boolean(options.take10);
    const natural = take10 ? null : entry.natural;
    const help = options.helpBonusApplied ?? 0;
    const situational = options.situationalBonus ?? 0;
    return {
      total: (take10 ? 10 : entry.natural) + entry.modifier + help + situational,
      natural,
      baseModifier: entry.modifier,
      situationalBonus: situational,
      helpBonusApplied: help,
      take10,
      rollMode: take10 ? "take10" : (options.rollMode ?? "normal"),
      formula: "1d20",
      rollJSON: { total: entry.natural + entry.modifier },
      isResistance: Boolean(entry.isResistance),
    };
  };
  return { evaluator, calls };
}

let counter = 0;
function makeManager(script = {}, opts = {}) {
  const { evaluator, calls } = scriptedEvaluator(script, opts);
  const manager = new SessionManager({
    rollEvaluator: evaluator,
    idGenerator: () => `s${++counter}`,
    now: () => 1000,
    getNat20Rule: () => opts.nat20Rule ?? NAT20_RULES.AUTO_SUCCESS_FAILURE,
  });
  return { manager, calls };
}

const p = (id, role) => ({ id, name: id.toUpperCase(), role, actorUuid: `Actor.${id}` });

// ---------- Adapter ----------

test("clampSituationalBonus truncates, clamps to [-30, 30] and zeroes non-finite", () => {
  assert.equal(clampSituationalBonus(3.9), 3);
  assert.equal(clampSituationalBonus("-4"), -4);
  assert.equal(clampSituationalBonus(99), 30);
  assert.equal(clampSituationalBonus(-99), -30);
  assert.equal(clampSituationalBonus(Number.NaN), 0);
  assert.equal(clampSituationalBonus(Infinity), 0);
});

test("buildCheckFormula covers roll modes, take10 and clean modifier terms", () => {
  assert.equal(buildCheckFormula({ baseModifier: 8, situationalBonus: 2 }), "1d20 + 8 + 2");
  assert.equal(buildCheckFormula({ baseModifier: -2 }), "1d20 - 2");
  assert.equal(buildCheckFormula({}), "1d20");
  assert.equal(buildCheckFormula({ baseModifier: 3, rollMode: "advantage" }), "2d20kh + 3");
  assert.equal(buildCheckFormula({ baseModifier: 3, rollMode: "disadvantage" }), "2d20kl + 3");
  assert.equal(buildCheckFormula({ baseModifier: 5, take10: true, rollMode: "advantage" }), "10 + 5");
  assert.equal(buildCheckFormula({ baseModifier: 0, situationalBonus: 50, helpBonusApplied: 2 }), "1d20 + 30 + 2");
  assert.equal(buildCheckFormula({ baseModifier: Number.NaN, situationalBonus: -50 }), "1d20 - 30");
});

test("isTrainedOnlyBlocked uses st && !treinado", () => {
  assert.equal(isTrainedOnlyBlocked({ st: true, treinado: false }), true);
  assert.equal(isTrainedOnlyBlocked({ st: true, treinado: true }), false);
  assert.equal(isTrainedOnlyBlocked({ st: false, treinado: false }), false);
  assert.equal(isTrainedOnlyBlocked(null), false);
});

test("getActorOficios lists concrete oficios and ignores the generic ofic key", () => {
  const keys = getActorOficios(makeActor()).map((o) => o.key).sort();
  assert.deepEqual(keys, ["alqu", "ofi1"]);
  assert.deepEqual(getActorOficios({}), []);
});

test("prepareActorCheck uses prepareSkill with alternate attribute without mutating the actor", () => {
  const actor = makeActor();
  const before = structuredClone(actor.system.pericias);
  const prepared = prepareActorCheck(actor, { skillKey: "refl", attributeKey: "car" });
  assert.equal(prepared.baseModifier, 5);
  assert.equal(prepared.attributeKey, "car");
  assert.equal(prepared.isResistance, true);
  assert.deepEqual(actor.system.pericias, before);

  const blocked = prepareActorCheck(actor, { skillKey: "mist" });
  assert.equal(blocked.trainedOnlyBlocked, true);

  const attr = prepareActorCheck(actor, { attributeKey: "des" });
  assert.equal(attr.baseModifier, 3);
  assert.equal(attr.skillKey, null);
});

test("prepareActorCheck falls back to a cloned pericia and resolves Oficio keys", () => {
  const actor = makeActor({ withPrepareSkill: false });
  const prepared = prepareActorCheck(actor, { skillKey: "perc" });
  prepared.skillData.value = 999;
  assert.equal(actor.system.pericias.perc.value, 5);

  assert.equal(prepareActorCheck(actor, { skillKey: "ofic", oficioKey: "alqu" }).skillKey, "alqu");
  assert.throws(() => prepareActorCheck(actor, { skillKey: "ofic" }), { code: "OFICIO_UNRESOLVED" });
});

test("resolveActor handles synthetic token docs, actors and unresolvable input", async () => {
  const actor = makeActor();
  const original = globalThis.fromUuid;
  globalThis.fromUuid = async (uuid) => (uuid === "Scene.a.Token.b" ? { documentName: "Token", actor } : null);
  try {
    assert.equal(await resolveActor("Scene.a.Token.b"), actor);
    assert.equal(await resolveActor("Actor.missing"), null);
    assert.equal(await resolveActor(actor), actor);
    assert.equal(await resolveActor({ actor }), actor);
    assert.equal(await resolveActor(null), null);
  } finally {
    globalThis.fromUuid = original;
  }
});

test("evaluateActorRoll evaluates a single Roll and never calls rollPericia", async () => {
  FakeRoll.instances = [];
  FakeRoll.nextD20 = [12, 18];
  const actor = makeActor();
  const result = await evaluateActorRoll(actor, {
    skillKey: "perc",
    situationalBonus: 2,
    helpBonusApplied: 1,
    rollMode: "advantage",
    RollClass: FakeRoll,
  });
  assert.equal(FakeRoll.instances.length, 1);
  assert.equal(FakeRoll.instances[0].evaluated, 1);
  assert.equal(result.formula, "2d20kh + 5 + 2 + 1");
  assert.equal(result.natural, 18);
  assert.equal(result.total, 26);
  assert.deepEqual(result.rollJSON, { formula: result.formula, total: 26 });
  assert.equal(actor.rollPericiaCalls, 0);

  const t10 = await evaluateActorRoll(actor, { skillKey: "perc", take10: true, RollClass: FakeRoll });
  assert.equal(t10.natural, null);
  assert.equal(t10.rollMode, "take10");
  assert.equal(t10.total, 15);
});

test("evaluateActorRoll blocks trained-only skills unless overridden", async () => {
  FakeRoll.instances = [];
  FakeRoll.nextD20 = [10];
  const actor = makeActor();
  await assert.rejects(evaluateActorRoll(actor, { skillKey: "mist", RollClass: FakeRoll }), {
    code: "TRAINED_ONLY_BLOCKED",
  });
  assert.equal(FakeRoll.instances.length, 0);
  const ok = await evaluateActorRoll(actor, { skillKey: "mist", allowUntrainedOverride: true, RollClass: FakeRoll });
  assert.equal(ok.total, 12);
});

// ---------- Individual ----------

test("individual open roll (dc null) resolves without a verdict", async () => {
  const { manager } = makeManager({ a: { natural: 12, modifier: 3 } });
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  assert.equal(s.phase, "awaiting_rolls");
  const { participant, session } = await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" });
  assert.equal(participant.total, 15);
  assert.equal(participant.success, null);
  assert.equal(session.phase, "resolved");
  assert.equal(session.seq, 2);
});

test("multi-PJ individual resolves per participant without a group verdict", async () => {
  const { manager } = makeManager({
    a: { natural: 15, modifier: 2 }, // 17 vs 15 -> success
    b: { natural: 4, modifier: 3 }, // 7 vs 15 -> failure
  });
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, dc: 15, participants: [p("a"), p("b"), p("c")] });
  const a = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" })).participant;
  assert.equal(a.success, true);
  assert.equal(a.rolledAtSeq, s.seq);
  assert.equal(s.phase, "awaiting_rolls");
  await manager.gmAction({ sessionId: s.sessionId, action: "skip", participantId: "c" });
  assert.equal(s.phase, "awaiting_rolls");
  const b = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "b" })).participant;
  assert.equal(b.success, false);
  assert.ok(b.rolledAtSeq > a.rolledAtSeq);
  assert.equal(s.phase, "resolved");
  assert.equal(s.groupSummary, undefined);

  const gmView = manager.projectFor(s, { isGM: true });
  assert.equal(gmView.groupSummary, undefined);
  assert.deepEqual(
    gmView.participants.map((x) => [x.id, x.status, x.success, x.rolledAtSeq]),
    [
      ["a", "rolled", true, a.rolledAtSeq],
      ["b", "rolled", false, b.rolledAtSeq],
      ["c", "skipped", null, null],
    ],
  );
});

test("multi-PJ individual with hidden DC keeps every verdict from players", async () => {
  const { manager } = makeManager({ a: { natural: 20, modifier: 0 }, b: { natural: 1, modifier: 0 } });
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, dc: 15, hiddenDc: true, participants: [p("a"), p("b")] });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "b" });
  const playerView = manager.projectFor(s, { isGM: false });
  assert.equal(playerView.dc, undefined);
  assert.equal(playerView.groupSummary, undefined);
  for (const x of playerView.participants) {
    assert.equal("success" in x, false);
    assert.equal("margin" in x, false);
    assert.equal("autoOutcome" in x, false);
  }
});

test("individual fixed DC, natural 20/1 and take10", async () => {
  const { manager } = makeManager({
    a: { natural: 20, modifier: -10 },
    b: { natural: 1, modifier: 30 },
    c: { natural: 5, modifier: 6 },
  });
  const rollOne = async (id, config = {}) => {
    const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, dc: 15, participants: [p(id)], ...config });
    const result = await manager.submitRoll({ sessionId: s.sessionId, participantId: id });
    assert.equal(s.phase, "resolved");
    return result.participant;
  };
  const a = await rollOne("a");
  assert.equal(a.success, true);
  assert.equal(a.autoOutcome, true);
  const b = await rollOne("b");
  assert.equal(b.success, false);
  assert.equal(b.isNat1, true);
  const c = await rollOne("c", { rollMode: "take10" });
  assert.equal(c.total, 16);
  assert.equal(c.take10, true);
  assert.equal(c.success, true);
  assert.equal(c.margin, 1);
});

test("resistances keep auto-crit even when the world rule is highlight-only", async () => {
  const { manager } = makeManager(
    { a: { natural: 20, modifier: 0, isResistance: true }, b: { natural: 20, modifier: 0 } },
    { nat20Rule: NAT20_RULES.HIGHLIGHT_ONLY },
  );
  const s = manager.createSession({ mode: CHECK_MODES.GROUP, dc: 30, participants: [p("a"), p("b")] });
  const a = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" })).participant;
  const b = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "b" })).participant;
  assert.equal(a.success, true);
  assert.equal(b.success, false);
  assert.equal(b.isNat20, true);
});

// ---------- Group ----------

test("group majority is strict and excludes skipped participants", async () => {
  const { manager } = makeManager({
    a: { natural: 15, modifier: 0 },
    b: { natural: 5, modifier: 0 },
  });
  const s = manager.createSession({
    mode: CHECK_MODES.GROUP,
    dc: 10,
    groupCriterion: GROUP_CRITERIA.MAJORITY,
    participants: [p("a"), p("b"), p("c")],
  });
  assert.equal(s.groupSummary.pending, 3);
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "b" });
  await manager.gmAction({ sessionId: s.sessionId, action: "skip", participantId: "c" });
  assert.equal(s.phase, "resolved");
  assert.equal(s.groupSummary.totalEligible, 2);
  assert.equal(s.groupSummary.groupSuccess, false);
});

test("group all: early failure and no vacuous success when everyone is skipped", async () => {
  const { manager } = makeManager({ a: { natural: 2, modifier: 0 } });
  const s = manager.createSession({
    mode: CHECK_MODES.GROUP,
    dc: 10,
    groupCriterion: GROUP_CRITERIA.ALL,
    participants: [p("a"), p("b")],
  });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" });
  assert.equal(s.phase, "awaiting_rolls");
  assert.equal(s.groupSummary.groupSuccess, false);

  const s2 = manager.createSession({
    mode: CHECK_MODES.GROUP,
    dc: 10,
    groupCriterion: GROUP_CRITERIA.ALL,
    participants: [p("x"), p("y")],
  });
  await manager.gmAction({ sessionId: s2.sessionId, action: "skip", participantId: "x" });
  await manager.gmAction({ sessionId: s2.sessionId, action: "skip", participantId: "y" });
  assert.equal(s2.phase, "resolved");
  assert.equal(s2.groupSummary.groupSuccess, false);
});

test("group individual criterion never produces a group verdict", async () => {
  const { manager } = makeManager({ a: { natural: 15, modifier: 0 } });
  const s = manager.createSession({ mode: CHECK_MODES.GROUP, dc: 10, participants: [p("a")] });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" });
  assert.equal(s.groupSummary.groupSuccess, null);
  assert.equal(s.phase, "resolved");
});

// ---------- Help (2 phases) ----------

test("help mode: leader waits, helpers accumulate CD 10 bonuses, auto-freeze, leader resolves", async () => {
  const { manager, calls } = makeManager({
    h1: { natural: 15, modifier: 7 }, // 22 -> +2
    h2: { natural: 8, modifier: 4 }, // 12 -> +1
    lead: { natural: 10, modifier: 5 },
  });
  const s = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 20,
    participants: [p("lead", "leader"), p("h1", "helper"), p("h2", "helper")],
  });
  assert.equal(s.phase, "awaiting_helpers");
  await assert.rejects(manager.submitRoll({ sessionId: s.sessionId, participantId: "lead" }), { code: "WRONG_PHASE" });

  const h1 = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "h1" })).participant;
  assert.equal(h1.helpBonus, 2);
  assert.equal(h1.success, true);
  assert.equal(s.phase, "awaiting_helpers");
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "h2" });
  assert.equal(s.phase, "awaiting_rolls");
  assert.equal(s.helpFrozen, true);
  assert.equal(s.helpBonusTotal, 3);

  const lead = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "lead" })).participant;
  assert.equal(calls.at(-1).options.helpBonusApplied, 3);
  assert.equal(lead.helpBonusApplied, 3);
  assert.equal(lead.total, 18);
  assert.equal(lead.success, false);
  assert.equal(s.phase, "resolved");
});

test("help mode: advanceHelp skips pending helpers and freezes; helpers cannot roll afterwards", async () => {
  const { manager } = makeManager({ h1: { natural: 20, modifier: 0 }, lead: { natural: 10, modifier: 0 } });
  const s = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 15,
    participants: [p("lead", "leader"), p("h1", "helper"), p("h2", "helper")],
  });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "h1" });
  await manager.gmAction({ sessionId: s.sessionId, action: "advanceHelp" });
  assert.equal(s.participants.find((x) => x.id === "h2").status, "skipped");
  assert.equal(s.helpBonusTotal, 2);
  assert.equal(s.phase, "awaiting_rolls");
  await assert.rejects(manager.gmAction({ sessionId: s.sessionId, action: "advanceHelp" }), { code: "WRONG_PHASE" });

  await manager.submitRoll({ sessionId: s.sessionId, participantId: "lead" });
  assert.equal(s.participants[0].total, 12);
  assert.equal(s.phase, "resolved");
});

test("help mode phases gate who may act: helpers roll/skip, then only the leader, then nobody", async () => {
  const { manager } = makeManager({ h1: { natural: 18, modifier: 2 }, lead: { natural: 12, modifier: 3 } });
  const s = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 15,
    participants: [p("lead", "leader"), p("h1", "helper"), p("h2", "helper")],
  });
  const rollable = () => s.participants.filter((x) => isParticipantRollable(s, x)).map((x) => x.id);

  assert.equal(s.phase, SESSION_PHASES.AWAITING_HELPERS);
  assert.deepEqual(rollable(), ["h1", "h2"]);
  await assert.rejects(manager.gmAction({ sessionId: s.sessionId, action: "rollFor", participantId: "lead" }), {
    code: "WRONG_PHASE",
  });

  await manager.submitRoll({ sessionId: s.sessionId, participantId: "h1" });
  assert.equal(s.phase, SESSION_PHASES.AWAITING_HELPERS);
  assert.deepEqual(rollable(), ["h2"]);

  await manager.gmAction({ sessionId: s.sessionId, action: "skip", participantId: "h2" });
  assert.equal(s.phase, SESSION_PHASES.AWAITING_ROLLS);
  assert.equal(s.helpBonusTotal, 2);
  assert.deepEqual(rollable(), ["lead"]);

  const lead = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "lead" })).participant;
  assert.equal(lead.total, 17);
  assert.equal(s.phase, SESSION_PHASES.RESOLVED);
  assert.deepEqual(rollable(), []);
});

test("closed and superseded sessions are terminal for every audience", async () => {
  const { manager } = makeManager();
  const first = manager.createSession({ mode: CHECK_MODES.GROUP, hiddenDc: true, dc: 15, participants: [p("a"), p("b")] });
  assert.equal(isSessionClosed(first), false);
  manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("c")] });
  const stale = manager.projectFor(first, { isGM: false });
  assert.equal(stale.superseded, true);
  assert.equal(stale.closed, true);
  assert.equal(isSessionClosed(stale), true);
  assert.deepEqual(stale.participants.filter((x) => isParticipantRollable(stale, x)), []);

  const active = manager.getActiveSession();
  await manager.gmAction({ sessionId: active.sessionId, action: "close" });
  const closed = manager.projectFor(active, { isGM: false });
  assert.equal(closed.closed, true);
  assert.equal(closed.phase, SESSION_PHASES.AWAITING_ROLLS);
  assert.equal(isParticipantRollable(closed, closed.participants[0]), false);
});

test("help mode without helpers starts frozen in awaiting_rolls", () => {
  const { manager } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.HELP, dc: 10, participants: [p("lead", "leader")] });
  assert.equal(s.phase, "awaiting_rolls");
  assert.equal(s.helpFrozen, true);
});

// ---------- Queue & idempotency ----------

test("concurrent rolls on one session are serialized with monotonic seq", async () => {
  const { manager } = makeManager({}, { delay: 5 });
  const ids = ["a", "b", "c", "d"];
  const s = manager.createSession({ mode: CHECK_MODES.GROUP, dc: 10, participants: ids.map((id) => p(id)) });
  const seqs = [];
  const results = await Promise.all(
    ids.map((id) =>
      manager.submitRoll({ sessionId: s.sessionId, participantId: id }).then((r) => {
        seqs.push(r.session.seq);
        return r;
      }),
    ),
  );
  assert.deepEqual(seqs, [2, 3, 4, 5]);
  assert.equal(results.every((r) => r.ok), true);
  assert.equal(s.participants.every((x) => x.status === "rolled"), true);
  assert.equal(s.phase, "resolved");
});

test("a failing task does not poison the session queue", async () => {
  const { manager } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  const bad = manager.submitRoll({ sessionId: s.sessionId, participantId: "ghost" });
  const good = manager.submitRoll({ sessionId: s.sessionId, participantId: "a" });
  await assert.rejects(bad, { code: "PARTICIPANT_NOT_FOUND" });
  assert.equal((await good).ok, true);
});

test("duplicate attemptId is idempotent and does not re-roll or bump seq", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  const args = { sessionId: s.sessionId, participantId: "a", attemptId: "att-1" };
  const [first, second] = await Promise.all([manager.submitRoll(args), manager.submitRoll(args)]);
  assert.equal(first.idempotent, false);
  assert.equal(second.idempotent, true);
  assert.equal(calls.length, 1);
  assert.equal(s.seq, 2);
  await assert.rejects(manager.submitRoll({ ...args, attemptId: "att-2" }), { code: "SESSION_RESOLVED" });
});

// ---------- hiddenDc confidentiality ----------

const SECRET_KEYS = ["dc", "margin", "success", "autoOutcome", "groupSummary", "groupSuccess"];

function findSecretKeys(value, path = "", { includeRollJSON = false } = {}) {
  if (!value || typeof value !== "object") return [];
  const hits = [];
  for (const [k, v] of Object.entries(value)) {
    if (!includeRollJSON && path.includes("rollJSON")) continue;
    if (SECRET_KEYS.includes(k)) hits.push(`${path}${k}`);
    hits.push(...findSecretKeys(v, `${path}${k}.`, { includeRollJSON }));
  }
  return hits;
}

test("hiddenDc: player projection omits every secret; GM projection keeps them", async () => {
  const { manager } = makeManager({ a: { natural: 15, modifier: 2 }, h: { natural: 12, modifier: 0 } });
  const group = manager.createSession({
    mode: CHECK_MODES.GROUP,
    dc: 18,
    hiddenDc: true,
    groupCriterion: GROUP_CRITERIA.ALL,
    participants: [p("a"), p("b")],
  });
  await manager.submitRoll({ sessionId: group.sessionId, participantId: "a" });

  const player = manager.projectFor(group.sessionId, { isGM: false });
  assert.deepEqual(findSecretKeys(player), []);
  assert.equal(player.participants[0].total, 17);
  assert.equal(player.seq, 2);

  const gm = manager.projectFor(group, { isGM: true });
  assert.equal(gm.dc, 18);
  assert.equal(gm.participants[0].success, false);
  assert.equal(gm.participants[0].margin, -1);
  assert.equal(gm.groupSummary.groupSuccess, false);

  const help = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 25,
    hiddenDc: true,
    participants: [p("lead", "leader"), p("h", "helper")],
  });
  await manager.submitRoll({ sessionId: help.sessionId, participantId: "h" });
  const helpPlayer = manager.projectFor(help, { isGM: false });
  assert.deepEqual(findSecretKeys(helpPlayer), []);
  assert.equal(helpPlayer.participants[1].helpBonus, 1);
  assert.equal(helpPlayer.helpBonusTotal, 1);
});

test("projections are detached copies of internal state", () => {
  const { manager } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.GROUP, dc: 10, participants: [p("a")] });
  const projected = manager.projectFor(s, { isGM: true });
  projected.groupSummary.passed = 99;
  projected.participants[0].ownerUserIds.push("x");
  assert.equal(s.groupSummary.passed, 0);
  assert.deepEqual(s.participants[0].ownerUserIds, []);
});

// ---------- GM actions ----------

test("GM rollFor rolls on behalf of a participant and may override trained-only", async () => {
  const { manager, calls } = makeManager({ a: { natural: 14, modifier: 1 } });
  const s = manager.createSession({ mode: CHECK_MODES.GROUP, dc: 10, participants: [p("a"), p("b")] });
  const r = await manager.gmAction({
    sessionId: s.sessionId,
    action: "rollFor",
    participantId: "a",
    userId: "gm",
    options: { allowUntrainedOverride: true },
  });
  assert.equal(r.participant.rolledByGM, true);
  assert.equal(r.participant.rolledByUserId, "gm");
  assert.equal(calls[0].options.allowUntrainedOverride, true);

  await manager.submitRoll({ sessionId: s.sessionId, participantId: "b", options: { allowUntrainedOverride: true } });
  assert.equal(calls[1].options.allowUntrainedOverride, false);
});

test("players cannot override the session-defined check", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, skillKey: "perc", participants: [p("a")] });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", options: { skillKey: "luta", rollMode: "advantage" } });
  assert.equal(calls[0].options.skillKey, "perc");
  assert.equal(calls[0].options.rollMode, "normal");
});

test("createSession stores clamped GM roll parameters and players see them read-only", () => {
  const { manager } = makeManager();
  const defaults = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  assert.equal(defaults.situationalBonus, 0);
  assert.equal(defaults.rollMode, "normal");

  const cases = [
    [{ situationalBonus: 3.9, rollMode: "kh" }, 3, "kh"],
    [{ situationalBonus: "-4", rollMode: "kl" }, -4, "kl"],
    [{ situationalBonus: 99, rollMode: "take10" }, 30, "take10"],
    [{ situationalBonus: -99, rollMode: "advantage" }, -30, "kh"],
    [{ situationalBonus: Number.NaN, rollMode: "toString" }, 0, "normal"],
    [{ situationalBonus: "abc", take10: true }, 0, "take10"],
  ];
  for (const [config, bonus, mode] of cases) {
    const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")], ...config });
    assert.equal(s.situationalBonus, bonus, JSON.stringify(config));
    assert.equal(s.rollMode, mode, JSON.stringify(config));
  }

  const hidden = manager.createSession({
    mode: CHECK_MODES.INDIVIDUAL,
    dc: 20,
    hiddenDc: true,
    situationalBonus: 2,
    rollMode: "kl",
    participants: [{ ...p("a"), baseModifier: 7 }],
  });
  const player = manager.projectFor(hidden, { isGM: false });
  assert.equal(player.situationalBonus, 2);
  assert.equal(player.rollMode, "kl");
  assert.equal(player.participants[0].baseModifier, 7);
  assert.equal("dc" in player, false);
});

test("player-supplied situationalBonus, rollMode and take10 are ignored in favor of the GM session", async () => {
  const { manager, calls } = makeManager({ a: { natural: 12, modifier: 5 }, b: { natural: 12, modifier: 5 } });
  const s = manager.createSession({
    mode: CHECK_MODES.GROUP,
    dc: 15,
    situationalBonus: -2,
    rollMode: "kl",
    participants: [p("a"), p("b")],
  });
  const { participant } = await manager.submitRoll({
    sessionId: s.sessionId,
    participantId: "a",
    options: { situationalBonus: 30, situational: 30, rollMode: "take10", take10: true },
  });
  assert.equal(calls[0].options.situationalBonus, -2);
  assert.equal(calls[0].options.rollMode, "disadvantage");
  assert.equal(calls[0].options.take10, false);
  assert.equal(participant.situationalBonus, -2);
  assert.equal(participant.rollMode, "kl");
  assert.equal(participant.take10, false);
  assert.equal(participant.total, 15);

  // GM rollFor is bound by the same session parameters.
  await manager.gmAction({
    sessionId: s.sessionId,
    action: "rollFor",
    participantId: "b",
    options: { situationalBonus: 10, rollMode: "kh", take10: true },
  });
  assert.equal(calls[1].options.situationalBonus, -2);
  assert.equal(calls[1].options.rollMode, "disadvantage");
  assert.equal(calls[1].options.take10, false);
});

test("GM-configured take10 is enforced even when the player asks for a normal roll", async () => {
  const { manager, calls } = makeManager({ a: { natural: 3, modifier: 4 } });
  const s = manager.createSession({
    mode: CHECK_MODES.INDIVIDUAL,
    dc: 16,
    situationalBonus: 2,
    rollMode: "take10",
    participants: [p("a")],
  });
  const { participant } = await manager.submitRoll({
    sessionId: s.sessionId,
    participantId: "a",
    options: { take10: false, rollMode: "normal", situationalBonus: 0 },
  });
  assert.equal(calls[0].options.take10, true);
  assert.equal(calls[0].options.situationalBonus, 2);
  assert.equal(participant.take10, true);
  assert.equal(participant.rollMode, "take10");
  assert.equal(participant.natural, null);
  assert.equal(participant.total, 16);
  assert.equal(participant.success, true);
});

test("the real adapter formula reflects only the GM session parameters", async () => {
  FakeRoll.nextD20 = [9, 15];
  const actor = makeActor();
  const manager = new SessionManager({
    idGenerator: () => `formula${++counter}`,
    rollEvaluator: async ({ options }) => {
      const { roll, ...rest } = await evaluateActorRoll(actor, { ...options, RollClass: FakeRoll });
      return rest;
    },
  });
  const s = manager.createSession({
    mode: CHECK_MODES.INDIVIDUAL,
    skillKey: "perc",
    situationalBonus: 3,
    rollMode: "kh",
    participants: [p("a")],
  });
  const { participant } = await manager.submitRoll({
    sessionId: s.sessionId,
    participantId: "a",
    options: { situationalBonus: -20, rollMode: "kl", take10: true },
  });
  assert.match(participant.formula, /^2d20kh .*\+ 3$/);
  assert.equal(participant.rollMode, "kh");
  assert.equal(participant.situationalBonus, 3);
  assert.equal(participant.take10, false);
});

test("rolls use participant-level skill/attribute/oficio keys with session-level fallback", async () => {
  const seen = new Map();
  const manager = new SessionManager({
    idGenerator: () => `perkeys${++counter}`,
    rollEvaluator: async ({ participant, options }) => {
      seen.set(participant.id, {
        skillKey: options.skillKey,
        attributeKey: options.attributeKey,
        oficioKey: options.oficioKey,
      });
      return { total: 10, natural: 10 };
    },
  });
  const s = manager.createSession({
    mode: CHECK_MODES.GROUP,
    skillKey: "perc",
    attributeKey: "sab",
    oficioKey: null,
    participants: [
      { ...p("a"), skillKey: "ofic", oficioKey: "ofi1", attributeKey: "int" },
      { ...p("b"), skillKey: "", oficioKey: 7 },
      p("c"),
    ],
  });
  for (const id of ["a", "b", "c"]) await manager.submitRoll({ sessionId: s.sessionId, participantId: id });
  assert.deepEqual(seen.get("a"), { skillKey: "ofic", attributeKey: "int", oficioKey: "ofi1" });
  // Empty/non-string participant keys never override the session.
  assert.deepEqual(seen.get("b"), { skillKey: "perc", attributeKey: "sab", oficioKey: null });
  assert.deepEqual(seen.get("c"), { skillKey: "perc", attributeKey: "sab", oficioKey: null });
});

test("cancel blocks further rolls and close clears the active session", async () => {
  const { manager } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  assert.equal(manager.getActiveSessionId(), s.sessionId);
  await manager.gmAction({ sessionId: s.sessionId, action: "cancel" });
  assert.equal(s.phase, "cancelled");
  assert.equal(s.seq, 2);
  await assert.rejects(manager.submitRoll({ sessionId: s.sessionId, participantId: "a" }), { code: "SESSION_CANCELLED" });

  await manager.gmAction({ sessionId: s.sessionId, action: "close" });
  assert.equal(s.closed, true);
  assert.equal(manager.getActiveSession(), null);
  assert.equal(s.seq, 3);
  await assert.rejects(manager.gmAction({ sessionId: s.sessionId, action: "skip", participantId: "a" }), {
    code: "SESSION_CLOSED",
  });
  assert.equal(manager.listSessions().length, 1);
});

test("createSession validates mode, participants and dc", () => {
  const { manager } = makeManager();
  assert.throws(() => manager.createSession({ mode: CHECK_MODES.OPPOSED, participants: [p("a")] }), {
    code: "INVALID_MODE",
  });
  assert.throws(() => manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [] }), {
    code: "INVALID_PARTICIPANTS",
  });
  assert.throws(() => manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a"), p("a")] }), {
    code: "INVALID_PARTICIPANTS",
  });
  assert.throws(() => manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, dc: "15", participants: [p("a")] }), {
    code: "INVALID_DC",
  });
  assert.throws(() => manager.createSession({ mode: CHECK_MODES.HELP, participants: [p("h", "helper")] }), {
    code: "INVALID_PARTICIPANTS",
  });
});

test("createSession enforces mode cardinality", () => {
  const { manager } = makeManager();
  // Individual accepts 1..N participants (each one evaluated on their own), never 0.
  assert.throws(() => manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [] }), {
    code: "INVALID_PARTICIPANTS",
  });
  assert.equal(manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] }).participants.length, 1);
  const multi = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a"), p("b"), p("c")] });
  assert.equal(multi.participants.length, 3);
  assert.equal(multi.phase, "awaiting_rolls");
  assert.equal(multi.groupSummary, undefined);
  assert.throws(
    () => manager.createSession({ mode: CHECK_MODES.HELP, participants: [p("l1", "leader"), p("l2", "leader")] }),
    { code: "INVALID_PARTICIPANTS" },
  );
  // A role-less participant defaults to leader, so it cannot sneak in as an extra leader.
  assert.throws(
    () => manager.createSession({ mode: CHECK_MODES.HELP, participants: [p("l1", "leader"), p("x")] }),
    { code: "INVALID_PARTICIPANTS" },
  );
});

// ---------- Hardening regressions ----------

test("superseded session rejects rolls and generations are monotonic", async () => {
  const { manager } = makeManager();
  const first = manager.createSession({ mode: CHECK_MODES.GROUP, participants: [p("a"), p("b")] });
  await manager.submitRoll({ sessionId: first.sessionId, participantId: "a" });
  const second = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("c")] });

  assert.ok(Number.isInteger(first.generation));
  assert.equal(second.generation, first.generation + 1);
  assert.equal(first.closed, true);
  assert.equal(first.superseded, true);
  assert.equal(manager.getActiveSessionId(), second.sessionId);
  assert.equal(manager.projectFor(second, { isGM: false }).generation, second.generation);
  await assert.rejects(manager.submitRoll({ sessionId: first.sessionId, participantId: "b" }), {
    code: "SESSION_CLOSED",
  });
  assert.equal(first.participants[1].status, "pending");
});

test("a roll in flight when its session is superseded is discarded", async () => {
  const { manager } = makeManager({}, { delay: 5 });
  const first = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  const pending = manager.submitRoll({ sessionId: first.sessionId, participantId: "a" });
  await new Promise((r) => setTimeout(r, 1));
  manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("b")] });
  await assert.rejects(pending, { code: "SESSION_CLOSED" });
  assert.equal(first.participants[0].status, "pending");
});

test("generationSeed keeps generations increasing across manager restarts", () => {
  const manager = new SessionManager({ idGenerator: () => `g${++counter}`, generationSeed: 5000 });
  assert.equal(manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] }).generation, 5001);
});

test("help mode: skipping the leader while awaiting helpers resolves immediately", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 15,
    participants: [p("lead", "leader"), p("h1", "helper"), p("h2", "helper")],
  });
  await manager.gmAction({ sessionId: s.sessionId, action: "skip", participantId: "lead" });
  assert.equal(s.phase, "resolved");
  assert.equal(s.participants.every((x) => x.status === "skipped"), true);
  await assert.rejects(manager.submitRoll({ sessionId: s.sessionId, participantId: "h1" }), {
    code: "SESSION_RESOLVED",
  });
  assert.equal(calls.length, 0);
});

test("help mode: a late helper roll after advanceHelp is rejected", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 15,
    participants: [p("lead", "leader"), p("h1", "helper")],
  });
  await manager.gmAction({ sessionId: s.sessionId, action: "advanceHelp" });
  await assert.rejects(manager.submitRoll({ sessionId: s.sessionId, participantId: "h1" }), {
    code: "PARTICIPANT_NOT_PENDING",
  });
  assert.equal(s.helpBonusTotal, 0);
  assert.equal(calls.length, 0);
});

test("resolved sessions are close-only: cancel is rejected", async () => {
  const { manager } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a" });
  await assert.rejects(manager.gmAction({ sessionId: s.sessionId, action: "cancel" }), { code: "SESSION_RESOLVED" });
  assert.equal(s.cancelled, false);
  assert.equal(s.phase, "resolved");
  const closed = await manager.gmAction({ sessionId: s.sessionId, action: "close" });
  assert.equal(closed.session.closed, true);
});

test("idempotency is keyed per participant and tolerates delimiter-like attemptIds", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.GROUP, participants: [p("a"), p("a:x"), p("b")] });
  const tricky = "x\u0000:y";
  const first = await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", attemptId: tricky });
  const replay = await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", attemptId: tricky });
  assert.deepEqual([first.idempotent, replay.idempotent], [false, true]);
  assert.equal(replay.participant.id, "a");

  // Same attemptId reused by other participants must roll for real.
  const other = await manager.submitRoll({ sessionId: s.sessionId, participantId: "a:x", attemptId: tricky });
  const cross = await manager.gmAction({
    sessionId: s.sessionId,
    action: "rollFor",
    participantId: "b",
    options: { attemptId: tricky },
  });
  assert.equal(other.idempotent, false);
  assert.deepEqual(Object.keys(cross).sort(), ["idempotent", "ok", "participant", "session"]);
  assert.equal(cross.idempotent, false);
  assert.equal(calls.length, 3);

  const crossReplay = await manager.gmAction({
    sessionId: s.sessionId,
    action: "rollFor",
    participantId: "b",
    options: { attemptId: tricky },
  });
  assert.equal(crossReplay.idempotent, true);

  for (const bad of ["", 42, {}]) {
    await assert.rejects(manager.submitRoll({ sessionId: s.sessionId, participantId: "a", attemptId: bad }), {
      code: "INVALID_ATTEMPT",
    });
  }
});

test("submitRoll forwards authorize to the evaluator and a denial leaves the participant pending", async () => {
  const seen = [];
  const manager = new SessionManager({
    idGenerator: () => `auth${++counter}`,
    rollEvaluator: async ({ participant, authorize }) => {
      seen.push(participant.id);
      if (!authorize?.({ id: participant.actorUuid })) throw Object.assign(new Error("no"), { code: "PERMISSION_DENIED" });
      return { total: 10, natural: 10 };
    },
  });
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] });
  await assert.rejects(manager.submitRoll({ sessionId: s.sessionId, participantId: "a", authorize: () => false }), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(s.participants[0].status, "pending");
  const ok = await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", authorize: () => true });
  assert.equal(ok.participant.status, "rolled");
  assert.deepEqual(seen, ["a", "a"]);
});

function deepNumbers(value) {
  if (typeof value === "number") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(deepNumbers);
}

test("hiddenDc full audit: no secret reaches players, including rollJSON from the real adapter", async () => {
  FakeRoll.nextD20 = [20];
  const actor = makeActor();
  const manager = new SessionManager({
    idGenerator: () => `audit${++counter}`,
    rollEvaluator: async ({ options }) => {
      const { roll, ...rest } = await evaluateActorRoll(actor, { ...options, RollClass: FakeRoll });
      return rest;
    },
  });
  const configs = [
    { mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] },
    { mode: CHECK_MODES.GROUP, groupCriterion: GROUP_CRITERIA.MAJORITY, participants: [p("a"), p("b")] },
    { mode: CHECK_MODES.HELP, participants: [p("lead", "leader"), p("h", "helper")] },
  ];
  for (const config of configs) {
    const s = manager.createSession({ ...config, dc: 37, hiddenDc: true, skillKey: "perc" });
    const ids = s.participants.map((x) => x.id).sort((x, y) => (x === "lead") - (y === "lead"));
    const snapshots = [manager.projectFor(s, { isGM: false })];
    for (const id of ids) {
      await manager.submitRoll({ sessionId: s.sessionId, participantId: id });
      snapshots.push(manager.projectFor(s, { isGM: false }));
    }
    assert.equal(s.phase, "resolved");
    for (const snap of snapshots) {
      assert.deepEqual(findSecretKeys(snap, "", { includeRollJSON: true }), [], config.mode);
      assert.ok(!deepNumbers(snap).includes(37), `${config.mode}: hidden dc value leaked`);
    }
    const rolled = snapshots.at(-1).participants.filter((x) => x.rollJSON);
    assert.equal(rolled.length, ids.length);
    for (const x of rolled) assert.deepEqual(Object.keys(x.rollJSON).sort(), ["formula", "total"]);
    assert.equal(manager.projectFor(s, { isGM: true }).dc, 37);
  }
});

test("adapter rejects missing attributes and non-finite modifiers", () => {
  const actor = makeActor({ withPrepareSkill: false });
  assert.throws(() => prepareActorCheck(actor, { attributeKey: "sab" }), { code: "ATTRIBUTE_NOT_FOUND" });
  assert.throws(() => prepareActorCheck(actor, { attributeKey: "toString" }), { code: "ATTRIBUTE_NOT_FOUND" });
  assert.throws(() => prepareActorCheck(actor, { skillKey: "luta" }), { code: "SKILL_NOT_FOUND" });
  assert.throws(() => prepareActorCheck(actor, { skillKey: "constructor" }), { code: "SKILL_NOT_FOUND" });

  actor.system.atributos.for.value = Number.NaN;
  assert.throws(() => prepareActorCheck(actor, { attributeKey: "for" }), { code: "INVALID_MODIFIER" });
  delete actor.system.pericias.perc.value;
  assert.throws(() => prepareActorCheck(actor, { skillKey: "perc" }), { code: "INVALID_MODIFIER" });
});

test("adapter rejects an alternate attribute when prepareSkill is unavailable", () => {
  const actor = makeActor({ withPrepareSkill: false });
  assert.throws(() => prepareActorCheck(actor, { skillKey: "refl", attributeKey: "car" }), {
    code: "ALTERNATE_ATTRIBUTE_UNSUPPORTED",
  });
  assert.equal(prepareActorCheck(actor, { skillKey: "refl", attributeKey: "des" }).baseModifier, 4);
});

test("adapter ignores prototype-key roll modes and requires boolean take10 and finite totals", async () => {
  FakeRoll.nextD20 = [10];
  const actor = makeActor();
  assert.equal(buildCheckFormula({ baseModifier: 1, rollMode: "toString" }), "1d20 + 1");
  const r = await evaluateActorRoll(actor, { skillKey: "perc", rollMode: "toString", RollClass: FakeRoll });
  assert.equal(r.formula, "1d20 + 5");
  assert.equal(r.rollMode, "normal");

  await assert.rejects(evaluateActorRoll(actor, { skillKey: "perc", take10: "true", RollClass: FakeRoll }), {
    code: "INVALID_TAKE10",
  });
  class NaNRoll extends FakeRoll {
    async evaluate() {
      this.total = Number.NaN;
      return this;
    }
  }
  await assert.rejects(evaluateActorRoll(actor, { skillKey: "perc", RollClass: NaNRoll }), { code: "INVALID_ROLL" });
});

test("adapter only resolves ofic to a concrete Oficio entry", () => {
  const actor = makeActor();
  assert.equal(prepareActorCheck(actor, { skillKey: "ofic", oficioKey: "ofi1" }).skillKey, "ofi1");
  for (const bad of ["ofic", "perc", "toString", "missing"]) {
    assert.throws(() => prepareActorCheck(actor, { skillKey: "ofic", oficioKey: bad }), { code: "OFICIO_UNRESOLVED" });
  }
  assert.throws(() => prepareActorCheck(actor, { skillKey: "ofic" }), { code: "OFICIO_UNRESOLVED" });

  const single = makeActor();
  delete single.system.pericias.alqu;
  assert.equal(prepareActorCheck(single, { skillKey: "ofic" }).skillKey, "ofi1");
});

// ---------- Transport boundary ----------

test("game.socket only notifies: forged bodies are never applied and the active GM ignores the socket", async () => {
  const transport = await import("../scripts/socket.mjs");
  const saved = { game: globalThis.game, CONFIG: globalThis.CONFIG };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const socketHandlers = {};
  const emitted = [];
  const queries = [];
  const realSession = { sessionId: "real", generation: 1, seq: 2, participants: [] };
  const remoteGM = {
    id: "gm",
    isGM: true,
    query: async (name) => {
      queries.push(name);
      return { ok: true, session: realSession };
    },
  };
  globalThis.CONFIG = {};
  globalThis.game = {
    user: { id: "player", isGM: false },
    users: { activeGM: remoteGM },
    socket: { on: (name, fn) => (socketHandlers[name] = fn), emit: (name, msg) => emitted.push(msg) },
    settings: { get: () => undefined },
  };
  try {
    transport.initTransport();
    const seen = [];
    const off = transport.onSessionEvent((session) => seen.push(session?.sessionId ?? null));
    const forged = { type: "roll", session: { sessionId: "forged", generation: 9e15, seq: 99, participants: [] } };

    // Player: the socket body is discarded; state comes only from the authenticated GM query.
    socketHandlers[SOCKET_NAME](forged);
    socketHandlers[SOCKET_NAME](forged);
    await flush();
    assert.ok(queries.length >= 1 && queries.length <= 2);
    assert.ok(queries.every((q) => q === transport.QUERIES.GET_ACTIVE_SESSION));
    assert.equal(transport.getLatestSession().sessionId, "real");
    assert.ok(!seen.includes("forged"));

    // Active GM: socket traffic is ignored entirely (no state, no query, no chat publishing path).
    const gm = { id: "gm", isGM: true };
    globalThis.game.user = gm;
    globalThis.game.users.activeGM = gm;
    seen.length = 0;
    queries.length = 0;
    socketHandlers[SOCKET_NAME](forged);
    await flush();
    assert.deepEqual(seen, []);
    assert.deepEqual(queries, []);

    // GM broadcasts carry only a version notification, and a supersede is announced first.
    const first = await transport.startSession({ mode: CHECK_MODES.INDIVIDUAL, dc: 15, hiddenDc: true, participants: [p("a")] });
    emitted.length = 0;
    const second = await transport.startSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("b")] });
    assert.deepEqual(
      emitted.map((m) => [m.type, m.sessionId]),
      [
        ["superseded", first.sessionId],
        ["session_created", second.sessionId],
      ],
    );
    for (const msg of emitted) assert.deepEqual(Object.keys(msg).sort(), ["generation", "seq", "sessionId", "type"]);
    off();
  } finally {
    globalThis.game = saved.game;
    globalThis.CONFIG = saved.CONFIG;
  }
});

// ---------- Client freshness gate ----------

const snap = (sessionId, generation, seq, extra = {}) => ({ sessionId, generation, seq, ...extra });
const applyIfFresh = (gate, s) => {
  if (!gate.accepts(s)) return false;
  gate.record(s);
  return true;
};

test("isSessionTerminal: closed, superseded or cancelled", () => {
  assert.equal(isSessionTerminal(snap("s", 1, 1)), false);
  assert.equal(isSessionTerminal(snap("s", 1, 1, { closed: true })), true);
  assert.equal(isSessionTerminal(snap("s", 1, 1, { superseded: true })), true);
  assert.equal(isSessionTerminal(snap("s", 1, 1, { cancelled: true })), true);
  assert.equal(isSessionTerminal(snap("s", 1, 1, { phase: SESSION_PHASES.CANCELLED })), true);
  assert.equal(isSessionTerminal(null), false);
});

test("SessionFreshnessGate: orders snapshots and accepts equal-version refetches", () => {
  const gate = new SessionFreshnessGate();
  assert.equal(applyIfFresh(gate, snap("a", 5, 2)), true);
  assert.equal(applyIfFresh(gate, snap("a", 5, 2)), true, "GM refetch of the same state");
  assert.equal(applyIfFresh(gate, snap("a", 5, 1)), false);
  assert.equal(applyIfFresh(gate, snap("a", 5, 3)), true);
  assert.equal(applyIfFresh(gate, snap("b", 6, 0)), true, "newer session");
  assert.equal(applyIfFresh(gate, snap("a", 5, 9)), false, "older generation");
});

test("SessionFreshnessGate: a delayed roll response cannot resurrect a session closed to null", () => {
  const gate = new SessionFreshnessGate();
  applyIfFresh(gate, snap("a", 5, 2));
  // Close refetch returns null before the in-flight requestRoll response (seq 3, pre-close) lands.
  assert.equal(applyIfFresh(gate, null), true);
  assert.equal(applyIfFresh(gate, snap("a", 5, 3)), false);
  assert.equal(applyIfFresh(gate, snap("a", 5, 2)), false);
  assert.equal(applyIfFresh(gate, snap("old", 4, 99)), false, "older sessions stay dead too");
  assert.equal(applyIfFresh(gate, snap("b", 6, 0)), true, "a genuinely new session still opens");
});

test("SessionFreshnessGate: terminal snapshots never reopen, but later terminal updates apply", () => {
  const gate = new SessionFreshnessGate();
  applyIfFresh(gate, snap("a", 5, 2));
  assert.equal(applyIfFresh(gate, snap("a", 5, 4, { cancelled: true })), true);
  assert.equal(applyIfFresh(gate, snap("a", 5, 3)), false, "stale pre-cancel response");
  assert.equal(applyIfFresh(gate, snap("a", 5, 5)), false, "non-terminal snapshots of an ended session are stale");
  assert.equal(applyIfFresh(gate, snap("a", 5, 4, { cancelled: true })), true, "same-version GM refetch");
  assert.equal(applyIfFresh(gate, snap("a", 5, 5, { cancelled: true, closed: true })), true);
  // Superseded by a newer session, then that one closes: the first one stays dead as well.
  applyIfFresh(gate, snap("b", 6, 0));
  applyIfFresh(gate, null);
  assert.equal(applyIfFresh(gate, snap("a", 5, 6, { closed: true })), false);
  assert.equal(applyIfFresh(gate, snap("b", 6, 1)), false);
});

test("SessionFreshnessGate: memory stays bounded", () => {
  const gate = new SessionFreshnessGate({ limit: 3 });
  for (let i = 1; i <= 10; i++) applyIfFresh(gate, snap(`s${i}`, i, 0, { closed: true }));
  applyIfFresh(gate, null);
  // Pruned sessions are still rejected by the generation floor.
  assert.equal(applyIfFresh(gate, snap("s1", 1, 0)), false);
  assert.equal(applyIfFresh(gate, snap("s10", 10, 1)), false);
  assert.equal(applyIfFresh(gate, snap("s11", 11, 0)), true);
});

// ---------- Adversarial hardening ----------

test("SUPPORTED_MODES only offers implemented modes; Opposed and Extended are rejected", () => {
  assert.deepEqual([...SUPPORTED_MODES], [CHECK_MODES.INDIVIDUAL, CHECK_MODES.GROUP, CHECK_MODES.HELP]);
  assert.ok(Object.isFrozen(SUPPORTED_MODES));
  const { manager } = makeManager();
  for (const mode of [CHECK_MODES.OPPOSED, CHECK_MODES.EXTENDED]) {
    assert.throws(() => manager.createSession({ mode, participants: [p("a")] }), { code: "INVALID_MODE" });
  }
});

test("terminal sessions are pruned to the last TERMINAL_SESSION_LIMIT, never the active one", async () => {
  const { manager } = makeManager();
  const ids = [];
  for (let i = 0; i < TERMINAL_SESSION_LIMIT + 5; i++) {
    ids.push(manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a")] }).sessionId);
  }
  const active = manager.getActiveSession();
  assert.equal(active.sessionId, ids.at(-1));
  assert.equal(manager.listSessions().length, TERMINAL_SESSION_LIMIT + 1);
  // 29 superseded sessions: the oldest 4 went first; the most recent terminal ones remain.
  assert.equal(manager.getSession(ids[0]), null);
  assert.equal(manager.getSession(ids[3]), null);
  assert.ok(manager.getSession(ids[4]));
  // Closing the active session keeps the limit on terminal sessions.
  await manager.gmAction({ sessionId: active.sessionId, action: "close" });
  assert.equal(manager.listSessions().length, TERMINAL_SESSION_LIMIT);
  assert.ok(manager.getSession(active.sessionId));
});

test("help mode: a resistance helper keeps auto-crit on a natural 20 under highlight-only", async () => {
  const { manager } = makeManager(
    {
      h1: { natural: 20, modifier: -12, isResistance: true }, // total 8, below CD 10
      h2: { natural: 20, modifier: -12 }, // a skill under highlight-only: no automatic help
      lead: { natural: 10, modifier: 0, isResistance: true },
    },
    { nat20Rule: NAT20_RULES.HIGHLIGHT_ONLY },
  );
  const s = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 15,
    participants: [p("lead", "leader"), p("h1", "helper")],
  });
  const h1 = (await manager.submitRoll({ sessionId: s.sessionId, participantId: "h1" })).participant;
  assert.equal(h1.helpBonus, 1);
  assert.equal(h1.success, true);
  assert.equal(s.helpBonusTotal, 1);

  const other = manager.createSession({
    mode: CHECK_MODES.HELP,
    dc: 15,
    participants: [p("lead", "leader"), p("h2", "helper")],
  });
  const h2 = (await manager.submitRoll({ sessionId: other.sessionId, participantId: "h2" })).participant;
  assert.equal(h2.helpBonus, 0);
  assert.equal(h2.success, false);
});

test("trained-only: the GM checkbox or a GM rollFor overrides, a player request never does", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [p("a"), p("b"), p("c")] });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", options: { allowUntrainedOverride: true } });
  await manager.gmAction({
    sessionId: s.sessionId,
    action: "rollFor",
    participantId: "b",
    isGM: true,
    options: { allowUntrainedOverride: true },
  });
  assert.equal(calls[0].options.allowUntrainedOverride, false);
  assert.equal(calls[1].options.allowUntrainedOverride, true);

  const allowed = manager.createSession({
    mode: CHECK_MODES.INDIVIDUAL,
    allowUntrainedOverride: true,
    participants: [p("a")],
  });
  await manager.submitRoll({ sessionId: allowed.sessionId, participantId: "a" });
  assert.equal(calls.at(-1).options.allowUntrainedOverride, true);
  assert.equal(manager.projectFor(allowed, { isGM: true }).allowUntrainedOverride, true);
});

test("participants keep trainedOnlyBlocked and checkError so the GM is warned before anyone rolls", () => {
  const { manager } = makeManager();
  const s = manager.createSession({
    mode: CHECK_MODES.INDIVIDUAL,
    participants: [
      { ...p("a"), trainedOnlyBlocked: true },
      { ...p("b"), checkError: "OFICIO_UNRESOLVED" },
      p("c"),
    ],
  });
  const view = manager.projectFor(s, { isGM: true });
  assert.deepEqual(
    view.participants.map((x) => [x.id, x.trainedOnlyBlocked, x.checkError]),
    [
      ["a", true, null],
      ["b", false, "OFICIO_UNRESOLVED"],
      ["c", false, null],
    ],
  );
});

test("transport: GM queries time out and failures resolve as coded responses", async () => {
  const transport = await import("../scripts/socket.mjs");
  const saved = globalThis.game;
  const calls = [];
  const player = { id: "player", isGM: false };
  const gm = {
    id: "gm",
    isGM: true,
    query: async (name, payload, options) => {
      calls.push(options);
      if (payload.participantId === "dropped") throw new Error("Query timed out");
      return { ok: false, error: "SESSION_NOT_FOUND" };
    },
  };
  globalThis.game = { user: player, users: { activeGM: gm }, settings: { get: () => undefined } };
  try {
    assert.equal(transport.QUERY_TIMEOUT_MS, 10000);
    const rejected = await transport.requestRoll({ sessionId: "s", participantId: "a" });
    assert.deepEqual(calls[0], { timeout: 10000 });
    assert.equal(rejected.error, "SESSION_NOT_FOUND");
    const dropped = await transport.requestRoll({ sessionId: "s", participantId: "dropped" });
    assert.deepEqual([dropped.ok, dropped.error], [false, "GM_UNREACHABLE"]);
    globalThis.game.users.activeGM = null;
    const none = await transport.gmAction({ sessionId: "s", action: "skip" });
    assert.deepEqual([none.ok, none.error], [false, "NO_ACTIVE_GM"]);
  } finally {
    globalThis.game = saved;
  }
});
