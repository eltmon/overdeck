/**
 * Which projects' issue states were worked out since the start (PAN-7255).
 *
 * `IssueDataService.refreshDerivedStates` derives the states project by project
 * and keeps the old answer of a project that fails. Until a project had one
 * success, a missing `attention: 'needs-you'` proves nothing, so the readers of
 * "Needs you" mark their number as not complete and name the project. They never
 * hide the number: one project that cannot be reached says nothing about the
 * others. In memory only.
 *
 * PAN-7680: it also holds which projects were not checked lately, for the same
 * readers. `check-plan-log.ts` tells it each minute. Only keys, never a time:
 * the readers compare these lists every 5 s and announce a change.
 *
 * PAN-7684: a project that rests is in no list. Nothing would check it, so the mark would stay for ever.
 */
import { withoutResting } from '../../../lib/projects/resting.js';

type State = { kind: 'known' | 'failed' } | { kind: 'waiting'; /** When its own read started; null while it waits its turn. */ sinceMs: number | null };
/** By project key. */
const states = new Map<string, State>();

/** A project whose read gives no answer for this long counts as one that could not be read. */
export const ISSUE_STATES_WAIT_MS = 60_000;

export interface FullRead {
  started(projectKey: string): void;
  /** The project's states were derived, and their readers have them. */
  known(projectKey: string): void;
  /** A failure after a success changes nothing: the last good states stay. */
  failed(projectKey: string): void;
}

/**
 * A read of all issues of these projects begins. Only such a read says anything
 * here: a webhook, a review or a merge refreshes one issue, often during the first
 * full read, and that must not count its whole project as known.
 */
export function beginFullRead(projectKeys: Iterable<string>): FullRead {
  for (const key of projectKeys) if (!states.has(key)) states.set(key, { kind: 'waiting', sinceMs: null });
  return {
    // The first start counts: a later read of the same project does not begin the 60 s again.
    started: (key) => {
      const state = states.get(key);
      if (state?.kind === 'waiting' && state.sinceMs === null) states.set(key, { kind: 'waiting', sinceMs: Date.now() });
    },
    known: (key) => { states.set(key, { kind: 'known' }); },
    failed: (key) => { if (states.get(key)?.kind !== 'known') states.set(key, { kind: 'failed' }); },
  };
}
/** For a refresh of single issues. */
export const NOT_A_FULL_READ: FullRead = { started: () => {}, known: () => {}, failed: () => {} };

/** Project keys by their gap (`ProjectFreshness.gap`). */
let checked: { old: ReadonlySet<string>; unreadable: ReadonlySet<string> } = { old: new Set(), unreadable: new Set() };
export function noteCheckedProjects({ old, unreadable }: { old: Iterable<string>; unreadable: Iterable<string> }): void {
  checked = { old: new Set(old), unreadable: new Set(unreadable) };
}

export function resetIssueStatesKnownForTests(): void {
  states.clear();
  noteCheckedProjects({ old: [], unreadable: [] });
}

export interface ProjectRef { key: string; name: string }
export interface IssueStateGaps {
  /** Projects whose issue states are being worked out for the first time, by key. */
  waiting: ProjectRef[];
  /** Projects whose tries all failed so far, or that gave no answer for `ISSUE_STATES_WAIT_MS`, by key. */
  failed: ProjectRef[];
  /** PAN-7680: the other projects with a fact that is too old for a total, by key. */
  old: ProjectRef[];
  /** PAN-7680: those of them that could not be checked. In no other list. */
  unreadable: ProjectRef[];
}

export const hasIssueStateGap = (gaps: IssueStateGaps): boolean => Object.values(gaps).some((projects) => projects.length > 0);

export const NO_ISSUE_STATE_GAPS: IssueStateGaps = { waiting: [], failed: [], old: [], unreadable: [] };

export function issueStateGaps(projects: ReadonlyArray<{ key: string; config: { name?: string } }>, nowMs = Date.now()): IssueStateGaps {
  const gaps: IssueStateGaps = { waiting: [], failed: [], old: [], unreadable: [] };
  for (const { key, config } of withoutResting(projects).sort((a, b) => (a.key < b.key ? -1 : 1))) {
    const state = states.get(key);
    const project = { key, name: config.name ?? key };
    if (!state || state.kind === 'known') {
      if (checked.unreadable.has(key)) gaps.unreadable.push(project);
      else if (checked.old.has(key)) gaps.old.push(project);
      continue;
    }
    const waiting = state.kind === 'waiting' && (state.sinceMs === null || nowMs - state.sinceMs < ISSUE_STATES_WAIT_MS);
    gaps[waiting ? 'waiting' : 'failed'].push(project);
  }
  return gaps;
}
