/**
 * Which projects' issue states were worked out since the start (PAN-7255).
 *
 * `IssueDataService.refreshDerivedStates` derives the states project by project
 * and keeps the old answer of a project that fails. Until a project had one
 * success, a missing `attention: 'needs-you'` proves nothing, so the readers of
 * "Needs you" mark their number as not complete and name the project. They never
 * hide the number: one project that cannot be reached says nothing about the
 * others. In memory only.
 */
type State = { kind: 'known' | 'failed' } | { kind: 'waiting'; sinceMs: number };
const states = new Map<string, State>();

/** A project without an answer for this long counts as one that could not be read. */
export const ISSUE_STATES_WAIT_MS = 60_000;

/** These projects have issues whose states are about to be derived. */
export function expectIssueStates(projectPaths: Iterable<string>): void {
  for (const path of projectPaths) if (!states.has(path)) states.set(path, { kind: 'waiting', sinceMs: Date.now() });
}
/** The project's states were derived, and their readers have them. */
export function noteIssueStatesKnown(projectPath: string): void { states.set(projectPath, { kind: 'known' }); }
/** A failure after a success changes nothing: the last good states stay. */
export function noteIssueStatesFailed(projectPath: string): void {
  if (states.get(projectPath)?.kind !== 'known') states.set(projectPath, { kind: 'failed' });
}
export function resetIssueStatesKnownForTests(): void { states.clear(); }

export interface ProjectRef { key: string; name: string }
export interface IssueStateGaps {
  /** Projects whose issue states are being worked out for the first time, by key. */
  waiting: ProjectRef[];
  /** Projects whose tries all failed so far, or that gave no answer for `ISSUE_STATES_WAIT_MS`, by key. */
  failed: ProjectRef[];
}

export const NO_ISSUE_STATE_GAPS: IssueStateGaps = { waiting: [], failed: [] };

export function issueStateGaps(projects: ReadonlyArray<{ key: string; config: { path: string; name?: string } }>, nowMs = Date.now()): IssueStateGaps {
  const gaps: IssueStateGaps = { waiting: [], failed: [] };
  for (const { key, config } of [...projects].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    const state = states.get(config.path);
    if (!state || state.kind === 'known') continue;
    const waiting = state.kind === 'waiting' && nowMs - state.sinceMs < ISSUE_STATES_WAIT_MS;
    gaps[waiting ? 'waiting' : 'failed'].push({ key, name: config.name ?? key });
  }
  return gaps;
}
