import { MODULE_ID, SETTINGS } from "../constants.mjs";

const DSN_ID = "dice-so-nice";

function safeSetting(namespace, key) {
  try {
    const settings = globalThis.game?.settings;
    if (!settings?.get) return undefined;
    if (settings.settings instanceof Map && !settings.settings.has(`${namespace}.${key}`)) return undefined;
    return settings.get(namespace, key);
  } catch {
    return undefined;
  }
}

/** Whether Dice So Nice! is installed, active, and enabled for this client. */
export function isDsnAvailable() {
  try {
    const game = globalThis.game;
    if (!game?.modules?.get(DSN_ID)?.active) return false;
    if (!game.dice3d?.showForRoll) return false;
    if (safeSetting(MODULE_ID, SETTINGS.USE_DICE_SO_NICE) === false) return false;
    if (game.user?.getFlag?.(DSN_ID, "settings")?.enabled === false) return false;
    if (safeSetting(DSN_ID, "enabled") === false) return false;
    return true;
  } catch {
    return false;
  }
}

function toRoll(rollJson) {
  const RollClass = globalThis.foundry?.dice?.Roll ?? globalThis.Roll;
  if (RollClass && rollJson instanceof RollClass) return rollJson;
  if (!rollJson || !RollClass?.fromData) return null;
  const data = typeof rollJson === "string" ? JSON.parse(rollJson) : rollJson;
  return RollClass.fromData(data);
}

function resolveUser(rollerUserId) {
  const game = globalThis.game;
  const UserClass = globalThis.foundry?.documents?.User ?? globalThis.User;
  const candidate = (rollerUserId ? game?.users?.get?.(rollerUserId) : null) ?? game?.user ?? null;
  if (!candidate) return null;
  if (typeof UserClass === "function" && !(candidate instanceof UserClass)) return null;
  return candidate;
}

/**
 * Plays the already-evaluated roll locally through Dice So Nice!.
 * Never re-rolls, never synchronizes (each client animates its own copy), never rejects.
 * `played` is only true when DSN actually accepted the roll (a `false` fulfilment means
 * DSN declined/suppressed it, so callers must fall back to their own visual).
 * @returns {Promise<{played: boolean, timedOut: boolean, reason?: string}>}
 */
export async function animateRoll3D(rollJson, options = {}) {
  let timer = null;
  try {
    const { rollerUserId = null, timeoutMs = 6000 } = options ?? {};
    if (!isDsnAvailable()) return { played: false, timedOut: false, reason: "unavailable" };

    let roll;
    try {
      roll = toRoll(rollJson);
    } catch (err) {
      return { played: false, timedOut: false, reason: `invalid-roll: ${err?.message ?? err}` };
    }
    if (!roll) return { played: false, timedOut: false, reason: "invalid-roll" };

    const user = resolveUser(rollerUserId);
    if (!user) return { played: false, timedOut: false, reason: "no-user" };

    const timeout = new Promise((resolve) => {
      const ms = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 6000;
      timer = setTimeout(() => resolve({ played: false, timedOut: true, reason: "timeout" }), ms);
    });
    const animation = Promise.resolve()
      .then(() => globalThis.game.dice3d.showForRoll(roll, user, false))
      .then(
        (shown) => (shown === false ? { played: false, timedOut: false, reason: "declined" } : { played: true, timedOut: false }),
        (err) => ({ played: false, timedOut: false, reason: `error: ${err?.message ?? err}` }),
      );
    return await Promise.race([animation, timeout]);
  } catch (err) {
    return { played: false, timedOut: false, reason: `error: ${err?.message ?? err}` };
  } finally {
    clearTimeout(timer);
  }
}
