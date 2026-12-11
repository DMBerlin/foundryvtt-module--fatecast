// Fatecast — Extended Check tracker: a compact floating HUD (ApplicationV2) that follows a
// Teste Estendido, with a minimizable pill mode and GM-only stage controls.
//
// The view model (`buildExtendedTrackerContext`) is pure and the module is importable in Node:
// without `foundry` it falls back to a plain base class, so node:test covers it directly.
//
// i18n: only existing keys are referenced; the remaining strings use pt-BR fallbacks. Keys
// recommended for integration (add to every lang/*.json, then swap the fallbacks below):
//   FATECAST.Extended.Badge          -> Teste Estendido
//   FATECAST.Extended.Successes      -> Sucessos
//   FATECAST.Extended.Failures       -> Falhas
//   FATECAST.Extended.Summary        -> Sucessos {successes}/{target} · Falhas {failures}/{max}
//   FATECAST.Extended.History        -> Etapas
//   FATECAST.Extended.NoStages       -> Nenhuma etapa registrada.
//   FATECAST.Extended.Stage          -> Etapa {n}
//   FATECAST.Extended.InProgress     -> Em andamento
//   FATECAST.Extended.Succeeded      -> Teste estendido bem-sucedido!
//   FATECAST.Extended.Failed         -> Teste estendido fracassado.
//   FATECAST.Extended.Cancelled      -> Teste estendido cancelado.
//   FATECAST.Extended.NextStage      -> Próxima Etapa
//   FATECAST.Extended.Undo           -> Desfazer
//   FATECAST.Extended.Close          -> Encerrar
//   FATECAST.Extended.Expand         -> Expandir
//   FATECAST.Extended.HiddenSummary  -> Etapas: {stages} · CD Oculta
//   FATECAST.Extended.HiddenProgress -> Progresso oculto pelo Mestre · {stages} etapa(s) registrada(s)

import { MODULE_ID, SETTINGS, THEMES } from "../constants.mjs";
import { EXTENDED_STATUSES } from "../extended.mjs";

const api = globalThis.foundry?.applications?.api;
const BaseApplication = api?.ApplicationV2 && api?.HandlebarsApplicationMixin
  ? api.HandlebarsApplicationMixin(api.ApplicationV2)
  : class {};

const TRACKER_WIDTH = 320;
const PILL_WIDTH = 300;
/** Above this many pips per track (or when verdicts are hidden / in pill mode) progress is numeric. */
export const MAX_RENDERED_PIPS = 20;
const CALLBACK_KEYS = Object.freeze(["onRequestNextStage", "onUndoLastStage", "onCloseExtended"]);

/** [i18n key, pt-BR fallback]. Keys listed here already exist in lang/pt-BR.json. */
const TEXT = Object.freeze({
  badge: ["FATECAST.Modes.Extended", "Teste Estendido"],
  successes: ["FATECAST.Chat.Group.Passed", "Sucessos"],
  failures: ["FATECAST.Chat.Group.Failed", "Falhas"],
  success: ["FATECAST.Verdict.Success", "Sucesso"],
  failure: ["FATECAST.Verdict.Failure", "Falha"],
  skipped: ["FATECAST.Chat.Status.Skipped", "Pulado"],
  cancelled: ["FATECAST.Chat.Status.Cancelled", "Teste cancelado"],
  minimize: ["FATECAST.Popup.Minimize", "Minimizar"],
  restore: ["FATECAST.Popup.Restore", "Restaurar"],
  dcLabel: ["FATECAST.Chat.DC.Value", "CD {dc}"],
  dcHiddenGM: ["FATECAST.Chat.DC.HiddenValue", "CD {dc} (oculta)"],
  close: ["FATECAST.Chat.Controls.Close", "Encerrar teste"],
  history: [null, "Etapas"],
  noStages: [null, "Nenhuma etapa registrada."],
  inProgress: [null, "Em andamento"],
  succeeded: [null, "Teste estendido bem-sucedido!"],
  failed: [null, "Teste estendido fracassado."],
  nextStage: [null, "Próxima Etapa"],
  undo: [null, "Desfazer"],
  closeShort: [null, "Encerrar"],
  hiddenSummary: [null, "Etapas: {stages} · CD Oculta"],
  hiddenProgress: [null, "Progresso oculto pelo Mestre · {stages} etapa(s) registrada(s)"],
  recorded: [null, "Registrada"],
});

function defaultLocalize(key) {
  try {
    return globalThis.game?.i18n?.localize?.(key);
  } catch {
    return undefined;
  }
}

function text(id, localize, data = null) {
  const [key, fallback] = TEXT[id];
  let value = key ? localize(key) : undefined;
  if (typeof value !== "string" || value === "" || value === key) value = fallback;
  if (data) value = value.replace(/\{(\w+)\}/g, (match, name) => (name in data ? String(data[name]) : match));
  return value;
}

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const clampCount = (value, max) => Math.max(0, Math.min(Number.isInteger(value) ? value : 0, max));

function pips(filled, total) {
  return Array.from({ length: total }, (_, index) => ({ index: index + 1, filled: index < filled }));
}

function stageOutcome(evt, verdictsHidden) {
  if (evt?.skipped) return { outcome: "skipped", icon: "fa-forward" };
  if (verdictsHidden) return { outcome: "recorded", icon: "fa-circle-dot" };
  if (evt?.success === true) return { outcome: "success", icon: "fa-check" };
  if (evt?.success === false) return { outcome: "failure", icon: "fa-xmark" };
  return { outcome: "recorded", icon: "fa-circle-dot" };
}

/**
 * Pure view model for the tracker template. `state` must already be audience-projected; the DC is
 * shown only when present, and additionally never for a non-GM viewer of a hidden-DC check. When
 * verdicts are hidden (player + hidden DC), no counts, pips, per-stage verdicts or terminal
 * success / failure banner are exposed — even if an unprojected state slips through.
 */
export function buildExtendedTrackerContext(state, { isGM = false, minimized = false, localize = defaultLocalize } = {}) {
  if (!state || typeof state !== "object") return null;
  const verdictsHidden = state.verdictsHidden === true || (!isGM && Boolean(state.hiddenDc));
  const targetSuccesses = Number.isInteger(state.targetSuccesses) && state.targetSuccesses > 0 ? state.targetSuccesses : 1;
  const maxFailures = Number.isInteger(state.maxFailures) && state.maxFailures > 0 ? state.maxFailures : 1;
  const successes = verdictsHidden ? 0 : clampCount(state.successes, targetSuccesses);
  const failures = verdictsHidden ? 0 : clampCount(state.failures, maxFailures);
  let status = Object.values(EXTENDED_STATUSES).includes(state.status) ? state.status : EXTENDED_STATUSES.IN_PROGRESS;
  if (verdictsHidden && status !== EXTENDED_STATUSES.CANCELLED) status = EXTENDED_STATUSES.IN_PROGRESS;
  const terminal = status !== EXTENDED_STATUSES.IN_PROGRESS;
  const events = Array.isArray(state.events) ? state.events : [];
  const completedStages = events.filter((evt) => evt?.skipped !== true).length;
  const pill = Boolean(minimized);
  const useNumericProgress = verdictsHidden || pill || targetSuccesses > MAX_RENDERED_PIPS || maxFailures > MAX_RENDERED_PIPS;

  const dcValue = finite(state.dc);
  const showDc = dcValue !== null && (isGM || !state.hiddenDc);
  const dcBadge = showDc
    ? {
        value: dcValue,
        sealed: Boolean(state.hiddenDc),
        label: text(state.hiddenDc ? "dcHiddenGM" : "dcLabel", localize, { dc: dcValue }),
      }
    : null;

  const successesLabel = text("successes", localize);
  const failuresLabel = text("failures", localize);
  const summary = verdictsHidden
    ? text("hiddenSummary", localize, { stages: completedStages })
    : `${successesLabel} ${successes}/${targetSuccesses} · ${failuresLabel} ${failures}/${maxFailures}`;

  const banners = {
    [EXTENDED_STATUSES.SUCCESS]: { kind: "success", icon: "fa-trophy", label: text("succeeded", localize) },
    [EXTENDED_STATUSES.FAILURE]: { kind: "failure", icon: "fa-skull", label: text("failed", localize) },
    [EXTENDED_STATUSES.CANCELLED]: { kind: "cancelled", icon: "fa-ban", label: text("cancelled", localize) },
  };
  const outcomeLabels = {
    success: text("success", localize),
    failure: text("failure", localize),
    skipped: text("skipped", localize),
    recorded: verdictsHidden ? text("recorded", localize) : "—",
  };

  const stages = events.map((evt, index) => {
    const { outcome, icon } = stageOutcome(evt, verdictsHidden);
    // Hidden verdicts hide the totals too: they would bracket the secret DC.
    const total = verdictsHidden ? null : finite(evt?.total);
    return {
      key: evt?.id ?? `stage-${index}`,
      number: index + 1,
      name: evt?.name || "—",
      label: evt?.label || evt?.skillKey || "",
      total: total === null ? "—" : total,
      outcome,
      icon,
      outcomeLabel: outcomeLabels[outcome],
    };
  });

  const percent = (value, max) => Math.round((value / max) * 100);
  const toggleLabel = text(pill ? "restore" : "minimize", localize);
  return {
    extendedId: state.extendedId ?? null,
    title: state.title || text("badge", localize),
    badgeLabel: text("badge", localize),
    status,
    terminal,
    statusLabel: terminal ? banners[status].label : text("inProgress", localize),
    minimized: pill,
    toggleLabel,
    toggleIcon: pill ? "fa-up-right-and-down-left-from-center" : "fa-down-left-and-up-right-to-center",
    summary,
    verdictsHidden,
    hiddenProgressLabel: verdictsHidden ? text("hiddenProgress", localize, { stages: completedStages }) : null,
    completedStages,
    useNumericProgress,
    dcBadge,
    successes: verdictsHidden ? null : successes,
    failures: verdictsHidden ? null : failures,
    targetSuccesses,
    maxFailures,
    successesLabel,
    failuresLabel,
    successCount: verdictsHidden ? null : `${successes}/${targetSuccesses}`,
    failureCount: verdictsHidden ? null : `${failures}/${maxFailures}`,
    successPercent: verdictsHidden ? 0 : percent(successes, targetSuccesses),
    failurePercent: verdictsHidden ? 0 : percent(failures, maxFailures),
    successPips: useNumericProgress ? [] : pips(successes, targetSuccesses),
    failurePips: useNumericProgress ? [] : pips(failures, maxFailures),
    historyLabel: text("history", localize),
    emptyLabel: text("noStages", localize),
    stages,
    hasStages: stages.length > 0,
    banner: terminal ? banners[status] : null,
    isGM: Boolean(isGM),
    controls: isGM
      ? {
          next: { label: text("nextStage", localize), disabled: terminal },
          undo: { label: text("undo", localize), disabled: !events.length || status === EXTENDED_STATUSES.CANCELLED },
          close: { label: text("closeShort", localize), title: text("close", localize), disabled: false },
        }
      : null,
  };
}

function safeTheme() {
  try {
    return globalThis.game?.settings?.get(MODULE_ID, SETTINGS.THEME);
  } catch {
    return undefined;
  }
}

function ensureStylesheet() {
  try {
    const href = `modules/${MODULE_ID}/styles/extended-tracker.css`;
    if (document.querySelector(`link[href$="${href}"]`)) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.appendChild(link);
  } catch {
    // styles are cosmetic
  }
}

function initialPosition() {
  const viewport = Number(globalThis.innerWidth);
  const left = Number.isFinite(viewport) && viewport > 0 ? Math.max(12, Math.round(viewport / 2 - TRACKER_WIDTH / 2)) : 120;
  return { width: TRACKER_WIDTH, height: "auto", top: 72, left };
}

export class FatecastExtendedTrackerApp extends BaseApplication {
  static DEFAULT_OPTIONS = {
    id: "fatecast-extended-tracker",
    classes: ["fatecast", "fatecast-extended-tracker", "fc-chromeless"],
    tag: "section",
    window: {
      title: "FATECAST.Modes.Extended",
      icon: "fa-solid fa-hourglass-half",
      resizable: false,
      minimizable: false,
    },
    position: { width: TRACKER_WIDTH, height: "auto" },
    actions: {
      toggleMinimize: FatecastExtendedTrackerApp.#onToggleMinimize,
      nextStage: FatecastExtendedTrackerApp.#onNextStage,
      undoStage: FatecastExtendedTrackerApp.#onUndoStage,
      closeExtended: FatecastExtendedTrackerApp.#onCloseExtended,
    },
  };

  static PARTS = {
    tracker: { template: `modules/${MODULE_ID}/templates/extended-tracker.hbs`, scrollable: [".fc-xt-stages"] },
  };

  /** Latest audience-projected extended state. */
  extendedState = null;
  isGM = false;
  callbacks = {};

  /** Pill mode (distinct from ApplicationV2#minimized, which must never be shadowed). */
  #pillMinimized = false;
  #positioned = false;
  #actionPending = false;
  #closing = false;
  #closed = false;
  #closingPromise = null;
  #renderListeners = null;
  #dragListeners = null;

  get isPillMinimized() {
    return this.#pillMinimized;
  }

  /** Whether a GM callback is in flight (further GM actions are ignored meanwhile). */
  get isActionPending() {
    return this.#actionPending;
  }

  get isClosing() {
    return this.#closing || this.#closed;
  }

  /**
   * Stores the new projected state; a different extended check starts expanded. Omitted
   * `callbacks` (undefined) keep the current ones for the same extended check.
   */
  applyState(projectedState, { isGM = false, callbacks } = {}) {
    const sameCheck = Boolean(projectedState?.extendedId) && this.extendedState?.extendedId === projectedState.extendedId;
    if (!sameCheck) this.#pillMinimized = false;
    this.extendedState = projectedState ? structuredClone(projectedState) : null;
    this.isGM = Boolean(isGM);
    if (callbacks !== undefined || !sameCheck) this.callbacks = callbacks ?? {};
  }

  buildContext() {
    return buildExtendedTrackerContext(this.extendedState, { isGM: this.isGM, minimized: this.#pillMinimized });
  }

  async _prepareContext(options) {
    const context = (await super._prepareContext?.(options)) ?? {};
    return Object.assign(context, this.buildContext() ?? {});
  }

  async _onRender(context, options) {
    await super._onRender?.(context, options);
    const el = this.element;
    if (!el) return;
    const native = safeTheme() === THEMES.NATIVE;
    el.classList.toggle("fatecast-theme-native", native);
    el.classList.toggle("fatecast-theme-dark-fantasy", !native);
    el.classList.toggle("is-minimized", this.#pillMinimized);
    this.#bindDragHandle();
  }

  /** In-flight `close()` teardown (null until closing starts). */
  get closingPromise() {
    return this.#closingPromise;
  }

  close(options) {
    if (this.#closingPromise) return this.#closingPromise;
    if (this.#closing || this.#closed) return Promise.resolve(this);
    this.#closing = true;
    this.#closingPromise = (async () => {
      try {
        return await super.close?.(options);
      } finally {
        this.#closed = true;
        this.#teardownListeners();
        if (tracker === this) tracker = null;
      }
    })();
    return this.#closingPromise;
  }

  _onClose(options) {
    this.#closed = true;
    this.#teardownListeners();
    super._onClose?.(options);
    if (tracker === this) tracker = null;
  }

  /** Renders the current state, sizing the window for the HUD or the pill. Inert once closing. */
  async refresh() {
    if (this.#closing || this.#closed) return this;
    const position = { width: this.#pillMinimized ? PILL_WIDTH : TRACKER_WIDTH, height: "auto" };
    if (!this.#positioned) {
      Object.assign(position, initialPosition(), { width: position.width });
      this.#positioned = true;
    }
    return this.render({ force: true, position });
  }

  async setPillMinimized(minimized) {
    if (this.#closing || this.#closed) return this;
    this.#pillMinimized = Boolean(minimized);
    return this.refresh();
  }

  async #invoke(name) {
    const callback = this.callbacks?.[name];
    if (this.#actionPending || this.#closing || this.#closed) return undefined;
    if (typeof callback !== "function" || !this.extendedState) return undefined;
    this.#actionPending = true;
    try {
      return await callback(structuredClone(this.extendedState));
    } catch (err) {
      reportError(err);
      return undefined;
    } finally {
      this.#actionPending = false;
    }
  }

  static #onToggleMinimize() {
    return this.setPillMinimized(!this.#pillMinimized);
  }

  static #onNextStage() {
    const ctx = this.buildContext();
    if (!ctx?.controls || ctx.controls.next.disabled) return undefined;
    return this.#invoke("onRequestNextStage");
  }

  static #onUndoStage() {
    const ctx = this.buildContext();
    if (!ctx?.controls || ctx.controls.undo.disabled) return undefined;
    return this.#invoke("onUndoLastStage");
  }

  static #onCloseExtended() {
    if (!this.buildContext()?.controls) return undefined;
    return this.#invoke("onCloseExtended");
  }

  #endDrag() {
    this.#dragListeners?.abort();
    this.#dragListeners = null;
  }

  #teardownListeners() {
    this.#endDrag();
    this.#renderListeners?.abort();
    this.#renderListeners = null;
  }

  /** Drags the chromeless window by its header / pill; listeners are re-bound on every render. */
  #bindDragHandle() {
    this.#teardownListeners();
    const handle = this.element?.querySelector?.("[data-fc-drag]");
    if (!handle || typeof AbortController !== "function") return;
    this.#renderListeners = new AbortController();
    handle.addEventListener(
      "pointerdown",
      (event) => {
        if (event.button !== 0 || event.target?.closest?.("button, a, input, select")) return;
        const { left, top } = this.position ?? {};
        if (!Number.isFinite(left) || !Number.isFinite(top)) return;
        event.preventDefault();
        this.#endDrag();
        const drag = new AbortController();
        this.#dragListeners = drag;
        const origin = { x: event.clientX, y: event.clientY, left, top };
        const move = (e) => this.setPosition?.({ left: origin.left + e.clientX - origin.x, top: origin.top + e.clientY - origin.y });
        const end = (e) => {
          if (drag.signal.aborted) return;
          try {
            if (handle.hasPointerCapture?.(e.pointerId)) handle.releasePointerCapture(e.pointerId);
          } catch {
            // capture already lost
          }
          handle.classList.remove("is-dragging");
          if (this.#dragListeners === drag) this.#dragListeners = null;
          drag.abort();
        };
        drag.signal.addEventListener("abort", () => handle.classList.remove("is-dragging"), { once: true });
        handle.setPointerCapture?.(event.pointerId);
        handle.classList.add("is-dragging");
        const opts = { signal: drag.signal };
        handle.addEventListener("pointermove", move, opts);
        handle.addEventListener("pointerup", end, opts);
        handle.addEventListener("pointercancel", end, opts);
        handle.addEventListener("lostpointercapture", end, opts);
      },
      { signal: this.#renderListeners.signal },
    );
  }
}

function reportError(err) {
  console.error(`${MODULE_ID} | extended tracker action failed`, err);
  try {
    globalThis.ui?.notifications?.error?.(String(err?.message ?? err));
  } catch {
    // notifications are best-effort
  }
}

/* -------------------------------------------- */
/*  Singleton                                   */
/* -------------------------------------------- */

let tracker = null;
let queue = Promise.resolve();

function enqueue(task) {
  const run = queue.then(task);
  queue = run.catch((err) => console.error(`${MODULE_ID} | extended tracker task failed`, err));
  return run;
}

/** Closes the singleton (only when it shows `extendedId`, if given); clears it after teardown. */
async function closeInternal(extendedId = null) {
  const current = tracker;
  if (!current) return false;
  if (extendedId != null && current.extendedState?.extendedId !== extendedId) return false;
  try {
    await current.close?.({ animate: false });
  } catch (err) {
    console.warn(`${MODULE_ID} | extended tracker close failed`, err);
  } finally {
    if (tracker === current) tracker = null;
  }
  return true;
}

function pickCallbacks(options) {
  if (!options || !CALLBACK_KEYS.some((key) => Object.hasOwn(options, key))) return undefined;
  return Object.fromEntries(CALLBACK_KEYS.filter((key) => typeof options[key] === "function").map((key) => [key, options[key]]));
}

/**
 * Creates or updates the singleton tracker with an audience-projected state (output of
 * `projectExtendedForAudience`). A null state closes it. `options` carries `isGM` (defaults to
 * `game.user.isGM`, else the current viewer of the same check) and the GM callbacks
 * `onRequestNextStage`, `onUndoLastStage`, `onCloseExtended`, each receiving a clone of the
 * displayed state. A state-only update of the same check keeps its callbacks.
 */
export function syncExtendedTracker(projectedState, options) {
  return enqueue(async () => {
    if (!projectedState?.extendedId) {
      await closeInternal();
      return null;
    }
    if (tracker?.isClosing) {
      // A direct close() may still be tearing down the same application id: wait for it.
      const closing = tracker;
      try {
        await closing.closingPromise;
      } catch (err) {
        console.warn(`${MODULE_ID} | extended tracker close failed`, err);
      }
      if (tracker === closing) tracker = null;
    }
    const sameCheck = tracker?.extendedState?.extendedId === projectedState.extendedId;
    let isGM = options?.isGM;
    if (isGM === undefined) {
      const user = globalThis.game?.user;
      isGM = user ? Boolean(user.isGM) : sameCheck && Boolean(tracker?.isGM);
    }
    if (!tracker) {
      ensureStylesheet();
      tracker = new FatecastExtendedTrackerApp();
    }
    tracker.applyState(projectedState, { isGM, callbacks: pickCallbacks(options) });
    await tracker.refresh();
    return tracker;
  });
}

/** Closes the tracker; with `{ extendedId }` only when it still shows that check. */
export function closeExtendedTracker(options = {}) {
  const extendedId = options?.extendedId ?? null;
  return enqueue(() => closeInternal(extendedId));
}

/** Current singleton (for integration / tests). */
export function getExtendedTracker() {
  return tracker;
}
