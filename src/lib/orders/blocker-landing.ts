/**
 * PAN-8314: whether a merged ticket releases the tickets that build on it, and the words for one that does not yet.
 *
 * A blocker is satisfied when its ticket is closed, or when its landing is `landed`: a merged pull request finishes the
 * ticket, nothing else of it is open, and a green commit of main has the merge in it. The dashboard computes the landing
 * (`dashboard/server/services/blocker-landings.ts`); every other process asks it (`blocker-landing-source.ts`).
 * No landing means the closed rule: only the closed ticket satisfies.
 *
 * Pure and without Node imports, because the frontend imports it too.
 */
export type BlockerLanding =
  | { state: 'landed' }
  | { state: 'main-checking' | 'main-red' | 'main-unknown' }
  /** `why` names what is still open; it can name a branch or a pull request. */
  | { state: 'more-to-land'; why: string }
  /** A commit on main reverts the merge. */
  | { state: 'taken-back' };

export interface BlockerFacts {
  closed: boolean;
  /** Merged pull requests of the ticket into the default branch, newest first; null without a settled listing. `finishes` is null when the text is not known. */
  merged: ReadonlyArray<{ number: number; finishes: boolean | null }> | null;
  openPullRequest: number | null;
  /** A pushed branch of the ticket with commits that are not merged. Undefined: the refs could not be read. */
  openBranch: string | null | undefined;
  /** What the automatic close-out found open. It wins over the text, because it also reads whether the ticket was reopened. */
  hold: string | null;
  takenBack: boolean;
  /** Of a commit that has the newest merge in it. */
  main: 'green' | 'checking' | 'red' | 'unknown';
}

/** Null: the closed rule. An answer that is missing never satisfies. */
export function judgeBlockerLanding(facts: BlockerFacts): BlockerLanding | null {
  const { merged, openPullRequest, openBranch, hold } = facts;
  if (!merged || merged.length === 0) return null;
  if (facts.takenBack) return { state: 'taken-back' };
  if (facts.closed) return null;
  if (openPullRequest !== null) return { state: 'more-to-land', why: `pull request #${openPullRequest} of it is still open` };
  if (hold !== null) return { state: 'more-to-land', why: hold };
  if (!merged.some(({ finishes }) => finishes === true)) {
    return merged.some(({ finishes }) => finishes === null) ? null : { state: 'more-to-land', why: 'no merged pull request finishes it' };
  }
  if (openBranch === undefined) return null;
  if (openBranch !== null) return { state: 'more-to-land', why: `the pushed branch ${openBranch} has commits that are not merged` };
  return facts.main === 'green' ? { state: 'landed' } : { state: `main-${facts.main}` };
}

/** "A", "A and B", "A, B and C". */
export function listIssues(ids: readonly string[]): string {
  if (ids.length <= 1) return ids[0] ?? '';
  return `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
}

function clauseOf(ids: readonly string[], landing: BlockerLanding | undefined): string {
  const names = listIssues(ids);
  const are = ids.length > 1 ? 'are' : 'is';
  switch (landing?.state) {
    case 'main-checking': return `${names} ${are} merged and main is being checked`;
    case 'main-red': return `${names} ${are} merged and main is red`;
    case 'main-unknown': return `${names} ${are} merged and it is not known whether main is green`;
    case 'more-to-land': return `${names} ${are} merged in part: ${landing.why}`;
    case 'taken-back': return `the merge of ${names} was taken back`;
    default: return `${names} must land first`;
  }
}

/** What the unsatisfied `blockers` wait for, in one clause for each state: "PAN-A must land first, and PAN-B is merged and main is red". */
export function blockerClauses(blockers: readonly string[], landings: Readonly<Record<string, BlockerLanding>>): string {
  const groups = new Map<string, { ids: string[]; landing: BlockerLanding | undefined }>();
  for (const id of blockers) {
    const landing = landings[id];
    const key = JSON.stringify(landing ?? null);
    const group = groups.get(key);
    if (group) group.ids.push(id);
    else groups.set(key, { ids: [id], landing });
  }
  return [...groups.values()].map(({ ids, landing }) => clauseOf(ids, landing)).join(', and ');
}

/** The words for one blocker in a list of blockers; null when its landing adds nothing to its own state. */
export function blockerWord(landing: BlockerLanding | undefined): string | null {
  switch (landing?.state) {
    case 'main-checking': return 'merged, main is being checked';
    case 'main-red': return 'merged, main is red';
    case 'main-unknown': return 'merged, main is not known';
    case 'more-to-land': return 'merged in part';
    case 'taken-back': return 'taken back';
    default: return null;
  }
}
