// Participant ownership shared by the Chat card and the Popup. Pure module: the UUID resolver is
// injected (defaults to Foundry's fromUuidSync), so it is covered by node:test.

function defaultResolve(uuid) {
  const resolve = globalThis.foundry?.utils?.fromUuidSync ?? globalThis.fromUuidSync;
  if (!uuid || typeof resolve !== "function") return null;
  try {
    return resolve(uuid) ?? null;
  } catch {
    return null;
  }
}

function ownsActor(actor, user) {
  return Boolean(actor?.testUserPermission?.(user, "OWNER"));
}

/**
 * Whether `user` owns the exact participant document. A token reference is authoritative (the
 * synthetic actor of an unlinked token): if it cannot be resolved or is not owned, access is
 * denied instead of falling back to the world Actor. Owner ids are a hint only without UUIDs.
 */
export function userOwnsParticipant(user, participant, resolve = defaultResolve) {
  if (!user || !participant) return false;
  if (user.isGM) return true;
  const { tokenUuid = null, actorUuid = null } = participant;
  if (tokenUuid) return ownsActor(resolve(tokenUuid)?.actor ?? null, user);
  if (actorUuid) {
    const doc = resolve(actorUuid);
    return ownsActor(doc?.actor ?? doc, user);
  }
  const ownerIds = [...(participant.ownerUserIds ?? []), ...(participant.ownerIds ?? [])];
  return Boolean(user.id) && (ownerIds.includes(user.id) || participant.userId === user.id);
}
