import test from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_MODES,
  NAT20_RULES,
  PARTICIPANT_ROLES,
  PARTICIPANT_STATUS,
  SESSION_PHASES,
} from "../scripts/constants.mjs";
import {
  OPPOSED_REASONS,
  evaluateOpposedRound,
  getOpposedSides,
  isTiebreakerRound,
  resetParticipantForOpposedRound,
  resolveManualOpposedTie,
  validateOpposedParticipants,
} from "../scripts/opposed.mjs";
import { GM_ACTIONS, SESSION_EVENTS, SessionManager, isParticipantRollable } from "../scripts/session.mjs";

// ---------- Fixtures ----------

const A = PARTICIPANT_ROLES.SIDE_A;
const B = PARTICIPANT_ROLES.SIDE_B;
const side = (id, role, extra = {}) => ({ id, name: id.toUpperCase(), role, actorUuid: `Actor.${id}`, ...extra });

/**
 * `script[participantId]` is either `{ natural, modifier }` or an array of them consumed one per roll
 * (the last entry repeats). `forceTake10` makes the evaluator report take10 regardless of options;
 * `resultRollMode` is echoed back as `result.rollMode`.
 */
function makeManager(script = {}, { forceTake10 = false, resultRollMode = null } = {}) {
  const calls = [];
  const cursor = new Map();
  const events = [];
  const evaluator = async ({ participant, options }) => {
    calls.push({ participantId: participant.id, options: { ...options } });
    const entries = [].concat(script[participant.id] ?? { natural: 10, modifier: 0 });
    const i = cursor.get(participant.id) ?? 0;
    cursor.set(participant.id, i + 1);
    const entry = entries[Math.min(i, entries.length - 1)];
    const take10 = forceTake10 || Boolean(options.take10);
    const situational = options.situationalBonus ?? 0;
    const result = {
      total: (take10 ? 10 : entry.natural) + entry.modifier + situational,
      natural: take10 ? null : entry.natural,
      situationalBonus: situational,
      take10,
      formula: "1d20",
    };
    if (!entry.omitModifier) result.baseModifier = entry.modifier;
    if (resultRollMode) result.rollMode = resultRollMode;
    return result;
  };
  let n = 0;
  const manager = new SessionManager({
    rollEvaluator: evaluator,
    idGenerator: () => `opp${++n}`,
    now: () => 1000,
    getNat20Rule: () => NAT20_RULES.AUTO_SUCCESS_FAILURE,
    onUpdate: (_s, evt) => events.push(evt),
  });
  return { manager, calls, events };
}

function opposed(manager, extra = {}) {
  return manager.createSession({
    mode: CHECK_MODES.OPPOSED,
    skillKey: "atle",
    participants: [side("a", A), side("b", B)],
    ...extra,
  });
}

// Like the real clients, intents name the round they were aimed at (required in Opposed mode).
const roll = (manager, s, participantId, attemptId = null) =>
  manager.submitRoll({ sessionId: s.sessionId, participantId, attemptId, userId: "u1", options: { opposedRound: s.opposedRound } });
const gm = (manager, s, action, extra = {}) =>
  manager.gmAction({ sessionId: s.sessionId, action, ...extra, options: { opposedRound: s.opposedRound, ...extra.options } });

async function tie(manager, s) {
  await roll(manager, s, "a");
  await roll(manager, s, "b");
  assert.equal(s.phase, SESSION_PHASES.AWAITING_TIEBREAKER);
}

// ---------- Pure helpers ----------

test("OPPOSED_REASONS is frozen and lists every outcome reason", () => {
  assert.ok(Object.isFrozen(OPPOSED_REASONS));
  assert.deepEqual(new Set(Object.values(OPPOSED_REASONS)), new Set([
    "total",
    "modifier_tiebreaker",
    "reroll_required",
    "opponent_skipped",
    "both_skipped",
    "gm_override",
  ]));
});

test("getOpposedSides and validateOpposedParticipants enforce one sideA and one sideB", () => {
  const a = side("a", A);
  const b = side("b", B);
  assert.deepEqual(getOpposedSides([b, a]), { sideA: a, sideB: b });
  assert.deepEqual(getOpposedSides(null), { sideA: null, sideB: null });
  assert.equal(validateOpposedParticipants([a, b]).valid, true);
  for (const list of [[], [a], [a, b, side("c", B)], [a, side("x", A)], [b, side("y", B)], [a, side("p", "participant")], null]) {
    const result = validateOpposedParticipants(list);
    assert.equal(result.valid, false);
    assert.match(result.message, /Fatecast opposed/);
  }
});

test("isTiebreakerRound is only true for opposed sessions after round 1", () => {
  assert.equal(isTiebreakerRound({ mode: CHECK_MODES.OPPOSED, opposedRound: 1 }), false);
  assert.equal(isTiebreakerRound({ mode: CHECK_MODES.OPPOSED, opposedRound: 2 }), true);
  assert.equal(isTiebreakerRound({ mode: CHECK_MODES.INDIVIDUAL, opposedRound: 2 }), false);
  assert.equal(isTiebreakerRound(null), false);
});

test("evaluateOpposedRound covers totals, modifier tiebreaker, reroll and skips", () => {
  const rolled = (id, role, total, baseModifier) => ({ ...side(id, role), status: "rolled", total, baseModifier });
  const skipped = (id, role) => ({ ...side(id, role), status: "skipped", total: null, baseModifier: 4 });

  const win = evaluateOpposedRound(rolled("a", A, 18, 2), rolled("b", B, 12, 9), 1);
  assert.equal(win.winner, "a");
  assert.equal(win.winnerParticipantId, "a");
  assert.equal(win.reason, "total");
  assert.equal(win.margin, 6);
  assert.equal(win.round, 1);
  assert.equal(win.sideA.total, 18);
  assert.equal(win.sideB.baseModifier, 9);

  const mod = evaluateOpposedRound(rolled("a", A, 15, 0), rolled("b", B, 15, 1), 2);
  assert.deepEqual([mod.winner, mod.winnerParticipantId, mod.reason, mod.margin, mod.round], ["b", "b", "modifier_tiebreaker", 0, 2]);

  // Different totals never consult the modifier, so a missing one is harmless.
  const byTotal = evaluateOpposedRound(rolled("a", A, 16, null), rolled("b", B, 15, 9), 1);
  assert.deepEqual([byTotal.winner, byTotal.reason, byTotal.margin], ["a", "total", 1]);

  // Non-finite modifiers on both sides: technical tie.
  const reroll = evaluateOpposedRound(rolled("a", A, 15, null), rolled("b", B, 15, Number.NaN), 1);
  assert.deepEqual([reroll.winner, reroll.winnerParticipantId, reroll.reason, reroll.margin], ["tie", null, "reroll_required", 0]);

  const bWins = evaluateOpposedRound(skipped("a", A), rolled("b", B, 3, 0), 1);
  assert.deepEqual([bWins.winner, bWins.winnerParticipantId, bWins.reason, bWins.margin], ["b", "b", "opponent_skipped", null]);
  const aWins = evaluateOpposedRound(rolled("a", A, 3, 0), skipped("b", B), 1);
  assert.deepEqual([aWins.winner, aWins.winnerParticipantId, aWins.reason, aWins.margin], ["a", "a", "opponent_skipped", null]);
  const none = evaluateOpposedRound(skipped("a", A), skipped("b", B), 1);
  assert.deepEqual([none.winner, none.winnerParticipantId, none.reason, none.margin], ["tie", null, "both_skipped", 0]);

  assert.throws(() => evaluateOpposedRound({ ...side("a", A), status: "pending" }, rolled("b", B, 1, 0), 1), RangeError);
});

test("evaluateOpposedRound never invents +0 for an unknown modifier on equal totals", () => {
  const rolled = (id, role, total, baseModifier) => ({ ...side(id, role), status: "rolled", total, baseModifier });
  for (const [modA, modB] of [[null, -1], [-1, undefined], [Number.POSITIVE_INFINITY, -3]]) {
    const out = evaluateOpposedRound(rolled("a", A, 12, modA), rolled("b", B, 12, modB), 1);
    assert.deepEqual([out.winner, out.winnerParticipantId, out.reason, out.margin], ["tie", null, "reroll_required", 0]);
  }
  const negative = evaluateOpposedRound(rolled("a", A, 12, -1), rolled("b", B, 12, -2), 1);
  assert.deepEqual([negative.winner, negative.winnerParticipantId, negative.reason, negative.margin], ["a", "a", "modifier_tiebreaker", 0]);
});

test("resetParticipantForOpposedRound clears roll fields and keeps identity and sheet data", () => {
  const p = {
    ...side("a", A, { tokenUuid: "Token.a", img: "a.png" }),
    ownerUserIds: ["u1"],
    status: "rolled",
    total: 20,
    natural: 14,
    isNat20: true,
    isNat1: true,
    success: true,
    margin: 3,
    autoOutcome: true,
    situationalBonus: 2,
    helpBonusApplied: 1,
    take10: true,
    rollMode: "take10",
    formula: "10 + 6",
    rollJSON: { x: 1 },
    attemptId: "t1",
    rolledByUserId: "u1",
    rolledByGM: true,
    rolledAtSeq: 4,
    baseModifier: 6,
    skillKey: "furt",
    attributeKey: "des",
    oficioKey: "alqu",
    trainedOnlyBlocked: true,
    checkError: "SKILL_NOT_FOUND",
  };
  const same = resetParticipantForOpposedRound(p);
  assert.equal(same, p);
  assert.deepEqual(p, {
    ...side("a", A, { tokenUuid: "Token.a", img: "a.png" }),
    ownerUserIds: ["u1"],
    status: "pending",
    total: null,
    natural: null,
    isNat20: false,
    isNat1: false,
    success: null,
    margin: null,
    autoOutcome: false,
    situationalBonus: null,
    helpBonusApplied: null,
    take10: false,
    rollMode: null,
    formula: null,
    rollJSON: null,
    attemptId: null,
    rolledByUserId: null,
    rolledByGM: false,
    rolledAtSeq: null,
    baseModifier: 6,
    skillKey: "furt",
    attributeKey: "des",
    oficioKey: "alqu",
    trainedOnlyBlocked: true,
    checkError: "SKILL_NOT_FOUND",
  });
});

test("resolveManualOpposedTie supports a, b and tie, and rejects anything else", () => {
  const a = side("a", A);
  const b = side("b", B);
  for (const [winner, id] of [["a", "a"], ["b", "b"], ["tie", null]]) {
    const out = resolveManualOpposedTie({ winner, sideA: a, sideB: b, round: 3 });
    assert.deepEqual([out.winner, out.winnerParticipantId, out.reason, out.margin, out.round], [winner, id, "gm_override", 0, 3]);
    assert.equal(out.sideA.id, "a");
    assert.equal(out.sideB.id, "b");
  }
  assert.throws(() => resolveManualOpposedTie({ winner: "c", sideA: a, sideB: b, round: 1 }), RangeError);
});

// ---------- Session: creation ----------

test("opposed sessions require exactly one sideA and one sideB", () => {
  const { manager } = makeManager();
  const create = (participants) => () => manager.createSession({ mode: CHECK_MODES.OPPOSED, participants });
  assert.throws(create([]), { code: "INVALID_PARTICIPANTS" });
  assert.throws(create([side("a", A)]), { code: "INVALID_PARTICIPANTS" });
  assert.throws(create([side("a", A), side("b", B), side("c", B)]), { code: "INVALID_PARTICIPANTS" });
  assert.throws(create([side("a", A), side("b", A)]), { code: "INVALID_PARTICIPANTS" });
  assert.throws(create([side("a", B), side("b", B)]), { code: "INVALID_PARTICIPANTS" });
  for (const role of [undefined, "participant", "leader", "helper", "target", "sideC"]) {
    assert.throws(create([side("a", A), side("b", role)]), { code: "INVALID_PARTICIPANT" }, String(role));
  }
  assert.equal(manager.listSessions().length, 0);
});

test("sideA/sideB roles are rejected outside opposed mode", () => {
  const { manager } = makeManager();
  for (const mode of [CHECK_MODES.INDIVIDUAL, CHECK_MODES.GROUP, CHECK_MODES.HELP]) {
    for (const role of [A, B]) {
      assert.throws(() => manager.createSession({ mode, participants: [side("a", role)] }), {
        code: "INVALID_PARTICIPANT",
      });
    }
  }
});

test("opposed sessions ignore the dc and initialise round state", () => {
  const { manager } = makeManager();
  const s = opposed(manager, { dc: 25, hiddenDc: false });
  assert.equal(s.dc, null);
  assert.equal(s.phase, SESSION_PHASES.AWAITING_ROLLS);
  assert.equal(s.opposedRound, 1);
  assert.equal(s.opposedOutcome, null);
  assert.deepEqual(s.opposedHistory, []);
  // Even an invalid dc is ignored rather than rejected.
  assert.equal(opposed(manager, { dc: "abc" }).dc, null);

  const individual = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [{ id: "x" }], dc: 15 });
  assert.equal(individual.dc, 15);
  assert.equal(individual.opposedRound, null);
  assert.equal(individual.opposedOutcome, null);
});

test("each side rolls its own skill, attribute and ofício and the projection exposes them", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({
    mode: CHECK_MODES.OPPOSED,
    skillKey: "atle",
    attributeKey: "for",
    participants: [
      side("a", A, { skillKey: "furt", attributeKey: "des" }),
      side("b", B, { skillKey: "ofic", oficioKey: "alqu" }),
    ],
  });
  await roll(manager, s, "a");
  await roll(manager, s, "b");
  assert.deepEqual(
    calls.map((c) => [c.participantId, c.options.skillKey, c.options.attributeKey, c.options.oficioKey]),
    [
      ["a", "furt", "des", null],
      ["b", "ofic", null, "alqu"],
    ],
  );
  const projected = manager.projectFor(s, { isGM: false });
  const byId = Object.fromEntries(projected.participants.map((p) => [p.id, p]));
  assert.deepEqual([byId.a.skillKey, byId.a.attributeKey, byId.a.oficioKey], ["furt", "des", null]);
  assert.deepEqual([byId.b.skillKey, byId.b.attributeKey, byId.b.oficioKey], ["ofic", null, "alqu"]);
});

test("a side with its own keys never inherits session keys; a side without keys falls back", async () => {
  const { manager, calls } = makeManager();
  const s = manager.createSession({
    mode: CHECK_MODES.OPPOSED,
    skillKey: "furt",
    participants: [side("a", A), side("b", B, { attributeKey: "sab" })],
  });
  await roll(manager, s, "a");
  await roll(manager, s, "b");
  const byId = Object.fromEntries(calls.map((c) => [c.participantId, c.options]));
  assert.deepEqual(
    [byId.a.skillKey, byId.a.attributeKey, byId.a.oficioKey],
    ["furt", null, null],
  );
  assert.deepEqual(
    { skillKey: byId.b.skillKey, attributeKey: byId.b.attributeKey, oficioKey: byId.b.oficioKey },
    { skillKey: null, attributeKey: "sab", oficioKey: null },
  );
});

// ---------- Session: resolution ----------

test("the higher total wins in either direction with the margin", async () => {
  for (const [script, winner, margin] of [
    [{ a: { natural: 15, modifier: 3 }, b: { natural: 8, modifier: 5 } }, "a", 5],
    [{ a: { natural: 4, modifier: 3 }, b: { natural: 12, modifier: 1 } }, "b", 6],
  ]) {
    const { manager } = makeManager(script);
    const s = opposed(manager);
    await roll(manager, s, "a");
    assert.equal(s.phase, SESSION_PHASES.AWAITING_ROLLS);
    assert.equal(s.opposedOutcome, null);
    await roll(manager, s, "b");
    assert.equal(s.phase, SESSION_PHASES.RESOLVED);
    assert.equal(s.opposedOutcome.winner, winner);
    assert.equal(s.opposedOutcome.winnerParticipantId, winner);
    assert.equal(s.opposedOutcome.reason, "total");
    assert.equal(s.opposedOutcome.margin, margin);
    assert.equal(s.opposedHistory.length, 1);
    assert.deepEqual(s.opposedHistory[0], s.opposedOutcome);
    assert.notEqual(s.opposedHistory[0], s.opposedOutcome);
  }
});

test("equal totals are broken by the higher static modifier (T20 JDA)", async () => {
  for (const [script, winner] of [
    [{ a: { natural: 10, modifier: 6 }, b: { natural: 12, modifier: 4 } }, "a"],
    [{ a: { natural: 14, modifier: 2 }, b: { natural: 9, modifier: 7 } }, "b"],
  ]) {
    const { manager } = makeManager(script);
    const s = opposed(manager);
    await roll(manager, s, "a");
    await roll(manager, s, "b");
    assert.equal(s.phase, SESSION_PHASES.RESOLVED);
    assert.deepEqual(
      [s.opposedOutcome.winner, s.opposedOutcome.reason, s.opposedOutcome.margin],
      [winner, "modifier_tiebreaker", 0],
    );
  }
});

test("a precomputed sheet baseModifier survives when the evaluator omits it", async () => {
  const { manager } = makeManager({
    a: { natural: 10, modifier: 5, omitModifier: true },
    b: { natural: 12, modifier: 3, omitModifier: true },
  });
  const s = manager.createSession({
    mode: CHECK_MODES.OPPOSED,
    participants: [side("a", A, { baseModifier: 5 }), side("b", B, { baseModifier: 3 })],
  });
  await roll(manager, s, "a");
  await roll(manager, s, "b");
  assert.equal(s.participants[0].baseModifier, 5);
  assert.deepEqual([s.opposedOutcome.winner, s.opposedOutcome.reason], ["a", "modifier_tiebreaker"]);
});

test("a technical tie waits for the GM and blocks rolls and skips", async () => {
  const { manager } = makeManager({ a: { natural: 12, modifier: 4 }, b: { natural: 12, modifier: 4 } });
  const s = opposed(manager);
  await tie(manager, s);
  assert.equal(s.opposedRound, 1);
  assert.deepEqual(
    [s.opposedOutcome.winner, s.opposedOutcome.reason, s.opposedOutcome.round, s.opposedOutcome.winnerParticipantId],
    ["tie", "reroll_required", 1, null],
  );
  assert.equal(s.opposedHistory.length, 1);

  // Force a pending side to prove the phase guard, not the pending guard, rejects the action.
  s.participants[0].status = PARTICIPANT_STATUS.PENDING;
  assert.equal(isParticipantRollable(s, s.participants[0]), false);
  await assert.rejects(roll(manager, s, "a"), { code: "WRONG_PHASE" });
  await assert.rejects(gm(manager, s, GM_ACTIONS.ROLL_FOR, { participantId: "a" }), { code: "WRONG_PHASE" });
  await assert.rejects(gm(manager, s, GM_ACTIONS.SKIP, { participantId: "a" }), { code: "WRONG_PHASE" });
  assert.equal(s.phase, SESSION_PHASES.AWAITING_TIEBREAKER);
});

test("nextOpposedRound resets both sides and a fresh round can resolve (even after repeated ties)", async () => {
  const { manager, events } = makeManager({
    a: [{ natural: 10, modifier: 2 }, { natural: 7, modifier: 2 }, { natural: 18, modifier: 2 }],
    b: [{ natural: 10, modifier: 2 }, { natural: 7, modifier: 2 }, { natural: 5, modifier: 2 }],
  });
  const s = opposed(manager);
  await tie(manager, s);
  const seq = s.seq;

  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND);
  assert.equal(events.at(-1), SESSION_EVENTS.NEXT_OPPOSED_ROUND);
  assert.equal(s.seq, seq + 1);
  assert.equal(s.opposedRound, 2);
  assert.equal(s.phase, SESSION_PHASES.AWAITING_ROLLS);
  assert.equal(s.opposedOutcome, null);
  assert.equal(s.opposedHistory.length, 1);
  for (const p of s.participants) {
    assert.equal(p.status, PARTICIPANT_STATUS.PENDING);
    assert.equal(p.total, null);
    assert.equal(p.natural, null);
    assert.equal(p.attemptId, null);
    assert.equal(p.baseModifier, 2);
    assert.equal(isParticipantRollable(s, p), true);
  }

  await tie(manager, s);
  assert.equal(s.opposedOutcome.round, 2);
  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND);
  assert.equal(s.opposedRound, 3);
  await roll(manager, s, "a");
  await roll(manager, s, "b");
  assert.equal(s.phase, SESSION_PHASES.RESOLVED);
  assert.deepEqual([s.opposedOutcome.winner, s.opposedOutcome.reason, s.opposedOutcome.margin, s.opposedOutcome.round], ["a", "total", 13, 3]);
  assert.deepEqual(s.opposedHistory.map((h) => [h.round, h.reason]), [
    [1, "reroll_required"],
    [2, "reroll_required"],
    [3, "total"],
  ]);
});

test("nextOpposedRound and resolveOpposedTie require an opposed session awaiting a tiebreaker", async () => {
  const { manager } = makeManager({ a: { natural: 15, modifier: 0 }, b: { natural: 3, modifier: 0 } });
  const s = opposed(manager);
  for (const action of [GM_ACTIONS.NEXT_OPPOSED_ROUND, GM_ACTIONS.RESOLVE_OPPOSED_TIE]) {
    await assert.rejects(gm(manager, s, action, { options: { winner: "a" } }), { code: "WRONG_PHASE" });
  }
  await roll(manager, s, "a");
  await roll(manager, s, "b");
  assert.equal(s.phase, SESSION_PHASES.RESOLVED);
  for (const action of [GM_ACTIONS.NEXT_OPPOSED_ROUND, GM_ACTIONS.RESOLVE_OPPOSED_TIE]) {
    await assert.rejects(gm(manager, s, action, { options: { winner: "a" } }), { code: "WRONG_PHASE" });
  }
  const individual = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [{ id: "x" }] });
  await assert.rejects(gm(manager, individual, GM_ACTIONS.NEXT_OPPOSED_ROUND), { code: "WRONG_PHASE" });
});

test("take 10 is allowed in round 1 but forbidden in tiebreaker rounds", async () => {
  const { manager, calls } = makeManager({ a: { natural: 3, modifier: 5 }, b: { natural: 19, modifier: 5 } });
  const s = opposed(manager, { rollMode: "take10" });
  await tie(manager, s);
  assert.deepEqual(calls.map((c) => [c.options.take10, c.options.rollMode]), [[true, "normal"], [true, "normal"]]);
  assert.equal(s.opposedHistory[0].sideA.take10, true);

  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND);
  await roll(manager, s, "a");
  await roll(manager, s, "b");
  assert.deepEqual(calls.slice(2).map((c) => [c.options.take10, c.options.rollMode]), [[false, "normal"], [false, "normal"]]);
  assert.equal(s.participants[0].rollMode, "normal");
  assert.equal(s.participants[0].take10, false);
  assert.equal(s.rollMode, "take10");
  assert.deepEqual([s.opposedOutcome.winner, s.opposedOutcome.margin], ["b", 16]);
});

test("an evaluator that still takes 10 in a tiebreaker round is rejected", async () => {
  const { manager } = makeManager({ a: { natural: 10, modifier: 1 }, b: { natural: 10, modifier: 1 } }, { forceTake10: true });
  const s = opposed(manager);
  await tie(manager, s);
  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND);
  await assert.rejects(roll(manager, s, "a"), { code: "INVALID_TAKE10" });
  assert.equal(s.participants[0].status, PARTICIPANT_STATUS.PENDING);
  assert.equal(s.phase, SESSION_PHASES.AWAITING_ROLLS);
});

test("an evaluator reporting rollMode take10 in a tiebreaker round is rejected even without take10", async () => {
  const { manager } = makeManager(
    { a: { natural: 10, modifier: 1 }, b: { natural: 10, modifier: 1 } },
    { resultRollMode: "take10" },
  );
  const s = opposed(manager);
  await tie(manager, s);
  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND);
  await assert.rejects(roll(manager, s, "a"), { code: "INVALID_TAKE10" });
  assert.equal(s.participants[0].status, PARTICIPANT_STATUS.PENDING);
});

test("projectFor advertises the effective normal roll mode in take10 tiebreaker rounds", async () => {
  const { manager } = makeManager({ a: { natural: 3, modifier: 5 }, b: { natural: 19, modifier: 5 } });
  const s = opposed(manager, { rollMode: "take10" });
  assert.equal(manager.projectFor(s).rollMode, "take10");
  await tie(manager, s);
  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND);
  for (const isGM of [false, true]) assert.equal(manager.projectFor(s, { isGM }).rollMode, "normal");
  assert.equal(s.rollMode, "take10");
});

test("intents aimed at a stale opposed round are rejected; retries stay idempotent", async () => {
  const { manager, calls } = makeManager({
    a: [{ natural: 10, modifier: 0 }, { natural: 17, modifier: 0 }],
    b: [{ natural: 10, modifier: 0 }, { natural: 2, modifier: 0 }],
  });
  const s = opposed(manager);
  const r1 = { opposedRound: 1 };
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", attemptId: "r1-a", options: r1 });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "b", attemptId: "r1-b", options: r1 });
  await assert.rejects(gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND, { options: { opposedRound: 2 } }), { code: "WRONG_PHASE" });
  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND, { options: r1 });
  assert.equal(s.opposedRound, 2);

  // A known attempt id from round 1 is still an idempotent no-op.
  const retry = await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", attemptId: "r1-a", options: r1 });
  assert.equal(retry.idempotent, true);
  // Fresh intents still aimed at round 1 are rejected.
  await assert.rejects(
    manager.submitRoll({ sessionId: s.sessionId, participantId: "a", attemptId: "late-a", options: r1 }),
    { code: "WRONG_PHASE" },
  );
  await assert.rejects(gm(manager, s, GM_ACTIONS.ROLL_FOR, { participantId: "a", options: r1 }), { code: "WRONG_PHASE" });
  await assert.rejects(gm(manager, s, GM_ACTIONS.SKIP, { participantId: "a", options: r1 }), { code: "WRONG_PHASE" });
  assert.equal(calls.length, 2);
  assert.equal(s.participants[0].status, PARTICIPANT_STATUS.PENDING);

  await roll(manager, s, "a");
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "b", options: { opposedRound: 2 } });
  assert.equal(s.phase, SESSION_PHASES.RESOLVED);
});

test("a round change while the evaluator is pending invalidates the in-flight roll", async () => {
  const manager = new SessionManager({
    // Simulates the round moving on while the evaluator is still awaiting.
    rollEvaluator: async ({ session }) => {
      session.opposedRound += 1;
      return { total: 15, natural: 15, baseModifier: 0 };
    },
    idGenerator: () => "inflight",
    getNat20Rule: () => NAT20_RULES.AUTO_SUCCESS_FAILURE,
  });
  const s = opposed(manager);
  await assert.rejects(
    manager.submitRoll({ sessionId: s.sessionId, participantId: "a", options: { opposedRound: 1 } }),
    { code: "WRONG_PHASE" },
  );
  assert.equal(s.participants[0].status, PARTICIPANT_STATUS.PENDING);
});

test("resolveOpposedTie honours the expected round guard", async () => {
  const { manager } = makeManager();
  const s = opposed(manager);
  await tie(manager, s);
  await assert.rejects(
    gm(manager, s, GM_ACTIONS.RESOLVE_OPPOSED_TIE, { options: { winner: "a", opposedRound: 2 } }),
    { code: "WRONG_PHASE" },
  );
  await gm(manager, s, GM_ACTIONS.RESOLVE_OPPOSED_TIE, { options: { winner: "a", opposedRound: 1 } });
  assert.equal(s.phase, SESSION_PHASES.RESOLVED);
});

test("resolveOpposedTie lets the GM pick a, b or a draw", async () => {
  for (const [winner, id] of [["a", "a"], ["b", "b"], ["tie", null]]) {
    const { manager, events } = makeManager();
    const s = opposed(manager);
    await tie(manager, s);
    await assert.rejects(gm(manager, s, GM_ACTIONS.RESOLVE_OPPOSED_TIE, { options: { winner: "c" } }), {
      code: "INVALID_ACTION",
    });
    await assert.rejects(gm(manager, s, GM_ACTIONS.RESOLVE_OPPOSED_TIE), { code: "INVALID_ACTION" });
    await gm(manager, s, GM_ACTIONS.RESOLVE_OPPOSED_TIE, { options: { winner } });
    assert.equal(events.at(-1), SESSION_EVENTS.RESOLVE_OPPOSED_TIE);
    assert.equal(s.phase, SESSION_PHASES.RESOLVED);
    assert.deepEqual(
      [s.opposedOutcome.winner, s.opposedOutcome.winnerParticipantId, s.opposedOutcome.reason, s.opposedOutcome.round],
      [winner, id, "gm_override", 1],
    );
    assert.equal(s.opposedHistory.length, 1);
    await assert.rejects(gm(manager, s, GM_ACTIONS.RESOLVE_OPPOSED_TIE, { options: { winner } }), { code: "WRONG_PHASE" });
  }
});

test("skipped sides: the opponent wins, both skipped is a tie", async () => {
  for (const [skip, winner, reason] of [
    [["a"], "b", "opponent_skipped"],
    [["b"], "a", "opponent_skipped"],
    [["a", "b"], "tie", "both_skipped"],
  ]) {
    const { manager } = makeManager();
    const s = opposed(manager);
    for (const id of ["a", "b"]) {
      if (skip.includes(id)) await gm(manager, s, GM_ACTIONS.SKIP, { participantId: id });
      else await roll(manager, s, id);
    }
    assert.equal(s.phase, SESSION_PHASES.RESOLVED);
    assert.deepEqual([s.opposedOutcome.winner, s.opposedOutcome.reason], [winner, reason]);
  }
});

test("attempt ids stay idempotent across opposed rounds", async () => {
  const { manager, calls } = makeManager({
    a: [{ natural: 10, modifier: 0 }, { natural: 17, modifier: 0 }],
    b: [{ natural: 10, modifier: 0 }, { natural: 2, modifier: 0 }],
  });
  const s = opposed(manager);
  await roll(manager, s, "a", "r1-a");
  const retry = await roll(manager, s, "a", "r1-a");
  assert.equal(retry.idempotent, true);
  assert.equal(calls.length, 1);
  await roll(manager, s, "b", "r1-b");
  await gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND);

  const stale = await roll(manager, s, "a", "r1-a");
  assert.equal(stale.idempotent, true);
  assert.equal(calls.length, 2);
  assert.equal(s.participants[0].status, PARTICIPANT_STATUS.PENDING);

  const fresh = await roll(manager, s, "a", "r2-a");
  assert.equal(fresh.idempotent, false);
  assert.equal(s.participants[0].attemptId, "r2-a");
  await roll(manager, s, "b", "r2-b");
  assert.deepEqual([s.phase, s.opposedOutcome.winner, s.opposedOutcome.round], [SESSION_PHASES.RESOLVED, "a", 2]);
});

test("projectFor exposes deep-cloned opposed state to every audience", async () => {
  const { manager } = makeManager();
  const s = opposed(manager, { hiddenDc: true, dc: 20 });
  assert.deepEqual([s.hiddenDc, s.dc], [false, null]);
  assert.deepEqual(
    [manager.projectFor(s).opposedRound, manager.projectFor(s).opposedOutcome, manager.projectFor(s).opposedHistory],
    [1, null, []],
  );
  await tie(manager, s);
  for (const isGM of [false, true]) {
    const projected = manager.projectFor(s, { isGM });
    assert.equal(projected.opposedRound, 1);
    assert.equal(projected.opposedOutcome.reason, "reroll_required");
    assert.equal(projected.opposedHistory.length, 1);
    projected.opposedOutcome.winner = "a";
    projected.opposedHistory[0].sideA.total = 99;
    projected.opposedHistory.push({});
  }
  assert.equal(s.opposedOutcome.winner, "tie");
  assert.equal(s.opposedHistory.length, 1);
  assert.equal(s.opposedHistory[0].sideA.total, 10);

  const individual = manager.projectFor(manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, participants: [{ id: "x" }] }));
  assert.deepEqual([individual.opposedRound, individual.opposedOutcome, individual.opposedHistory], [null, null, null]);
});

test("cancel and close work from awaiting_tiebreaker", async () => {
  const { manager } = makeManager();
  const s = opposed(manager);
  await tie(manager, s);
  await gm(manager, s, GM_ACTIONS.CANCEL);
  assert.equal(s.phase, SESSION_PHASES.CANCELLED);
  await assert.rejects(gm(manager, s, GM_ACTIONS.NEXT_OPPOSED_ROUND), { code: "SESSION_CANCELLED" });

  const s2 = opposed(manager);
  await tie(manager, s2);
  await gm(manager, s2, GM_ACTIONS.CLOSE);
  assert.equal(s2.closed, true);
  assert.equal(manager.getActiveSession(), null);
  await assert.rejects(gm(manager, s2, GM_ACTIONS.RESOLVE_OPPOSED_TIE, { options: { winner: "a" } }), {
    code: "SESSION_CLOSED",
  });
});
