/**
 * The review-verdict marker (PAN-3917 follow-up, #3853).
 *
 * `pr-review-verdict` posts it when the forge refuses a review; `pr-facts`
 * reads it back under its trust rules and re-exports these names.
 * Pure: no IO, no imports.
 */

/**
 * The machine marker a verdict comment carries when the forge refuses a review.
 *
 * GitHub will not let an account approve or request changes on its own pull
 * request, so on a single-account install every `gh pr review` is rejected and
 * `reviewDecision` stays empty forever. `pr-review-verdict` then posts the
 * verdict as a PR comment whose first line is this marker, and the GitHub
 * branch of `pr-facts` reads it back. A real forge review decision always wins.
 */
export type MarkerVerdict = 'APPROVED' | 'CHANGES_REQUESTED';

/**
 * #3853: the marker names the commit it judged (`sha=`), the way the UAT
 * marker does, so a reader can tie an approval to the exact head.
 */
export function formatVerdictMarker(verdict: MarkerVerdict, sha?: string | null): string {
  return `<!-- overdeck-verdict: ${verdict}${sha ? ` sha=${sha.toLowerCase()}` : ''} -->`;
}

const VERDICT_MARKER_RE = /^[ \t]*<!--[ \t]*overdeck-verdict:[ \t]*(APPROVED|CHANGES_REQUESTED)(?:[ \t]+sha=([0-9a-f]{7,40}))?[ \t]*-->[ \t]*(?:\r?\n|$)/i;

/** The verdict a comment body declares as its whole first line, or null. */
export function parseVerdictMarker(body: string | null | undefined): MarkerVerdict | null {
  return parseVerdictMarkerWithSha(body)?.verdict ?? null;
}

/** The verdict and the commit it names (null for a marker without `sha=`). */
export function parseVerdictMarkerWithSha(
  body: string | null | undefined,
): { verdict: MarkerVerdict; sha: string | null } | null {
  const match = body?.match(VERDICT_MARKER_RE);
  return match
    ? { verdict: match[1].toUpperCase() as MarkerVerdict, sha: match[2]?.toLowerCase() ?? null }
    : null;
}
