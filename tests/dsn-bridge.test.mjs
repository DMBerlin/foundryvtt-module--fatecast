import test from "node:test";
import assert from "node:assert/strict";
import {
  animateRoll3D,
  canConfineToStage,
  computeConfinedBoundaries,
  computeConfinedScale,
  releaseDsnConfinement,
  updateDsnConfinement,
} from "../scripts/dice/dsn-bridge.mjs";

const CANVAS = { left: 0, top: 0, width: 1600, height: 900 };
const STAGE = { left: 700, top: 300, width: 300, height: 220 };
const ROLL = { formula: "1d20" };

/** Minimal CSSStyleDeclaration: inline declarations with value + priority. */
class FakeStyle {
  #decl = new Map();
  constructor(zIndex = "", priority = "") {
    if (zIndex !== "") this.setProperty("z-index", zIndex, priority);
  }
  getPropertyValue(prop) {
    return this.#decl.get(prop)?.value ?? "";
  }
  getPropertyPriority(prop) {
    return this.#decl.get(prop)?.priority ?? "";
  }
  setProperty(prop, value, priority = "") {
    if (value === "" || value == null) return void this.removeProperty(prop);
    this.#decl.set(prop, { value: String(value), priority: priority === "important" ? "important" : "" });
  }
  removeProperty(prop) {
    const old = this.getPropertyValue(prop);
    this.#decl.delete(prop);
    return old;
  }
  get zIndex() {
    return this.getPropertyValue("z-index");
  }
  set zIndex(value) {
    this.setProperty("z-index", value);
  }
}

class FakeRoll {
  static fromData(data) {
    return Object.assign(new FakeRoll(), data);
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeCanvas({ zIndex = "", priority = "", rect = CANVAS } = {}) {
  const canvas = { style: new FakeStyle(zIndex, priority), rect };
  canvas.getBoundingClientRect = () => canvas.rect;
  return canvas;
}

const zOf = (canvas) => ({ value: canvas.style.getPropertyValue("z-index"), priority: canvas.style.getPropertyPriority("z-index") });

/** Installs a minimal Foundry + Dice So Nice! environment and returns its spies. */
function setup({ canvas = makeCanvas(), popupZ = "100", show = async () => true, box = true, resizePlayArea } = {}) {
  releaseDsnConfinement();
  const calls = { updateBoundaries: [], resizePlayArea: 0, showForRoll: [] };
  const dice3d = {
    canvas,
    showForRoll: (...args) => {
      calls.showForRoll.push(args);
      return show(args);
    },
    resizePlayArea: () => {
      calls.resizePlayArea += 1;
      resizePlayArea?.();
    },
    box: typeof box === "function" ? box(calls) : box ? { updateBoundaries: (bounds) => calls.updateBoundaries.push(bounds) } : {},
  };
  const body = { computedZIndex: "auto", style: {}, parentElement: null };
  const popup = { computedZIndex: popupZ, style: {}, parentElement: body };
  globalThis.foundry = { dice: { Roll: FakeRoll } };
  globalThis.document = { body };
  globalThis.innerWidth = 1600;
  globalThis.innerHeight = 900;
  globalThis.game = {
    modules: new Map([["dice-so-nice", { active: true }]]),
    users: new Map(),
    user: { id: "u1" },
    dice3d,
  };
  globalThis.getComputedStyle = (el) => ({ zIndex: el.computedZIndex ?? "auto" });
  return { calls, canvas, dice3d, popup, body };
}

function stage(popup, rect = STAGE, { connected = true } = {}) {
  const el = { isConnected: connected, rect, closest: () => popup };
  el.getBoundingClientRect = () => el.rect;
  return el;
}

/** showForRoll that hands each call a pending promise resolved by the test. */
function pendingShows() {
  const queue = [];
  return {
    show: () => {
      const d = deferred();
      queue.push(d);
      return d.promise;
    },
    queue,
  };
}

/* ---------- computeConfinedBoundaries ---------- */

test("computeConfinedBoundaries confines to a stage larger than the minimum", () => {
  assert.deepEqual(computeConfinedBoundaries(STAGE, CANVAS), {
    width: 1600,
    height: 900,
    margin: { top: 300, right: 600, bottom: 380, left: 700 },
  });
});

test("computeConfinedBoundaries expands a small stage to 240x200 centered on it", () => {
  const bounds = computeConfinedBoundaries({ left: 760, top: 400, width: 100, height: 100 }, CANVAS);
  assert.deepEqual(bounds.margin, { top: 350, right: 670, bottom: 350, left: 690 });
});

test("computeConfinedBoundaries is relative to the canvas and clamps at the edges", () => {
  const canvas = { left: 50, top: 20, width: 1000, height: 600 };
  const topLeft = computeConfinedBoundaries({ left: 40, top: 10, width: 100, height: 100 }, canvas);
  assert.deepEqual(topLeft.margin, { top: 0, right: 760, bottom: 400, left: 0 });
  const bottomRight = computeConfinedBoundaries({ left: 960, top: 530, width: 100, height: 100 }, canvas);
  assert.deepEqual(bottomRight.margin, { top: 400, right: 0, bottom: 0, left: 760 });
});

test("computeConfinedBoundaries clamps to a canvas smaller than the minimum roll size", () => {
  const bounds = computeConfinedBoundaries({ left: 10, top: 10, width: 100, height: 100 }, { left: 0, top: 0, width: 200, height: 150 });
  assert.deepEqual(bounds, { width: 200, height: 150, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
});

test("computeConfinedBoundaries keeps fractional edges finite, non-negative and summing to the canvas", () => {
  const canvas = { left: 0.5, top: 0.25, width: 1599.7, height: 899.9 };
  for (const stageRect of [
    { left: 100.3, top: 50.7, width: 300.25, height: 220.6 },
    { left: 1400.9, top: 780.1, width: 150.33, height: 100.77 },
    { left: 0.6, top: 0.3, width: 80.01, height: 80.01 },
  ]) {
    const { margin } = computeConfinedBoundaries(stageRect, canvas);
    for (const value of Object.values(margin)) assert.ok(Number.isFinite(value) && value >= 0, JSON.stringify(margin));
    const width = Math.min(Math.max(stageRect.width, 240), canvas.width);
    const height = Math.min(Math.max(stageRect.height, 200), canvas.height);
    assert.ok(Math.abs(margin.left + width + margin.right - canvas.width) < 1e-9);
    assert.ok(Math.abs(margin.top + height + margin.bottom - canvas.height) < 1e-9);
  }
});

test("computeConfinedBoundaries rejects non-finite or missing rect values", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, "700"]) {
    for (const key of ["left", "top", "width", "height"]) {
      assert.equal(computeConfinedBoundaries({ ...STAGE, [key]: bad }, CANVAS), null, `stage.${key}=${bad}`);
      assert.equal(computeConfinedBoundaries(STAGE, { ...CANVAS, [key]: bad }), null, `canvas.${key}=${bad}`);
    }
  }
  assert.equal(computeConfinedBoundaries(null, CANVAS), null);
  assert.equal(computeConfinedBoundaries(STAGE, null), null);
});

test("computeConfinedBoundaries rejects tiny stages and tiny canvases", () => {
  assert.equal(computeConfinedBoundaries({ ...STAGE, width: 79 }, CANVAS), null);
  assert.equal(computeConfinedBoundaries({ ...STAGE, height: 40 }, CANVAS), null);
  assert.equal(computeConfinedBoundaries({ left: 0, top: 0, width: 100, height: 100 }, { left: 0, top: 0, width: 79, height: 900 }), null);
  assert.equal(computeConfinedBoundaries({ left: 0, top: 0, width: 100, height: 100 }, { left: 0, top: 0, width: 900, height: 0 }), null);
});

test("computeConfinedBoundaries rejects a stage disjoint from or mostly outside the canvas", () => {
  assert.equal(computeConfinedBoundaries({ left: 1700, top: 300, width: 300, height: 220 }, CANVAS), null);
  assert.equal(computeConfinedBoundaries({ left: -400, top: -400, width: 300, height: 220 }, CANVAS), null);
  assert.equal(computeConfinedBoundaries({ left: 1530, top: 300, width: 300, height: 220 }, CANVAS), null);
  assert.equal(computeConfinedBoundaries({ left: 700, top: 840, width: 300, height: 220 }, CANVAS), null);
  assert.ok(computeConfinedBoundaries({ left: 1520, top: 300, width: 300, height: 220 }, CANVAS));
});

test("computeConfinedBoundaries falls back to the default minimum for invalid minSize", () => {
  const bounds = computeConfinedBoundaries({ left: 760, top: 400, width: 100, height: 100 }, CANVAS, { width: Number.NaN, height: -5 });
  assert.deepEqual(bounds.margin, { top: 350, right: 670, bottom: 350, left: 690 });
});

/* ---------- z-index lift & restore ---------- */

for (const [value, priority] of [["", ""], ["0", ""], ["1000", ""], ["5", "important"]]) {
  test(`animateRoll3D lifts the canvas with !important and restores "${value}" "${priority}" exactly`, async () => {
    let during = null;
    const env = setup({
      canvas: makeCanvas({ zIndex: value, priority }),
      popupZ: "1500",
      show: async () => {
        during = zOf(globalThis.game.dice3d.canvas);
        return true;
      },
    });
    const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
    assert.deepEqual(res, { played: true, timedOut: false, confined: true });
    assert.deepEqual(during, { value: "1510", priority: "important" });
    assert.deepEqual(zOf(env.canvas), { value, priority });
    assert.equal(env.calls.updateBoundaries.length, 1);
    assert.equal(env.calls.resizePlayArea, 1);
    assert.equal(env.calls.showForRoll[0][2], false);
  });
}

test("animateRoll3D floors the lift at 1010 and walks the popup's ancestors for the highest z-index", async () => {
  const seen = [];
  const env = setup({ popupZ: "auto", show: async () => void seen.push(zOf(globalThis.game.dice3d.canvas).value) });
  await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  env.body.computedZIndex = "2000";
  await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  const explicit = { computedZIndex: "4000", style: {}, parentElement: env.body };
  await animateRoll3D(ROLL, { stageElement: stage(env.popup), popupElement: explicit });
  assert.deepEqual(seen, ["1010", "2010", "4010"]);
});

test("animateRoll3D confines to the viewport when DSN's canvas is hidden (0x0 rect)", async () => {
  const canvas = makeCanvas({ zIndex: "0", rect: { left: 0, top: 0, width: 0, height: 0 } });
  const env = setup({ canvas });
  assert.equal(canConfineToStage(stage(env.popup)), true);
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  assert.equal(res.confined, true);
  assert.deepEqual(env.calls.updateBoundaries, [computeConfinedBoundaries(STAGE, CANVAS)]);
  assert.deepEqual(zOf(canvas), { value: "0", priority: "" });
});

test("a DSN auto-mode z-index write mid-roll is undone on release", async () => {
  const pending = pendingShows();
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), show: pending.show });
  const roll = animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  await tick();
  env.canvas.style.zIndex = "1000";
  pending.queue[0].resolve(true);
  await roll;
  assert.deepEqual(zOf(env.canvas), { value: "0", priority: "" });
});

/* ---------- failure paths ---------- */

test("animateRoll3D restores DSN after a timeout", async () => {
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), show: () => new Promise(() => {}) });
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup), timeoutMs: 5 });
  assert.deepEqual(res, { played: false, timedOut: true, confined: true, reason: "timeout" });
  assert.equal(env.canvas.style.zIndex, "0");
  assert.equal(env.calls.resizePlayArea, 1);
});

test("animateRoll3D restores DSN when the roll is declined", async () => {
  const env = setup({ canvas: makeCanvas({ zIndex: "1000" }), show: async () => false });
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  assert.equal(res.reason, "declined");
  assert.equal(env.canvas.style.zIndex, "1000");
  assert.equal(env.calls.resizePlayArea, 1);
});

test("animateRoll3D restores DSN when showForRoll rejects", async () => {
  const env = setup({ show: async () => {
    throw new Error("boom");
  } });
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  assert.equal(res.played, false);
  assert.match(res.reason, /boom/);
  assert.deepEqual(zOf(env.canvas), { value: "", priority: "" });
  assert.equal(env.calls.resizePlayArea, 1);
});

test("a throwing resizePlayArea is logged, not swallowed or rethrown", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const env = setup({ resizePlayArea: () => {
    throw new Error("gone");
  } });
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  assert.equal(res.played, true);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(releaseDsnConfinement(), false);
});

/* ---------- overlapping leases ---------- */

test("reverse-order overlapping rolls on two stages re-apply the remaining stage", async () => {
  const pending = pendingShows();
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), show: pending.show });
  const rectA = { left: 100, top: 100, width: 300, height: 220 };
  const rectB = { left: 1100, top: 500, width: 300, height: 220 };
  const a = animateRoll3D(ROLL, { stageElement: stage(env.popup, rectA), owner: "A" });
  const b = animateRoll3D(ROLL, { stageElement: stage(env.popup, rectB), owner: "B" });
  await tick();
  const boundsA = computeConfinedBoundaries(rectA, CANVAS);
  const boundsB = computeConfinedBoundaries(rectB, CANVAS);
  assert.deepEqual(env.calls.updateBoundaries, [boundsA, boundsB]);

  pending.queue[1].resolve(true);
  await b;
  assert.deepEqual(env.calls.updateBoundaries.at(-1), boundsA);
  assert.equal(env.calls.resizePlayArea, 0);
  assert.deepEqual(zOf(env.canvas), { value: "1010", priority: "important" });

  pending.queue[0].resolve(true);
  await a;
  assert.equal(env.calls.resizePlayArea, 1);
  assert.deepEqual(zOf(env.canvas), { value: "0", priority: "" });
});

test("a canvas replaced mid-roll: each canvas restores its own original z-index", async () => {
  const pending = pendingShows();
  const canvasA = makeCanvas({ zIndex: "7" });
  const canvasB = makeCanvas({ zIndex: "3", priority: "important" });
  const env = setup({ canvas: canvasA, show: pending.show });
  const a = animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  await tick();
  env.dice3d.canvas = canvasB;
  const b = animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  await tick();
  assert.deepEqual(zOf(canvasA), { value: "1010", priority: "important" });
  assert.deepEqual(zOf(canvasB), { value: "1010", priority: "important" });

  pending.queue[0].resolve(true);
  await a;
  assert.deepEqual(zOf(canvasA), { value: "7", priority: "" });
  assert.deepEqual(zOf(canvasB), { value: "1010", priority: "important" });
  assert.equal(env.calls.resizePlayArea, 0);

  pending.queue[1].resolve(true);
  await b;
  assert.deepEqual(zOf(canvasB), { value: "3", priority: "important" });
  assert.equal(env.calls.resizePlayArea, 1);
});

test("leases on one canvas keep the highest lift until the last one ends", async () => {
  const pending = pendingShows();
  const env = setup({ show: pending.show });
  const high = { computedZIndex: "3000", style: {}, parentElement: env.body };
  const a = animateRoll3D(ROLL, { stageElement: stage(env.popup), popupElement: high });
  const b = animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  await tick();
  assert.equal(env.canvas.style.zIndex, "3010");
  pending.queue[0].resolve(true);
  await a;
  assert.equal(env.canvas.style.zIndex, "1010");
  pending.queue[1].resolve(true);
  await b;
  assert.deepEqual(zOf(env.canvas), { value: "", priority: "" });
});

/* ---------- owner-scoped release ---------- */

test("releaseDsnConfinement(owner) releases only that owner's leases", async () => {
  const pending = pendingShows();
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), show: pending.show });
  const rectB = { left: 1100, top: 500, width: 300, height: 220 };
  const a = animateRoll3D(ROLL, { stageElement: stage(env.popup), owner: "A" });
  const b = animateRoll3D(ROLL, { stageElement: stage(env.popup, rectB), owner: "B" });
  await tick();

  assert.equal(releaseDsnConfinement("A"), true);
  assert.equal(releaseDsnConfinement("A"), false);
  assert.deepEqual(env.calls.updateBoundaries.at(-1), computeConfinedBoundaries(rectB, CANVAS));
  assert.equal(env.calls.resizePlayArea, 0);
  assert.equal(env.canvas.style.zIndex, "1010");

  pending.queue[0].resolve(true);
  assert.equal((await a).confined, true);
  assert.equal(env.calls.resizePlayArea, 0);

  pending.queue[1].resolve(true);
  await b;
  assert.equal(env.calls.resizePlayArea, 1);
  assert.deepEqual(zOf(env.canvas), { value: "0", priority: "" });
});

test("release → reacquire → the released roll's completion leaves the new lease intact", async () => {
  const pending = pendingShows();
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), show: pending.show });
  const first = animateRoll3D(ROLL, { stageElement: stage(env.popup), owner: "A" });
  await tick();
  assert.equal(releaseDsnConfinement("A"), true);
  assert.equal(env.calls.resizePlayArea, 1);
  assert.equal(env.canvas.style.zIndex, "0");

  const second = animateRoll3D(ROLL, { stageElement: stage(env.popup), owner: "A" });
  await tick();
  pending.queue[0].resolve(true);
  await first;
  assert.equal(env.calls.resizePlayArea, 1);
  assert.deepEqual(zOf(env.canvas), { value: "1010", priority: "important" });

  pending.queue[1].resolve(true);
  await second;
  assert.equal(env.calls.resizePlayArea, 2);
  assert.deepEqual(zOf(env.canvas), { value: "0", priority: "" });
});

test("releaseDsnConfinement() without an owner releases everything", async () => {
  const pending = pendingShows();
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), show: pending.show });
  animateRoll3D(ROLL, { stageElement: stage(env.popup), owner: "A" });
  animateRoll3D(ROLL, { stageElement: stage(env.popup), owner: "B" });
  await tick();
  assert.equal(releaseDsnConfinement(), true);
  assert.equal(env.calls.resizePlayArea, 1);
  assert.equal(env.canvas.style.zIndex, "0");
  assert.equal(releaseDsnConfinement(), false);
  for (const d of pending.queue) d.resolve(true);
});

/* ---------- live updates ---------- */

test("updateDsnConfinement follows a dragged stage and keeps the last valid bounds off-screen", async () => {
  const pending = pendingShows();
  const env = setup({ show: pending.show });
  const stageEl = stage(env.popup);
  const roll = animateRoll3D(ROLL, { stageElement: stageEl, popupElement: env.popup, owner: "A" });
  await tick();

  stageEl.rect = { left: 200, top: 150, width: 300, height: 220 };
  env.popup.computedZIndex = "1200";
  assert.equal(updateDsnConfinement("A", stageEl, env.popup), true);
  const moved = computeConfinedBoundaries(stageEl.rect, CANVAS);
  assert.deepEqual(env.calls.updateBoundaries.at(-1), moved);
  assert.equal(env.canvas.style.zIndex, "1210");

  const calls = env.calls.updateBoundaries.length;
  stageEl.rect = { left: 1700, top: 150, width: 300, height: 220 };
  assert.equal(updateDsnConfinement("A", stageEl, env.popup), false);
  assert.equal(updateDsnConfinement("B", stageEl, env.popup), false);
  assert.equal(env.calls.updateBoundaries.length, calls);

  pending.queue[0].resolve(true);
  await roll;
  assert.equal(updateDsnConfinement("A", stageEl, env.popup), false);
  assert.equal(env.calls.resizePlayArea, 1);
});

/* ---------- skips ---------- */

const skipCases = [
  ["a minimized stage (width < 80)", (popup) => stage(popup, { left: 0, top: 0, width: 60, height: 200 })],
  ["a minimized stage (height < 80)", (popup) => stage(popup, { left: 0, top: 0, width: 300, height: 30 })],
  ["a stage outside the canvas", (popup) => stage(popup, { left: 1700, top: 0, width: 300, height: 220 })],
  ["a disconnected stage", (popup) => stage(popup, STAGE, { connected: false })],
  ["an omitted stage", () => undefined],
];
for (const [label, makeStage] of skipCases) {
  test(`animateRoll3D skips confinement for ${label} but still plays`, async () => {
    const env = setup({ canvas: makeCanvas({ zIndex: "0" }) });
    assert.equal(canConfineToStage(makeStage(env.popup)), false);
    const res = await animateRoll3D(ROLL, { stageElement: makeStage(env.popup) });
    assert.deepEqual(res, { played: true, timedOut: false, confined: false });
    assert.equal(env.calls.updateBoundaries.length, 0);
    assert.equal(env.calls.resizePlayArea, 0);
    assert.equal(env.canvas.style.zIndex, "0");
  });
}

test("confinement is unavailable without box.updateBoundaries or with DSN disabled", async () => {
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), box: false });
  assert.equal(canConfineToStage(stage(env.popup)), false);
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  assert.equal(res.confined, false);
  assert.equal(env.calls.resizePlayArea, 0);

  const disabled = setup();
  globalThis.game.modules = new Map();
  assert.equal(canConfineToStage(stage(disabled.popup)), false);
});

/* ---------- hardening ---------- */

test("requireConfinement declines without calling showForRoll when the stage cannot be confined", async () => {
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }) });
  const tiny = stage(env.popup, { left: 0, top: 0, width: 60, height: 60 });
  const res = await animateRoll3D(ROLL, { stageElement: tiny, requireConfinement: true });
  assert.deepEqual(res, { played: false, timedOut: false, confined: false, reason: "confinement-failed" });
  assert.equal(env.calls.showForRoll.length, 0);
  assert.equal(env.canvas.style.zIndex, "0");
  assert.equal((await animateRoll3D(ROLL, { requireConfinement: true })).played, true);
});

test("a DSN auto-mode z-index write inside showForRoll is re-lifted during playback", async () => {
  const pending = pendingShows();
  const env = setup({
    canvas: makeCanvas({ zIndex: "0" }),
    popupZ: "1500",
    show: () => {
      globalThis.game.dice3d.canvas.style.zIndex = "1000";
      return pending.show();
    },
  });
  const roll = animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  await tick();
  assert.equal(env.calls.showForRoll.length, 1);
  assert.ok(Number(env.canvas.style.zIndex) >= 1510);
  assert.equal(env.canvas.style.getPropertyPriority("z-index"), "important");
  pending.queue[0].resolve(true);
  assert.equal((await roll).played, true);
  assert.deepEqual(zOf(env.canvas), { value: "0", priority: "" });
});

/** Minimal Foundry `Hooks` registry. */
function installHooks() {
  const registry = new Map();
  let seq = 0;
  globalThis.Hooks = {
    on(name, fn) {
      const id = ++seq;
      registry.set(id, { name, fn });
      return id;
    },
    off(name, idOrFn) {
      for (const [id, entry] of registry) if (entry.name === name && (id === idOrFn || entry.fn === idOrFn)) registry.delete(id);
    },
    callAll(name, ...args) {
      for (const entry of [...registry.values()]) if (entry.name === name) entry.fn(...args);
    },
    count: (name) => [...registry.values()].filter((entry) => entry.name === name).length,
  };
  return globalThis.Hooks;
}

test("a queued DSN batch starting later re-lifts the canvas via diceSoNiceRollStart", async (t) => {
  const hooks = installHooks();
  t.after(() => delete globalThis.Hooks);
  const pending = pendingShows();
  const env = setup({ canvas: makeCanvas({ zIndex: "0" }), popupZ: "1500", show: pending.show });
  const roll = animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  await tick();
  assert.equal(hooks.count("diceSoNiceRollStart"), 1);

  // DSN's deferred _beforeShow overwrites the lift when the queued batch starts.
  env.canvas.style.zIndex = "1000";
  hooks.callAll("diceSoNiceRollStart", "msg", {});
  assert.deepEqual(zOf(env.canvas), { value: "1510", priority: "important" });
  env.canvas.style.zIndex = "1000";
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(zOf(env.canvas), { value: "1510", priority: "important" });

  pending.queue[0].resolve(true);
  await roll;
  assert.equal(hooks.count("diceSoNiceRollStart"), 0);
  assert.deepEqual(zOf(env.canvas), { value: "0", priority: "" });
  hooks.callAll("diceSoNiceRollStart", "msg", {});
  assert.deepEqual(zOf(env.canvas), { value: "0", priority: "" });
});

test("a throwing canvas style access does not leak a lease", async (t) => {
  t.mock.method(console, "warn", () => {});
  const canvas = makeCanvas();
  canvas.style.getPropertyValue = () => {
    throw new Error("detached");
  };
  const env = setup({ canvas });
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup), requireConfinement: true });
  assert.equal(res.reason, "confinement-failed");
  assert.equal(env.calls.showForRoll.length, 0);
  assert.equal(releaseDsnConfinement(), false);
  assert.equal((await animateRoll3D(ROLL, { stageElement: stage(env.popup) })).confined, false);
  assert.equal(releaseDsnConfinement(), false);
});

test("a replaced box's lease ending first never re-applies bounds to the stale box", async () => {
  const pending = pendingShows();
  const env = setup({ show: pending.show });
  const staleBox = env.dice3d.box;
  const a = animateRoll3D(ROLL, { stageElement: stage(env.popup), owner: "A" });
  await tick();
  const fresh = [];
  env.dice3d.box = { updateBoundaries: (bounds) => fresh.push(bounds) };
  const b = animateRoll3D(ROLL, { stageElement: stage(env.popup), owner: "B" });
  await tick();
  const staleCalls = env.calls.updateBoundaries.length;

  pending.queue[1].resolve(true);
  await b;
  assert.equal(env.calls.updateBoundaries.length, staleCalls);
  assert.equal(fresh.length, 1);
  assert.equal(env.calls.resizePlayArea, 1);
  assert.equal(env.dice3d.box !== staleBox, true);

  pending.queue[0].resolve(true);
  await a;
  assert.equal(env.calls.resizePlayArea, 2);
});

/* ---------- proportional scale ---------- */

test("computeConfinedScale shrinks the user's effective scale by the diagonal ratio", () => {
  const half = { width: 1000, height: 1000, margin: { top: 250, right: 250, bottom: 250, left: 250 } };
  assert.equal(computeConfinedScale(half), 38);
  assert.equal(computeConfinedScale(half, { scale: 20, autoscale: true }), 38);
  assert.equal(computeConfinedScale(half, { scale: Number.NaN, autoscale: false }), 38);
  assert.equal(computeConfinedScale(half, { scale: 80, autoscale: false }), 40);
  assert.equal(computeConfinedScale(half, { scale: 500, autoscale: false }), 48);
  assert.equal(computeConfinedScale(half, { scale: -5, autoscale: false }), 22);
  assert.equal(computeConfinedScale(computeConfinedBoundaries(STAGE, CANVAS)), 22);
  assert.equal(computeConfinedScale({ width: 1000, height: 1000, margin: { top: 0, right: 0, bottom: 0, left: 0 } }), 48);
});

test("computeConfinedScale rejects empty or invalid areas", () => {
  assert.equal(computeConfinedScale(null), null);
  assert.equal(computeConfinedScale({ width: 0, height: 0, margin: { top: 0, right: 0, bottom: 0, left: 0 } }), null);
  assert.equal(computeConfinedScale({ width: 500, height: 500, margin: { top: 0, right: 300, bottom: 500, left: 300 } }), null);
  assert.equal(computeConfinedScale({ width: Number.NaN, height: 500, margin: { top: 0, right: 0, bottom: 0, left: 0 } }), null);
  assert.equal(computeConfinedScale({ width: 500, height: 500, margin: { top: 0, right: 250, bottom: 0, left: 250 } }), null);
  assert.equal(computeConfinedScale({ width: 0, height: 500, margin: { top: 100, right: 0, bottom: 100, left: 0 } }), null);
  assert.equal(computeConfinedScale({ width: 500, height: 500, margin: { top: Number.NaN, right: 0, bottom: 0, left: 0 } }), null);
});

/**
 * DSN v6.4.6-like box: `updateScale` rewrites the live `diceScene.config` (and its own factory),
 * while `box.config` keeps the construction-time values.
 */
function scalableBox({ scale = 75, autoscale = true, config, staleConfig, order = [], updateScale } = {}) {
  return (calls) => {
    calls.updateScale = [];
    const live = config === undefined ? { scale, autoscale } : config;
    const box = {
      config: staleConfig === undefined ? (live ? { ...live } : live) : staleConfig,
      diceScene: { config: live },
      updateBoundaries: (bounds) => {
        order.push("bounds");
        calls.updateBoundaries.push(bounds);
      },
      updateScale(...args) {
        order.push(`scale:${args.join(",")}`);
        calls.updateScale.push(args);
        updateScale?.(...args);
        if (box.diceScene.config) [box.diceScene.config.scale, box.diceScene.config.autoscale] = args;
      },
    };
    return box;
  };
}

const BIG = { left: 100, top: 100, width: 600, height: 400 };
const SMALL = { left: 1100, top: 500, width: 300, height: 220 };

test("animateRoll3D applies the confined scale after the boundaries and restores it before DSN's play area", async () => {
  const order = [];
  let during = null;
  const env = setup({
    box: scalableBox({ scale: 100, autoscale: false, order }),
    resizePlayArea: () => order.push("resize"),
    show: async () => {
      during = { ...globalThis.game.dice3d.box.diceScene.config };
      return true;
    },
  });
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup, BIG) });
  assert.equal(res.played, true);
  const expected = computeConfinedScale(computeConfinedBoundaries(BIG, CANVAS), { scale: 100, autoscale: false });
  assert.equal(expected, 39);
  assert.deepEqual(order, ["bounds", "scale:39,false", "scale:100,false", "resize"]);
  assert.deepEqual(during, { scale: 39, autoscale: false });
  assert.deepEqual(env.dice3d.box.diceScene.config, { scale: 100, autoscale: false });
});

test("the scale snapshot reads DSN's live diceScene.config, not the stale construction config", async () => {
  const env = setup({ box: scalableBox({ scale: 100, autoscale: false, staleConfig: { scale: 20, autoscale: true } }) });
  await animateRoll3D(ROLL, { stageElement: stage(env.popup, BIG) });
  assert.deepEqual(env.calls.updateScale, [[39, false], [100, false]]);
  assert.deepEqual(env.dice3d.box.diceScene.config, { scale: 100, autoscale: false });
  assert.deepEqual(env.dice3d.box.config, { scale: 20, autoscale: true });
});

test("a DSN scale the user changes mid-lease is kept on release", async () => {
  const pending = pendingShows();
  const env = setup({ box: scalableBox({ scale: 100, autoscale: false }), show: pending.show });
  const roll = animateRoll3D(ROLL, { stageElement: stage(env.popup, BIG) });
  await tick();
  env.dice3d.box.diceScene.config = { scale: 60, autoscale: false };
  pending.queue[0].resolve(true);
  await roll;
  assert.deepEqual(env.calls.updateScale, [[39, false]]);
  assert.deepEqual(env.dice3d.box.diceScene.config, { scale: 60, autoscale: false });
  assert.equal(env.calls.resizePlayArea, 1);
});

test("the original scale is restored after a timeout and after a rejected showForRoll", async () => {
  const hung = setup({ box: scalableBox(), show: () => new Promise(() => {}) });
  assert.equal((await animateRoll3D(ROLL, { stageElement: stage(hung.popup), timeoutMs: 5 })).timedOut, true);
  assert.deepEqual(hung.calls.updateScale, [[22, false], [75, true]]);
  assert.equal(hung.calls.resizePlayArea, 1);

  const failing = setup({ box: scalableBox(), show: async () => {
    throw new Error("boom");
  } });
  assert.match((await animateRoll3D(ROLL, { stageElement: stage(failing.popup) })).reason, /boom/);
  assert.deepEqual(failing.calls.updateScale, [[22, false], [75, true]]);
  assert.deepEqual(failing.dice3d.box.diceScene.config, { scale: 75, autoscale: true });
});

test("a box without stored scale settings is restored to DSN's autoscale default", async () => {
  const env = setup({ box: scalableBox({ config: null }) });
  await animateRoll3D(ROLL, { stageElement: stage(env.popup) });
  assert.deepEqual(env.calls.updateScale, [[22, false], [75, true]]);
});

test("a throwing updateScale is logged and never breaks the roll or its cleanup", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const env = setup({ box: scalableBox({ updateScale: () => {
    throw new Error("scale");
  } }) });
  const res = await animateRoll3D(ROLL, { stageElement: stage(env.popup), requireConfinement: true });
  assert.deepEqual(res, { played: true, timedOut: false, confined: true });
  assert.equal(env.calls.updateScale.length, 2);
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(env.calls.resizePlayArea, 1);
  assert.equal(releaseDsnConfinement(), false);
});

test("overlapping leases keep the first snapshot and re-apply the remaining lease's scale", async () => {
  const pending = pendingShows();
  const env = setup({ box: scalableBox({ scale: 100, autoscale: false }), show: pending.show });
  const a = animateRoll3D(ROLL, { stageElement: stage(env.popup, BIG), owner: "A" });
  const b = animateRoll3D(ROLL, { stageElement: stage(env.popup, SMALL), owner: "B" });
  await tick();
  assert.deepEqual(env.calls.updateScale, [[39, false], [22, false]]);

  pending.queue[1].resolve(true);
  await b;
  assert.deepEqual(env.calls.updateScale.at(-1), [39, false]);
  assert.equal(env.calls.resizePlayArea, 0);

  pending.queue[0].resolve(true);
  await a;
  assert.deepEqual(env.calls.updateScale.at(-1), [100, false]);
  assert.deepEqual(env.dice3d.box.diceScene.config, { scale: 100, autoscale: false });
  assert.equal(env.calls.resizePlayArea, 1);
});

test("updateDsnConfinement recomputes the scale and hands a replaced box back its own scale", async () => {
  const pending = pendingShows();
  const env = setup({ box: scalableBox({ scale: 100, autoscale: false }), show: pending.show });
  const oldBox = env.dice3d.box;
  const stageEl = stage(env.popup, SMALL);
  const roll = animateRoll3D(ROLL, { stageElement: stageEl, popupElement: env.popup, owner: "A" });
  await tick();
  assert.deepEqual(env.calls.updateScale, [[22, false]]);

  stageEl.rect = BIG;
  assert.equal(updateDsnConfinement("A", stageEl, env.popup), true);
  assert.deepEqual(env.calls.updateScale.at(-1), [39, false]);

  const fresh = { updateBoundaries: [] };
  env.dice3d.box = scalableBox({ scale: 50, autoscale: false })(fresh);
  assert.equal(updateDsnConfinement("A", stageEl, env.popup), true);
  assert.deepEqual(env.calls.updateScale.at(-1), [100, false]);
  assert.deepEqual(oldBox.diceScene.config, { scale: 100, autoscale: false });
  assert.deepEqual(fresh.updateScale, [[22, false]]);

  pending.queue[0].resolve(true);
  await roll;
  assert.deepEqual(fresh.updateScale.at(-1), [50, false]);
  assert.equal(env.calls.resizePlayArea, 1);
});
