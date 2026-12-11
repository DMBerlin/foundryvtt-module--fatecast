// Pure verdict rules for the Chat card. No Foundry globals, so it is covered by node:test.
import { GROUP_CRITERIA, PARTICIPANT_STATUS } from "./constants.mjs";

export const CRITERION_LABELS = Object.freeze({
  [GROUP_CRITERIA.INDIVIDUAL]: "FATECAST.Chat.Group.Individual",
  [GROUP_CRITERIA.MAJORITY]: "FATECAST.Chat.Group.Majority",
  [GROUP_CRITERIA.ALL]: "FATECAST.Chat.Group.All",
});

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

/** Render model of a group summary (counts, criterion label and group verdict); null without one. */
export function groupSummaryView(summary, fallbackCriterion = null) {
  if (!summary || typeof summary !== "object") return null;
  const count = (value) => finiteOrNull(value) ?? 0;
  let verdict = null;
  if (summary.groupSuccess === true) verdict = { label: "FATECAST.Verdict.Success", css: "success" };
  else if (summary.groupSuccess === false) verdict = { label: "FATECAST.Verdict.Failure", css: "failure" };
  return {
    criterion: CRITERION_LABELS[summary.criterion ?? fallbackCriterion] ?? null,
    passed: count(summary.passed),
    failed: count(summary.failed),
    pending: count(summary.pending),
    verdict,
  };
}

/**
 * GM-only overlay for a hidden-DC card: the real DC, each rolled participant's verdict and
 * margin, and the secret group verdict, taken from a GM projection. It is applied to the GM's local DOM only and must never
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
  return {
    dc: finiteOrNull(gmView.dc),
    participants,
    groupSummary: groupSummaryView(gmView.groupSummary, gmView.groupCriterion),
  };
}
