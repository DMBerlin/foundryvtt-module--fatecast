/**
 * Native SVG/CSS d20 used whenever Dice So Nice! is unavailable, disabled, timed out,
 * or the participant chose Take 10. Purely visual: it never decides any result.
 */

const STATE_CLASSES = Object.freeze({
  idle: "",
  waiting: "is-waiting",
  rolling: "is-rolling",
  settled: "is-settled",
  nat20: "is-settled is-nat20",
  nat1: "is-settled is-nat1",
  take10: "is-settled is-take10",
});

// `is-settled`/`is-nat20`/`is-nat1` are static styling (safe to re-render); `is-landing` is only
// added by a live settle so the one-shot landing keyframes never replay on a template re-render.
const ALL_STATE_CLASSES = ["is-waiting", "is-rolling", "is-settled", "is-landing", "is-nat20", "is-nat1", "is-take10", "is-tick"];
const controllers = new WeakMap();

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function prefersReducedMotion() {
  try {
    return Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  } catch {
    return false;
  }
}

export function renderNativeD20Html({ value = "?", state = "idle", label = "" } = {}) {
  const classes = ["fc-d20", STATE_CLASSES[state] ?? ""].filter(Boolean).join(" ");
  const text = escapeHtml(value);
  const aria = escapeHtml(label || `d20: ${value}`);
  return `<span class="${classes}" data-fc-d20 role="img" aria-label="${aria}">
  <svg class="fc-d20__svg" viewBox="0 0 100 100" aria-hidden="true" focusable="false">
    <polygon class="fc-d20__hull" points="50,3 91,26.5 91,73.5 50,97 9,73.5 9,26.5"/>
    <g class="fc-d20__facets">
      <polygon class="fc-d20__f fc-d20__f--hi" points="50,3 9,26.5 50,21"/>
      <polygon class="fc-d20__f fc-d20__f--hi" points="50,3 91,26.5 50,21"/>
      <polygon class="fc-d20__f fc-d20__f--mid-hi" points="50,21 9,26.5 22.5,67"/>
      <polygon class="fc-d20__f fc-d20__f--mid-hi" points="50,21 91,26.5 77.5,67"/>
      <polygon class="fc-d20__f fc-d20__f--mid" points="9,26.5 9,73.5 22.5,67"/>
      <polygon class="fc-d20__f fc-d20__f--mid" points="91,26.5 91,73.5 77.5,67"/>
      <polygon class="fc-d20__f fc-d20__f--lo" points="9,73.5 22.5,67 50,97"/>
      <polygon class="fc-d20__f fc-d20__f--lo" points="91,73.5 77.5,67 50,97"/>
      <polygon class="fc-d20__f fc-d20__f--lo" points="22.5,67 77.5,67 50,97"/>
    </g>
    <polygon class="fc-d20__face" points="50,21 77.5,67 22.5,67"/>
    <g class="fc-d20__edges">
      <polyline points="9,26.5 50,21 91,26.5"/>
      <polyline points="50,3 50,21"/>
      <polyline points="9,26.5 22.5,67 9,73.5"/>
      <polyline points="91,26.5 77.5,67 91,73.5"/>
      <polyline points="22.5,67 50,97 77.5,67"/>
    </g>
    <polygon class="fc-d20__bevel" points="50,7.5 87,28.8 87,71.2 50,92.5 13,71.2 13,28.8"/>
    <polygon class="fc-d20__gloss" points="50,6 14,27 50,22"/>
    <text class="fc-d20__value" x="50" y="52" text-anchor="middle" dominant-baseline="central">${text}</text>
  </svg>${label ? `\n  <span class="fc-d20__label">${escapeHtml(label)}</span>` : ""}
</span>`;
}

function resolveDie(containerEl) {
  if (!containerEl) return null;
  if (containerEl.matches?.("[data-fc-d20]")) return containerEl;
  let die = containerEl.querySelector?.("[data-fc-d20]") ?? null;
  if (!die && containerEl.insertAdjacentHTML) {
    containerEl.insertAdjacentHTML("beforeend", renderNativeD20Html());
    die = containerEl.querySelector("[data-fc-d20]");
  }
  return die;
}

function cancel(die) {
  const ctrl = controllers.get(die);
  if (!ctrl) return;
  clearInterval(ctrl.interval);
  clearTimeout(ctrl.timeout);
  controllers.delete(die);
  ctrl.resolve();
}

function setValue(die, value) {
  const valueEl = die.querySelector(".fc-d20__value");
  if (valueEl) valueEl.textContent = String(value);
}

function setLabel(die, value) {
  die.setAttribute?.("aria-label", `d20: ${value}`);
}

/** Updates only the numeral (count-up cadence), optionally with a small "tick" pop. */
export function setNativeD20Value(containerEl, value, { pop = false } = {}) {
  try {
    const die = resolveDie(containerEl);
    if (!die) return;
    setValue(die, value);
    setLabel(die, value);
    if (pop) {
      die.classList.remove("is-tick");
      void die.offsetWidth;
      die.classList.add("is-tick");
    }
  } catch {
    // purely visual
  }
}

/**
 * Puts the die in an explicit state without tumbling (e.g. a calm wait while DSN plays,
 * or settling directly on the face DSN already showed).
 */
export function setNativeD20State(containerEl, { value = "?", state = "idle" } = {}) {
  try {
    const die = resolveDie(containerEl);
    if (!die) return;
    cancel(die);
    die.classList.remove(...ALL_STATE_CLASSES);
    const classes = (STATE_CLASSES[state] ?? "").split(" ").filter(Boolean);
    if (classes.includes("is-settled")) {
      void die.offsetWidth; // restart the landing keyframes
      classes.push("is-landing");
    }
    if (classes.length) die.classList.add(...classes);
    setValue(die, value);
    setLabel(die, value);
  } catch {
    // purely visual
  }
}

function settle(die, { natural, isNat20, isNat1, take10 }) {
  const value = take10 ? 10 : (natural ?? "?");
  setValue(die, value);
  setLabel(die, value);
  die.classList.remove(...ALL_STATE_CLASSES);
  void die.offsetWidth; // restart the landing keyframes
  die.classList.add("is-settled", "is-landing");
  if (take10) die.classList.add("is-take10");
  else if (isNat20) die.classList.add("is-nat20");
  else if (isNat1) die.classList.add("is-nat1");
}

/**
 * Tumbles the die, cycles faces, then settles on `natural`. Resolves when settled or when
 * `signal` aborts (timers are cleared and the die is left as-is); never rejects.
 */
export function animateNativeD20(containerEl, options = {}) {
  try {
    const { natural, isNat20 = false, isNat1 = false, take10 = false, durationMs = 1100, signal = null } =
      options ?? {};
    const die = resolveDie(containerEl);
    if (!die || signal?.aborted) return Promise.resolve();
    cancel(die);
    const final = { natural, isNat20, isNat1, take10 };

    if (take10 || prefersReducedMotion() || !(durationMs > 0)) {
      settle(die, final);
      return Promise.resolve();
    }

    die.classList.remove(...ALL_STATE_CLASSES);
    die.classList.add("is-rolling");
    return new Promise((resolve) => {
      const onAbort = () => cancel(die);
      const ctrl = {
        resolve: () => {
          signal?.removeEventListener?.("abort", onAbort);
          resolve();
        },
      };
      ctrl.interval = setInterval(() => setValue(die, 1 + Math.floor(Math.random() * 20)), 70);
      ctrl.timeout = setTimeout(() => {
        clearInterval(ctrl.interval);
        controllers.delete(die);
        try {
          settle(die, final);
        } finally {
          ctrl.resolve();
        }
      }, durationMs);
      controllers.set(die, ctrl);
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  } catch {
    return Promise.resolve();
  }
}
