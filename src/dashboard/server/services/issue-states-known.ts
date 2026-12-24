/**
 * Which projects' issue states were worked out since the start (PAN-7255).
 *
 * `IssueDataService.refreshDerivedStates` derives the states project by project
 * and keeps the old answer of a project that fails. Until a project had one
 * success, a missing `attention: 'needs-you'` proves nothing, so the readers of
 * "Needs you" say so. A project that failed is kept apart from one that is still
 * waiting: some projects fail on every try (no git repository, for example), and
 * they must not keep the whole list at "not known yet". In memory only.
 */
const states = new Map<string, 'waiting' | 'failed' | 'known'>();

/** These projects have issues whose states are about to be derived. */
export function expectIssueStates(projectPaths: Iterable<string>): void {
  for (const path of projectPaths) if (!states.has(path)) states.set(path, 'waiting');
}
/** The project's states were derived, and their readers have them. */
export function noteIssueStatesKnown(projectPath: string): void { states.set(projectPath, 'known'); }
/** A failure after a success changes nothing: the last good states stay. */
export function noteIssueStatesFailed(projectPath: string): void {
  if (states.get(projectPath) !== 'known') states.set(projectPath, 'failed');
}
export function resetIssueStatesKnownForTests(): void { states.clear(); }

export interface IssueStateGaps {
  /** Keys of projects whose issue states no try has finished yet, sorted. */
  waiting: string[];
  /** Keys of projects whose tries all failed so far, sorted. */
  failed: string[];
}

export const NO_ISSUE_STATE_GAPS: IssueStateGaps = { waiting: [], failed: [] };

export function issueStateGaps(projects: ReadonlyArray<{ key: string; config: { path: string } }>): IssueStateGaps {
  const keysIn = (state: string): string[] => projects.filter(({ config }) => states.get(config.path) === state).map(({ key }) => key).sort();
  return { waiting: keysIn('waiting'), failed: keysIn('failed') };
}
