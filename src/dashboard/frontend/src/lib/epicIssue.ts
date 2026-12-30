/** An epic is a container: its child issues are built, and it is never started itself (PAN-8078). */
const EPIC_TITLE_RE = /^\s*\[EPIC\]/i;

/** PAN-6398 D-8: the cheap epic check, the `detectIsEpic` rule (label `epic` or an `[EPIC]` title prefix). */
export function isEpicIssue(title: string | undefined, labels: readonly string[] | undefined): boolean {
  return EPIC_TITLE_RE.test(title ?? '') || (labels ?? []).some((label) => label.toLowerCase() === 'epic');
}
