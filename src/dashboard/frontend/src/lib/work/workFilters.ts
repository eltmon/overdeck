/**
 * The filters of Board and List in the address (PAN-8035). Both layouts read the same ones, and every
 * Work tab carries them. A name or a value that Overdeck does not know counts as absent, so an address
 * never hides work without a reason that the page can name.
 *
 * Never import `workRoute.ts` here: it imports this module. The table of the parameters is in
 * docs/ISSUE-VIEW.md "Work: one selection, two layouts (PAN-8035)".
 */
import { ISSUE_TIME_ORDERS, type IssueTimeOrder } from '../issueTimes';

/** A column of the Board and the same section of the List, in the order of the Board. */
export const WORK_GROUP_IDS = ['not-started', 'planned', 'building', 'review', 'done'] as const;
export type WorkGroupId = (typeof WORK_GROUP_IDS)[number];

const WORK_SHOWS = ['flywheel', 'canceled'] as const;
/** What Work shows in place of the current issues. */
export type WorkShow = (typeof WORK_SHOWS)[number];

const WORK_GROUPINGS = ['project', 'label'] as const;
/** The sections of the List in place of the groups. */
export type WorkGrouping = (typeof WORK_GROUPINGS)[number];

export interface WorkFilters {
  /** `null`: the current issues. */
  show: WorkShow | null;
  /** The one group that shows; `null` shows all of them. */
  phase: WorkGroupId | null;
  /** The forge refuses the pull request. */
  blocked: boolean;
  /** The pull request is open and not ready to merge. */
  noPr: boolean;
  /** Not started, and a person marked it as ready to start. */
  ready: boolean;
  /** Also the issues with the label `closed-out`. */
  closedOut: boolean;
  /** All issues of Done, not only the newest. */
  doneAll: boolean;
  /** The order inside each group; `null` is by priority. */
  sort: IssueTimeOrder | null;
  group: WorkGrouping | null;
}

export const NO_WORK_FILTERS: Readonly<WorkFilters> = {
  show: null, phase: null, blocked: false, noPr: false, ready: false, closedOut: false, doneAll: false, sort: null, group: null,
};

export const WORK_FILTER_PARAMS = ['show', 'phase', 'blocked', 'noPr', 'ready', 'closedOut', 'done', 'sort', 'group'] as const;

/** The groups that the List had before PAN-8035. Its group `ready` is now a filter of its own. */
const OLD_PHASES: Readonly<Record<string, WorkGroupId>> = { ship: 'review', work: 'building', plan: 'planned', ready: 'not-started' };

function oneOf<T extends string>(values: readonly T[], value: string | null): T | null {
  return values.find((known) => known === value) ?? null;
}

function phaseOf(value: string | null): WorkGroupId | null {
  if (value !== null && Object.prototype.hasOwnProperty.call(OLD_PHASES, value)) return OLD_PHASES[value]!;
  return oneOf(WORK_GROUP_IDS, value);
}

/** The filters of an address, also of one from before PAN-8035. */
export function readWorkFilters(search: string | URLSearchParams): WorkFilters {
  const params = new URLSearchParams(search);
  const phase = params.get('phase');
  return {
    show: oneOf(WORK_SHOWS, params.get('show')),
    phase: phaseOf(phase),
    blocked: params.has('blocked'),
    noPr: params.has('noPr'),
    ready: params.has('ready') || phase === 'ready',
    closedOut: params.has('closedOut'),
    doneAll: params.get('done') === 'all',
    sort: oneOf(ISSUE_TIME_ORDERS.map(([order]) => order), params.get('sort')),
    group: oneOf(WORK_GROUPINGS, params.get('group')),
  };
}

/** Changes the filters in `params`. It writes all of them in their present form and drops what it does not know. */
export function writeWorkFilters(params: URLSearchParams, patch: Partial<WorkFilters>): void {
  const next = { ...readWorkFilters(params), ...patch };
  const values: Record<(typeof WORK_FILTER_PARAMS)[number], string | null> = {
    show: next.show,
    phase: next.phase,
    blocked: next.blocked ? '1' : null,
    noPr: next.noPr ? '1' : null,
    ready: next.ready ? '1' : null,
    closedOut: next.closedOut ? '1' : null,
    done: next.doneAll ? 'all' : null,
    sort: next.sort,
    group: next.group,
  };
  for (const key of WORK_FILTER_PARAMS) {
    const value = values[key];
    params.delete(key);
    if (value) params.set(key, value);
  }
}
