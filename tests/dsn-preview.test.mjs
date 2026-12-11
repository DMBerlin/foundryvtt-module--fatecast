import test from "node:test";
import assert from "node:assert/strict";
import { mountDsnPreview } from "../scripts/dice/dsn-preview.mjs";

/* ---------- minimal DOM ---------- */

class FakeClassList {
  #set = new Set();
  add(...names) {
    for (const name of names) this.#set.add(name);
  }
  remove(...names) {
    for (const name of names) this.#set.delete(name);
  }
  toggle(name, force) {
    const on = force ?? !this.#set.has(name);
    if (on) this.#set.add(name);
    else this.#set.delete(name);
    return on;
  }
  contains(name) {
    return this.#set.has(name);
  }
}

class FakeElement {
  constructor(tag = "div", rect = { width: 0, height: 0 }) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.classList = new FakeClassList();
    this.style = {};
    this.attributes = {};
    this.listeners = new Map();
    this.hidden = false;
    this.rect = rect;
    this.ownerDocument = globalThis.document;
  }
  set className(value) {
    this.classList = new FakeClassList();
    this.classList.add(...String(value).split(/\s+/).filter(Boolean));
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getBoundingClientRect() {
    return this.rect;
  }
  appendChild(child) {
    child.parentNode?.removeChild(child);
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }
  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }
  dispatchEvent(event) {
    for (const handler of this.listeners.get(event.type) ?? []) handler(event);
  }
  dispatch(type, init = {}) {
    const event = { type, defaultPrevented: false, preventDefault() {
      this.defaultPrevented = true;
    }, ...init };
    for (const handler of this.listeners.get(type) ?? []) handler(event);
    return event;
  }
  listenerCount() {
    return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);
  }
}

/* ---------- fake Dice So Nice! ---------- */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeVector(x = 0, y = 0, z = 0) {
  return {
    x,
    y,
    z,
    set(nx, ny, nz) {
      this.x = nx;
      this.y = ny;
      this.z = nz;
      return this;
    },
    multiplyScalar(k) {
      this.x *= k;
      this.y *= k;
      this.z *= k;
      return this;
    },
  };
}

function makeMesh({ radius = 1, modelScale } = {}) {
  return {
    geometry: { boundingSphere: { radius, center: { x: 0, y: 0, z: 0 } } },
    position: makeVector(5, 5, 5),
    rotation: { x: 0, y: 0, z: 0 },
    scale: makeVector(1, 1, 1),
    userData: modelScale === undefined ? {} : { modelScale },
  };
}

class FakeScene {
  children = [];
  add(obj) {
    this.children.push(obj);
  }
  remove(obj) {
    this.children = this.children.filter((c) => c !== obj);
  }
}

/**
 * Installs Foundry + DSN fakes. `hooks.initialize` / `hooks.create` may return promises to
 * control timing or throw to simulate failures.
 */
function setup({ dsnActive = true, flagEnabled = true, factory = true, diceScene = true, hooks = {}, users = {} } = {}) {
  const frames = new Map();
  let frameSeq = 0;
  const spies = { scenes: [], renders: 0, creates: [], appearances: [], disposed: [], clearScene: 0 };
  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
  globalThis.requestAnimationFrame = (cb) => {
    frameSeq += 1;
    frames.set(frameSeq, cb);
    return frameSeq;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);

  const dice3d = {
    showForRoll: async () => true,
    dice3dRenderers: { board: {} },
    uniforms: { time: { value: 0 } },
  };

  class FakeDiceScene {
    constructor(container, diceFactory, config) {
      this.container = container;
      this.dicefactory = diceFactory;
      this.config = config;
      spies.scenes.push(this);
    }
    async initialize() {
      await hooks.initialize?.(this);
      this.scene = new FakeScene();
      const key = this.config.rendererCacheKey;
      if (dice3d.dice3dRenderers[key]) this.renderer = dice3d.dice3dRenderers[key];
      else {
        this.renderer = {
          domElement: new FakeElement("canvas"),
          scopedTextureCache: { type: key },
          render: () => {
            spies.renders += 1;
            hooks.render?.();
          },
          dispose() {
            spies.disposed.push(this);
          },
        };
        await hooks.afterRenderer?.(this);
        dice3d.dice3dRenderers[key] = this.renderer;
      }
      this.container.appendChild(this.renderer.domElement);
      this.desk = { desk: true };
      this.scene.add(this.desk);
      this.camera = {
        fov: 20,
        aspect: 1,
        position: makeVector(0, 10, 0),
        lookAt: (...args) => {
          this.camera.lookedAt = args;
        },
        updateProjectionMatrix: () => {
          this.camera.updated = (this.camera.updated ?? 0) + 1;
        },
      };
    }
    clearScene() {
      spies.clearScene += 1;
      this.scene.children = [];
    }
  }

  if (factory) {
    dice3d.DiceFactory = {
      getAppearanceForDice(appearances, type) {
        spies.appearances.push([appearances, type]);
        return { colorset: "custom", system: "standard" };
      },
      async create(cache, type, appearance) {
        spies.creates.push([cache, type, appearance]);
        if (hooks.create) return hooks.create();
        return makeMesh();
      },
    };
  }
  dice3d.box = diceScene ? { diceScene: new FakeDiceScene(null, null, {}) } : {};
  spies.scenes.length = 0;

  const userMap = new Map(
    Object.entries(users).map(([id, appearance]) => [id, { id, getFlag: (scope, key) => (key === "appearance" ? appearance : undefined) }]),
  );
  globalThis.game = {
    modules: new Map([["dice-so-nice", { active: dsnActive }]]),
    users: userMap,
    user: { id: "me", getFlag: (scope, key) => (key === "settings" ? { enabled: flagEnabled } : users.me) },
    dice3d,
  };
  globalThis.foundry = {};
  const container = new FakeElement("div", { width: 300, height: 240 });
  const runFrames = (count, stepMs = 16) => {
    for (let i = 0; i < count; i++) {
      const [id, cb] = frames.entries().next().value ?? [];
      if (!cb) return;
      frames.delete(id);
      runFrames.now = (runFrames.now ?? 0) + stepMs;
      cb(runFrames.now);
    }
  };
  return { dice3d, spies, frames, container, runFrames };
}

const hostOf = (container) => container.children.find((c) => c.classList.contains("fc-hero__dsn-preview-host"));

/* ---------- graceful fallback ---------- */

const fallbackCases = [
  ["no container", {}, { container: null }],
  ["reduced motion", {}, { reducedMotion: true }],
  ["DSN inactive", { dsnActive: false }],
  ["DSN disabled for the user", { flagEnabled: false }],
  ["no DiceFactory", { factory: false }],
  ["no DiceScene", { diceScene: false }],
];
for (const [label, env, opts = {}] of fallbackCases) {
  test(`mountDsnPreview falls back without side effects: ${label}`, async () => {
    const ctx = setup(env);
    const container = "container" in opts ? opts.container : ctx.container;
    const preview = mountDsnPreview(container, { reducedMotion: Boolean(opts.reducedMotion) });
    assert.equal(await preview.ready, false);
    assert.equal(ctx.container.children.length, 0);
    assert.equal(ctx.spies.scenes.length, 0);
    assert.equal("fatecast-preview" in ctx.dice3d.dice3dRenderers, false);
    preview.setInteractive(true);
    preview.setHidden(false);
    preview.setHover(true);
    preview.destroy();
    preview.destroy();
  });
}

for (const [label, hooks] of [
  ["initialize throws", { afterRenderer: () => Promise.reject(new Error("webgl")) }],
  ["create throws", { create: () => Promise.reject(new Error("mesh")) }],
  ["create resolves no mesh", { create: async () => null }],
  ["the first render throws", { render: () => {
    throw new Error("context lost");
  } }],
]) {
  test(`mountDsnPreview recovers when ${label} without leaking the cached renderer`, async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const ctx = setup({ hooks });
    const preview = mountDsnPreview(ctx.container);
    assert.equal(await preview.ready, false);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(ctx.container.children.length, 0);
    assert.equal("fatecast-preview" in ctx.dice3d.dice3dRenderers, false);
    assert.ok(ctx.dice3d.dice3dRenderers.board, "other DSN renderers are untouched");
    assert.equal(ctx.frames.size, 0);
    const renderer = ctx.spies.scenes[0].renderer;
    if (renderer) {
      assert.deepEqual(ctx.spies.disposed, [renderer]);
      assert.equal(renderer.domElement.parentNode, null);
    }
    preview.destroy();
  });
}

/* ---------- mount & idle loop ---------- */

test("mountDsnPreview mounts the target user's d20, framed and centered, and spins it", async () => {
  const appearance = { global: { colorset: "fire" } };
  const ctx = setup({ users: { u2: appearance } });
  const preview = mountDsnPreview(ctx.container, { userId: "u2", label: "Roll" });
  assert.equal(await preview.ready, true);

  const host = hostOf(ctx.container);
  assert.ok(host);
  assert.equal(host.attributes["aria-label"], "Roll");
  const [scene] = ctx.spies.scenes;
  assert.equal(scene.container, host);
  assert.deepEqual(scene.config, { rendererCacheKey: "fatecast-preview", dimensions: { width: 300, height: 240 }, scale: 60, autoscale: false });
  assert.equal(ctx.spies.appearances[0][0].global.colorset, "fire");
  assert.equal(ctx.spies.appearances[0][1], "d20");
  assert.equal(ctx.spies.creates[0][0], scene.renderer.scopedTextureCache);
  assert.equal(ctx.spies.creates[0][1], "d20");
  assert.equal(scene.renderer.domElement.parentNode, host);

  const mesh = scene.scene.children.at(-1);
  assert.equal(scene.scene.children.includes(scene.desk), false);
  assert.deepEqual([mesh.position.x, mesh.position.y, mesh.position.z], [0, 0, 0]);
  const distance = 1 / (0.65 * Math.tan(Math.PI / 18));
  assert.ok(Math.abs(Math.hypot(scene.camera.position.x, scene.camera.position.y, scene.camera.position.z) - distance) < 1e-9);
  assert.deepEqual(scene.camera.lookedAt, [0, 0, 0]);
  assert.equal(scene.camera.aspect, 300 / 240);
  assert.ok(scene.camera.updated >= 1);
  assert.equal(ctx.spies.renders, 1);

  assert.equal(ctx.frames.size, 1);
  ctx.runFrames(10);
  assert.equal(ctx.frames.size, 1);
  assert.equal(ctx.spies.renders, 11);
  assert.ok(mesh.rotation.y > 0);
  preview.destroy();
});

test("mountDsnPreview falls back to the current user's appearance only for an unknown user, then to defaults", async () => {
  const mine = { global: { colorset: "ice" } };
  const ctx = setup({ users: { me: mine } });
  await mountDsnPreview(ctx.container, { userId: "ghost" }).ready;
  assert.equal(ctx.spies.appearances[0][0].global.colorset, "ice");
  await mountDsnPreview(ctx.container).ready;
  assert.equal(ctx.spies.appearances[1][0].global.colorset, "ice");

  const bare = setup();
  await mountDsnPreview(bare.container).ready;
  assert.equal(bare.spies.appearances[0][0].global.colorset, "custom");
  assert.equal(bare.spies.appearances[0][0].global.system, "standard");
});

test("a known user without a saved appearance gets their own color defaults, not the viewer's", async () => {
  const ctx = setup({ users: { me: { global: { colorset: "ice" } }, remote: undefined } });
  const remoteUser = globalThis.game.users.get("remote");
  remoteUser.color = "#6e22a3";
  const preview = mountDsnPreview(ctx.container, { userId: "remote" });
  assert.equal(await preview.ready, true);
  assert.equal(ctx.spies.appearances[0][0].global.colorset, "custom");
  assert.equal(ctx.spies.appearances[0][0].global.diceColor, "#6e22a3");
  assert.equal(ctx.spies.appearances[0][0].global.labelColor, "#FFFFFF");
  preview.destroy();
});

test("mountDsnPreview zeroes globalBloom during render and restores it afterward", async () => {
  const ctx = setup();
  ctx.dice3d.uniforms = { time: { value: 0 }, globalBloom: { value: 1 } };
  const seenBloomValues = [];
  const origMakeRenderer = ctx.spies;
  const preview = mountDsnPreview(ctx.container);
  assert.equal(await preview.ready, true);
  const [scene] = ctx.spies.scenes;
  const origRender = scene.renderer.render.bind(scene.renderer);
  scene.renderer.render = (...args) => {
    seenBloomValues.push(ctx.dice3d.uniforms.globalBloom.value);
    return origRender(...args);
  };
  ctx.runFrames(2);
  assert.deepEqual(seenBloomValues, [0, 0]);
  assert.equal(ctx.dice3d.uniforms.globalBloom.value, 1);
  preview.destroy();
});

test("the appearance handed to DSN is a copy: DSN cannot mutate the user's flags", async () => {
  const flags = { global: { colorset: "fire", nested: { a: 1 } } };
  const ctx = setup({ users: { u2: flags } });
  ctx.dice3d.DiceFactory.getAppearanceForDice = (appearances) => {
    appearances.global.colorset = "mutated";
    appearances.global.nested.a = 2;
    return { colorset: "custom" };
  };
  const preview = mountDsnPreview(ctx.container, { userId: "u2" });
  assert.equal(await preview.ready, true);
  assert.deepEqual(flags, { global: { colorset: "fire", nested: { a: 1 } } });
  preview.destroy();
});

test("hovering an interactive preview smoothly speeds up its spin", async () => {
  const ctx = setup();
  const preview = mountDsnPreview(ctx.container);
  await preview.ready;
  const mesh = ctx.spies.scenes[0].scene.children.at(-1);
  const host = hostOf(ctx.container);
  const stepOf = () => {
    const before = mesh.rotation.y;
    ctx.runFrames(1);
    return mesh.rotation.y - before;
  };
  ctx.runFrames(5);
  const idle = stepOf();

  host.dispatch("pointerenter");
  ctx.runFrames(5);
  assert.ok(Math.abs(stepOf() - idle) < 1e-9, "a non-interactive preview ignores hover");

  preview.setInteractive(true);
  host.dispatch("pointerenter");
  assert.equal(host.classList.contains("is-hovered"), true);
  const first = stepOf();
  ctx.runFrames(60);
  const boosted = stepOf();
  assert.ok(first > idle && boosted > first, "speed eases up");
  assert.ok(boosted > idle * 3);

  host.dispatch("pointerleave");
  ctx.runFrames(120);
  assert.ok(Math.abs(stepOf() - idle) < idle * 0.05);

  preview.setHover(true);
  ctx.runFrames(60);
  assert.ok(stepOf() > idle * 3);
  preview.destroy();
});

test("setInteractive gates clicks and keyboard activation", async () => {
  const clicks = [];
  const ctx = setup();
  const preview = mountDsnPreview(ctx.container, { onClick: (event) => clicks.push(event.type) });
  await preview.ready;
  const host = hostOf(ctx.container);

  host.dispatch("click");
  assert.deepEqual(clicks, []);
  assert.equal(host.style.pointerEvents, "none");
  assert.equal(host.tabIndex, -1);

  preview.setInteractive(true);
  assert.equal(host.style.cursor, "pointer");
  assert.equal(host.tabIndex, 0);
  assert.equal(host.classList.contains("is-interactive"), true);
  host.dispatch("click");
  const enter = host.dispatch("keydown", { key: "Enter" });
  host.dispatch("keydown", { key: " " });
  host.dispatch("keydown", { key: "a" });
  assert.deepEqual(clicks, ["click", "keydown", "keydown"]);
  assert.equal(enter.defaultPrevented, true);

  preview.setHidden(true);
  host.dispatch("click");
  preview.setHidden(false);
  preview.setInteractive(false);
  host.dispatch("click");
  assert.equal(clicks.length, 3);

  preview.setInteractive(true);
  preview.destroy();
  host.dispatch("click");
  assert.equal(clicks.length, 3);
});

test("setHidden pauses the loop immediately and resumes it", async () => {
  const ctx = setup();
  const preview = mountDsnPreview(ctx.container);
  await preview.ready;
  const host = hostOf(ctx.container);
  ctx.runFrames(3);
  const renders = ctx.spies.renders;

  preview.setHidden(true);
  assert.equal(host.hidden, true);
  assert.equal(ctx.frames.size, 0);
  ctx.runFrames(5);
  assert.equal(ctx.spies.renders, renders);

  preview.setHidden(false);
  assert.equal(host.hidden, false);
  assert.equal(ctx.frames.size, 1);
  preview.setHidden(false);
  assert.equal(ctx.frames.size, 1);
  ctx.runFrames(2);
  assert.equal(ctx.spies.renders, renders + 2);
  preview.destroy();
});

test("a preview hidden before it is ready stays paused until shown", async () => {
  const ctx = setup();
  const preview = mountDsnPreview(ctx.container);
  preview.setHidden(true);
  assert.equal(await preview.ready, true);
  assert.equal(hostOf(ctx.container).hidden, true);
  assert.equal(ctx.frames.size, 0);
  preview.setHidden(false);
  assert.equal(ctx.frames.size, 1);
  preview.destroy();
});

/* ---------- destroy ---------- */

test("destroy is idempotent and leaves no loop, listener, mesh or canvas behind", async () => {
  const ctx = setup();
  const preview = mountDsnPreview(ctx.container);
  await preview.ready;
  const host = hostOf(ctx.container);
  const [scene] = ctx.spies.scenes;
  const mesh = scene.scene.children.at(-1);
  const renderer = scene.renderer;

  preview.destroy();
  preview.destroy();
  assert.equal(ctx.frames.size, 0);
  assert.equal(host.listenerCount(), 0);
  assert.equal(host.parentNode, null);
  assert.equal(scene.scene.children.includes(mesh), false);
  assert.equal(renderer.domElement.parentNode, null);
  assert.equal(ctx.dice3d.dice3dRenderers["fatecast-preview"], renderer, "the renderer stays cached");
  assert.deepEqual(ctx.spies.disposed, []);
  preview.setHidden(false);
  preview.setInteractive(true);
  assert.equal(ctx.frames.size, 0);

  const again = mountDsnPreview(ctx.container);
  assert.equal(await again.ready, true);
  assert.equal(ctx.spies.scenes[1].renderer, renderer);
  again.destroy();
});

test("destroy while initialize is pending resolves ready false and never creates the mesh", async () => {
  const gate = deferred();
  const ctx = setup({ hooks: { initialize: () => gate.promise } });
  const preview = mountDsnPreview(ctx.container);
  await tick();
  preview.destroy();
  assert.equal(ctx.container.children.length, 0);
  assert.equal(await preview.ready, false);
  gate.resolve();
  await tick();
  assert.equal(ctx.spies.creates.length, 0);
  assert.equal(ctx.frames.size, 0);
  const renderer = ctx.dice3d.dice3dRenderers["fatecast-preview"];
  assert.ok(renderer, "a completed init keeps its renderer cached");
  assert.equal(renderer.domElement.parentNode, null);
  assert.deepEqual(ctx.spies.disposed, []);
});

test("destroy while the mesh is being created never adds it to the scene", async () => {
  const gate = deferred();
  const mesh = makeMesh();
  const ctx = setup({ hooks: { create: () => gate.promise } });
  const preview = mountDsnPreview(ctx.container);
  while (!ctx.spies.creates.length) await tick();
  preview.destroy();
  gate.resolve(mesh);
  assert.equal(await preview.ready, false);
  const [scene] = ctx.spies.scenes;
  assert.equal(scene.scene.children.includes(mesh), false);
  assert.equal(scene.renderer.domElement.parentNode, null);
  assert.equal(ctx.spies.renders, 0);
  assert.equal(ctx.frames.size, 0);
});

/* ---------- runtime failure ---------- */

function assertTerminalCleanup(ctx, preview, { host, renderer, failures }) {
  assert.equal(failures.length, 1);
  assert.equal(ctx.frames.size, 0);
  assert.equal(host.parentNode, null);
  assert.equal(host.listenerCount(), 0);
  assert.equal(renderer.domElement.parentNode, null);
  assert.equal(renderer.domElement.listenerCount(), 0);
  assert.equal("fatecast-preview" in ctx.dice3d.dice3dRenderers, false, "the failed renderer is evicted");
  assert.deepEqual(ctx.spies.disposed, [renderer]);
  preview.setHidden(true);
  preview.setHidden(false);
  assert.equal(ctx.frames.size, 0, "setHidden(false) never restarts a failed preview");
  preview.destroy();
  assert.equal(failures.length, 1);
}

test("a render failure mid-loop tears the preview down once and reports it", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let fail = false;
  const ctx = setup({ hooks: { render: () => {
    if (fail) throw new Error("context lost");
  } } });
  const failures = [];
  const preview = mountDsnPreview(ctx.container, { onFailure: (err) => failures.push(err) });
  assert.equal(await preview.ready, true);
  const host = hostOf(ctx.container);
  const renderer = ctx.spies.scenes[0].renderer;
  fail = true;
  ctx.runFrames(3);
  assert.equal(warn.mock.callCount(), 1);
  assertTerminalCleanup(ctx, preview, { host, renderer, failures });
});

test("webglcontextlost on the preview canvas tears the preview down and reports it", async (t) => {
  t.mock.method(console, "warn", () => {});
  const ctx = setup();
  const failures = [];
  const preview = mountDsnPreview(ctx.container, { onFailure: (err) => failures.push(err) });
  assert.equal(await preview.ready, true);
  const host = hostOf(ctx.container);
  const renderer = ctx.spies.scenes[0].renderer;
  assert.equal(renderer.domElement.listenerCount(), 1);
  renderer.domElement.dispatchEvent({ type: "webglcontextlost" });
  renderer.domElement.dispatchEvent({ type: "webglcontextlost" });
  assertTerminalCleanup(ctx, preview, { host, renderer, failures });
});

test("destroy removes the webglcontextlost listener without reporting a failure", async () => {
  const ctx = setup();
  const failures = [];
  const preview = mountDsnPreview(ctx.container, { onFailure: (err) => failures.push(err) });
  await preview.ready;
  const canvas = ctx.spies.scenes[0].renderer.domElement;
  preview.destroy();
  assert.equal(canvas.listenerCount(), 0);
  canvas.dispatchEvent({ type: "webglcontextlost" });
  assert.deepEqual(failures, []);
});

/* ---------- hung DSN steps ---------- */

test("a never-settling initialize times out, cleans up and resolves ready false", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const ctx = setup({ hooks: { initialize: () => new Promise(() => {}) } });
  const failures = [];
  const preview = mountDsnPreview(ctx.container, { initTimeoutMs: 5, onFailure: (err) => failures.push(err) });
  assert.equal(await preview.ready, false);
  assert.match(String(warn.mock.calls[0].arguments[1]), /initialize timed out/);
  assert.equal(ctx.container.children.length, 0);
  assert.equal(ctx.frames.size, 0);
  assert.equal(ctx.spies.creates.length, 0);
  assert.deepEqual(failures, [], "a mount that never got ready only resolves ready false");
  preview.destroy();
});

test("an initialize resolving after its timeout releases the renderer it created", async (t) => {
  t.mock.method(console, "warn", () => {});
  const gate = deferred();
  const ctx = setup({ hooks: { afterRenderer: () => gate.promise } });
  const preview = mountDsnPreview(ctx.container, { initTimeoutMs: 5 });
  assert.equal(await preview.ready, false);
  gate.resolve();
  await tick();
  const renderer = ctx.spies.scenes[0].renderer;
  assert.equal(renderer.domElement.parentNode, null);
  assert.equal("fatecast-preview" in ctx.dice3d.dice3dRenderers, false);
  assert.deepEqual(ctx.spies.disposed, [renderer]);
});

test("a never-settling mesh creation times out and leaves nothing behind", async (t) => {
  t.mock.method(console, "warn", () => {});
  const ctx = setup({ hooks: { create: () => new Promise(() => {}) } });
  const preview = mountDsnPreview(ctx.container, { initTimeoutMs: 5 });
  assert.equal(await preview.ready, false);
  assert.equal(ctx.container.children.length, 0);
  assert.equal("fatecast-preview" in ctx.dice3d.dice3dRenderers, false);
  assert.equal(ctx.frames.size, 0);
});

/* ---------- single owner of the shared renderer ---------- */

async function warmCache(ctx) {
  const warm = mountDsnPreview(ctx.container);
  assert.equal(await warm.ready, true);
  warm.destroy();
  return ctx.dice3d.dice3dRenderers["fatecast-preview"];
}

function assertRendering(ctx, preview, host, renderer) {
  assert.equal(renderer.domElement.parentNode, host);
  assert.equal(ctx.dice3d.dice3dRenderers["fatecast-preview"], renderer);
  const before = ctx.spies.renders;
  ctx.runFrames(3);
  assert.equal(ctx.spies.renders, before + 3);
  assert.equal(ctx.frames.size, 1);
}

test("warm cache: a newer mount supersedes one still initializing, whose late init cannot steal the canvas", async () => {
  const gate = deferred();
  const ctx = setup({ hooks: { initialize: (scene) => (scene === ctx.spies.scenes[1] ? gate.promise : undefined) } });
  const renderer = await warmCache(ctx);
  const a = mountDsnPreview(ctx.container);
  await tick();
  const b = mountDsnPreview(ctx.container);
  assert.equal(await a.ready, false, "the superseded mount gives up");
  assert.equal(await b.ready, true);
  const hostB = hostOf(ctx.container);

  gate.resolve();
  await tick();
  assertRendering(ctx, b, hostB, renderer);
  a.destroy();
  assertRendering(ctx, b, hostB, renderer);
  assert.deepEqual(ctx.spies.disposed, []);
  b.destroy();
});

test("warm cache: destroying a superseded active mount never detaches the newer mount's canvas", async () => {
  const ctx = setup();
  const renderer = await warmCache(ctx);
  const a = mountDsnPreview(ctx.container);
  assert.equal(await a.ready, true);
  const b = mountDsnPreview(ctx.container);
  assert.equal(await b.ready, true);
  const hostB = hostOf(ctx.container);
  assert.equal(ctx.container.children.length, 1, "the superseded host is gone");
  a.destroy();
  a.setHidden(false);
  assertRendering(ctx, b, hostB, renderer);
  b.destroy();
});

test("cold cache: an older mount finishing (or rejecting) after a newer one never evicts its renderer", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const outcome of ["resolve", "reject"]) {
    const gate = deferred();
    const ctx = setup({ hooks: { afterRenderer: (scene) => (scene === ctx.spies.scenes[0] ? gate.promise : undefined) } });
    const a = mountDsnPreview(ctx.container);
    await tick();
    const b = mountDsnPreview(ctx.container);
    assert.equal(await b.ready, true);
    assert.equal(await a.ready, false);
    const hostB = hostOf(ctx.container);
    const rendererA = ctx.spies.scenes[0].renderer;
    const rendererB = ctx.spies.scenes[1].renderer;
    assert.notEqual(rendererA, rendererB);

    if (outcome === "resolve") gate.resolve();
    else gate.reject(new Error("webgl"));
    await tick();
    a.destroy();
    assertRendering(ctx, b, hostB, rendererB);
    assert.equal(rendererA.domElement.parentNode, null, outcome);
    assert.deepEqual(ctx.spies.disposed, [rendererA], outcome);
    b.destroy();
  }
});
