/**
 * leftLists — what the left column's two lists remember (PAN-7480 D-5): tabs or
 * both at once, the folded parts and the open groups for all projects, and the
 * tab and the filters per deck key. Saved per viewer in one localStorage entry;
 * a saved value that does not parse means defaults.
 *
 * `revealLeftList` is the only way a link opens a tab (D-6). Call it where the
 * app follows a link, never from a selection: a Stage tab, Back, a reload and a
 * project change alter the selection too, and would take away the chosen tab.
 * An issue link in the address bar goes through `followIssueLink`, once a visit.
 */

import { create } from 'zustand';
import { isLinkFollowed, markLinkFollowed } from './deckHistory';
import type { IssueTimeOrder } from './issueTimes';

/** `default`: the order of the project list. */
export type IssueListOrder = 'default' | IssueTimeOrder;
export type LeftList = 'conversations' | 'issues';

export interface ProjectLists {
  tab: LeftList;
  conversations: { favorites: boolean; scope: 'active' | 'all'; origin: 'mine' | 'agents' | 'all' };
  issues: { filter: 'open' | 'needs-you' | 'working'; agents: 'all' | 'alive' | 'failed'; sort: IssueListOrder };
}

interface SavedLists {
  layout: 'tabs' | 'both';
  folded: Record<LeftList, boolean>;
  mergedOpen: boolean;
  workspacesOpen: boolean;
  projects: Record<string, ProjectLists>;
}

export interface LeftListsState extends SavedLists {
  /** A list to open in the first project that is selected; a `/conv/<id>` link names none. Never saved. */
  pendingReveal: LeftList | null;
  /** The issue a link opened, while its row is not in view yet. Never saved. */
  pendingIssueRow: string | null;
}

export const LEFT_LISTS_KEY = 'overdeck.ui.leftLists';

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? value as T : fallback;
const record = (value: unknown): Record<string, unknown> =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

function readItem(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

/** A deck without an entry keeps the filters of the time before this store. */
function readDefaults(): ProjectLists {
  return {
    tab: 'conversations',
    conversations: {
      favorites: readItem('mc-conv-tab') === 'favorites',
      scope: oneOf(readItem('overdeck.ui.leftColumnConversationScope'), ['active', 'all'], 'active'),
      origin: oneOf(readItem('overdeck.ui.leftColumnConversationOrigin'), ['mine', 'agents', 'all'], 'mine'),
    },
    issues: { filter: 'open', agents: 'all', sort: 'default' },
  };
}

function readSaved(defaults: ProjectLists): SavedLists {
  let raw: unknown = null;
  try { raw = JSON.parse(readItem(LEFT_LISTS_KEY) ?? 'null'); } catch { /* not JSON: defaults */ }
  const saved = record(raw);
  const folded = record(saved.folded);
  const projects: Record<string, ProjectLists> = {};
  for (const [key, value] of Object.entries(record(saved.projects))) {
    const entry = record(value);
    const conversations = record(entry.conversations);
    const issues = record(entry.issues);
    projects[key] = {
      tab: oneOf(entry.tab, ['conversations', 'issues'], defaults.tab),
      conversations: {
        favorites: typeof conversations.favorites === 'boolean' ? conversations.favorites : defaults.conversations.favorites,
        scope: oneOf(conversations.scope, ['active', 'all'], defaults.conversations.scope),
        origin: oneOf(conversations.origin, ['mine', 'agents', 'all'], defaults.conversations.origin),
      },
      issues: {
        filter: oneOf(issues.filter, ['open', 'needs-you', 'working'], 'open'),
        agents: oneOf(issues.agents, ['all', 'alive', 'failed'], 'all'),
        sort: oneOf(issues.sort, ['default', 'state', 'open', 'newest'], 'default'),
      },
    };
  }
  return {
    layout: oneOf(saved.layout, ['tabs', 'both'], 'tabs'),
    folded: { conversations: folded.conversations === true, issues: folded.issues === true },
    mergedOpen: saved.mergedOpen === true,
    workspacesOpen: saved.workspacesOpen === true,
    projects,
  };
}

let defaults = readDefaults();

const initial = (): LeftListsState => ({ ...readSaved(defaults), pendingReveal: null, pendingIssueRow: null });

export const useLeftLists = create<LeftListsState>(initial);

useLeftLists.subscribe(({ layout, folded, mergedOpen, workspacesOpen, projects }, before) => {
  if (layout === before.layout && folded === before.folded && mergedOpen === before.mergedOpen
    && workspacesOpen === before.workspacesOpen && projects === before.projects) return;
  const saved: SavedLists = { layout, folded, mergedOpen, workspacesOpen, projects };
  try { localStorage.setItem(LEFT_LISTS_KEY, JSON.stringify(saved)); } catch { /* storage unavailable: the choice holds for this view */ }
});

/** No project selected is a deck of its own here. */
const entryKey = (deckKey: string | null) => deckKey ?? '';

export const projectListsOf = (state: LeftListsState, deckKey: string | null): ProjectLists =>
  state.projects[entryKey(deckKey)] ?? defaults;

export function useProjectLists(deckKey: string | null): ProjectLists {
  return useLeftLists((state) => projectListsOf(state, deckKey));
}

/** Whether the list is on screen; menus of the other one close (they are portaled, so `inert` does not stop them). */
export function useListOnScreen(deckKey: string | null, list: LeftList): boolean {
  return useLeftLists((state) => (state.layout === 'both' ? !state.folded[list] : projectListsOf(state, deckKey).tab === list));
}

function patchProject(deckKey: string | null, patch: (lists: ProjectLists) => Partial<ProjectLists>): void {
  useLeftLists.setState((state) => {
    const lists = projectListsOf(state, deckKey);
    return { projects: { ...state.projects, [entryKey(deckKey)]: { ...lists, ...patch(lists) } } };
  });
}

export function chooseLeftList(deckKey: string | null, tab: LeftList): void {
  if (projectListsOf(useLeftLists.getState(), deckKey).tab !== tab) patchProject(deckKey, () => ({ tab }));
}

export function setConversationFilters(deckKey: string | null, filters: Partial<ProjectLists['conversations']>): void {
  patchProject(deckKey, (lists) => ({ conversations: { ...lists.conversations, ...filters } }));
}

export function setIssueFilters(deckKey: string | null, filters: Partial<ProjectLists['issues']>): void {
  patchProject(deckKey, (lists) => ({ issues: { ...lists.issues, ...filters } }));
}

export function toggleListFolded(list: LeftList): void {
  useLeftLists.setState((state) => ({ folded: { ...state.folded, [list]: !state.folded[list] } }));
}

/** A link opened a conversation or an issue (`issueId`): show the list that holds it. */
export function revealLeftList(deckKey: string | null, list: LeftList, issueId: string | null = null): void {
  const { folded } = useLeftLists.getState();
  useLeftLists.setState({
    pendingReveal: deckKey === null ? list : null,
    ...(folded[list] ? { folded: { ...folded, [list]: false } } : {}),
    pendingIssueRow: issueId,
  });
  if (deckKey !== null) chooseLeftList(deckKey, list);
}

/** The address bar holds an issue link: show the issue, unless this visit has done so before a reload or Back. */
export function followIssueLink(deckKey: string, issueId: string): void {
  if (isLinkFollowed()) return;
  revealLeftList(deckKey, 'issues', issueId);
  markLinkFollowed();
}

/** Tests: read the storage again, as a reload does. */
export function reloadLeftLists(): void {
  defaults = readDefaults();
  useLeftLists.setState(initial());
}
