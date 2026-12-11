import { MODULE_ID } from "../constants.mjs";
import { isDsnAvailable } from "./dsn-bridge.mjs";

/**
 * Live, clickable Dice So Nice! d20 shown on the hero altar while a roll is pending (BG3 style).
 * Purely decorative: it never rolls anything itself. Any missing piece (DSN off, no WebGL, a
 * throwing init/mesh step, reduced motion) resolves `ready` to `false` and leaves no DOM or
 * WebGL behind, so callers simply keep the native SVG d20.
 */

const DSN_ID = "dice-so-nice";
const RENDERER_KEY = "fatecast-preview";
const HOST_CLASS = "fc-hero__dsn-preview-host";
const LOG_PREFIX = `${MODULE_ID} | Dice So Nice! preview`;
const FALLBACK_SIZE = 220;
/** Share of the preview's height (or width, when narrower) the d20's bounding sphere fills. */
const FRAME_FILL = 0.65;
/** Camera tilt from straight above, so the die reads as a solid rather than a flat outline. */
const CAMERA_TILT = (25 * Math.PI) / 180;
const DEFAULT_FOV = 20;
/** Idle / hovered spin in rad/s, eased towards each other at SPEED_EASE per second. */
const IDLE_SPEED = 0.45;
const HOVER_SPEED = 2.4;
const SPEED_EASE = 5;
/** Floating bob: amplitude (fraction of the die radius) and period in seconds. */
const BOB_AMPLITUDE = 0.08;
const BOB_PERIOD = 3.2;
/** Longest step a single frame may advance (tab switches must not make the die jump). */
const MAX_FRAME_DT = 0.1;
/** DSN's `DiceScene.initialize()` has no reject path: a WebGL/HDR failure can leave it pending forever. */
const INIT_TIMEOUT_MS = 4000;
const ABORTED = Symbol("aborted");

/**
 * Every preview shares DSN's `fatecast-preview` renderer (and its single canvas), so only one
 * preview may own it at a time: a new mount supersedes the previous one.
 * @type {{renderer(): object|null, reclaim(renderer: object): void, supersede(): void} | null}
 */
let activeOwner = null;

const requestFrame = (callback) =>
  typeof globalThis.requestAnimationFrame === "function"
    ? globalThis.requestAnimationFrame(callback)
    : setTimeout(() => callback(globalThis.performance?.now?.() ?? Date.now()), 16);

const cancelFrame = (id) => {
  if (typeof globalThis.cancelAnimationFrame === "function") globalThis.cancelAnimationFrame(id);
  else clearTimeout(id);
};

/** Detached copy, so DSN can never mutate a user's in-memory flags. */
function cloneAppearance(flag) {
  try {
    return globalThis.structuredClone(flag);
  } catch {
    try {
      return JSON.parse(JSON.stringify(flag));
    } catch {
      return { ...flag };
    }
  }
}

function contrastColorFor(hex) {
  const clean = String(hex ?? "").replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(clean)) return "#FFFFFF";
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 128 ? "#000000" : "#FFFFFF";
}

function defaultGlobalAppearance(user) {
  const rawColor = user?.color?.toString?.() ?? (typeof user?.color === "string" ? user.color : null);
  const diceColor = rawColor && /^#[0-9a-f]{6}$/i.test(rawColor) ? rawColor : "#000000";
  return {
    labelColor: contrastColorFor(diceColor),
    diceColor,
    outlineColor: diceColor,
    edgeColor: diceColor,
    texture: "none",
    material: "auto",
    font: "auto",
    colorset: "custom",
    system: "standard",
  };
}

/**
 * The target user's saved appearance merged over DSN's per-user defaults (using `user.color`
 * when no custom preset is saved). Only an omitted or unknown `userId` falls back to the viewer.
 */
function appearanceFor(userId) {
  const game = globalThis.game;
  const target = userId ? (game?.users?.get?.(userId) ?? null) : null;
  const user = target ?? game?.user ?? null;
  const defaults = { global: defaultGlobalAppearance(user) };
  const flag = user?.getFlag?.(DSN_ID, "appearance");
  if (!flag || typeof flag !== "object") return defaults;
  const saved = cloneAppearance(flag);
  const merged = { ...saved, global: { ...defaults.global, ...(saved.global && typeof saved.global === "object" ? saved.global : {}) } };
  delete merged.dimensions;
  return merged;
}

function maxScaleOf(object) {
  const s = object?.scale;
  const value = Math.max(Math.abs(s?.x ?? 1), Math.abs(s?.y ?? 1), Math.abs(s?.z ?? 1));
  return Number.isFinite(value) && value > 0 ? value : 1;
}

function sphereRadiusOf(geometry) {
  if (!geometry) return 0;
  if (!geometry.boundingSphere && typeof geometry.computeBoundingSphere === "function") geometry.computeBoundingSphere();
  const sphere = geometry.boundingSphere;
  if (!(sphere?.radius > 0)) return 0;
  const c = sphere.center;
  return sphere.radius + Math.hypot(c?.x ?? 0, c?.y ?? 0, c?.z ?? 0);
}

/** World-space radius of the die (model presets keep their geometry in child meshes). */
function meshRadius(mesh) {
  let radius = sphereRadiusOf(mesh.geometry);
  if (!(radius > 0) && typeof mesh.traverse === "function") {
    mesh.traverse((child) => {
      if (child !== mesh) radius = Math.max(radius, sphereRadiusOf(child.geometry) * maxScaleOf(child));
    });
  }
  return radius > 0 ? radius * maxScaleOf(mesh) : 0;
}

/** Centers the camera on the die so its bounding sphere fills ~65% of the preview. */
function frameCamera(camera, radius, width, height) {
  if (!camera) return;
  const aspect = width / height;
  const fov = Number.isFinite(camera.fov) && camera.fov > 0 ? camera.fov : DEFAULT_FOV;
  const halfTan = Math.tan((fov * Math.PI) / 360) * Math.min(1, aspect);
  if ("aspect" in camera) camera.aspect = aspect;
  if (radius > 0 && halfTan > 0) {
    const distance = radius / (FRAME_FILL * halfTan);
    camera.position?.set?.(0, distance * Math.cos(CAMERA_TILT), distance * Math.sin(CAMERA_TILT));
    camera.near = Math.max(distance / 100, distance - radius * 4);
    camera.far = distance + radius * 4;
  }
  camera.lookAt?.(0, 0, 0);
  camera.updateProjectionMatrix?.();
}

function measure(el) {
  let rect = null;
  try {
    rect = el.getBoundingClientRect?.() ?? null;
  } catch {
    rect = null;
  }
  const width = Math.round(rect?.width || el.clientWidth || 0);
  const height = Math.round(rect?.height || el.clientHeight || 0);
  return { width: width > 0 ? width : FALLBACK_SIZE, height: height > 0 ? height : FALLBACK_SIZE };
}

/**
 * Mounts a spinning 3D d20 (the target user's Dice So Nice! appearance) inside `containerEl`,
 * superseding any other live preview. `onFailure` fires once if a mounted preview dies at runtime
 * (a lost WebGL context or a throwing render); a mount that never got ready only resolves
 * `ready` to `false`.
 * @param {HTMLElement} containerEl
 * @param {{userId?: string|null, onClick?: (event: Event) => void, onFailure?: (error: unknown) => void,
 *   reducedMotion?: boolean, label?: string, initTimeoutMs?: number}} [options]
 * @returns {{ready: Promise<boolean>, setInteractive(value: boolean): void, setHidden(value: boolean): void,
 *   setHover(value: boolean): void, destroy(): void}}
 */
export function mountDsnPreview(
  containerEl,
  { userId = null, onClick = null, onFailure = null, reducedMotion = false, label = "", initTimeoutMs = INIT_TIMEOUT_MS } = {},
) {
  const state = {
    ended: false,
    failed: false,
    mounted: false,
    hidden: false,
    interactive: false,
    hovered: false,
    rafId: null,
    lastTime: null,
    elapsed: 0,
    speed: IDLE_SPEED,
    radius: 0,
    /** Live host element (null once detached). */
    host: null,
    /** This mount's own host, kept for identity checks after it is detached. */
    ownHost: null,
    renderers: null,
    diceScene: null,
    mesh: null,
    listeners: [],
    resizeObserver: null,
    lastWidth: 0,
    lastHeight: 0,
    contextCanvas: null,
    onContextLost: null,
    abortWaiters: new Set(),
    disposed: new Set(),
  };

  const ownCanvas = () => state.diceScene?.renderer?.domElement ?? null;

  const self = {
    renderer: () => (state.ended ? null : (state.diceScene?.renderer ?? null)),
    /** Takes the shared canvas back after a superseded mount's late DSN init moved it away. */
    reclaim(renderer) {
      const canvas = ownCanvas();
      if (state.ended || !state.host || state.diceScene?.renderer !== renderer || !canvas) return;
      if (canvas.parentNode !== state.host) state.host.appendChild(canvas);
    },
    supersede: () => end({ failed: false }),
  };

  const render = () => {
    const { diceScene } = state;
    const uniforms = globalThis.game?.dice3d?.uniforms;
    if (uniforms?.time) uniforms.time.value = (globalThis.performance?.now?.() ?? Date.now()) / 1000;
    // DSN's selective-bloom fragment shader paints non-emissive faces solid black when globalBloom > 0.5.
    const bloomUniform = uniforms?.globalBloom;
    const prevBloom = bloomUniform ? bloomUniform.value : undefined;
    if (bloomUniform) bloomUniform.value = 0;
    try {
      diceScene.renderer.render(diceScene.scene, diceScene.camera);
    } finally {
      if (bloomUniform) bloomUniform.value = prevBloom;
    }
  };

  const frame = (now) => {
    state.rafId = null;
    if (state.ended || state.hidden || !state.mounted) return;
    const dt = state.lastTime === null ? 0 : Math.min(MAX_FRAME_DT, Math.max(0, (now - state.lastTime) / 1000));
    state.lastTime = now;
    const target = state.hovered ? HOVER_SPEED : IDLE_SPEED;
    state.speed += (target - state.speed) * Math.min(1, dt * SPEED_EASE);
    state.elapsed += dt;
    const step = state.speed * dt;
    const { mesh } = state;
    mesh.rotation.y += step;
    mesh.rotation.x += step / 4;
    mesh.rotation.z += step / 10;
    mesh.position.y = state.radius * BOB_AMPLITUDE * Math.sin((2 * Math.PI * state.elapsed) / BOB_PERIOD);
    try {
      render();
    } catch (err) {
      fail(err);
      return;
    }
    state.rafId = requestFrame(frame);
  };

  const startLoop = () => {
    if (state.rafId !== null || state.ended || state.hidden || !state.mounted) return;
    state.lastTime = null;
    state.rafId = requestFrame(frame);
  };

  const stopLoop = () => {
    if (state.rafId !== null) cancelFrame(state.rafId);
    state.rafId = null;
  };

  const applyHostState = () => {
    const host = state.host;
    if (!host) return;
    host.hidden = state.hidden;
    host.classList?.toggle?.("is-interactive", state.interactive);
    host.classList?.toggle?.("is-hovered", state.hovered);
    if (host.style) {
      host.style.cursor = state.interactive ? "pointer" : "";
      host.style.pointerEvents = state.interactive ? "auto" : "none";
    }
    host.tabIndex = state.interactive ? 0 : -1;
    host.setAttribute?.("aria-disabled", state.interactive ? "false" : "true");
  };

  const activate = (event) => {
    if (state.ended || state.hidden || !state.interactive || !state.mounted) return;
    try {
      onClick?.(event);
    } catch (err) {
      console.error(`${LOG_PREFIX}: click handler failed`, err);
    }
  };

  const listen = (type, handler) => {
    state.host.addEventListener?.(type, handler);
    state.listeners.push([type, handler]);
  };

  /** Keeps renderer dimensions and camera aspect locked to the live CSS box on resize. */
  const syncSize = () => {
    if (state.ended || !state.host || !state.diceScene?.renderer || !state.diceScene?.camera) return;
    const { width, height } = measure(state.host);
    if (width === state.lastWidth && height === state.lastHeight) return;
    state.lastWidth = width;
    state.lastHeight = height;
    try {
      state.diceScene.renderer.setSize?.(width, height, false);
      frameCamera(state.diceScene.camera, state.radius, width, height);
      if (state.mounted && !state.hidden) render();
    } catch {
      // ignore transient layout errors
    }
  };

  /** Stops the loop and removes the host with its listeners. */
  const detachHost = () => {
    stopLoop();
    try {
      state.resizeObserver?.disconnect?.();
    } catch {
      // observer already gone
    }
    state.resizeObserver = null;
    const { host } = state;
    for (const [type, handler] of state.listeners) host?.removeEventListener?.(type, handler);
    state.listeners = [];
    state.mounted = false;
    state.host = null;
    try {
      host?.remove?.();
    } catch {
      // detached already
    }
  };

  const unbindContextLost = () => {
    const { contextCanvas, onContextLost } = state;
    state.contextCanvas = null;
    state.onContextLost = null;
    try {
      contextCanvas?.removeEventListener?.("webglcontextlost", onContextLost);
    } catch {
      // canvas already gone
    }
  };

  const dispose = (renderer) => {
    if (!renderer || state.disposed.has(renderer)) return;
    state.disposed.add(renderer);
    try {
      renderer.dispose?.();
    } catch {
      // context already lost
    }
  };

  const setCached = (renderer) => {
    const renderers = state.renderers;
    if (!renderers) return;
    try {
      if (renderer) renderers[RENDERER_KEY] = renderer;
      else if (RENDERER_KEY in renderers) delete renderers[RENDERER_KEY];
    } catch {
      // frozen registry
    }
  };

  /**
   * Releases what this mount owns, idempotently (it reruns when a pending DSN step settles late).
   * The shared renderer stays cached for the next mount unless this mount failed; the canvas is
   * only detached from this mount's own host, and a renderer the current owner uses is never
   * evicted or disposed.
   */
  const releaseResources = () => {
    const { diceScene, mesh } = state;
    try {
      if (mesh && diceScene?.scene) diceScene.scene.remove(mesh);
    } catch {
      // scene already gone
    }
    try {
      if (diceScene?.scene && diceScene.desk) diceScene.clearScene?.();
    } catch {
      // partially initialized scene
    }
    unbindContextLost();
    const renderer = diceScene?.renderer ?? null;
    const canvas = renderer?.domElement ?? null;
    try {
      if (canvas && state.ownHost && canvas.parentNode === state.ownHost) state.ownHost.removeChild(canvas);
    } catch {
      // detached already
    }
    const other = activeOwner && activeOwner !== self ? activeOwner : null;
    const otherRenderer = other?.renderer() ?? null;
    if (renderer && renderer === otherRenderer) {
      other.reclaim(renderer);
      return;
    }
    const cached = state.renderers?.[RENDERER_KEY] ?? null;
    // A second renderer (cold-cache race) must hand the cache back to the owner's renderer.
    const orphaned = Boolean(renderer && otherRenderer);
    if (!state.failed && !orphaned) return;
    if (renderer && cached === renderer) setCached(otherRenderer);
    else if (state.failed && !other && cached) {
      // A failed mount must not leave a possibly broken renderer for the next one.
      setCached(null);
      dispose(cached);
    }
    dispose(renderer);
  };

  /** Ends this mount for good (destroyed, superseded or failed); `false` when it already ended. */
  const end = ({ failed }) => {
    if (state.ended) return false;
    state.ended = true;
    state.failed = failed;
    if (activeOwner === self) activeOwner = null;
    for (const abort of [...state.abortWaiters]) abort();
    state.abortWaiters.clear();
    detachHost();
    releaseResources();
    return true;
  };

  /** Terminal runtime failure (lost WebGL context, throwing render): hands the altar back. */
  const fail = (err) => {
    if (state.ended) return;
    console.warn(`${LOG_PREFIX}: preview failed, falling back to the native d20`, err);
    end({ failed: true });
    try {
      onFailure?.(err);
    } catch (callbackErr) {
      console.error(`${LOG_PREFIX}: failure handler failed`, callbackErr);
    }
  };

  /** Settles with the step's value, `ABORTED` once this mount ends, or rejects after the timeout. */
  const bounded = (promise, step) =>
    new Promise((resolve, reject) => {
      const ms = Number.isFinite(initTimeoutMs) && initTimeoutMs >= 0 ? initTimeoutMs : INIT_TIMEOUT_MS;
      let timer = null;
      const finish = (settle, value) => {
        clearTimeout(timer);
        state.abortWaiters.delete(abort);
        settle(value);
      };
      const abort = () => finish(resolve, ABORTED);
      if (state.ended) return void resolve(ABORTED);
      state.abortWaiters.add(abort);
      timer = setTimeout(() => finish(reject, new Error(`${step} timed out after ${ms} ms`)), ms);
      promise.then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err),
      );
    });

  const start = async () => {
    if (!containerEl || reducedMotion || !isDsnAvailable()) return false;
    const dsn = globalThis.game?.dice3d;
    const DiceFactory = dsn?.DiceFactory;
    const DiceScene = dsn?.box?.diceScene?.constructor;
    if (!DiceFactory || typeof DiceFactory.create !== "function") return false;
    if (typeof DiceScene !== "function" || DiceScene === Object) return false;
    if (typeof DiceFactory.getAppearanceForDice !== "function") return false;
    state.renderers = dsn.dice3dRenderers ?? null;
    activeOwner?.supersede();
    activeOwner = self;
    try {
      const appearance = DiceFactory.getAppearanceForDice(appearanceFor(userId), "d20");
      const doc = containerEl.ownerDocument ?? globalThis.document;
      const host = doc.createElement("div");
      host.className = HOST_CLASS;
      if (label) host.setAttribute?.("aria-label", label);
      host.setAttribute?.("role", "button");
      state.host = host;
      state.ownHost = host;
      applyHostState();
      listen("pointerenter", () => {
        if (!state.interactive) return;
        state.hovered = true;
        applyHostState();
      });
      listen("pointerleave", () => {
        state.hovered = false;
        applyHostState();
      });
      listen("click", (event) => activate(event));
      listen("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault?.();
        activate(event);
      });
      containerEl.appendChild(host);

      const { width, height } = measure(containerEl);
      const diceScene = new DiceScene(host, DiceFactory, {
        rendererCacheKey: RENDERER_KEY,
        dimensions: { width, height },
        scale: 60,
        autoscale: false,
      });
      // Owned before awaiting, so destroy/timeout can clean up an in-flight or hung init.
      state.diceScene = diceScene;
      const initialized = new Promise((resolve) => resolve(diceScene.initialize()));
      const lateCleanup = () => {
        if (state.ended) releaseResources();
      };
      initialized.then(lateCleanup, lateCleanup);
      if ((await bounded(initialized, "initialize")) === ABORTED || state.ended) return false;

      const scopedTextureCache = diceScene.renderer?.scopedTextureCache;
      if (!scopedTextureCache) throw new Error("no texture cache");
      if (scopedTextureCache.textureCube && !diceScene.scene.environment) {
        diceScene.scene.environment = scopedTextureCache.textureCube;
      }

      const created = new Promise((resolve) => resolve(DiceFactory.create(scopedTextureCache, "d20", appearance)));
      created.catch(() => {});
      const mesh = await bounded(created, "create");
      if (mesh === ABORTED || state.ended) return false;
      if (!mesh) throw new Error("no d20 mesh");

      const modelScale = mesh.userData?.modelScale;
      if (Number.isFinite(modelScale) && modelScale > 0) mesh.scale?.multiplyScalar?.(modelScale);
      mesh.position.set(0, 0, 0);
      // The shadow desk sits at y = 0 and would slice through a centered die.
      if (diceScene.desk) diceScene.scene.remove(diceScene.desk);
      state.radius = meshRadius(mesh);
      state.lastWidth = width;
      state.lastHeight = height;
      diceScene.renderer?.setSize?.(width, height, false);
      frameCamera(diceScene.camera, state.radius, width, height);
      state.mesh = mesh;
      diceScene.scene.add(mesh);
      render();
      if (typeof globalThis.ResizeObserver === "function") {
        const ro = new globalThis.ResizeObserver(() => syncSize());
        ro.observe(host);
        state.resizeObserver = ro;
      }
      const canvas = ownCanvas();
      if (typeof canvas?.addEventListener === "function") {
        state.onContextLost = () => fail(new Error("WebGL context lost"));
        state.contextCanvas = canvas;
        canvas.addEventListener("webglcontextlost", state.onContextLost);
      }
      state.mounted = true;
      applyHostState();
      startLoop();
      return true;
    } catch (err) {
      if (!state.ended) console.warn(`${LOG_PREFIX}: falling back to the native d20`, err);
      end({ failed: true });
      return false;
    }
  };

  const ready = start().catch(() => false);

  return {
    ready,
    setInteractive(value) {
      state.interactive = Boolean(value) && !state.ended;
      if (!state.interactive) state.hovered = false;
      applyHostState();
    },
    setHidden(value) {
      state.hidden = Boolean(value);
      if (state.hidden) stopLoop();
      applyHostState();
      if (!state.hidden) startLoop();
    },
    setHover(value) {
      state.hovered = Boolean(value) && !state.ended;
      applyHostState();
    },
    destroy() {
      end({ failed: false });
    },
  };
}
