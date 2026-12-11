// Single reduced-motion / Dice So Nice! policy for roll visuals. Pure module, covered by node:test.
// Used to predict whether a client animates a roll (Chat reveal holds) and by the Popup and the
// free-floating DSN fallback when they actually play it, so prediction and playback never disagree.

/**
 * - `dsn`: the 3D dice play (Dice So Nice! is the user's explicit opt-in, so it plays even with
 *   reduced motion; the Popup may still decline it at runtime when minimized or unconfinable).
 * - `native`: the Popup's own d20 tumbles (never with reduced motion).
 * - `popup`: a Popup reveal animates (3D dice or native tumble).
 * - `fallback`: a free-floating DSN roll animates.
 */
export function rollMotionPlan({ take10 = false, hasRoll = false, dsnAvailable = false, reducedMotion = false } = {}) {
  const dsn = !take10 && Boolean(hasRoll) && Boolean(dsnAvailable);
  const native = !take10 && !reducedMotion;
  return { dsn, native, popup: dsn || native, fallback: dsn };
}
