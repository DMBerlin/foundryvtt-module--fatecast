// Minimal DOM for Chat reveal tests: class lists, datasets and `.class[data-attr]` selectors.

const camel = (attr) => attr.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

export class FakeElement {
  constructor(className = "", dataset = {}) {
    this.children = [];
    this.parent = null;
    this.dataset = { ...dataset };
    this.textContent = "";
    this.disabled = false;
    this.ownerDocument = { createElement: () => new FakeElement() };
    const classes = new Set(className.split(" ").filter(Boolean));
    this.classList = {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => ((force ?? !classes.has(c)) ? classes.add(c) : classes.delete(c), classes.has(c)),
    };
    Object.defineProperty(this, "className", {
      get: () => [...classes].join(" "),
      set: (v) => {
        classes.clear();
        for (const c of String(v).split(" ").filter(Boolean)) classes.add(c);
      },
    });
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
    return this;
  }
  appendChild(node) {
    node.parent = this;
    this.children.push(node);
    return node;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  matches(selector) {
    const match = /^(?:\.([\w-]+))?(?:\[data-([\w-]+)\])?$/.exec(selector);
    if (!match) throw new Error(`unsupported selector ${selector}`);
    const [, cls, attr] = match;
    if (cls && !this.classList.contains(cls)) return false;
    return !attr || camel(attr) in this.dataset;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (c.matches(selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** Card with one rolled row per `{ id, attemptKey?, take10? }` (or plain id). */
export function fakeCard(rows, { state = "active" } = {}) {
  const card = new FakeElement(`fatecast-chat-card fc-state-${state}`);
  for (const spec of rows) {
    const { id, attemptKey = null, take10 = false } = typeof spec === "string" ? { id: spec } : spec;
    const data = { participantId: id };
    if (attemptKey) data.attemptKey = attemptKey;
    if (take10) data.take10 = "true";
    const row = new FakeElement("fc-row fc-row--rolled", data);
    const result = new FakeElement("fc-row-result");
    result.append(new FakeElement("fc-total"), new FakeElement("fc-verdict"));
    card.appendChild(row.append(result));
  }
  return card;
}

/** Deterministic timers for RevealGate. */
export function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout: (id) => pending.delete(id),
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...pending].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
    get now() {
      return now;
    },
    get size() {
      return pending.size;
    },
  };
}
