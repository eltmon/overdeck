import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Effect } from 'effect';
import { compareIssueIds } from '@overdeck/contracts';

import type { TaskTotals } from './resource-discovery-signals.js';
import { isWithinRecencyDate, isWithinRecencyMs } from './resource-discovery-signals.js';
import type { EpicProgress } from './epic-progress.js';
import {
  captureSharedResourceSignals,
  type SharedResourceSignals,
} from './resource-discovery-shared.js';

import { getBackendPanes } from './backend-inventory.js';
import { detailsPlan } from './current-details-plan.js';
import type { ResourceSource, ResourceDetails, ResourceDetailIdentifiers, ResourceAllocatedIssue } from './resource-discovery-types.js';
import {
  buildFirstList, buildResourceScan, isFirstScan, isScanned, noteProjectScanEnded, noteProjectScanFailed, resetProjectScansForTests, type ResourceScan,
} from './resource-first-list.js';
import { keepProjectList, keptProjectList, setKeptListStore } from './resource-kept-list.js';
import {
  PAN_CONTINUE_FILENAME,
  PAN_DIRNAME,
} from '../../../lib/pan-dir/index.js';
import { runBackgroundFirst } from '../../../lib/background-exec.js';
import { findSpecByIssue } from '../../../lib/pan-dir/specs.js';
import { createDraftPrdFinder } from '../../../lib/prd-locations.js';
import { listProjectsSync, resolveProjectFromIssueSync, type ProjectConfig, type ResolvedProject } from '../../../lib/projects.js';
import { listWorkspaces } from '../../../lib/workspaces/resolver.js';
import {
  PLANNED_BACKLOG_SPEC_ONLY_REASON,
  type PipelineBucket,
  type PipelineMembership,
} from '../../../lib/pipeline-membership.js';
import { listOpenPullRequestsSnapshot } from '../../../lib/pipeline-membership-gather.js';
import type { IssueState } from '@overdeck/contracts';
import { loadIssueStatesForProject } from './derived-issue-state.js';
import { resolveAgentGitInfo } from './git-info.js';
import { resolveMissingIssueTitles } from './issue-title-fallback.js';
import { loadProjectBranchSnapshot } from './project-branches.js';
import { parseIssueIdFromText } from '../../../lib/resource-utils.js';
import {
  readPipelineMembershipSnapshotsForProjects,
  firstListsTryAt,
  refreshMembershipSnapshotsForProjects,
} from './pipeline-membership.js';
import { extractPrefix } from '../../../lib/issue-id.js';
import { RALLY_ID } from '../../../lib/issue-id-pattern.js';

const RECENT_ACTIVITY_WINDOW_MS = 5_000;

export { RECENCY_DAYS } from './resource-discovery-signals.js';
export type { TaskTotals } from './resource-discovery-signals.js';

export type { ResourceSource, ResourcePullRequest, ResourceDetails, ResourceDetailIdentifiers, ResourceAllocatedIssue } from './resource-discovery-types.js';

interface InternalResourceDetails {
  tmuxSessions: string[];
  workspacePath: string | null;
  localBranches: string[];
  remoteBranches: string[];
  prs: GhPullRequest[];
  xbriefPath: string | null;
  xbriefMtime: number | null;
  tasksPath: string | null;
  prdPath: string | null;
  dockerContainers: string[];
  actualBranch: string | null;
  branchDrifted: boolean;
  branchAheadOfMain: boolean;
  workspaceMissing: boolean;
  remoteAgent: { vmName: string; status: string; model: string; startedAt: string } | null;
  conversations: Array<{ id: number; name: string; title: string | null; status: string; tmuxSession: string | null; origin?: 'linked' }>;
}

interface MutableResourceIssue {
  issueId: string;
  title: string;
  projectName: string;
  branch: string;
  trackerState: string | null;
  rawTrackerState?: string;
  isRally: boolean;
  hasPlanning: boolean;
  hasPrd: boolean;
  hasState: boolean;
  isShadow: boolean;
  agentStatus: string | null;
  state: IssueState | null;
  lastActivity: number | null;
  resourceSources: Set<ResourceSource>;
  resourceDetails: InternalResourceDetails;
  taskTotals: TaskTotals | null;
}

interface InternalDiscoveredIssue extends Omit<ResourceAllocatedIssue, 'resourceSources' | 'resourceDetails'> {
  resourceSources: Set<ResourceSource>;
  resourceDetails: InternalResourceDetails;
}

interface GhPullRequest {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
}

interface ProjectRef {
  key: string;
  config: ProjectConfig;
}

interface ResourceDiscoveryCacheEntry {
  value: ResourceAllocatedIssue[];
  computedAt: number;
}

interface ProjectResourceSnapshot {
  detailed: InternalDiscoveredIssue[];
  public: ResourceAllocatedIssue[];
  computedAt: number;
}

const projectResourceSnapshots = new Map<string, ProjectResourceSnapshot>();
/** PAN-7251: rows of projects without a scan yet, by project path. Never part of the detailed list. */
let firstList: ReadonlyMap<string, ResourceAllocatedIssue[]> = new Map();
let cachedResourceIssues: ResourceDiscoveryCacheEntry | null = null;
let cachedDetailedResourceIssues: InternalDiscoveredIssue[] | null = null;
let resourceIssuesRefreshPromise: Promise<ResourceAllocatedIssue[]> | null = null;

function projectPrefixes(project: ProjectRef): string[] {
  const prefixes = new Set<string>();
  if (project.config.issue_prefix) prefixes.add(project.config.issue_prefix.toUpperCase());
  for (const prefix of project.config.issue_prefixes ?? []) prefixes.add(prefix.toUpperCase());
  if (prefixes.size === 0) prefixes.add(project.key.toUpperCase().replace(/-/g, ''));
  return [...prefixes];
}

function deriveStateLabel(
  issue: MutableResourceIssue,
  hasTmux: boolean,
  hasFreshHeartbeat: boolean,
  membership?: PipelineMembership,
): string {
  const trackerState = issue.trackerState ?? '';
  if (membership?.bucket === 'post_merge_limbo') return 'Merged — Close-Out Pending';
  if (membership?.lenses.L3_issueOpen === false) {
    return hasTmux ? 'Closed' : 'Done';
  }
  if (issue.state === 'ready' || issue.state === 'in-review' || issue.state === 'changes-requested') return 'In Review';
  if (issue.state === 'merged') return hasTmux ? 'Closed' : 'Done';
  if (trackerState === 'done' || trackerState === 'closed' || trackerState === 'canceled') {
    return hasTmux ? 'Closed' : 'Done';
  }
  if (trackerState === 'in_review') return 'In Review';
  if (trackerState === 'in_progress') return 'In Progress';
  if (hasTmux && (issue.agentStatus === 'active' || hasFreshHeartbeat)) return 'In Progress';
  if (issue.agentStatus === 'suspended') return 'Suspended';
  if (issue.hasPrd && !issue.hasState) return 'Planning';
  if (issue.hasState) return 'Has Context';
  if (issue.resourceSources.has('workspace') || issue.resourceSources.has('branch')) return 'Allocated';
  return 'Idle';
}

function sortPullRequests(prs: GhPullRequest[]): GhPullRequest[] {
  return [...prs].sort((a, b) => {
    if (a.isDraft !== b.isDraft) return a.isDraft ? 1 : -1;
    return a.number - b.number;
  });
}

function summarizeResourceDetails(details: InternalResourceDetails): ResourceDetails {
  return {
    hasWorkspace: details.workspacePath !== null,
    localBranchCount: details.localBranches.length,
    remoteBranchCount: details.remoteBranches.length,
    tmuxSessionCount: details.tmuxSessions.length,
    prs: sortPullRequests(details.prs).map((pr) => ({
      number: pr.number,
      title: pr.title,
      url: pr.url,
      state: pr.state,
      isDraft: pr.isDraft,
    })),
    hasXbrief: details.xbriefPath !== null,
    hasTasks: details.tasksPath !== null,
    hasPrd: details.prdPath !== null,
    dockerContainerCount: details.dockerContainers.length,
    actualBranch: details.actualBranch,
    branchDrifted: details.branchDrifted,
    branchAheadOfMain: details.branchAheadOfMain,
    workspaceMissing: details.workspaceMissing,
    remoteAgent: details.remoteAgent,
    conversations: details.conversations.map(publicConversation),
  };
}

/** A conversation row as the dashboard receives it; `origin` only on a linked machine's row. */
function publicConversation(conv: ResourceDetails['conversations'][number]): ResourceDetails['conversations'][number] {
  return { id: conv.id, name: conv.name, title: conv.title, status: conv.status, ...(conv.origin ? { origin: conv.origin } : {}) };
}

function summarizeResourceDetailIdentifiers(details: InternalResourceDetails): ResourceDetailIdentifiers {
  return {
    workspacePaths: details.workspacePath ? [details.workspacePath] : [],
    localBranchNames: [...details.localBranches].sort(),
    remoteBranchNames: [...details.remoteBranches].sort(),
    tmuxSessionNames: [...details.tmuxSessions].sort(),
    prs: sortPullRequests(details.prs).map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      isDraft: pr.isDraft,
    })),
    dockerContainerNames: [...details.dockerContainers].sort(),
  };
}

function hasRecentActivity(lastActivity: number | null): boolean {
  return lastActivity !== null && Number.isFinite(lastActivity) && (Date.now() - lastActivity) < RECENT_ACTIVITY_WINDOW_MS;
}

function isLiveResource(issue: MutableResourceIssue): boolean {
  return issue.resourceDetails.remoteAgent !== null
    || issue.resourceDetails.tmuxSessions.length > 0
    || issue.resourceDetails.dockerContainers.length > 0
    || hasOpenPr(issue);
}

function isActiveTrackerState(state: string | null): boolean {
  return state === 'in_progress' || state === 'in_review' || state === 'started';
}

function isTerminalTrackerState(state: string | null): boolean {
  return state === 'closed' || state === 'done' || state === 'canceled' || state === 'completed';
}

function hasOpenPr(issue: MutableResourceIssue): boolean {
  return issue.resourceDetails.prs.some((pr) => pr.state === 'OPEN' || pr.state === 'open');
}

function shouldDeriveIssueState(issue: MutableResourceIssue): boolean {
  return issue.resourceSources.size > 0
    && (!isTerminalTrackerState(issue.trackerState) || hasOpenPr(issue))
    && (isLiveResource(issue) || (isActiveTrackerState(issue.trackerState) && issue.branch != null));
}

/**
 * tmux session-name prefixes that map a session to its issue in the Command Deck
 * tree. `strike-` MUST be included (PAN-1682): strike sessions are named
 * `strike-<issue>` and a strike issue is typically `todo` (not an active tracker
 * state), so without registering the tmux resource the issue is filtered out of
 * the tree entirely. Keep this list in sync with the agent-session prefixes the
 * dashboard recognizes elsewhere (e.g. routes/agents.ts).
 */
const DISCOVERABLE_SESSION_PREFIXES = ['agent-', 'planning-', 'specialist-', 'review-', 'strike-'] as const;

export function isDiscoverableAgentSession(sessionName: string): boolean {
  return DISCOVERABLE_SESSION_PREFIXES.some((prefix) => sessionName.startsWith(prefix));
}

async function loadOpenPullRequests(projects: ProjectRef[]): Promise<Map<string, GhPullRequest[]>> {
  const pullRequests = new Map<string, GhPullRequest[]>();
  await Promise.all(projects.map(async (project) => {
    if (!project.config.github_repo) return;
    const [owner, repo] = project.config.github_repo.split('/');
    if (!owner || !repo) return;
    try {
      const prs = await listOpenPullRequestsSnapshot(owner, repo);
      for (const row of prs) {
        if (row.number === undefined || row.title === undefined || row.url === undefined
          || row.state === undefined || row.isDraft === undefined || row.baseRefName === undefined) continue;
        const pr: GhPullRequest = {
          number: row.number, title: row.title, url: row.url, state: row.state,
          isDraft: row.isDraft, headRefName: row.headRefName, baseRefName: row.baseRefName,
        };
        const issueId = parseIssueIdFromText(pr.headRefName);
        if (!issueId) continue;
        const existing = pullRequests.get(issueId) ?? [];
        existing.push(pr);
        pullRequests.set(issueId, existing);
      }
    } catch {
      // ignore repo-specific failures
    }
  }));

  for (const [issueId, prs] of pullRequests) {
    pullRequests.set(issueId, sortPullRequests(prs));
  }

  return pullRequests;
}

interface WorkspaceScanResult {
  workspacePath: string;
  hasPlanning: boolean;
  hasPrd: boolean;
  hasState: boolean;
  hasXbrief: boolean;
  xbriefPath: string | null;
  xbriefMtime: number | null;
  hasTasks: boolean;
}

async function scanWorkspace(
  workspacesDir: string,
  workspaceName: string,
): Promise<WorkspaceScanResult> {
  const workspacePath = join(workspacesDir, workspaceName);
  const projectRoot = join(workspacesDir, '..');
  const workspaceEntries = new Set(await readdir(workspacePath).catch(() => [] as string[]));
  const panEntries = workspaceEntries.has(PAN_DIRNAME)
    ? new Set(await readdir(join(workspacePath, PAN_DIRNAME)).catch(() => [] as string[]))
    : new Set<string>();
  const issueMatch = workspaceName.match(new RegExp(`^feature-(${RALLY_ID}|[a-z]+-\\d+)$`, 'i'));
  const issueId = issueMatch ? issueMatch[1].toUpperCase() : null;
  const specEntry = issueId
    ? await Effect.runPromise(findSpecByIssue(projectRoot, issueId)).catch(() => null)
    : null;
  const xbriefPath = specEntry ? specEntry.path : null;
  let xbriefMtime: number | null = null;
  if (xbriefPath) {
    try {
      const stats = await stat(xbriefPath);
      xbriefMtime = stats.mtimeMs;
    } catch {
      xbriefMtime = null;
    }
  }

  return {
    workspacePath,
    hasPlanning: workspaceEntries.has(PAN_DIRNAME),
    hasPrd: panEntries.has('prd.md'),
    hasState: panEntries.has(PAN_CONTINUE_FILENAME),
    hasXbrief: xbriefPath !== null,
    xbriefPath,
    xbriefMtime,
    hasTasks: xbriefPath !== null,
  };
}

async function computeResourceAllocatedIssues(
  projectConfigs: ProjectConfig[],
  sharedSignals?: SharedResourceSignals,
): Promise<InternalDiscoveredIssue[]> {
  const registeredProjects = listProjectsSync() as ProjectRef[];
  const projects = projectConfigs.map((config) =>
    registeredProjects.find((entry) => entry.config.path === config.path)
      ?? { key: config.name ?? config.path, config });
  const {
    trackerIssues,
    epics,
    tmuxSessions,
    dockerContainers,
    conversations,
    linkedConversations,
    remoteAgentStates,
  } = sharedSignals ?? await captureSharedResourceSignals();
  const pullRequests = await loadOpenPullRequests(projects);

  const issueMap = new Map<string, MutableResourceIssue>();
  const projectByPrefix = new Map<string, ProjectRef>();
  for (const project of projects) {
    for (const prefix of projectPrefixes(project)) {
      projectByPrefix.set(prefix, project);
    }
  }
  // PAN-7807: a prefix that several registered projects have says nothing about the project of a ticket.
  const claimed = registeredProjects.flatMap((project) => [...new Set(projectPrefixes(project))]);
  const sharedPrefixes = new Set(claimed.filter((prefix, index) => claimed.indexOf(prefix) !== index));

  const projectRefFromResolved = (resolvedProject: ResolvedProject): ProjectRef | null =>
    projects.find((project) =>
      project.key === resolvedProject.projectKey
      || project.config.path === resolvedProject.projectPath) ?? null;

  const resolveProjectRef = (issueId: string, preferredProject?: ProjectRef): ProjectRef | null => {
    const prefix = extractPrefix(issueId) ?? '';
    const isShared = sharedPrefixes.has(prefix);
    if (preferredProject && !isShared) return preferredProject;
    const resolvedProject = resolveProjectFromIssueSync(issueId);
    if (resolvedProject) {
      const project = projectRefFromResolved(resolvedProject);
      if (project) return project;
    }
    return isShared ? null : projectByPrefix.get(prefix) ?? null;
  };

  const ensureIssue = (issueId: string, preferredProject?: ProjectRef): MutableResourceIssue | null => {
    const upper = issueId.toUpperCase();
    const existing = issueMap.get(upper);
    if (existing) return existing;

    const resolved = resolveProjectRef(upper, preferredProject);
    if (!resolved) return null;

    const tracker = trackerIssues.get(upper);
    const created: MutableResourceIssue = {
      issueId: upper,
      title: tracker?.title?.trim() || upper,
      projectName: resolved.config.name ?? resolved.key,
      branch: `feature/${upper.toLowerCase()}`,
      trackerState: typeof tracker?.state === 'string' ? tracker.state : null,
      rawTrackerState: tracker?.rawTrackerState,
      isRally: tracker?.source === 'rally',
      hasPlanning: false,
      hasPrd: false,
      hasState: false,
      isShadow: false,
      agentStatus: null,
      state: null,
      lastActivity: null,
      resourceSources: new Set<ResourceSource>(),
      resourceDetails: {
        tmuxSessions: [],
        workspacePath: null,
        localBranches: [],
        remoteBranches: [],
        prs: [],
        xbriefPath: null,
        xbriefMtime: null,
        tasksPath: null,
        prdPath: null,
        dockerContainers: [],
        actualBranch: null,
        branchDrifted: false,
        branchAheadOfMain: false,
        workspaceMissing: false,
        remoteAgent: null,
        conversations: [],
      },
      taskTotals: null,
    };
    issueMap.set(upper, created);
    return created;
  };

  for (const [issueId, tracker] of trackerIssues) {
    const issue = ensureIssue(issueId);
    if (!issue) continue;
    issue.title = tracker.title?.trim() || issue.title;
    issue.trackerState = typeof tracker.state === 'string' ? tracker.state : issue.trackerState;
    issue.rawTrackerState = tracker.rawTrackerState ?? issue.rawTrackerState;
    issue.isRally = tracker.source === 'rally';
    issue.resourceSources.add('tracker');
  }

  for (const sessionName of tmuxSessions) {
    if (!isDiscoverableAgentSession(sessionName)) {
      continue;
    }
    const issueId = parseIssueIdFromText(sessionName);
    if (!issueId) continue;
    const issue = ensureIssue(issueId);
    if (!issue) continue;
    issue.resourceSources.add('tmux');
    if (!issue.resourceDetails.tmuxSessions.includes(sessionName)) {
      issue.resourceDetails.tmuxSessions.push(sessionName);
    }
  }

  // Non-archived conversations explicitly linked to an issue are a distinct
  // resource signal from tmux/agent sessions (PAN-2602). They indicate active
  // operator attention even when no agent session is running.
  for (const conv of conversations) {
    if (!conv.issueId || conv.archivedAt) continue;
    const issue = ensureIssue(conv.issueId);
    if (!issue) continue;
    issue.resourceSources.add('conversation');
    issue.resourceDetails.conversations.push({
      id: conv.id,
      name: conv.name,
      title: conv.title,
      status: conv.status,
      tmuxSession: conv.tmuxSession,
    });
  }

  // A linked machine's conversation for an issue — a Fly work agent among
  // them — lists under that issue and opens /conv/@<env>/<name> (PAN-4734 FR-14).
  for (const conv of linkedConversations) {
    const issue = ensureIssue(conv.issueId);
    if (!issue) continue;
    issue.resourceSources.add('conversation');
    issue.resourceDetails.conversations.push({
      id: conv.id,
      name: conv.name,
      title: conv.title,
      status: conv.status,
      tmuxSession: null,
      origin: 'linked',
    });
  }

  // Remote (fly.io) work agents have no local tmux session — surface them
  // from their remote-state.json so the tree shows the issue as actively
  // worked (PAN-1676).
  for (const remoteState of remoteAgentStates) {
    const issue = ensureIssue(remoteState.issueId);
    if (!issue) continue;
    issue.resourceSources.add('remote-agent');
    issue.resourceDetails.remoteAgent = {
      vmName: remoteState.vmName,
      status: remoteState.status,
      model: remoteState.model,
      startedAt: remoteState.startedAt,
    };
    if (!issue.agentStatus) issue.agentStatus = 'active';
  }

  for (const containerName of dockerContainers) {
    const issueId = parseIssueIdFromText(containerName.replace(/feature\//g, 'feature-'));
    if (!issueId) continue;
    const issue = ensureIssue(issueId);
    if (!issue) continue;
    issue.resourceSources.add('docker');
    issue.resourceDetails.dockerContainers.push(containerName);
  }

  await Promise.all(projects.map(async (project) => {
    const projectPath = project.config.path;
    const workspacesDir = join(projectPath, 'workspaces');
    // ONE bulk tasks read per project per refresh, rather than a per-workspace
    // read each 30s TTL — the bulk shape keeps refreshes cheap as the workspace
    // count grows.
    // PAN-1990: prefer the workspaces resolver (kind='issue' rows for this
    // project); fall back to the directory scan only when the table hasn't
    // been seeded yet for this project (pre-first-boot / not yet backfilled).
    const resolverRows = listWorkspaces({ projectId: project.key, kind: 'issue' });
    const [workspaceCandidates, branches] = await Promise.all([
      resolverRows.length > 0
        ? Promise.resolve(resolverRows.map((row) => ({
            name: basename(row.path),
            issueId: (row.issueId ?? basename(row.path).replace(/^feature-/, '')).toUpperCase(),
          })))
        : readdir(workspacesDir, { withFileTypes: true })
            .then((entries) => entries
              .filter((entry) => entry.isDirectory() && entry.name.startsWith('feature-'))
              .map((entry) => ({ name: entry.name, issueId: entry.name.replace(/^feature-/, '').toUpperCase() })))
            .catch(() => []),
      loadProjectBranchSnapshot(projectPath),
    ]);

    await Promise.all(workspaceCandidates.map(async ({ name, issueId }) => {
      const issue = ensureIssue(issueId, project);
      if (!issue) return;
      const workspace = await scanWorkspace(workspacesDir, name);
      issue.resourceSources.add('workspace');
      issue.resourceDetails.workspacePath = workspace.workspacePath;
      issue.hasPlanning = workspace.hasPlanning;
      issue.hasPrd = workspace.hasPrd;
      issue.hasState = workspace.hasState;
      if (workspace.xbriefPath) {
        issue.resourceSources.add('vbrief');
        issue.resourceDetails.xbriefPath = workspace.xbriefPath;
        issue.resourceDetails.xbriefMtime = workspace.xbriefMtime;
      }
      if (workspace.hasTasks) {
        issue.resourceSources.add('tasks');
        issue.resourceDetails.tasksPath = join(workspace.workspacePath, '.tasks');
      }
      const gitInfo = await resolveAgentGitInfo(workspace.workspacePath, issue.branch);
      issue.resourceDetails.actualBranch = gitInfo.actualBranch;
      issue.resourceDetails.branchDrifted = gitInfo.branchDrifted;
      issue.resourceDetails.workspaceMissing = gitInfo.workspaceMissing;
    }));

    for (const [branch, key] of [
      ...branches.local.map((b) => [b, 'localBranches'] as const),
      ...branches.remote.map((b) => [b, 'remoteBranches'] as const),
    ]) {
      const issueId = parseIssueIdFromText(branch);
      if (!issueId) continue;
      const issue = ensureIssue(issueId, project);
      if (!issue) continue;
      issue.resourceSources.add('branch');
      if (!issue.resourceDetails[key].includes(branch)) {
        issue.resourceDetails[key].push(branch);
      }
      if (branches.ahead.has(branch)) {
        issue.resourceDetails.branchAheadOfMain = true;
      }
    }
  }));

  for (const [issueId, prs] of pullRequests) {
    const issue = ensureIssue(issueId);
    if (!issue) continue;
    issue.resourceSources.add('pr');
    issue.resourceDetails.prs = prs;
    const bestTitle = prs.find((pr) => !pr.isDraft)?.title ?? prs[0]?.title;
    issue.title = issue.title === issue.issueId && bestTitle ? bestTitle : issue.title;
  }

  // PAN-3917 FR-12: agent liveness is the terminal backend's, read live. One
  // inventory read answers for every issue — there is no per-session mirror to
  // probe. A pane's id is its session name on the tmux adapter, so a strike or
  // planning session still attributes to its issue (PAN-1682).
  const panesById = new Map((await getBackendPanes()).map((pane) => [pane.id, pane]));
  for (const issue of issueMap.values()) {
    const panes = issue.resourceDetails.tmuxSessions
      .map((sessionName) => panesById.get(sessionName))
      .filter((pane): pane is NonNullable<typeof pane> => pane !== undefined);
    if (panes.length === 0) continue;

    const best = panes.find((pane) => pane.state === 'working')
      ?? panes.reduce((a, b) => ((a.stateSince ?? 0) >= (b.stateSince ?? 0) ? a : b));
    issue.agentStatus = best.state;

    const lastActivity = Math.max(...panes.map((pane) => pane.stateSince ?? 0));
    issue.lastActivity = lastActivity > 0 ? lastActivity : null;
  }

  // PAN-3917 FR-6: the pipeline position is derived, one batched forge read
  // per project. Only issues with live resources are worth the read.
  const derivable = [...issueMap.values()].filter(shouldDeriveIssueState);
  if (derivable.length > 0) {
    const byProject = new Map<string, string[]>();
    for (const issue of derivable) {
      const projectPath = resolveProjectFromIssueSync(issue.issueId)?.projectPath;
      if (!projectPath) continue;
      byProject.set(projectPath, [...(byProject.get(projectPath) ?? []), issue.issueId]);
    }
    const loaded = await Promise.allSettled(
      [...byProject.entries()].map(([projectPath, issueIds]) => loadIssueStatesForProject(projectPath, issueIds)),
    );
    for (const outcome of loaded) {
      if (outcome.status !== 'fulfilled') continue;
      for (const [issueId, derived] of outcome.value) {
        const issue = issueMap.get(issueId);
        if (issue) issue.state = derived.trackerUnknown && derived.state === 'backlog' ? null : derived.state;
      }
    }
  }

  const memberships = new Map<string, PipelineMembership>();
  const unavailableProjects = new Set<string>();
  const projectMemberships = readPipelineMembershipSnapshotsForProjects(projects.map((project) => project.config));
  for (const result of projectMemberships) {
    if (result.error) unavailableProjects.add(result.project.name);
    for (const membership of result.memberships ?? []) {
      ensureIssue(membership.issueId);
      memberships.set(membership.issueId, membership);
    }
  }

  const findDraftPrd = createDraftPrdFinder();
  await Promise.all([...issueMap.values()].map(async (issue) => {
    const project = resolveProjectRef(issue.issueId);
    if (!project) return;
    const workspacePath = join(project.config.path, 'workspaces', `feature-${issue.issueId.toLowerCase()}`);
    const draft = await findDraftPrd(project.config.path, issue.issueId, workspacePath).catch(() => null);
    if (!draft) return;
    issue.resourceSources.add('prd');
    issue.resourceDetails.prdPath = draft.path;
    issue.hasPrd = true;
  }));

  // Issues that aged out of the tracker sync window (closed long ago) still
  // surface here through their surviving local resources, but carry no tracker
  // row — their title fell back to the bare identifier. Resolve those titles
  // through the tracker's per-issue door, memoized across passes (PAN-3337).
  const untitledIssueIds = [...issueMap.values()]
    .filter((issue) => issue.resourceSources.size > 0 && issue.title === issue.issueId)
    .map((issue) => issue.issueId);
  if (untitledIssueIds.length > 0) {
    const fallbackTitles = await resolveMissingIssueTitles(untitledIssueIds).catch(() => new Map<string, string>());
    for (const issue of issueMap.values()) {
      const title = fallbackTitles.get(issue.issueId);
      if (title && issue.title === issue.issueId) issue.title = title;
    }
  }

  // The canonical resolver owns pipeline inclusion whenever it returns a verdict.
  // While a project's membership is unavailable, retain only rows backed by a live
  // resource so a transient tracker failure cannot erase running work.
  const discoveredIssues = [...issueMap.values()]
    .filter((issue) => issue.resourceSources.size > 0)
    .filter((issue) => {
      const membership = memberships.get(issue.issueId);
      return membership?.inPipeline === true
        || (membership?.bucket === 'clean_terminal' && isLiveResource(issue))
        || (!membership && unavailableProjects.has(issue.projectName) && isLiveResource(issue));
    })
    .map((issue) => {
        const membership = memberships.get(issue.issueId);
        const hasTmux = issue.resourceDetails.tmuxSessions.length > 0;
        const hasRecentHeartbeat = hasRecentActivity(issue.lastActivity);
        const stateLabel = deriveStateLabel(issue, hasTmux, hasRecentHeartbeat, membership);
        const isRemoteRunning = issue.resourceDetails.remoteAgent?.status === 'running'
          || issue.resourceDetails.remoteAgent?.status === 'starting';
        const status = (hasTmux && (issue.agentStatus === 'active' || hasRecentHeartbeat)) || isRemoteRunning
          ? 'running'
          : issue.hasState
            ? 'has_state'
            : 'idle';

        return {
          issueId: issue.issueId,
          title: issue.title,
          projectName: issue.projectName,
          branch: issue.branch,
          status,
          stateLabel,
          agentStatus: issue.agentStatus,
          hasPlanning: issue.hasPlanning,
          hasPrd: issue.hasPrd,
          hasState: issue.hasState,
          isShadow: issue.isShadow,
          isRally: issue.isRally,
          childCount: trackerIssues.get(issue.issueId)?.totalChildCount,
          completedCount: trackerIssues.get(issue.issueId)?.completedChildCount,
          inProgressCount: trackerIssues.get(issue.issueId)?.inProgressChildCount,
          createdAt: trackerIssues.get(issue.issueId)?.createdAt,
          epic: epics.get(issue.issueId),
          state: issue.state,
          rawTrackerState: issue.rawTrackerState,
          resourceSources: new Set([...issue.resourceSources].sort()),
          resourceDetails: issue.resourceDetails,
          taskTotals: issue.taskTotals,
          pipelineBucket: membership?.bucket,
          specOnlyPlanned: membership
            ? membership.bucket === 'planned_backlog'
              && membership.reasons.includes(PLANNED_BACKLOG_SPEC_ONLY_REASON)
            : undefined,
          resourceDrift: membership ? !membership.inPipeline : undefined,
        } satisfies InternalDiscoveredIssue;
      });

  return discoveredIssues.sort((a, b) => compareIssueIds(a.issueId, b.issueId));
}

function toPublicResourceIssue(issue: InternalDiscoveredIssue): ResourceAllocatedIssue {
  return {
    ...issue,
    resourceSources: [...issue.resourceSources],
    resourceDetails: summarizeResourceDetails(issue.resourceDetails),
  };
}

function rebuildCombinedResourceSnapshot(): ResourceAllocatedIssue[] {
  const detailed = [...projectResourceSnapshots.values()]
    .flatMap((snapshot) => snapshot.detailed)
    .sort((a, b) => compareIssueIds(a.issueId, b.issueId));
  const publicIssues = detailed.map(toPublicResourceIssue);
  cachedDetailedResourceIssues = detailed;
  cachedResourceIssues = {
    value: publicIssues,
    computedAt: Math.max(0, ...[...projectResourceSnapshots.values()].map((snapshot) => snapshot.computedAt)),
  };
  return publicIssues;
}

function publishProjectResourceSnapshot(project: ProjectConfig, issues: InternalDiscoveredIssue[]): void {
  projectResourceSnapshots.set(project.path, {
    detailed: issues,
    public: issues.map(toPublicResourceIssue),
    computedAt: Date.now(),
  });
  rebuildCombinedResourceSnapshot();
}

/** PAN-7251: a project's first scan goes before the other background reads, and the log says what it waited for. */
async function firstScan<T extends { membershipMs: number }>(project: ProjectConfig, scan: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const { value, timing } = await runBackgroundFirst(scan);
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
  const total = performance.now() - startedAt;
  console.log(`[resource-discovery] first scan of ${project.name ?? project.path}: ${seconds(total)} `
    + `(pipeline data ${seconds(value.membershipMs)}, the rest ${seconds(total - value.membershipMs)}); `
    + `${timing.children} children waited ${seconds(timing.waitedMs)} and ran ${seconds(timing.ranMs)} in all, `
    + `ended at +${seconds(performance.now())}`);
  return value;
}

export interface RefreshResourceAllocatedProjectsOptions {
  refreshMembership?: boolean | ((project: ProjectConfig) => boolean);
}

/** Refresh only the requested projects, capturing fleet-wide signals once for the batch. */
export async function refreshResourceAllocatedProjects(
  projects: ProjectConfig[],
  options: RefreshResourceAllocatedProjectsOptions = {},
): Promise<ResourceAllocatedIssue[]> {
  if (projects.length === 0) return cachedResourceIssues?.value ?? [];
  const sharedSignals = await captureSharedResourceSignals();
  const failures: Error[] = [];
  for (const project of projects) {
    try {
      const refresh = typeof options.refreshMembership === 'function'
        ? options.refreshMembership(project)
        : options.refreshMembership !== false;
      const scan = async (): Promise<{ issues: InternalDiscoveredIssue[]; membershipMs: number }> => {
        const startedAt = performance.now();
        if (refresh) await refreshMembershipSnapshotsForProjects([project]);
        const membershipMs = performance.now() - startedAt;
        return { issues: await computeResourceAllocatedIssues([project], sharedSignals), membershipMs };
      };
      const { issues } = isFirstScan(project.path) ? await firstScan(project, scan) : await scan();
      publishProjectResourceSnapshot(project, issues);
      // PAN-7251: without its pipeline data the scan lists live agents only, so an absent issue proves nothing.
      const [membership] = readPipelineMembershipSnapshotsForProjects([project]);
      const reason = membership?.unavailableReason;
      // Without a tracker or any issue prefix a project has no pipeline issues, so nothing is missing.
      const noIssues = reason === 'tracker_unconfigured' || (reason === 'missing_issue_prefix' && !project.issue_prefixes?.length);
      if (!membership?.error || noIssues) {
        noteProjectScanEnded(project.path);
        keepProjectList(project.path, sanitizeResourceAllocatedIssues(projectResourceSnapshots.get(project.path)?.public ?? []));
      }
      // No reason: nothing has read that data yet, because an event started this scan before the start's own. Still waiting.
      // Refused by the limit for looks is not failed: `setFirstListsListener` gathers it again when they are there (PAN-7499).
      else if (reason && firstListsTryAt(project.path) === null) noteProjectScanFailed(project.path);
    } catch (error) {
      noteProjectScanFailed(project.path);
      const failure = error instanceof Error ? error : new Error(String(error));
      failures.push(failure);
      console.warn(
        `[resource-discovery] refresh failed for ${project.name ?? project.path}; keeping last-good snapshot:`,
        failure.message,
      );
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} project resource refresh(es) failed`);
  }
  return cachedResourceIssues?.value ?? [];
}

/**
 * The scanned projects' issues, plus the first list's rows of projects that have no scan yet (PAN-7251).
 * `withKept`: also the rows from before the start, for projects without a full scan; only for a reader that shows them as old.
 */
export async function getCachedResourceAllocatedIssues(withKept = false): Promise<ResourceAllocatedIssue[]> {
  const scanned = cachedResourceIssues?.value ?? [];
  const listed = new Set(scanned.map((issue) => issue.issueId));
  const early = [...firstList].flatMap(([path, rows]) => projectResourceSnapshots.has(path) ? [] : rows.filter((row) => !listed.has(row.issueId)));
  for (const row of early) listed.add(row.issueId);
  // The project's name of today: pages group the rows by it, and it may have changed since.
  const old = !withKept ? [] : listProjectsSync().flatMap(({ key, config }) =>
    isScanned(config.path) ? [] : (keptProjectList(config.path)?.rows ?? [])
      .filter((row) => !listed.has(row.issueId)).map((row) => ({ ...row, projectName: config.name ?? key })));
  return early.length + old.length === 0 ? scanned : [...scanned, ...early, ...old].sort((a, b) => compareIssueIds(a.issueId, b.issueId));
}

/** PAN-7251: which projects were scanned since the start. An empty list means "none" only for a `ready` project. */
export function getResourceScan(withKept = false): ResourceScan {
  return buildResourceScan(listProjectsSync(), (path) => projectResourceSnapshots.get(path)?.computedAt ?? null, withKept ? (path) => keptProjectList(path)?.at ?? null : undefined,
    (path) => detailsPlan()?.isDeferred({ path }) ?? false, firstListsTryAt);
}

/** PAN-7251: fill the list from the live agents, before any project is scanned. Returns the paths that have one. */
export async function loadFirstResourceList(): Promise<ReadonlySet<string>> {
  const projects = listProjectsSync() as ProjectRef[];
  const [signals, panes] = await Promise.all([captureSharedResourceSignals(), getBackendPanes()]);
  firstList = buildFirstList({
    signals,
    panes,
    isAgentSession: isDiscoverableAgentSession,
    projectOf: (issueId) => {
      const resolved = resolveProjectFromIssueSync(issueId);
      const project = resolved && projects.find(({ key, config }) => key === resolved.projectKey || config.path === resolved.projectPath);
      return project ? { path: project.config.path, name: project.config.name ?? project.key } : null;
    },
  });
  return new Set(firstList.keys());
}

export async function discoverResourceAllocatedIssues(): Promise<ResourceAllocatedIssue[]> {
  return triggerResourceDiscoveryRefresh();
}

/** Explicit all-project refresh for tests and diagnostics; runtime callers use the project queue. */
export function triggerResourceDiscoveryRefresh(): Promise<ResourceAllocatedIssue[]> {
  if (resourceIssuesRefreshPromise) return resourceIssuesRefreshPromise;
  resourceIssuesRefreshPromise = refreshResourceAllocatedProjects(
    listProjectsSync().map((entry) => entry.config),
  ).finally(() => {
    resourceIssuesRefreshPromise = null;
  });
  return resourceIssuesRefreshPromise;
}

export async function discoverResourceAllocatedIssuesFresh(): Promise<ResourceAllocatedIssue[]> {
  const projects = listProjectsSync().map((entry) => entry.config);
  await refreshMembershipSnapshotsForProjects(projects);
  return (await computeResourceAllocatedIssues(projects)).map(toPublicResourceIssue);
}

export function sanitizeResourceAllocatedIssues(issues: ResourceAllocatedIssue[]): ResourceAllocatedIssue[] {
  return issues.map((issue) => ({
    ...issue,
    resourceDetails: {
      hasWorkspace: issue.resourceDetails.hasWorkspace,
      localBranchCount: issue.resourceDetails.localBranchCount,
      remoteBranchCount: issue.resourceDetails.remoteBranchCount,
      tmuxSessionCount: issue.resourceDetails.tmuxSessionCount,
      prs: issue.resourceDetails.prs.map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        isDraft: pr.isDraft,
      })),
      hasXbrief: issue.resourceDetails.hasXbrief,
      hasTasks: issue.resourceDetails.hasTasks,
      hasPrd: issue.resourceDetails.hasPrd,
      dockerContainerCount: issue.resourceDetails.dockerContainerCount,
      actualBranch: issue.resourceDetails.actualBranch,
      branchDrifted: issue.resourceDetails.branchDrifted,
      branchAheadOfMain: issue.resourceDetails.branchAheadOfMain,
      workspaceMissing: issue.resourceDetails.workspaceMissing,
      remoteAgent: issue.resourceDetails.remoteAgent ?? null,
      conversations: issue.resourceDetails.conversations.map(publicConversation),
    },
  }));
}

export function toPublicResourceDetailIdentifiers(details: InternalResourceDetails): ResourceDetailIdentifiers {
  return summarizeResourceDetailIdentifiers(details);
}

export async function getResourceDetailIdentifiers(issueId: string): Promise<ResourceDetailIdentifiers | null> {
  const normalizedIssueId = issueId.toUpperCase();
  const cachedMatch = cachedDetailedResourceIssues?.find((entry) => entry.issueId === normalizedIssueId);
  return cachedMatch ? toPublicResourceDetailIdentifiers(cachedMatch.resourceDetails) : null;
}

export function groupResourceAllocatedIssuesByProject(issues: ResourceAllocatedIssue[]): Array<{
  name: string;
  path: string;
  features: ResourceAllocatedIssue[];
}> {
  const projectTree = new Map<string, { name: string; path: string; features: ResourceAllocatedIssue[] }>();

  for (const issue of issues) {
    const existing = projectTree.get(issue.projectName);
    if (existing) {
      existing.features.push(issue);
      continue;
    }
    projectTree.set(issue.projectName, {
      name: issue.projectName,
      path: issue.projectName,
      features: [issue],
    });
  }

  return [...projectTree.values()]
    .map((project) => ({
      ...project,
      features: project.features.sort((a, b) => compareIssueIds(a.issueId, b.issueId)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** `GET /api/command-deck/projects`: the list by project. PAN-7255: with the scan state, `{ projects, scan }`. */
export async function readProjectTree(withScan: boolean): Promise<unknown> {
  // Read before the list: a project that is ready here has its scanned rows in the list.
  const scan = withScan ? getResourceScan() : null;
  const projects = groupResourceAllocatedIssuesByProject(sanitizeResourceAllocatedIssues(await getCachedResourceAllocatedIssues()));
  return scan ? { projects, scan } : projects;
}

export function resetResourceAllocatedIssuesCacheForTests(): void {
  projectResourceSnapshots.clear();
  firstList = new Map();
  resetProjectScansForTests();
  setKeptListStore(null);
  cachedResourceIssues = null;
  cachedDetailedResourceIssues = null;
  resourceIssuesRefreshPromise = null;
}
