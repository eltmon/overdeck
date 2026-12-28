/**
 * The issue list before a project's first scan (PAN-7251).
 *
 * After a start the full scan reaches the projects one by one, 60 s apart at
 * most and minutes in all, because each needs forge and git reads. Until a
 * project was scanned its rows come from what is known at once on this machine:
 * the live agents. They are read again at every start and never stored, so an
 * agent that ended meanwhile cannot come back as running.
 *
 * This module also keeps each project's scan state, so a reader can tell
 * "nothing is running" from "not known yet".
 */
import type { BackendPane } from '@overdeck/contracts';

import { parseIssueIdFromText } from '../../../lib/resource-utils.js';
import { isProjectResting } from '../../../lib/projects/resting.js';
import type { ResourceAllocatedIssue } from './resource-discovery-types.js';
import type { SharedResourceSignals } from './resource-discovery-shared.js';

/**
 * `waiting`: no scan has ended. `failed`: every scan so far failed, or could not read the project's
 * pipeline data. `ready`: a full scan ended, so an issue that is not listed is not in progress.
 */
export type ProjectScanState = 'waiting' | 'failed' | 'ready';

export interface ProjectScan {
  state: ProjectScanState;
  /** When the last successful scan ended; null before one did. */
  scannedAt: string | null;
  /** The list has rows from this earlier scan, not checked since the start (`resource-kept-list.ts`). */
  keptAt?: string;
  /** Only beside `waiting`: the limit for looks at GitHub refused it, and then it is asked again, as ISO time (PAN-7499). */
  nextTryAt?: string;
  /** Only beside `waiting`: not read since the start on purpose, because nothing is under way in it (PAN-7681). */
  deferred?: true;
  /** Only beside `waiting`: the project rests, so no scan comes until it wakes (PAN-7684). */
  asleep?: true;
}

export interface ResourceScan {
  /** True once every registered project had a successful scan. */
  complete: boolean;
  /** By project key. */
  projects: Record<string, ProjectScan>;
}

interface ProjectLike { key: string; config: { path: string } }

/** By project path: whether a full scan ever ended since the start. Absent: none was tried. */
const scans = new Map<string, 'failed' | 'ready'>();
/** By project path, in this process: when a scan last ended at all, and when a full one did (PAN-7681). */
const triedAt = new Map<string, number>();
const endedAt = new Map<string, number>();

/** Told when the first full scan of a project since the start has ended (PAN-7499). */
let onFirstScan: ((projectPath: string) => void) | null = null;
export function setFirstScanListener(listener: ((projectPath: string) => void) | null): void { onFirstScan = listener; }

/** A failure after a full scan leaves the state as it is: the last good list stays. */
export function noteProjectScanFailed(projectPath: string): void {
  triedAt.set(projectPath, Date.now());
  if (scans.get(projectPath) !== 'ready') scans.set(projectPath, 'failed');
}
export function noteProjectScanEnded(projectPath: string): void {
  const now = Date.now();
  const isFirst = scans.get(projectPath) !== 'ready';
  triedAt.set(projectPath, now);
  endedAt.set(projectPath, now);
  scans.set(projectPath, 'ready');
  if (isFirst) onFirstScan?.(projectPath);
}
/** When the last full scan since the start ended, or null. */
export function projectScanEndedAtMs(projectPath: string): number | null { return endedAt.get(projectPath) ?? null; }
/** When the last scan since the start ended, well or not, or null. */
export function projectScanTriedAtMs(projectPath: string): number | null { return triedAt.get(projectPath) ?? null; }
export function resetProjectScansForTests(): void {
  scans.clear();
  triedAt.clear();
  endedAt.clear();
}
/** True once a full scan ended since the start. */
export function isScanned(projectPath: string): boolean { return scans.get(projectPath) === 'ready'; }
/** True until the project's first scan since the start has ended, well or not. */
export function isFirstScan(projectPath: string): boolean { return !scans.has(projectPath); }

/** `scannedAtMs`: when the project's list was last published, or null when it never was. */
export function buildResourceScan(
  projects: readonly ProjectLike[],
  scannedAtMs: (projectPath: string) => number | null,
  keptAt: (projectPath: string) => string | null = () => null,
  isDeferred: (projectPath: string) => boolean = () => false,
  nextTryAt: (projectPath: string) => number | null = () => null,
): ResourceScan {
  const states = projects.map(({ key, config }): [string, ProjectScan] => {
    const state = scans.get(config.path) ?? 'waiting';
    const at = state === 'ready' ? scannedAtMs(config.path) : null;
    const from = state === 'ready' ? null : keptAt(config.path);
    // One that rests is not asked again, so it names no time. A time says more than "on purpose": it was asked for already.
    const again = state === 'waiting' && !isProjectResting(key) ? nextTryAt(config.path) : null;
    const onPurpose = state !== 'waiting' ? {} : isProjectResting(key) ? { asleep: true as const }
      : again !== null ? { nextTryAt: new Date(again).toISOString() } : isDeferred(config.path) ? { deferred: true as const } : {};
    return [key, { state, scannedAt: at === null ? null : new Date(at).toISOString(), ...(from === null ? {} : { keptAt: from }), ...onPurpose }];
  });
  return { complete: states.every(([, scan]) => scan.state === 'ready'), projects: Object.fromEntries(states) };
}

export interface FirstListDeps {
  signals: Pick<SharedResourceSignals, 'trackerIssues' | 'tmuxSessions' | 'remoteAgentStates'>;
  panes: readonly BackendPane[];
  isAgentSession: (name: string) => boolean;
  /** The registered project an issue belongs to, or null. */
  projectOf: (issueId: string) => { path: string; name: string } | null;
}

/** The label the full scan would most likely give, from the agents alone, so the row starts in the right lane. */
function labelFor(names: ReadonlySet<string>, roles: ReadonlySet<string>): string {
  if (roles.has('review') || [...names].some((name) => name.startsWith('review-') || name.endsWith('-review'))) return 'In Review';
  if (names.size > 0 && [...names].every((name) => name.startsWith('planning-'))) return 'Planning';
  return 'In Progress';
}

/** One row for each issue with a live agent, by project path. Pure. */
export function buildFirstList({ signals, panes, isAgentSession, projectOf }: FirstListDeps): Map<string, ResourceAllocatedIssue[]> {
  const sessions = new Map<string, { names: Set<string>; roles: Set<string>; pane: BackendPane | null }>();
  const add = (issueId: string | null | undefined, name: string, pane: BackendPane | null): void => {
    if (!issueId) return;
    const id = issueId.toUpperCase();
    const entry = sessions.get(id) ?? { names: new Set<string>(), roles: new Set<string>(), pane: null };
    entry.names.add(name);
    if (pane?.role) entry.roles.add(pane.role);
    if (pane && (!entry.pane || pane.state === 'working')) entry.pane = pane;
    sessions.set(id, entry);
  };
  for (const pane of panes) {
    const name = pane.agentId ?? pane.id;
    if (pane.state !== 'exited' && isAgentSession(name)) add(pane.issue ?? parseIssueIdFromText(name), name, pane);
  }
  const exited = new Set(panes.filter((pane) => pane.state === 'exited').map((pane) => pane.agentId ?? pane.id));
  for (const name of signals.tmuxSessions) {
    if (isAgentSession(name) && !exited.has(name)) add(parseIssueIdFromText(name), name, null);
  }
  const remotes = new Map(signals.remoteAgentStates.map((state) => [state.issueId.toUpperCase(), state]));

  const byProject = new Map<string, ResourceAllocatedIssue[]>();
  for (const issueId of new Set([...sessions.keys(), ...remotes.keys()])) {
    const project = projectOf(issueId);
    if (!project) continue;
    const local = sessions.get(issueId);
    const remote = remotes.get(issueId);
    const tracker = signals.trackerIssues.get(issueId);
    const row: ResourceAllocatedIssue = {
      issueId,
      title: tracker?.title?.trim() || issueId,
      projectName: project.name,
      branch: `feature/${issueId.toLowerCase()}`,
      status: remote || local?.pane?.state === 'working' ? 'running' : 'idle',
      stateLabel: local ? labelFor(local.names, local.roles) : 'In Progress',
      agentStatus: local?.pane?.state ?? (remote ? 'active' : null),
      hasPlanning: false,
      hasPrd: false,
      hasState: false,
      isShadow: false,
      isRally: tracker?.source === 'rally',
      createdAt: tracker?.createdAt,
      state: null,
      rawTrackerState: tracker?.rawTrackerState,
      resourceSources: [...(remote ? ['remote-agent' as const] : []), ...(local ? ['tmux' as const] : [])],
      resourceDetails: {
        hasWorkspace: false, localBranchCount: 0, remoteBranchCount: 0, tmuxSessionCount: local?.names.size ?? 0, prs: [],
        hasXbrief: false, hasTasks: false, hasPrd: false, dockerContainerCount: 0, actualBranch: null, branchDrifted: false,
        branchAheadOfMain: false, workspaceMissing: false, conversations: [],
        remoteAgent: remote ? { vmName: remote.vmName, status: remote.status, model: remote.model, startedAt: remote.startedAt } : null,
      },
      taskTotals: null,
    };
    const rows = byProject.get(project.path);
    if (rows) rows.push(row); else byProject.set(project.path, [row]);
  }
  return byProject;
}

/** Projects with a live agent first, so the ones being worked on are scanned first. Otherwise the order stays. */
export function liveProjectsFirst<T extends { path: string }>(projects: readonly T[], live: ReadonlySet<string>): T[] {
  return [...projects.filter((project) => live.has(project.path)), ...projects.filter((project) => !live.has(project.path))];
}
