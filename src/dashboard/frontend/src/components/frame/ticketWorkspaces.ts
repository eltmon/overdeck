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
 */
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

/** The section shows this many active rows; the rest are on the All workspaces page. */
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
  if (!pr) return { tone: 'muted', text: 'No PRs yet' };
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

export const SIGNAL_DOT_CLASSES: Record<TicketSignalTone, string> = {
  destructive: 'bg-destructive',
  warning: 'bg-warning',
  info: 'bg-info',
  success: 'bg-success',
  muted: 'bg-muted-foreground',
};
