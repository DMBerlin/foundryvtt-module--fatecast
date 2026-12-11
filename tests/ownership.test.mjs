import test from "node:test";
import assert from "node:assert/strict";
import { userOwnsParticipant } from "../scripts/ownership.mjs";

const player = { id: "u1", isGM: false };
const gm = { id: "gm", isGM: true };
const ownedBy = (userId) => ({ testUserPermission: (u, level) => level === "OWNER" && u.id === userId });

const docs = {
  "Actor.mine": ownedBy("u1"),
  "Actor.other": ownedBy("u2"),
  "Scene.s.Token.mine": { actor: ownedBy("u1") },
  "Scene.s.Token.other": { actor: ownedBy("u2") },
};
const resolve = (uuid) => docs[uuid] ?? null;

test("ownership: the token reference is authoritative and never falls back to the world Actor", () => {
  assert.equal(userOwnsParticipant(player, { tokenUuid: "Scene.s.Token.mine", actorUuid: "Actor.other" }, resolve), true);
  assert.equal(userOwnsParticipant(player, { tokenUuid: "Scene.s.Token.other", actorUuid: "Actor.mine" }, resolve), false);
  // An unresolvable token denies access even if the world Actor and owner ids say otherwise.
  assert.equal(
    userOwnsParticipant(player, { tokenUuid: "Scene.s.Token.gone", actorUuid: "Actor.mine", ownerUserIds: ["u1"] }, resolve),
    false,
  );
});

test("ownership: actorUuid next, owner ids only without document references, GM always", () => {
  assert.equal(userOwnsParticipant(player, { actorUuid: "Actor.mine" }, resolve), true);
  assert.equal(userOwnsParticipant(player, { actorUuid: "Actor.other", ownerUserIds: ["u1"] }, resolve), false);
  assert.equal(userOwnsParticipant(player, { actorUuid: "Scene.s.Token.mine" }, resolve), true);
  assert.equal(userOwnsParticipant(player, { ownerUserIds: ["u1"] }, resolve), true);
  assert.equal(userOwnsParticipant(player, { ownerIds: ["u2"], userId: "u2" }, resolve), false);
  assert.equal(userOwnsParticipant(gm, { tokenUuid: "Scene.s.Token.gone" }, resolve), true);
  assert.equal(userOwnsParticipant(null, { actorUuid: "Actor.mine" }, resolve), false);
});
