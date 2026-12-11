// Pure verdict rules for the Chat card. No Foundry globals, so it is covered by node:test.
import { PARTICIPANT_STATUS } from "./constants.mjs";

const finiteOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Verdict badge of a rendered row (`state === "rolled"`); a hidden DC only ever shows "Recorded". */
export function verdictFor(p, hiddenDc) {
  if (p?.state !== "rolled") return null;
  if (hiddenDc) return { label: "FATECAST.Verdict.Recorded", css: "recorded" };
  if (p.success === true) {
    return p.isNat20 && p.autoOutcome
      ? { label: "FATECAST.Verdict.CriticalSuccess", css: "crit-success" }
      : { label: "FATECAST.Verdict.Success", css: "success" };
  }
  if (p.success === false) {
    return p.isNat1 && p.autoOutcome
      ? { label: "FATECAST.Verdict.CriticalFailure", css: "crit-failure" }
      : { label: "FATECAST.Verdict.Failure", css: "failure" };
  }
  return null;
}

/**
 * GM-only overlay for a hidden-DC card: the real DC and each rolled participant's verdict and
 * margin, taken from a GM projection. It is applied to the GM's local DOM only and must never
 * be written into ChatMessage content or flags. Returns null when nothing is hidden.
 */
export function gmHiddenDcOverlay(gmView) {
  if (!gmView?.hiddenDc) return null;
  const participants = [];
  for (const p of gmView.participants ?? []) {
    if (p?.status === PARTICIPANT_STATUS.SKIPPED || finiteOrNull(p?.total) === null) continue;
    participants.push({
      id: p.id,
      verdict: verdictFor({ ...p, state: "rolled" }, false),
      margin: finiteOrNull(p.margin),
      isNat20: Boolean(p.isNat20),
      isNat1: Boolean(p.isNat1),
    });
  }
  return { dc: finiteOrNull(gmView.dc), participants };
}
