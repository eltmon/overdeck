export type IssueTabEntryId = 'session' | 'tasks' | 'plan' | 'changes' | 'repositories' | 'activity' | 'decisions' | 'discussion' | 'team' | 'skills' | 'folder' | 'overview';
/** How the Conversation tab shows a session. */
export type SessionView = 'conversation' | 'short' | 'terminal';
export type IssueTabView = SessionView | 'map' | 'prd' | 'files' | 'checks' | 'artifacts' | 'acceptance' | 'feed' | 'history';
/** Canonical tab values: what onSelectTab emits and what a new link carries. */
export type IssueTabValue =
  | SessionView | 'tasks' | 'plan' | 'prd' | 'files' | 'checks' | 'artifacts' | 'acceptance'
  | 'repositories' | 'gather' | 'activity' | 'history' | 'decisions' | 'discussion' | 'team' | 'skills' | 'folder' | 'overview';

// PAN-5253: one tab set. Ids are stable; labels and order are not.
// PAN-6327 D-8: Overview (formerly Details) comes first.
export const ISSUE_DETAIL_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'session', label: 'Conversation' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'plan', label: 'Plan' },
  { id: 'changes', label: 'Changes' },
  // PAN-8029: shown only for an issue over several repositories.
  { id: 'repositories', label: 'Repositories' },
  { id: 'activity', label: 'Activity' },
  { id: 'decisions', label: 'Decisions' },
  { id: 'discussion', label: 'Discussion' },
  // PAN-6521: team notes, shown only for a project shared with a team.
  { id: 'team', label: 'Team' },
  { id: 'skills', label: 'Skills' },
  // PAN-8030: shown only on the full page of an issue that has a folder.
  { id: 'folder', label: 'Folder' },
] as const;

export interface ResolvedIssueTab { entry: IssueTabEntryId; view: IssueTabView | null; value: IssueTabValue }

const at = (entry: IssueTabEntryId, view: IssueTabView | null, value: IssueTabValue): ResolvedIssueTab => ({ entry, view, value });

/** Every tab value the drawer or the cockpit has ever accepted. Never delete a key: old links must keep resolving. */
const TAB_TABLE: Record<string, ResolvedIssueTab> = {
  conversation: at('session', 'conversation', 'conversation'),
  session: at('session', 'conversation', 'conversation'),
  // PAN-8026: what the session did, in sentences.
  short: at('session', 'short', 'short'),
  terminal: at('session', 'terminal', 'terminal'),
  tasks: at('tasks', null, 'tasks'),
  plan: at('plan', 'map', 'plan'),
  prd: at('plan', 'prd', 'prd'),
  files: at('changes', 'files', 'files'),
  changes: at('changes', 'files', 'files'),
  code: at('changes', 'checks', 'checks'),
  checks: at('changes', 'checks', 'checks'),
  artifacts: at('changes', 'artifacts', 'artifacts'),
  // PAN-6515 FR-5: /work/board?project=<key>&issue=<ID>&tab=acceptance opens Changes → Acceptance.
  acceptance: at('changes', 'acceptance', 'acceptance'),
  // PAN-8029: `gather` is the same tab with the gather panel open above it.
  repositories: at('repositories', null, 'repositories'),
  gather: at('repositories', null, 'gather'),
  activity: at('activity', 'feed', 'activity'),
  timeline: at('activity', 'feed', 'activity'),
  history: at('activity', 'history', 'history'),
  decisions: at('decisions', null, 'decisions'),
  discussion: at('discussion', null, 'discussion'),
  // PAN-6521: /work/board?project=<key>&issue=<ID>&tab=team opens the Team tab (team notes).
  team: at('team', null, 'team'),
  notes: at('team', null, 'team'),
  skills: at('skills', null, 'skills'),
  folder: at('folder', null, 'folder'),
  overview: at('overview', null, 'overview'),
  costs: at('overview', null, 'overview'),
  ship: at('overview', null, 'overview'),
};

export function resolveIssueTab(raw: string | null | undefined): ResolvedIssueTab | null {
  // Own keys only: a plain lookup would resolve "constructor" or "toString".
  return raw && Object.prototype.hasOwnProperty.call(TAB_TABLE, raw) ? TAB_TABLE[raw]! : null;
}

/**
 * What the members read says about the issue's repositories. `unreadable`: the
 * server cannot read the membership record (409), so nobody knows how many there are.
 * `failed`: no read has answered yet and the last one failed; it stays so while the page asks again.
 */
export type RepositoriesState = 'several' | 'one' | 'loading' | 'unreadable' | 'failed';

/**
 * PAN-8030: whether this view shows a folder of the issue. `none`: the issue has
 * no folder, or this view has no such tab (the drawer). `failed`: as above.
 */
export type FolderState = 'here' | 'none' | 'loading' | 'failed';

/**
 * PAN-8029, PAN-8030: the tab that the strip, the body and the message box show.
 * An issue with one repository has no Repositories tab, and one without a folder
 * has no Folder tab, so an address that names it shows Overview. The address
 * keeps its own value.
 */
export function shownIssueTab(tab: string, repositories: RepositoriesState, folder: FolderState): string {
  if (tab === 'folder') return folder === 'none' ? 'overview' : 'folder';
  if (tab !== 'repositories' && tab !== 'gather') return tab;
  return repositories === 'one' ? 'overview' : 'repositories';
}

/** The views of an entry, in order. The first is the entry's default. */
export const ISSUE_TAB_VIEWS: Partial<Record<IssueTabEntryId, ReadonlyArray<{ value: IssueTabValue; label: string }>>> = {
  session: [{ value: 'conversation', label: 'Conversation' }, { value: 'short', label: 'Short' }, { value: 'terminal', label: 'Terminal' }],
  plan: [{ value: 'plan', label: 'Map' }, { value: 'prd', label: 'PRD' }],
  changes: [{ value: 'files', label: 'Files' }, { value: 'checks', label: 'Checks' }, { value: 'artifacts', label: 'Artifacts' }, { value: 'acceptance', label: 'Acceptance' }],
  activity: [{ value: 'activity', label: 'Feed' }, { value: 'history', label: 'Status history' }],
};

/** What a click on a tab entry emits: the current view when already inside the entry, else its default. */
export function entryClickValue(entry: IssueTabEntryId, current: string): IssueTabValue {
  const now = resolveIssueTab(current);
  if (now?.entry === entry) return now.value;
  return ISSUE_TAB_VIEWS[entry]?.[0]?.value ?? (entry as IssueTabValue);
}

/** What the opening-tab rule needs to know about one issue. */
export interface OpeningTabInput {
  /** `DerivedIssueState.state`; null or undefined when the issue has no derived state. */
  state: string | null | undefined;
  /** `DerivedIssueState.attention`. */
  attention: string | null | undefined;
  /** The issue's agents. `ended` is true when the agent's status is `stopped`, `dead` or `failed`. */
  agents: ReadonlyArray<{ id: string; ended: boolean; hasPendingQuestion?: boolean }>;
}

export interface OpeningTab { value: IssueTabValue; agentId?: string }

/** The tab an issue opens on when no tab was named. First match wins. */
export function openingIssueTab(input: OpeningTabInput): OpeningTab {
  const live = input.agents.filter((agent) => !agent.ended);
  const waiting = live.find((agent) => agent.hasPendingQuestion === true);
  if (waiting) return { value: 'conversation', agentId: waiting.id };
  if (input.attention === 'needs-you') return { value: 'conversation' };
  if (live.length > 0) return { value: 'conversation' };
  if (input.state === 'working' || input.state === 'in-review' || input.state === 'changes-requested') return { value: 'conversation' };
  if (input.state === 'planned') return { value: 'plan' };
  return { value: 'overview' };
}
