import test from "node:test";
import assert from "node:assert/strict";
import { CHECK_MODES, DELIVERY_MODES } from "../scripts/constants.mjs";
import {
  isParticipantDone,
  isPersonalIndividualSession,
  ownedParticipants,
  scopedProgress,
  selectFocusedParticipant,
  shouldOpenPopup,
  shouldPlayDsnFallback,
  shouldRestoreDismissedPopup,
} from "../scripts/apps/popup-audience.mjs";

// ---------- Fixtures ----------

const pending = (id, owners = []) => ({ id, status: "pending", total: null, ownerUserIds: owners });
const rolled = (id, owners = [], rolledAtSeq = null, total = 12) => ({
  id,
  status: "rolled",
  total,
  rolledAtSeq,
  ownerUserIds: owners,
});
const skipped = (id, owners = []) => ({ id, status: "skipped", total: null, ownerUserIds: owners });

const session = (participants, { mode = CHECK_MODES.INDIVIDUAL, delivery = DELIVERY_MODES.POPUP } = {}) => ({
  sessionId: "s1",
  mode,
  delivery,
  participants,
});

const ownedBy = (userId) => (p) => p.ownerUserIds.includes(userId);
const alice = ownedBy("alice");
const bob = ownedBy("bob");
const carol = ownedBy("carol");

const multi = () => session([pending("a", ["alice"]), pending("b", ["bob"]), pending("c", ["alice"])]);

// ---------- Session shape ----------

test("isPersonalIndividualSession: only multi-PJ individual checks delivered as Popup", () => {
  assert.equal(isPersonalIndividualSession(multi()), true);
  assert.equal(isPersonalIndividualSession(session([pending("a", ["alice"])])), false);
  assert.equal(isPersonalIndividualSession(session(multi().participants, { delivery: DELIVERY_MODES.CHAT })), false);
  for (const mode of [CHECK_MODES.GROUP, CHECK_MODES.HELP]) {
    assert.equal(isPersonalIndividualSession(session(multi().participants, { mode })), false);
  }
  assert.equal(isPersonalIndividualSession(null), false);
});

test("isParticipantDone and ownedParticipants", () => {
  assert.equal(isParticipantDone(pending("a")), false);
  assert.equal(isParticipantDone(rolled("a")), true);
  assert.equal(isParticipantDone(rolled("a", [], null, 0)), true);
  assert.equal(isParticipantDone(skipped("a")), true);
  assert.deepEqual(ownedParticipants(multi(), alice).map((p) => p.id), ["a", "c"]);
  assert.deepEqual(ownedParticipants(multi(), carol), []);
  assert.deepEqual(ownedParticipants(multi(), null), []);
});

// ---------- Popup eligibility ----------

test("shouldOpenPopup: multi-PJ individual opens only for targeted players", () => {
  const s = multi();
  assert.equal(shouldOpenPopup(s, { isGM: false, owns: alice }), true);
  assert.equal(shouldOpenPopup(s, { isGM: false, owns: bob }), true);
  assert.equal(shouldOpenPopup(s, { isGM: false, owns: carol }), false, "spectators follow the Chat");
  assert.equal(shouldOpenPopup(s, { isGM: true, owns: () => true }), false, "the GM drives the Chat card");
});

test("shouldOpenPopup: single-PJ individual and other modes keep the shared Popup", () => {
  const single = session([pending("a", ["alice"])]);
  assert.equal(shouldOpenPopup(single, { isGM: true }), true);
  assert.equal(shouldOpenPopup(single, { isGM: false, owns: alice }), true);
  assert.equal(shouldOpenPopup(single, { isGM: false, owns: carol }), true);
  for (const mode of [CHECK_MODES.GROUP, CHECK_MODES.HELP]) {
    const s = session(multi().participants, { mode });
    assert.equal(shouldOpenPopup(s, { isGM: true }), true);
    assert.equal(shouldOpenPopup(s, { isGM: false, owns: carol }), true);
  }
});

test("shouldOpenPopup: never for Chat delivery or empty sessions", () => {
  const chat = session(multi().participants, { delivery: DELIVERY_MODES.CHAT });
  assert.equal(shouldOpenPopup(chat, { isGM: true }), false);
  assert.equal(shouldOpenPopup(chat, { isGM: false, owns: alice }), false);
  assert.equal(shouldOpenPopup(session([]), { isGM: true }), false);
  assert.equal(shouldOpenPopup(null), false);
});

// ---------- Focused hero ----------

test("selectFocusedParticipant: first pending owned participant", () => {
  assert.equal(selectFocusedParticipant(multi(), { owns: alice }).id, "a");
  assert.equal(selectFocusedParticipant(multi(), { owns: bob }).id, "b");
  assert.equal(selectFocusedParticipant(multi(), { owns: carol }), null);
  const s = session([rolled("a", ["alice"], 2), pending("b", ["bob"]), pending("c", ["alice"])]);
  assert.equal(selectFocusedParticipant(s, { owns: alice }).id, "c");
});

test("selectFocusedParticipant: never follows another player's roll", () => {
  const s = session([pending("a", ["alice"]), rolled("b", ["bob"], 2)]);
  assert.equal(selectFocusedParticipant(s, { owns: alice, stickyId: "a", holdIds: ["b"] }).id, "a");
  assert.equal(selectFocusedParticipant(s, { owns: alice, stickyId: "b", holdIds: ["b"] }).id, "a");
});

test("selectFocusedParticipant: keeps the shown hero while its roll is held on stage", () => {
  const s = session([rolled("a", ["alice"], 2), pending("b", ["bob"]), pending("c", ["alice"])]);
  assert.equal(selectFocusedParticipant(s, { owns: alice, stickyId: "a", holdIds: new Set(["a"]) }).id, "a");
  // Once the hold expires the Popup moves on to the next pending owned character.
  assert.equal(selectFocusedParticipant(s, { owns: alice, stickyId: "a", holdIds: [] }).id, "c");
});

test("selectFocusedParticipant: most recently rolled once every owned participant is done", () => {
  const s = session([rolled("a", ["alice"], 5), pending("b", ["bob"]), rolled("c", ["alice"], 3)]);
  assert.equal(selectFocusedParticipant(s, { owns: alice }).id, "a");
  const later = session([rolled("a", ["alice"], 3), rolled("c", ["alice"], 7)]);
  assert.equal(selectFocusedParticipant(later, { owns: alice }).id, "c");
  const noSeq = session([rolled("a", ["alice"]), rolled("c", ["alice"])]);
  assert.equal(selectFocusedParticipant(noSeq, { owns: alice }).id, "c");
  const withSkip = session([rolled("a", ["alice"], 4), skipped("c", ["alice"])]);
  assert.equal(selectFocusedParticipant(withSkip, { owns: alice }).id, "a");
  const allSkipped = session([skipped("a", ["alice"]), skipped("c", ["alice"])]);
  assert.equal(selectFocusedParticipant(allSkipped, { owns: alice }).id, "c");
});

// ---------- Scoped progress ----------

test("scopedProgress: personal Popup counts only the player's own characters", () => {
  const s = session([rolled("a", ["alice"], 2), rolled("b", ["bob"], 3), pending("c", ["alice"])]);
  assert.deepEqual(scopedProgress(s, { isGM: false, owns: alice }), { done: 1, total: 2 });
  assert.deepEqual(scopedProgress(s, { isGM: false, owns: bob }), { done: 1, total: 1 });
  assert.deepEqual(scopedProgress(s, { isGM: true, owns: alice }), { done: 2, total: 3 });
  const group = session(s.participants, { mode: CHECK_MODES.GROUP });
  assert.deepEqual(scopedProgress(group, { isGM: false, owns: alice }), { done: 2, total: 3 });
});

// ---------- DSN fallback ----------

test("shouldPlayDsnFallback: a claimed visual never rolls a second 3D die", () => {
  for (const s of [multi(), session([pending("a")]), session([pending("a")], { delivery: DELIVERY_MODES.CHAT })]) {
    assert.equal(shouldPlayDsnFallback({ session: s, claimedByPopup: true, rollerUserId: "alice", userId: "alice" }), false);
  }
});

test("shouldPlayDsnFallback: multi-PJ individual Popup only lets an owning roller animate", () => {
  const s = multi();
  const [a, b] = s.participants;
  const args = (participant, rollerUserId, userId, owns, isGM = false) => ({ session: s, participant, rollerUserId, userId, owns, isGM });
  assert.equal(shouldPlayDsnFallback(args(a, "alice", "alice", alice)), true);
  assert.equal(shouldPlayDsnFallback(args(a, "alice", "bob", bob)), false, "other players keep their stage");
  assert.equal(shouldPlayDsnFallback(args(a, "alice", "gm", () => true, true)), false);
  assert.equal(shouldPlayDsnFallback(args(b, "alice", "alice", alice)), false, "roller must own the rolled PC");
  assert.equal(shouldPlayDsnFallback(args(a, "alice", "alice", null)), false);
  assert.equal(shouldPlayDsnFallback({ session: s, rollerUserId: null, userId: null }), false);
});

test("shouldPlayDsnFallback: GM 'Roll for PC' never plays a free-floating die in a personal session", () => {
  const s = multi();
  const [a] = s.participants;
  // The GM is both roller and (Foundry) owner, yet follows the Chat only.
  assert.equal(shouldPlayDsnFallback({ session: s, participant: a, rollerUserId: "gm", userId: "gm", isGM: true, owns: () => true }), false);
  // The owning player did not roll it: their Popup (if open) claims it, otherwise they read the Chat.
  assert.equal(shouldPlayDsnFallback({ session: s, participant: a, rollerUserId: "gm", userId: "alice", owns: alice }), false);
});

test("shouldPlayDsnFallback: other sessions keep the shared fallback", () => {
  const chat = session(multi().participants, { delivery: DELIVERY_MODES.CHAT });
  assert.equal(shouldPlayDsnFallback({ session: chat, rollerUserId: "alice", userId: "bob" }), true);
  const single = session([pending("a", ["alice"])]);
  assert.equal(shouldPlayDsnFallback({ session: single, rollerUserId: "alice", userId: "gm" }), true);
  const group = session(multi().participants, { mode: CHECK_MODES.GROUP });
  assert.equal(shouldPlayDsnFallback({ session: group, rollerUserId: "alice", userId: "bob" }), true);
});

// ---------- Dismissed Popup ----------

test("shouldRestoreDismissedPopup: a personal Popup stays dismissed", () => {
  const s = session([pending("a", ["alice"]), rolled("b", ["bob"], 2)]);
  assert.equal(shouldRestoreDismissedPopup(s, { owns: alice }), false, "another player's roll must not reopen it");
  assert.equal(shouldRestoreDismissedPopup(s, { owns: alice, isRollable: () => true }), false);
});

test("shouldRestoreDismissedPopup: shared Popups come back while the player still has a roll", () => {
  const group = session([pending("a", ["alice"]), rolled("b", ["bob"], 2)], { mode: CHECK_MODES.GROUP });
  assert.equal(shouldRestoreDismissedPopup(group, { owns: alice }), true);
  assert.equal(shouldRestoreDismissedPopup(group, { owns: alice, isRollable: () => false }), false);
  assert.equal(shouldRestoreDismissedPopup(group, { owns: bob }), false);
  assert.equal(shouldRestoreDismissedPopup(session([pending("a", ["alice"])]), { owns: alice }), true);
});
