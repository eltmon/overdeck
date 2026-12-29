/**
 * PAN-6979 · ticket workspaces: the pure rules behind the left column's
 * Workspaces section and the All workspaces page.
 *
 * A ticket workspace is a non-archived `kind: 'issue'` registry row that spans
 * projects or whose PRs the operator gathered (PAN-7144). An ordinary issue
 * also has such a row, for its private checkout, but it is in Issues. Its repo
 * count and merged count come from the server's derived-state badge
 * (`landedCount`/`requiredCount` for an issue that spans projects; otherwise
 * one repo, merged when its PR merged). A row is Finished when every member
 * PR merged or the issue is merged or closed; otherwise it is Active.
 *
 * Each row carries at most one colored signal (pan-style-guide color
 * restraint): red when checks fail or an agent is stuck, amber when a human
 * must act, blue while an agent works, emerald when finished, otherwise a
 * neutral rest state. Every signal has text beside its dot.
 *
 * `nestEpics` (PAN-7139) puts the active ticket rows under the epics that the
 * operator keeps. It changes no rule above: which ticket is active stays the
 * answer of `groupTicketWorkspaces`.
 */
import type { EpicSummary } from '@overdeck/contracts';

import { PLANNED_NOT_STARTED } from '../../lib/issueStateWords';
import { TICKET_ROUTE_PREFIX } from '../workspace/openMainWorkspace';
import type { WorkspaceRegistryRow } from './workspaceRows';

export type TicketSignalTone = 'destructive' | 'warning' | 'info' | 'success' | 'muted';

export interface TicketSignal {
  tone: TicketSignalTone;
  text: string;
}

export interface TicketWorkspaceSummary {
  repoCount: number;
  mergedCount: number;
  finished: boolean;
  signal: TicketSignal;
}

/** The section shows this many active rows, an epic counting as one; the rest are on the All workspaces page. */
export const SECTION_ACTIVE_LIMIT = 4;
/** The section shows this many finished rows, under a "Finished" caption. */
export const SECTION_FINISHED_LIMIT = 1;

/** PAN-7144: an issue row that spans projects or whose PRs were gathered, archived or not. An ordinary issue is neither. */
export function spansOrGathered(row: WorkspaceRegistryRow): boolean {
  return row.kind === 'issue' && !!row.issueId && (row.gathered === true || ticketProjects(row).length > 1);
}

export function isTicketWorkspace(row: WorkspaceRegistryRow): boolean {
  return !row.isArchived && spansOrGathered(row);
}

/** The registered projects a ticket row spans: its member keys, or its own project. */
export function ticketProjects(row: WorkspaceRegistryRow): string[] {
  return row.memberProjects && row.memberProjects.length > 0 ? row.memberProjects : [row.projectId];
}

function signalFor(row: WorkspaceRegistryRow, finished: boolean, allMerged: boolean): TicketSignal {
  const badge = row.pipeline;
  // A ticket closed before every PR merged (cancelled, say) is finished but did not merge.
  if (finished) return allMerged ? { tone: 'success', text: 'Merged' } : { tone: 'muted', text: 'Closed' };
  const pr = badge?.pr;
  // PAN-7130: an open `pan ask` decision outranks "unknown" — it needs the
  // operator whether or not the tracker ever answered.
  if (badge?.attention === 'needs-you') return { tone: 'warning', text: 'Needs you' };
  // PAN-7130: with no tracker answer, a live agent or an unmerged PR still has
  // something to say; otherwise there is nothing left to show but unknown.
  if (!badge || (badge.trackerUnknown === true && badge.agentLive !== true && !(pr && !pr.merged))) {
    return { tone: 'muted', text: 'Status unknown' };
  }
  if (pr?.checks === 'red') return { tone: 'destructive', text: 'Checks failing' };
  if (badge.attention === 'stuck') return { tone: 'destructive', text: 'Agent stuck' };
  if (badge.attention === 'api-error') return { tone: 'destructive', text: 'Agent error' };
  if (badge.attention === 'work-not-started') return { tone: 'warning', text: 'Work not started' };
  if (badge.state === 'changes-requested' || pr?.reviewState === 'changes-requested') return { tone: 'warning', text: 'Changes requested' };
  // PAN-7130: "working" with no live pane is a branch with commits ahead of
  // main and no agent running it — never "Agent working".
  if (badge.state === 'working') {
    return badge.agentLive === true ? { tone: 'info', text: 'Agent working' } : { tone: 'muted', text: 'Unmerged commits' };
  }
  if (pr && !pr.merged && pr.isDraft !== true && pr.reviewState === 'approved' && pr.mergeable === true && pr.checks === 'green') {
    return { tone: 'warning', text: 'Ready to merge' };
  }
  if (pr?.checks === 'pending') return { tone: 'muted', text: 'Checks running' };
  if (badge.state === 'in-review' || badge.state === 'ready') return { tone: 'muted', text: 'Waiting for review' };
  if (!pr) return { tone: 'muted', text: badge.state === 'planned' ? PLANNED_NOT_STARTED : 'No PRs yet' };
  return { tone: 'muted', text: 'Open' };
}

export function ticketWorkspaceSummary(row: WorkspaceRegistryRow): TicketWorkspaceSummary {
  const badge = row.pipeline ?? null;
  const spanning = badge?.requiredCount !== undefined && badge.requiredCount > 0;
  const repoCount = spanning ? badge!.requiredCount! : Math.max(1, row.memberProjects?.length ?? 1);
  const mergedCount = spanning ? badge!.landedCount ?? 0 : badge?.pr?.merged ? 1 : 0;
  const allMerged = badge?.state === 'merged' || (spanning ? mergedCount >= repoCount : badge?.pr?.merged === true);
  const finished = allMerged || badge?.state === 'closed';
  return { repoCount, mergedCount, finished, signal: signalFor(row, finished, allMerged) };
}

/** "1 repo", or "3 repos · 1 of 3 merged". */
export function ticketCountsText(summary: Pick<TicketWorkspaceSummary, 'repoCount' | 'mergedCount'>): string {
  if (summary.repoCount <= 1) return '1 repo';
  return `${summary.repoCount} repos · ${summary.mergedCount} of ${summary.repoCount} merged`;
}

export interface TicketWorkspaceGroups {
  active: WorkspaceRegistryRow[];
  finished: WorkspaceRegistryRow[];
}

/**
 * The ticket rows, newest access first, split into Active and Finished. With
 * a project key, only the rows whose ticket includes that project.
 */
export function groupTicketWorkspaces(rows: readonly WorkspaceRegistryRow[], projectKey?: string | null): TicketWorkspaceGroups {
  const tickets = rows
    .filter(isTicketWorkspace)
    .filter((row) => !projectKey || ticketProjects(row).includes(projectKey))
    .sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  const active: WorkspaceRegistryRow[] = [];
  const finished: WorkspaceRegistryRow[] = [];
  for (const row of tickets) (ticketWorkspaceSummary(row).finished ? finished : active).push(row);
  return { active, finished };
}

/** An epic shows this many of its tickets in the section; the rest are on its page. */
export const EPIC_TICKET_LIMIT = 4;

export type SectionRow =
  | { type: 'ticket'; row: WorkspaceRegistryRow }
  | { type: 'epic'; epic: EpicSummary; tickets: WorkspaceRegistryRow[] };

export interface SectionRows {
  active: SectionRow[];
  finished: SectionRow[];
  /** The active ticket workspaces, those under an epic included. */
  activeTickets: number;
}

export interface NestEpicsInput {
  groups: TicketWorkspaceGroups;
  epics: readonly EpicSummary[];
  /** When this browser last opened each epic's page, by key. */
  openedAt: Readonly<Record<string, number>>;
  /** Every registry row: what an epic's tickets span. */
  rows: readonly WorkspaceRegistryRow[];
  /** One-project mode. */
  project?: {
    key: string;
    prefixes: readonly string[];
    /** Whether a ticket's home is another project that shares the prefix (PAN-7807). */
    isElsewhere?: (issueId: string) => boolean;
  };
}

/** `ABC` of `ABC-12`, and `US` of `US123`. */
const keyPrefix = (key: string) => key.replace(/-?\d+$/, '').toUpperCase();

/**
 * The epics and tickets as one list, newest first. A ticket is under the active
 * epic that was opened last, else under the first in the server's order. A
 * finished epic takes none, so its active tickets stay in the list.
 */
export function nestEpics({ groups, epics, openedAt, rows, project }: NestEpicsInput): SectionRows {
  const keysOf = (epic: EpicSummary) => [epic.key, ...(epic.ticketKeys ?? [])].map((key) => key.toUpperCase());
  const opened = (epic: EpicSummary) => openedAt[epic.key.toUpperCase()] ?? 0;
  const inProject = (epic: EpicSummary): boolean => {
    if (!project) return true;
    const keys = new Set(keysOf(epic));
    const prefixes = new Set(project.prefixes.map((prefix) => prefix.toUpperCase()));
    return [...keys].some((key) => prefixes.has(keyPrefix(key)) && !project.isElsewhere?.(key))
      || rows.some((row) => row.issueId !== null && keys.has(row.issueId.toUpperCase()) && ticketProjects(row).includes(project.key));
  };
  const listed = epics.filter(inProject);
  const nested = new Map(listed.map((epic) => [epic.key, [] as WorkspaceRegistryRow[]]));

  const epicOfTicket = new Map<string, string>();
  for (const epic of listed.filter((entry) => entry.finished !== true).sort((a, b) => opened(b) - opened(a))) {
    for (const key of epic.ticketKeys ?? []) if (!epicOfTicket.has(key.toUpperCase())) epicOfTicket.set(key.toUpperCase(), epic.key);
  }
  const flat: WorkspaceRegistryRow[] = [];
  for (const row of groups.active) (nested.get(epicOfTicket.get(row.issueId?.toUpperCase() ?? '') ?? '') ?? flat).push(row);

  const ofEpics = (finished: boolean) => listed.filter((epic) => (epic.finished === true) === finished).map((epic) => {
    const tickets = nested.get(epic.key)!;
    return { time: Math.max(opened(epic), ...tickets.map((row) => row.lastAccessedAt)), entry: { type: 'epic', epic, tickets } satisfies SectionRow };
  });
  const ofTickets = (tickets: readonly WorkspaceRegistryRow[]) => tickets.map((row) => ({ time: row.lastAccessedAt, entry: { type: 'ticket', row } satisfies SectionRow }));
  const newestFirst = (entries: Array<{ time: number; entry: SectionRow }>) => entries.sort((a, b) => b.time - a.time).map(({ entry }) => entry);
  return {
    active: newestFirst([...ofEpics(false), ...ofTickets(flat)]),
    finished: newestFirst([...ofEpics(true), ...ofTickets(groups.finished)]),
    activeTickets: groups.active.length,
  };
}

/** Whether the page on screen is this ticket's: its workspace, or its page by key. */
export function isTicketOnScreen(row: WorkspaceRegistryRow, onScreen: string | null): boolean {
  if (onScreen === null) return false;
  return row.id === onScreen || onScreen.toUpperCase() === `${TICKET_ROUTE_PREFIX}${row.issueId}`.toUpperCase();
}

/** The tickets an epic shows in the section. The one on screen always has a place. */
export function shownEpicTickets(tickets: readonly WorkspaceRegistryRow[], onScreen: string | null): { shown: WorkspaceRegistryRow[]; more: number } {
  const shown = tickets.slice(0, EPIC_TICKET_LIMIT);
  const current = tickets.findIndex((row) => isTicketOnScreen(row, onScreen));
  if (current >= EPIC_TICKET_LIMIT) shown[EPIC_TICKET_LIMIT - 1] = tickets[current]!;
  return { shown, more: tickets.length - shown.length };
}

export const SIGNAL_DOT_CLASSES: Record<TicketSignalTone, string> = {
  destructive: 'bg-destructive',
  warning: 'bg-warning',
  info: 'bg-info',
  success: 'bg-success',
  muted: 'bg-muted-foreground',
};
