import { MODULE_ID, SETTINGS } from "./constants.mjs";

/**
 * Procedural SFX for the Fatecast popup (Web Audio API, zero assets).
 * Every entry point is fire-and-forget: nothing here throws or returns a promise
 * that callers could accidentally await before committing state transitions.
 */

export const SFX_CUES = Object.freeze([
  "open",
  "roll",
  "tick",
  "success",
  "failure",
  "nat20",
  "nat1",
  "recorded",
  "helpLock",
]);

const CUE_SET = new Set(SFX_CUES);
const DEFAULT_VOLUME = 0.6;
const RESUME_GRACE_MS = 250;
const VOICE_FALLBACK_MS = 6000;
const FILE_FALLBACK_MS = 1500;

let context = null;
let master = null;
let noiseBuffer = null;

function getContext() {
  if (context) return context;
  const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!Ctor) return null;
  try {
    context = new Ctor();
    master = context.createGain();
    master.gain.value = 1;
    master.connect(context.destination);
  } catch {
    context = null;
    master = null;
  }
  return context;
}

/** Attempts to resume a suspended context; resolves `true` only if it is running afterwards. */
function resumeContext(ctx) {
  if (!ctx) return Promise.resolve(false);
  if (ctx.state === "running") return Promise.resolve(true);
  try {
    // Autoplay policies may reject or never settle resume() outside a user gesture.
    const attempt = Promise.resolve(ctx.resume?.()).then(
      () => ctx.state === "running",
      () => false,
    );
    const grace = new Promise((resolve) => setTimeout(() => resolve(false), RESUME_GRACE_MS));
    return Promise.race([attempt, grace]);
  } catch {
    return Promise.resolve(false);
  }
}

/** Creates/resumes the shared AudioContext. Call from a user gesture when possible. */
export function unlockAudio() {
  try {
    resumeContext(getContext()).catch(() => {});
  } catch {
    // never throw
  }
}

export function isAudioMuted() {
  try {
    const settings = globalThis.game?.settings;
    if (!settings?.get) return false;
    return Boolean(settings.get(MODULE_ID, SETTINGS.MUTE_AUDIO));
  } catch {
    return false;
  }
}

function interfaceVolume() {
  try {
    const value = globalThis.game?.settings?.get?.("core", "globalInterfaceVolume");
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
  } catch {
    return 1;
  }
}

function getNoiseBuffer(ctx) {
  if (noiseBuffer && noiseBuffer.sampleRate === ctx.sampleRate) return noiseBuffer;
  const length = Math.floor(ctx.sampleRate * 1);
  noiseBuffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = noiseBuffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
  return noiseBuffer;
}

const voices = new WeakMap();

function disconnectAll(nodes) {
  for (const node of nodes) {
    try {
      node.disconnect();
    } catch {
      // already disconnected
    }
  }
}

/** Disconnects a source's graph when it ends, and the cue bus once its last source ends. */
function track(out, source, nodes) {
  const voice = voices.get(out);
  if (voice) voice.active += 1;
  source.onended = () => {
    source.onended = null;
    disconnectAll(nodes);
    if (voice && --voice.active <= 0) {
      clearTimeout(voice.fallback);
      disconnectAll([out]);
      voices.delete(out);
    }
  };
}

function envelope(param, start, peak, attack, duration) {
  param.setValueAtTime(0.0001, start);
  param.exponentialRampToValueAtTime(Math.max(peak, 0.0002), start + Math.max(attack, 0.001));
  param.exponentialRampToValueAtTime(0.0001, start + Math.max(duration, attack + 0.01));
}

function tone(ctx, out, { freq, start, duration, type = "sine", gain = 0.2, attack = 0.006, endFreq = null, detune = 0 }) {
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, start + duration);
  osc.detune.value = detune;
  envelope(amp.gain, start, gain, attack, duration);
  osc.connect(amp);
  amp.connect(out);
  track(out, osc, [osc, amp]);
  osc.start(start);
  osc.stop(start + duration + 0.05);
}

function noise(ctx, out, { start, duration, gain = 0.15, filter = "bandpass", freq = 2000, q = 1, attack = 0.002 }) {
  const src = ctx.createBufferSource();
  src.buffer = getNoiseBuffer(ctx);
  const biquad = ctx.createBiquadFilter();
  biquad.type = filter;
  biquad.frequency.value = freq;
  biquad.Q.value = q;
  const amp = ctx.createGain();
  envelope(amp.gain, start, gain, attack, duration);
  src.connect(biquad);
  biquad.connect(amp);
  amp.connect(out);
  track(out, src, [src, biquad, amp]);
  src.start(start, Math.random() * 0.5);
  src.stop(start + duration + 0.05);
}

const SYNTHS = {
  open(ctx, out, t) {
    noise(ctx, out, { start: t, duration: 0.35, gain: 0.05, freq: 2600, q: 0.7, attack: 0.08 });
    tone(ctx, out, { freq: 523.25, start: t + 0.02, duration: 1.2, gain: 0.12, attack: 0.02 });
    tone(ctx, out, { freq: 783.99, start: t + 0.1, duration: 1.3, gain: 0.09, attack: 0.02 });
    tone(ctx, out, { freq: 1567.98, start: t + 0.1, duration: 0.9, gain: 0.025, type: "triangle" });
  },
  roll(ctx, out, t) {
    const clicks = 6 + Math.floor(Math.random() * 3);
    for (let i = 0; i < clicks; i++) {
      const at = t + i * 0.035 + Math.random() * 0.02;
      noise(ctx, out, { start: at, duration: 0.045, gain: 0.22 - i * 0.02, filter: "highpass", freq: 2200 + Math.random() * 1800, q: 2 });
      tone(ctx, out, { freq: 900 + Math.random() * 700, start: at, duration: 0.04, gain: 0.03, type: "triangle" });
    }
  },
  tick(ctx, out, t, { stepIndex = 0 } = {}) {
    const step = Math.max(0, Math.min(12, Number(stepIndex) || 0));
    const freq = 659.25 * 2 ** ((step * 3) / 12);
    tone(ctx, out, { freq, start: t, duration: 0.18, gain: 0.12, type: "triangle" });
    tone(ctx, out, { freq: freq * 2, start: t, duration: 0.1, gain: 0.03 });
  },
  success(ctx, out, t) {
    for (const [i, freq] of [392, 493.88, 587.33].entries()) {
      tone(ctx, out, { freq, start: t + i * 0.03, duration: 1.4, gain: 0.1, attack: 0.03 });
      tone(ctx, out, { freq, start: t + i * 0.03, duration: 1.1, gain: 0.03, type: "triangle", detune: 6 });
    }
    tone(ctx, out, { freq: 196, start: t, duration: 1.2, gain: 0.08, attack: 0.04 });
  },
  failure(ctx, out, t) {
    tone(ctx, out, { freq: 110, endFreq: 48, start: t, duration: 0.5, gain: 0.3, attack: 0.004 });
    noise(ctx, out, { start: t, duration: 0.25, gain: 0.12, filter: "lowpass", freq: 320, q: 0.8 });
    tone(ctx, out, { freq: 146.83, start: t + 0.05, duration: 0.7, gain: 0.04, type: "triangle" });
  },
  nat20(ctx, out, t) {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      tone(ctx, out, { freq, start: t + i * 0.09, duration: 0.5, gain: 0.11, type: "triangle" });
    });
    const chordAt = t + notes.length * 0.09;
    for (const freq of [523.25, 659.25, 783.99, 1046.5]) {
      tone(ctx, out, { freq, start: chordAt, duration: 1.6, gain: 0.07, attack: 0.02 });
    }
    noise(ctx, out, { start: chordAt, duration: 0.8, gain: 0.03, filter: "highpass", freq: 6000, attack: 0.05 });
  },
  nat1(ctx, out, t) {
    tone(ctx, out, { freq: 110, start: t, duration: 1.2, gain: 0.08, type: "sawtooth", attack: 0.01 });
    tone(ctx, out, { freq: 116.54, start: t, duration: 1.2, gain: 0.07, type: "sawtooth", attack: 0.01 });
    tone(ctx, out, { freq: 155.56, endFreq: 140, start: t + 0.08, duration: 1, gain: 0.06, type: "square" });
    tone(ctx, out, { freq: 70, endFreq: 40, start: t, duration: 0.6, gain: 0.25 });
  },
  recorded(ctx, out, t) {
    noise(ctx, out, { start: t, duration: 0.06, gain: 0.12, freq: 1200, q: 4 });
    tone(ctx, out, { freq: 440, start: t + 0.01, duration: 0.45, gain: 0.08, type: "triangle" });
    tone(ctx, out, { freq: 659.25, start: t + 0.08, duration: 0.5, gain: 0.05 });
  },
  helpLock(ctx, out, t) {
    noise(ctx, out, { start: t, duration: 0.05, gain: 0.18, filter: "highpass", freq: 3500, q: 1.5 });
    tone(ctx, out, { freq: 1318.5, start: t, duration: 0.25, gain: 0.05, type: "square" });
    tone(ctx, out, { freq: 1760, start: t + 0.06, duration: 0.45, gain: 0.07, type: "triangle" });
    tone(ctx, out, { freq: 2637, start: t + 0.06, duration: 0.3, gain: 0.03, detune: 12 });
  },
};

function overrideSrc(cue, options) {
  if (typeof options.src === "string" && options.src) return options.src;
  const configured = globalThis.CONFIG?.[MODULE_ID]?.sfx?.[cue];
  return typeof configured === "string" && configured ? configured : null;
}

function playSynth(cue, volume, opts) {
  const ctx = getContext();
  if (!ctx || !master || ctx.state === "closed") return false;
  const schedule = () => {
    try {
      const out = ctx.createGain();
      out.gain.value = volume;
      out.connect(master);
      const voice = { active: 0, fallback: null };
      voices.set(out, voice);
      SYNTHS[cue](ctx, out, ctx.currentTime + 0.02, opts);
      voice.fallback = setTimeout(() => {
        disconnectAll([out]);
        voices.delete(out);
      }, VOICE_FALLBACK_MS);
    } catch {
      // never throw
    }
  };
  if (ctx.state === "running") {
    schedule();
    return true;
  }
  // Never queue cues on a context that stays suspended: they would fire late as ghost sounds.
  resumeContext(ctx)
    .then((running) => {
      if (running) schedule();
    })
    .catch(() => {});
  return true;
}

function playFile(src, volume, onFailure) {
  try {
    const helper = globalThis.foundry?.audio?.AudioHelper;
    if (!helper?.play) return false;
    const result = helper.play({ src, volume, autoplay: true, loop: false }, false);
    Promise.resolve(result).then(
      (sound) => {
        if (!sound) onFailure();
      },
      () => onFailure(),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Plays a Fatecast cue. Options: `volume` (0..1), `stepIndex` (tick pitch), `src` (file override).
 * File overrides fall back to the procedural synth if they fail (synchronously or asynchronously).
 * @returns {boolean} whether playback was scheduled (or deferred until a pending audio resume).
 */
export function playSfx(cue, options = {}) {
  try {
    if (!CUE_SET.has(cue) || isAudioMuted()) return false;
    const opts = options ?? {};
    const requested = Number.isFinite(opts.volume) ? opts.volume : DEFAULT_VOLUME;
    const volume = Math.max(0, Math.min(1, requested)) * interfaceVolume();
    if (volume <= 0) return false;

    const src = overrideSrc(cue, opts);
    const requestedAt = Date.now();
    const fallback = () => {
      // A late failure (slow 404) must not produce a delayed, out-of-context cue.
      if (Date.now() - requestedAt > FILE_FALLBACK_MS) return;
      try {
        playSynth(cue, volume, opts);
      } catch {
        // never throw
      }
    };
    if (src && playFile(src, volume, fallback)) return true;
    return playSynth(cue, volume, opts);
  } catch {
    return false;
  }
}
