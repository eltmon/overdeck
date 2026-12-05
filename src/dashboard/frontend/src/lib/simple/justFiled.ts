/**
 * PAN-6033 · Just filed — freshly created issues, one click from planning.
 * Shared by Simple and Advanced Home (moved out of SimpleHomePage.tsx).
 */
import type { SimpleIssueDerivation } from './derive';

export const JUST_FILED_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Not-started issues created within the last 24 hours, newest first, at most five. */
export function justFiled(derivations: SimpleIssueDerivation[], now = Date.now()): SimpleIssueDerivation[] {
  return derivations
    .filter((d) => {
      if (d.display.state !== 'not-started') return false;
      const t = Date.parse(d.issue.createdAt ?? '');
      return Number.isFinite(t) && now - t < JUST_FILED_WINDOW_MS;
    })
    .sort((a, b) => Date.parse(b.issue.createdAt ?? '') - Date.parse(a.issue.createdAt ?? ''))
    .slice(0, 5);
}
