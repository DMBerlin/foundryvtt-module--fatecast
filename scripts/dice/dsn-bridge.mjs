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

const MIN_STAGE_SIZE = 80;
const DEFAULT_MIN_ROLL_SIZE = Object.freeze({ width: 240, height: 200 });
const BASE_Z_INDEX = 1000;
const Z_INDEX_LIFT = 10;
const LOG_PREFIX = `${MODULE_ID} | Dice So Nice! confinement`;

/** Ordered stack of live confinements; the last lease of a DSN instance owns its play area. */
const leases = [];
/** Original inline z-index of every canvas we lifted, restored when its last lease releases. */
const canvasZState = new Map();
/** Original DSN scale settings of every box we rescaled, restored when its last lease releases. */
const boxScaleState = new Map();
let leaseSeq = 0;
/** Foundry hook id of the `diceSoNiceRollStart` re-lift listener, registered while leases exist. */
let rollStartHookId = null;
const ROLL_START_HOOK = "diceSoNiceRollStart";

function finiteRect(rect) {
  if (!rect) return null;
  const out = {};
  for (const key of ["left", "top", "width", "height"]) {
    const value = rect[key];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    out[key] = value;
  }
  return out;
}

function minDimension(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Pure: DSN boundaries (CSS pixels, relative to the DSN canvas) that confine the dice to a
 * rectangle centered on the stage, at least `minSize` large and always clamped inside the canvas.
 * Returns `null` for non-finite rects, a stage or canvas under 80px, or a stage whose visible
 * part on the canvas is under 80px (e.g. dragged off-screen).
 * @returns {{width: number, height: number, margin: {top: number, right: number, bottom: number, left: number}} | null}
 */
export function computeConfinedBoundaries(stageRect, canvasRect, minSize = DEFAULT_MIN_ROLL_SIZE) {
  const stage = finiteRect(stageRect);
  const canvas = finiteRect(canvasRect);
  if (!stage || !canvas) return null;
  if (stage.width < MIN_STAGE_SIZE || stage.height < MIN_STAGE_SIZE) return null;
  if (canvas.width < MIN_STAGE_SIZE || canvas.height < MIN_STAGE_SIZE) return null;

  const visibleWidth = Math.min(stage.left + stage.width, canvas.left + canvas.width) - Math.max(stage.left, canvas.left);
  const visibleHeight = Math.min(stage.top + stage.height, canvas.top + canvas.height) - Math.max(stage.top, canvas.top);
  if (!(visibleWidth >= MIN_STAGE_SIZE && visibleHeight >= MIN_STAGE_SIZE)) return null;

  const minWidth = minDimension(minSize?.width, DEFAULT_MIN_ROLL_SIZE.width);
  const minHeight = minDimension(minSize?.height, DEFAULT_MIN_ROLL_SIZE.height);
  const width = Math.min(Math.max(stage.width, minWidth), canvas.width);
  const height = Math.min(Math.max(stage.height, minHeight), canvas.height);
  const centerX = stage.left - canvas.left + stage.width / 2;
  const centerY = stage.top - canvas.top + stage.height / 2;
  const left = Math.min(Math.max(centerX - width / 2, 0), canvas.width - width);
  const top = Math.min(Math.max(centerY - height / 2, 0), canvas.height - height);
  return {
    width: canvas.width,
    height: canvas.height,
    margin: {
      top,
      right: Math.max(0, canvas.width - left - width),
      bottom: Math.max(0, canvas.height - top - height),
      left,
    },
  };
}

/** DSN's `updateScale` maps a 0–100 user scale onto its autoscale reference at 75 (75 ≡ autoscale). */
const DSN_AUTOSCALE_EQUIVALENT = 75;
const MIN_CONFINED_SCALE = 22;
const MAX_CONFINED_SCALE = 48;

/**
 * Pure: DSN user scale (0–100, for `updateScale(scale, false)`) that keeps the dice proportional
 * to a confined play area. DSN derives its scale from the full canvas diagonal, not from the
 * confined area, so the user's effective scale is shrunk by the confined/canvas diagonal ratio
 * and clamped to 22–48. Returns `null` for an empty or invalid area.
 * @param {{width: number, height: number, margin: {top: number, right: number, bottom: number, left: number}}} bounds
 * @param {{scale?: number, autoscale?: boolean} | null} [config] the user's DSN scale settings
 * @returns {number | null}
 */
export function computeConfinedScale(bounds, config = null) {
  if (!bounds) return null;
  const margin = bounds.margin ?? {};
  const confinedWidth = bounds.width - (margin.left ?? 0) - (margin.right ?? 0);
  const confinedHeight = bounds.height - (margin.top ?? 0) - (margin.bottom ?? 0);
  const positive = (value) => Number.isFinite(value) && value > 0;
  if (![bounds.width, bounds.height, confinedWidth, confinedHeight].every(positive)) return null;
  const ratio = Math.hypot(confinedWidth, confinedHeight) / Math.hypot(bounds.width, bounds.height);
  const effectiveScale =
    config?.autoscale === false && Number.isFinite(config?.scale)
      ? Math.min(100, Math.max(0, config.scale))
      : DSN_AUTOSCALE_EQUIVALENT;
  return Math.min(MAX_CONFINED_SCALE, Math.max(MIN_CONFINED_SCALE, Math.round(effectiveScale * ratio)));
}

function viewportRect() {
  return { left: 0, top: 0, width: globalThis.innerWidth || 0, height: globalThis.innerHeight || 0 };
}

/** DSN hides its canvas (`display: none`) between rolls, collapsing its rect to 0×0: use the viewport. */
function canvasRectOf(canvas) {
  let rect = null;
  try {
    rect = canvas?.getBoundingClientRect?.() ?? null;
  } catch {
    rect = null;
  }
  if (!rect || rect.width <= 0 || rect.height <= 0) return viewportRect();
  return rect;
}

/** Live DSN + geometry for a stage, or `null` when confinement cannot engage. */
function measure(stageElement) {
  const dsn = globalThis.game?.dice3d;
  const box = dsn?.box;
  if (typeof box?.updateBoundaries !== "function") return null;
  if (!stageElement?.isConnected || typeof stageElement.getBoundingClientRect !== "function") return null;
  const canvas = dsn.canvas?.style ? dsn.canvas : null;
  const bounds = computeConfinedBoundaries(stageElement.getBoundingClientRect(), canvasRectOf(dsn.canvas));
  return bounds ? { dsn, box, canvas, bounds } : null;
}

/** Whether the 3D dice would currently be confined to `stageElement`. */
export function canConfineToStage(stageElement) {
  try {
    return isDsnAvailable() && measure(stageElement) !== null;
  } catch {
    return false;
  }
}

function numericZIndex(el) {
  let value = Number.NaN;
  try {
    value = Number.parseInt(globalThis.getComputedStyle?.(el)?.zIndex, 10);
  } catch {
    // no computed style available
  }
  if (!Number.isFinite(value)) value = Number.parseInt(el?.style?.zIndex, 10);
  return Number.isFinite(value) ? value : Number.NaN;
}

/** Highest z-index in the popup's stacking chain (popup → … → body), floored at 1000, plus 10. */
function popupZIndex(popupElement, stageElement) {
  const body = globalThis.document?.body ?? null;
  let el = popupElement ?? stageElement?.closest?.(".fatecast-popup, .application, [data-appid]") ?? stageElement ?? null;
  let max = BASE_Z_INDEX;
  for (let guard = 0; el && guard < 64; guard++) {
    const value = numericZIndex(el);
    if (Number.isFinite(value) && value > max) max = value;
    if (el === body) break;
    el = el.parentElement ?? null;
  }
  return max + Z_INDEX_LIFT;
}

function readZ(style) {
  const value = style.getPropertyValue?.("z-index") ?? style.zIndex ?? "";
  const priority = style.getPropertyPriority?.("z-index") ?? "";
  return { value: String(value ?? ""), priority: String(priority ?? "") };
}

function liftZ(canvas, targetZ) {
  try {
    const style = canvas.style;
    if (typeof style.setProperty === "function") style.setProperty("z-index", String(targetZ), "important");
    else style.zIndex = String(targetZ);
  } catch (err) {
    console.warn(`${LOG_PREFIX}: could not lift the canvas`, err);
  }
}

function restoreZ(canvas, { value, priority }) {
  try {
    const style = canvas.style;
    if (value === "") {
      if (typeof style.removeProperty === "function") style.removeProperty("z-index");
      else style.zIndex = "";
    } else if (typeof style.setProperty === "function") style.setProperty("z-index", value, priority);
    else style.zIndex = value;
  } catch (err) {
    console.warn(`${LOG_PREFIX}: could not restore the canvas z-index`, err);
  }
}

/** Snapshots before mutating, so a throwing style access leaves no partial state behind. */
function retainCanvas(canvas) {
  if (!canvas) return;
  const state = canvasZState.get(canvas);
  if (state) {
    state.count += 1;
    return;
  }
  const snapshot = readZ(canvas.style);
  canvasZState.set(canvas, { ...snapshot, count: 1 });
}

function releaseCanvas(canvas) {
  const state = canvas ? canvasZState.get(canvas) : null;
  if (state) state.count -= 1;
}

/** Restores a canvas nobody holds anymore, or re-lifts it to the highest live lease. */
function syncCanvas(canvas) {
  const state = canvasZState.get(canvas);
  if (!state) return;
  if (state.count <= 0) {
    canvasZState.delete(canvas);
    restoreZ(canvas, state);
    return;
  }
  const targets = leases.filter((lease) => lease.canvas === canvas).map((lease) => lease.targetZ);
  if (targets.length) liftZ(canvas, Math.max(...targets));
}

/**
 * DSN's live scale settings: `DiceBox.update()` / `updateScale()` write `box.diceScene.config`,
 * while `box.config` keeps the construction-time values.
 */
function liveScaleConfig(box) {
  return box?.diceScene?.config ?? box?.config ?? null;
}

/** Snapshots the box's DSN scale settings before the first lease rescales it. */
function retainBox(box) {
  if (!box) return;
  const state = boxScaleState.get(box);
  if (state) {
    state.count += 1;
    return;
  }
  const config = liveScaleConfig(box);
  boxScaleState.set(box, { scale: config?.scale, autoscale: config?.autoscale, lastAppliedScale: null, count: 1 });
}

function releaseBox(box) {
  const state = box ? boxScaleState.get(box) : null;
  if (state) state.count -= 1;
}

/** Never throws: a failing rescale must not break a roll or its cleanup. */
function applyBoxScale(box, scale, autoscale) {
  if (typeof box?.updateScale !== "function") return;
  try {
    // DSN's updateScale also rescales its dice factory.
    box.updateScale(scale, autoscale);
  } catch (err) {
    console.warn(`${LOG_PREFIX}: could not rescale the dice`, err);
  }
}

function applyLeaseScale(lease) {
  if (!Number.isFinite(lease.confinedScale)) return;
  const state = boxScaleState.get(lease.box);
  if (state) state.lastAppliedScale = lease.confinedScale;
  applyBoxScale(lease.box, lease.confinedScale, false);
}

/**
 * Whether the user changed their DSN scale settings while a lease held the box: the live config
 * matches neither the scale Fatecast applied nor the snapshot taken before it.
 */
function userRescaled(box, state) {
  const live = liveScaleConfig(box);
  if (!live) return false;
  const ours = live.scale === state.lastAppliedScale && live.autoscale === false;
  const original = live.scale === state.scale && live.autoscale === state.autoscale;
  return !ours && !original;
}

/** Gives a box nobody holds anymore its original DSN scale back, unless the user rescaled it since. */
function restoreBoxScale(box) {
  const state = boxScaleState.get(box);
  if (!state || state.count > 0) return;
  boxScaleState.delete(box);
  if (state.lastAppliedScale === null || userRescaled(box, state)) return;
  const unknown = state.scale === undefined && state.autoscale === undefined;
  applyBoxScale(box, unknown ? DSN_AUTOSCALE_EQUIVALENT : state.scale, unknown ? true : state.autoscale);
}

function confinedScaleFor(lease) {
  return computeConfinedScale(lease.bounds, boxScaleState.get(lease.box) ?? liveScaleConfig(lease.box));
}

/**
 * Gives the DSN play area to its top lease, or back to DSN when no lease remains. A top lease
 * whose box was replaced (not DSN's current box) is never mutated: after a release DSN gets its
 * default play area back instead.
 */
function syncDsn(dsn, releasedBoxes = []) {
  const remaining = leases.filter((lease) => lease.dsn === dsn);
  const top = remaining.at(-1);
  // Original scales come back before DSN recomputes its default play area.
  for (const box of new Set(releasedBoxes)) restoreBoxScale(box);
  try {
    if (!top) dsn?.resizePlayArea?.();
    else if (top.box === dsn?.box) {
      top.box.updateBoundaries(top.bounds);
      applyLeaseScale(top);
    } else if (releasedBoxes.length) dsn?.resizePlayArea?.();
  } catch (err) {
    console.warn(`${LOG_PREFIX}: could not restore the play area`, err);
  }
}

/** Re-lifts every leased canvas (DSN's `_beforeShow` rewrites `style.zIndex` when a queued batch starts). */
function reliftAll() {
  for (const canvas of new Set(leases.map((lease) => lease.canvas).filter(Boolean))) syncCanvas(canvas);
}

function onRollStart() {
  reliftAll();
  // `_beforeShow` may run right after the hook fires, within the same batch start.
  queueMicrotask(reliftAll);
  setTimeout(reliftAll, 0);
}

/** Keeps the `diceSoNiceRollStart` listener registered exactly while leases exist. */
function syncRollStartHook() {
  const hooks = globalThis.Hooks;
  try {
    if (leases.length && rollStartHookId === null && typeof hooks?.on === "function" && typeof hooks?.off === "function") {
      rollStartHookId = hooks.on(ROLL_START_HOOK, onRollStart) ?? onRollStart;
    } else if (!leases.length && rollStartHookId !== null) {
      const id = rollStartHookId;
      rollStartHookId = null;
      hooks?.off?.(ROLL_START_HOOK, typeof id === "number" ? id : onRollStart);
    }
  } catch (err) {
    console.warn(`${LOG_PREFIX}: could not (un)register the roll start hook`, err);
  }
}

function releaseLeases(targets) {
  const removed = targets.filter((lease) => leases.includes(lease));
  if (!removed.length) return false;
  for (const lease of removed) {
    leases.splice(leases.indexOf(lease), 1);
    releaseCanvas(lease.canvas);
    releaseBox(lease.box);
  }
  for (const canvas of new Set(removed.map((lease) => lease.canvas).filter(Boolean))) syncCanvas(canvas);
  for (const dsn of new Set(removed.map((lease) => lease.dsn))) {
    syncDsn(
      dsn,
      removed.filter((lease) => lease.dsn === dsn).map((lease) => lease.box),
    );
  }
  syncRollStartHook();
  return true;
}

/** Confines the DSN play area to the stage and lifts its canvas above the popup; `null` when skipped. */
function acquireLease(stageElement, popupElement, owner) {
  const measured = measure(stageElement);
  if (!measured) return null;
  const lease = {
    id: ++leaseSeq,
    owner: owner ?? null,
    ...measured,
    targetZ: popupZIndex(popupElement, stageElement),
  };
  let retained = false;
  let boxRetained = false;
  try {
    retainCanvas(lease.canvas);
    retained = true;
    retainBox(lease.box);
    boxRetained = true;
    lease.confinedScale = confinedScaleFor(lease);
    leases.push(lease);
    syncRollStartHook();
    if (lease.canvas) syncCanvas(lease.canvas);
    // DSN's updateBoundaries re-applies its stored scale, so the confined scale must follow it.
    lease.box.updateBoundaries(lease.bounds);
    applyLeaseScale(lease);
  } catch (err) {
    console.warn(`${LOG_PREFIX}: could not confine the dice`, err);
    if (leases.includes(lease)) releaseLeases([lease]);
    else {
      if (retained && lease.canvas) {
        releaseCanvas(lease.canvas);
        syncCanvas(lease.canvas);
      }
      if (boxRetained) {
        releaseBox(lease.box);
        restoreBoxScale(lease.box);
      }
    }
    return null;
  }
  return lease;
}

/** Re-applies a live lease's canvas lift (DSN's auto mode rewrites `style.zIndex` on show). */
function reliftLease(lease) {
  if (lease?.canvas && leases.includes(lease)) syncCanvas(lease.canvas);
}

/**
 * Re-measures the owner's newest confinement (e.g. while its popup is dragged). Keeps the last
 * valid boundaries when the stage cannot be measured right now.
 * @returns {boolean} whether a live confinement was updated
 */
export function updateDsnConfinement(owner, stageElement, popupElement = null) {
  if (owner == null) return false;
  const lease = leases.findLast((candidate) => candidate.owner === owner);
  if (!lease) return false;
  let measured = null;
  try {
    measured = measure(stageElement);
  } catch {
    measured = null;
  }
  if (!measured || measured.dsn !== lease.dsn) return false;

  const previousCanvas = lease.canvas;
  const previousBox = lease.box;
  if (measured.box !== previousBox) {
    retainBox(measured.box);
    lease.box = measured.box;
    releaseBox(previousBox);
    restoreBoxScale(previousBox);
  }
  lease.bounds = measured.bounds;
  lease.confinedScale = confinedScaleFor(lease);
  lease.targetZ = popupZIndex(popupElement, stageElement);
  if (measured.canvas !== previousCanvas) {
    retainCanvas(measured.canvas);
    lease.canvas = measured.canvas;
    releaseCanvas(previousCanvas);
    if (previousCanvas) syncCanvas(previousCanvas);
  }
  if (lease.canvas) syncCanvas(lease.canvas);
  syncDsn(lease.dsn);
  return true;
}

/**
 * Emergency cleanup (popup closed / minimized / stage replaced): drops the owner's confinements
 * (every confinement when `owner` is omitted) and restores DSN. Idempotent; later roll
 * completions of released leases are no-ops.
 * @returns {boolean} whether any confinement was released
 */
export function releaseDsnConfinement(owner = null) {
  return releaseLeases(owner == null ? [...leases] : leases.filter((lease) => lease.owner === owner));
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
 * With a connected `stageElement`, the dice are confined to that stage for the roll only and the
 * DSN canvas is lifted above `popupElement`; `owner` scopes later update/release calls.
 * With `requireConfinement`, a stage that cannot be confined declines (`confinement-failed`)
 * without calling DSN, so the caller can keep its own visual instead of unconfined dice.
 * @returns {Promise<{played: boolean, timedOut: boolean, confined: boolean, reason?: string}>}
 */
export async function animateRoll3D(rollJson, options = {}) {
  let timer = null;
  let lease = null;
  const fail = (reason) => ({ played: false, timedOut: false, confined: false, reason });
  try {
    const {
      rollerUserId = null,
      timeoutMs = 6000,
      stageElement = null,
      popupElement = null,
      owner = null,
      requireConfinement = false,
    } = options ?? {};
    if (!isDsnAvailable()) return fail("unavailable");

    let roll;
    try {
      roll = toRoll(rollJson);
    } catch (err) {
      return fail(`invalid-roll: ${err?.message ?? err}`);
    }
    if (!roll) return fail("invalid-roll");

    const user = resolveUser(rollerUserId);
    if (!user) return fail("no-user");

    try {
      lease = acquireLease(stageElement, popupElement, owner);
    } catch (err) {
      console.warn(`${LOG_PREFIX}: could not confine the dice`, err);
      lease = null;
    }
    if (stageElement && requireConfinement && !lease) return fail("confinement-failed");
    const confined = lease !== null;
    const timeout = new Promise((resolve) => {
      const ms = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 6000;
      timer = setTimeout(() => resolve({ played: false, timedOut: true, confined, reason: "timeout" }), ms);
    });
    const animation = Promise.resolve()
      .then(() => {
        const showPromise = globalThis.game.dice3d.showForRoll(roll, user, false);
        if (lease) {
          reliftLease(lease);
          queueMicrotask(() => reliftLease(lease));
        }
        return showPromise;
      })
      .then(
        (shown) =>
          shown === false
            ? { played: false, timedOut: false, confined, reason: "declined" }
            : { played: true, timedOut: false, confined },
        (err) => ({ played: false, timedOut: false, confined, reason: `error: ${err?.message ?? err}` }),
      );
    return await Promise.race([animation, timeout]);
  } catch (err) {
    return fail(`error: ${err?.message ?? err}`);
  } finally {
    clearTimeout(timer);
    if (lease) releaseLeases([lease]);
  }
}
