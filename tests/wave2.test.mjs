import test from "node:test";
import assert from "node:assert/strict";
import { CHECK_MODES, NAT20_RULES, PARTICIPANT_ROLES, SESSION_PHASES } from "../scripts/constants.mjs";
import { GM_ACTIONS, SessionManager, normalizeExtendedId } from "../scripts/session.mjs";
import { describeOpposedSession, opposedResultOf, opposedSideOf } from "../scripts/opposed.mjs";
import { projectExtendedForAudience } from "../scripts/extended.mjs";
import {
  EXTENDED_LIMITS,
  REQUESTER_MODES,
  assignOpposedSides,
  canLinkExtended,
  normalizeExtendedConfig,
  opposedSideIssues,
  pickOpposedSide,
  prefillExtendedFields,
  prefillExtendedLink,
  prefillTargetMode,
} from "../scripts/apps/requester-rules.mjs";
import { buildPrefillFromTag, parseFatecastTag } from "../scripts/enricher.mjs";
// Own file so the transport singleton is fresh.
import * as transport from "../scripts/socket.mjs";

// ---------- Fixtures ----------

const A = PARTICIPANT_ROLES.SIDE_A;
const B = PARTICIPANT_ROLES.SIDE_B;

/** Every roll lands on `natural 10 + 0`, so an opposed round always ends in a technical tie. */
function makeManager() {
  let n = 0;
  return new SessionManager({
    rollEvaluator: async () => ({ total: 10, natural: 10, baseModifier: 0, formula: "1d20" }),
    idGenerator: () => `w2-${++n}`,
    now: () => 1000,
    getNat20Rule: () => NAT20_RULES.AUTO_SUCCESS_FAILURE,
  });
}

const pc = (id, extra = {}) => ({ id, name: id.toUpperCase(), actorUuid: `Actor.${id}`, ...extra });

// ---------- Sessions: extendedId ----------

test("sessions carry a sanitized extendedId and every projection exposes it", () => {
  assert.equal(normalizeExtendedId("  ext-1 "), "ext-1");
  for (const value of ["", "   ", null, undefined, 42, {}]) assert.equal(normalizeExtendedId(value), null);

  const manager = makeManager();
  const linked = manager.createSession({
    mode: CHECK_MODES.INDIVIDUAL,
    skillKey: "atle",
    dc: 20,
    hiddenDc: true,
    extendedId: " ext-1 ",
    participants: [pc("a")],
  });
  assert.equal(linked.extendedId, "ext-1");
  assert.equal(manager.projectFor(linked, { isGM: true }).extendedId, "ext-1");
  const player = manager.projectFor(linked, { isGM: false });
  assert.equal(player.extendedId, "ext-1");
  assert.ok(player.dc == null, "the extended link never re-exposes a hidden DC");

  const plain = manager.createSession({ mode: CHECK_MODES.INDIVIDUAL, skillKey: "atle", participants: [pc("b")] });
  assert.equal(plain.extendedId, null);

  const opposed = manager.createSession({
    mode: CHECK_MODES.OPPOSED,
    skillKey: "atle",
    extendedId: "ext-1",
    participants: [pc("c", { role: A }), pc("d", { role: B })],
  });
  assert.equal(opposed.extendedId, null, "an opposed check never feeds an Extended Check");
});

// ---------- Opposed: round forwarding & GM actions ----------

test("normalizeActionOptions forwards a valid opposedRound and tie winner only", () => {
  assert.deepEqual(transport.normalizeActionOptions({ opposedRound: 2, winner: "a" }), { opposedRound: 2, winner: "a" });
  assert.deepEqual(transport.normalizeActionOptions({ options: { opposedRound: "3", winner: "tie" } }), {
    opposedRound: 3,
    winner: "tie",
  });
  for (const opposedRound of [0, -1, 1.5, "x", null, undefined]) {
    assert.equal("opposedRound" in transport.normalizeActionOptions({ opposedRound }), false, String(opposedRound));
  }
  for (const winner of ["c", "", null, "A", "__proto__"]) {
    assert.equal("winner" in transport.normalizeActionOptions({ winner }), false, String(winner));
  }
});

test("requestRoll and gmAction forward opposedRound / winner to the active GM", async () => {
  const saved = { game: globalThis.game, CONFIG: globalThis.CONFIG };
  const sent = [];
  const remoteGM = {
    id: "gm",
    isGM: true,
    query: async (name, data) => {
      sent.push([name, data]);
      return { ok: false, error: "NOOP" };
    },
  };
  globalThis.CONFIG = {};
  globalThis.game = {
    user: { id: "p1", isGM: false },
    users: { activeGM: remoteGM },
    socket: { on: () => {}, emit: () => {} },
    settings: { get: () => undefined },
  };
  try {
    transport.initTransport();
    await transport.requestRoll({ sessionId: "s", participantId: "a", attemptId: "att", opposedRound: 2 });
    await transport.gmAction({ sessionId: "s", action: GM_ACTIONS.NEXT_OPPOSED_ROUND, opposedRound: 2 });
    await transport.gmAction({ sessionId: "s", action: GM_ACTIONS.RESOLVE_OPPOSED_TIE, opposedRound: 2, winner: "b" });
    assert.deepEqual(sent[0][1].options, { attemptId: "att", opposedRound: 2 });
    assert.deepEqual(sent[1][1], { sessionId: "s", action: "nextOpposedRound", participantId: null, options: { opposedRound: 2 } });
    assert.deepEqual(sent[2][1].options, { opposedRound: 2, winner: "b" });
  } finally {
    globalThis.game = saved.game;
    globalThis.CONFIG = saved.CONFIG;
  }
});

test("opposed tiebreaker: stale rounds are refused, next round and manual resolution feed the UI state", async () => {
  const manager = makeManager();
  const s = manager.createSession({
    mode: CHECK_MODES.OPPOSED,
    skillKey: "atle",
    participants: [pc("b", { role: B }), pc("a", { role: A })],
  });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", userId: "u", options: { opposedRound: 1 } });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "b", userId: "u", options: { opposedRound: 1 } });
  assert.equal(s.phase, SESSION_PHASES.AWAITING_TIEBREAKER);

  let view = describeOpposedSession(manager.projectFor(s, { isGM: false }));
  assert.equal(view.round, 1);
  assert.equal(view.awaitingTiebreaker, true);
  assert.equal(view.decided, false);
  assert.equal(opposedSideOf(view, "a"), "a");
  assert.equal(opposedSideOf(view, "b"), "b");
  assert.equal(opposedResultOf(view, "a"), null, "no winner is announced during a tiebreaker");

  await assert.rejects(
    manager.gmAction({ sessionId: s.sessionId, action: GM_ACTIONS.NEXT_OPPOSED_ROUND, options: { opposedRound: 5 } }),
    { code: "WRONG_PHASE" },
  );
  await manager.gmAction({ sessionId: s.sessionId, action: GM_ACTIONS.NEXT_OPPOSED_ROUND, options: { opposedRound: 1 } });
  assert.equal(s.opposedRound, 2);
  assert.equal(s.phase, SESSION_PHASES.AWAITING_ROLLS);
  await assert.rejects(
    manager.submitRoll({ sessionId: s.sessionId, participantId: "a", userId: "u", options: { opposedRound: 1 } }),
    { code: "WRONG_PHASE" },
  );

  await manager.submitRoll({ sessionId: s.sessionId, participantId: "a", userId: "u", options: { opposedRound: 2 } });
  await manager.submitRoll({ sessionId: s.sessionId, participantId: "b", userId: "u", options: { opposedRound: 2 } });
  await manager.gmAction({
    sessionId: s.sessionId,
    action: GM_ACTIONS.RESOLVE_OPPOSED_TIE,
    options: { opposedRound: 2, winner: "b" },
  });
  view = describeOpposedSession(manager.projectFor(s, { isGM: false }));
  assert.equal(view.decided, true);
  assert.equal(view.winner, "b");
  assert.equal(view.winnerId, "b");
  assert.equal(view.reasonKey, "FATECAST.Opposed.Reason.GmOverride");
  assert.equal(opposedResultOf(view, "b"), "winner");
  assert.equal(opposedResultOf(view, "a"), "loser");
  assert.equal(describeOpposedSession({ mode: CHECK_MODES.INDIVIDUAL }), null);
});

// ---------- Requester rules ----------

test("Requester offers Opposed and Extended modes", () => {
  assert.ok(REQUESTER_MODES.includes(CHECK_MODES.OPPOSED));
  assert.ok(REQUESTER_MODES.includes(CHECK_MODES.EXTENDED));
  assert.equal(canLinkExtended(CHECK_MODES.INDIVIDUAL), true);
  assert.equal(canLinkExtended(CHECK_MODES.OPPOSED), false);
  assert.equal(canLinkExtended(CHECK_MODES.EXTENDED), false);
});

test("Extended config: trimmed title, integer DC, hiddenDc only with a DC, clamped goals", () => {
  assert.deepEqual(normalizeExtendedConfig({ title: "  Fuga ", dc: "18", hiddenDc: true, targetSuccesses: "5", maxFailures: 2 }), {
    title: "Fuga",
    dc: 18,
    hiddenDc: true,
    targetSuccesses: 5,
    maxFailures: 2,
  });
  const fallback = normalizeExtendedConfig({ dc: "", hiddenDc: true, targetSuccesses: 0, maxFailures: 99 });
  assert.equal(fallback.dc, null);
  assert.equal(fallback.hiddenDc, false);
  assert.equal(fallback.targetSuccesses, EXTENDED_LIMITS.TARGET_SUCCESSES_MIN);
  assert.equal(fallback.maxFailures, EXTENDED_LIMITS.MAX_FAILURES_MAX);
  const defaults = normalizeExtendedConfig({});
  assert.equal(defaults.targetSuccesses, 3);
  assert.equal(defaults.maxFailures, 3);
  assert.equal(normalizeExtendedConfig({ targetSuccesses: 50 }).targetSuccesses, 20);
});

test("Requester prefill: targetsMode alias, extended goals and the extended link", () => {
  assert.equal(prefillTargetMode({ targetsMode: "all" }), "all");
  assert.equal(prefillTargetMode({ targetMode: "selected", targetsMode: "all" }), "selected");
  assert.equal(prefillTargetMode({ targetsMode: "everyone" }), null);
  assert.deepEqual(prefillExtendedFields({ extended: { targetSuccesses: 30, maxFailures: 0 } }), {
    targetSuccesses: 20,
    maxFailures: 1,
  });
  assert.deepEqual(prefillExtendedFields({}), {});
  assert.deepEqual(prefillExtendedLink({ extendedId: " e1 " }), { present: true, extendedId: "e1" });
  assert.deepEqual(prefillExtendedLink({ extendedId: "" }), { present: true, extendedId: null });
  assert.deepEqual(prefillExtendedLink({}), { present: false, extendedId: null });

  // A Journal tag feeds the Requester prefill directly.
  const prefill = buildPrefillFromTag(parseFatecastTag("tipo=estendido cd=20 sucessos=4 falhas=2 alvos=todos"));
  assert.equal(prefill.mode, CHECK_MODES.EXTENDED);
  assert.equal(prefillTargetMode(prefill), "all");
  assert.deepEqual(prefillExtendedFields(prefill), { targetSuccesses: 4, maxFailures: 2 });
});

test("Opposed sides: one Side A and one Side B, never the same target", () => {
  assert.deepEqual(assignOpposedSides(["x", "x", "y", "z"]), { sideAId: "x", sideBId: "y" });
  assert.deepEqual(assignOpposedSides([]), { sideAId: null, sideBId: null });

  let sides = { sideAId: "x", sideBId: "y" };
  sides = pickOpposedSide(sides, "b", "x");
  assert.deepEqual(sides, { sideAId: "y", sideBId: "x" }, "picking the other side's target swaps the sides");
  sides = pickOpposedSide(sides, "a", "z");
  assert.deepEqual(sides, { sideAId: "z", sideBId: "x" });
  assert.deepEqual(pickOpposedSide({ sideAId: "x", sideBId: null }, "b", "x"), { sideAId: null, sideBId: "x" });
  assert.deepEqual(pickOpposedSide(sides, "c", "q"), sides);

  assert.deepEqual(opposedSideIssues({ sideAId: "x", sideBId: "y" }), []);
  assert.deepEqual(opposedSideIssues({}), ["FATECAST.Requester.Validation.NoSideA", "FATECAST.Requester.Validation.NoSideB"]);
  assert.deepEqual(opposedSideIssues({ sideAId: "x", sideBId: "x" }), ["FATECAST.Requester.Validation.SameSide"]);
});

test("Extended projection for players never leaks the hidden DC or verdicts", () => {
  const state = {
    extendedId: "e1",
    title: "T",
    dc: 25,
    hiddenDc: true,
    targetSuccesses: 3,
    maxFailures: 3,
    successes: 1,
    failures: 0,
    status: "in_progress",
    events: [{ id: "s:p", sessionId: "s", actorUuid: "Actor.p", success: true, total: 26, skipped: false }],
  };
  const player = projectExtendedForAudience(state, { isGM: false });
  assert.ok(player.dc == null);
  assert.ok(player.events.every((evt) => evt.success == null));
  assert.equal(projectExtendedForAudience(state, { isGM: true }).dc, 25);
});
