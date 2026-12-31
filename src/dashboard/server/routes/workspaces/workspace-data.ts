/**
 * Workspace-data route module — extracted from routes/workspaces.ts (B / wave 2, seam 1).
 *
 * Read-only workspace query + plan/UAT endpoints:
 *   GET    /api/workspace-stack-health
 *   GET    /api/workspaces/:issueId
 *   POST   /api/workspaces
 *   GET    /api/workspaces/:issueId/plan
 *   GET    /api/workspaces/:issueId/uat-context
 *   PATCH  /api/workspaces/:issueId/plan/inspection-policy
 *
 * Shared singletons (project path, workspace info, container status, pending ops,
 * review reconciliation, readJsonBody, spawnPanCommand, requireTrustedMutationOrigin)
 * stay owned by ../workspaces.js and are imported here.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { GitRefusedError, hostGitEnv } from '../../../../lib/git/folder-git.js';
import { requireIssueProjectPath } from '../../../../lib/issue-home.js';
import { parseIssueId } from '../../../../lib/issue-id.js';
import { issueProjectConfig, issueProjectPath } from '../../../../lib/issue-project-path.js';
import {
  resolveProjectFromIssueSync,
  getProjectSync,
} from '../../../../lib/projects.js';
import { readRemovedFolder } from '../../../../lib/workspaces/kept-records.js';
import { loadWorkspaceMetadata } from '../../../../lib/remote/workspace-metadata.js';
import {
  collectDockerContainerLifecycleSnapshot,
  getWorkspaceStackHealth,
  type WorkspaceStackHealth,
} from '../../../../lib/workspace/stack-health.js';
import type { DockerContainerLifecycle } from '../../../../lib/docker-stats.js';
import { capturePane } from '../../../../lib/tmux.js';
import { tmuxSessionNameSnapshot } from '../../../../lib/tmux-session-snapshot.js';
import { getActiveSessionModel } from '../../../../lib/cost-parsers/jsonl-parser.js';
import type { AgentState } from '../../../../lib/agents/agent-state.js';
import { listStashesCached, isSalvageableStash } from '../../../../lib/stashes.js';
import { VcsError } from '../../../../lib/errors.js';
import { findPlan, isPlanningComplete, parseXBriefDocument, serializeXBriefDocument } from '../../../../lib/xbrief/io.js';
import { getIssueCostFromRollup } from '../../../../lib/overdeck/cost-sync.js';
import { readIssueMrUrl } from '../../services/issue-mr-url.js';
import { resolveIssueHeadlineCost } from '../../services/issue-cost-resolver.js';
import { getCachedRunningAgents } from '../../services/running-agents-cache.js';
import { PAN_CONTINUE_FILENAME, PAN_DIRNAME } from '../../../../lib/pan-dir/types.js';
import { getWorkspacePathForIssue } from '../../workspace-paths.js';
import { criticalPath, actionableDoc } from '../../../../lib/xbrief/dag.js';
import { readIssuePlan } from '../../../../lib/overdeck/issue-documents.js';
import { subItemsOf, XBRIEF_INSPECTION_POLICIES } from '../../../../lib/xbrief/types.js';
import type { XBriefDocument, XBriefInspectionPolicy } from '../../../../lib/xbrief/types.js';
import { getChangedFiles, getDiffBase, getDiffStat } from '../../../../lib/cloister/review-context.js';
import type { ChangedFile } from '../../../../lib/cloister/review-context.js';
import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import {
  getWorkspaceInfoForIssue,
  getContainerStatusAsync,
  getPendingOperation,
  readJsonBody,
  spawnPanCommand,
  requireTrustedMutationOrigin,
} from '../workspaces.js';
import {
  readContainerStatusCached,
  readMrUrlCached,
  readWorkspaceAheadBehind,
  readWorkspaceGitStatus,
} from '../../services/workspace-status-reader.js';

function getWorkspaceLocation(issueId: string): 'local' | 'remote' | undefined {
  try {
    const meta = loadWorkspaceMetadata(issueId);
    if (meta?.location) return meta.location as 'local' | 'remote';
  } catch { /* non-fatal */ }
  return undefined;
}
/**
 * PAN-6174: every process-backed read of the workspace detail route, each one
 * cached or shared (workspace-status-reader.ts, the 2 s tmux snapshot). The
 * pane is captured only when the tmux session exists.
 */
export async function readWorkspaceDetailFacts(input: {
  issueId: string;
  workspacePath: string;
  projectPath: string;
  hasDocker: boolean;
  pendingOperation: { type: string; status: string; startedAt: string } | null;
}) {
  const agentSession = `agent-${input.issueId.toLowerCase()}`;
  const op = input.pendingOperation;
  // With any pending stack operation, read docker itself: the collector's snapshot may predate the operation's end.
  const loadContainers = () => getContainerStatusAsync(input.issueId, input.projectPath, { fresh: op !== null });
  // A running stack operation reads live; a started or finished one changes the key.
  const containersRead = !input.hasDocker
    ? Promise.resolve(null)
    : op?.status === 'running'
      ? loadContainers()
      : readContainerStatusCached(
        `${input.issueId.toUpperCase()}|${op ? `${op.type}:${op.status}:${op.startedAt}` : 'none'}`,
        loadContainers,
      );
  const [shellGit, repoGit, containers, mrUrl, tmuxSessions] = await Promise.all([
    readWorkspaceGitStatus(input.workspacePath),
    readWorkspaceAheadBehind(input.workspacePath),
    containersRead,
    readMrUrlCached(input.issueId, () => readIssueMrUrl(input.issueId, input.workspacePath)),
    tmuxSessionNameSnapshot(),
  ]);
  const hasTmuxSession = tmuxSessions.has(agentSession);
  const paneOutput = hasTmuxSession ? await capturePane(agentSession, 50).catch(() => '') : '';
  return { shellGit, repoGit, containers, mrUrl, hasTmuxSession, paneOutput };
}

/**
 * Fallback branch info for a workspace with no real `.git` checkout —
 * `readWorkspaceGitStatus()` shells real git and returns null there. The
 * obviously-fake FIX-1 UAT fixture (PAN-3362) has a persisted work-agent
 * `branch` (written through the canonical agent-state write door) but no
 * on-disk checkout to shell against, so report that instead of nothing.
 *
 * Pure selection over an already-resolved agent list — the caller supplies
 * it. See getPersistedBranchFallbackAsync() for where that list comes from.
 */
export function getPersistedBranchFallback(issueAgents: AgentState[]): {
  branch: string;
  uncommittedFiles: number;
  latestCommit: string;
} | null {
  const workAgent = issueAgents.find((a) => a.role === 'work' && a.branch);
  return workAgent?.branch ? { branch: workAgent.branch, uncommittedFiles: 0, latestCommit: '' } : null;
}

/**
 * Reads through the same request-local, TTL-cached agent projection this
 * route already uses for cost resolution (getCachedRunningAgents(), below)
 * instead of a fresh per-request SQLite query. Most requests hit the 3-second
 * in-memory cache directly; the rare cache miss is deduplicated across
 * concurrent requests by that cache's own single-flight promise, so the
 * synchronous decode of the agents table happens at most once per TTL window
 * rather than once per workspace-detail request (review finding, PAN-3362
 * UAT cycle 4 — the previous fix still ran a fresh synchronous SQLite read
 * on every request that reached it).
 */
export async function getPersistedBranchFallbackAsync(issueId: string): Promise<{
  branch: string;
  uncommittedFiles: number;
  latestCommit: string;
} | null> {
  const cachedAgents = await getCachedRunningAgents();
  const issueAgents = cachedAgents.filter((a) => a.issueId.toUpperCase() === issueId.toUpperCase());
  return getPersistedBranchFallback(issueAgents);
}
/** PAN-7198: the status of every item and sub-item of a plan, by ID. */
export function planStatuses(doc: XBriefDocument): Record<string, string> {
  const statuses: Record<string, string> = {};
  for (const item of doc.plan.items ?? []) {
    for (const entry of [item, ...subItemsOf(item)]) {
      if (entry.id) statuses[entry.id] = entry.status;
    }
  }
  return statuses;
}

export interface UatContextAcceptanceCriterion {
  id: string;
  title: string;
  status: string;
  itemId: string;
  itemTitle: string;
}

export interface UatContextDeliverable {
  id: string;
  title: string;
  status: string;
  action?: string;
}

export interface UatContextChangedFile {
  path: string;
  status: 'M' | 'A' | 'D' | 'R' | 'C' | 'U';
  additions: number;
  deletions: number;
}

interface UatContextPlanFields {
  acceptanceCriteria: UatContextAcceptanceCriterion[];
  deliverables: UatContextDeliverable[];
  proposal: string | null;
}

interface UatContextGitFields {
  changedFiles: UatContextChangedFile[];
  changedFilesTotal: number;
  changedFilesOmitted: number;
  diffStat: { stat: string; truncated: boolean } | null;
  source: { files: 'git' | 'none' };
}

const MAX_UAT_CONTEXT_CHANGED_FILES = 12;
const MAX_UAT_CONTEXT_DIFF_STAT_LENGTH = 4_000;

export function assembleUatContextPlanFields(doc: XBriefDocument | null): UatContextPlanFields {
  if (!doc) {
    return { acceptanceCriteria: [], deliverables: [], proposal: null };
  }

  const acceptanceCriteria: UatContextAcceptanceCriterion[] = [];
  const deliverables: UatContextDeliverable[] = [];

  for (const item of doc.plan.items ?? []) {
    deliverables.push({
      id: item.id,
      title: item.title,
      status: item.status,
      ...(item.narrative?.Action ? { action: item.narrative.Action } : {}),
    });

    const subItems = subItemsOf(item);
    if (subItems.length === 0) continue;

    const taggedAcceptanceCriteria = subItems.filter(
      (subItem) => subItem.metadata?.kind === 'acceptance_criterion',
    );
    const selectedSubItems = taggedAcceptanceCriteria.length > 0
      ? taggedAcceptanceCriteria
      : subItems;

    for (const subItem of selectedSubItems) {
      acceptanceCriteria.push({
        id: subItem.id,
        title: subItem.title,
        status: subItem.status,
        itemId: item.id,
        itemTitle: item.title,
      });
    }
  }

  return {
    acceptanceCriteria,
    deliverables,
    proposal: doc.plan.narratives?.Proposal ?? null,
  };
}

export function emptyUatContextGitFields(): UatContextGitFields {
  return {
    changedFiles: [],
    changedFilesTotal: 0,
    changedFilesOmitted: 0,
    diffStat: null,
    source: { files: 'none' },
  };
}

export function assembleUatContextGitFields(
  changedFiles: ChangedFile[],
  diffStat: { stat: string; truncated: boolean },
): UatContextGitFields {
  if (diffStat.stat === 'Unable to compute diff stat') {
    return emptyUatContextGitFields();
  }

  const limitedChangedFiles = changedFiles
    .slice(0, MAX_UAT_CONTEXT_CHANGED_FILES)
    .map((file) => ({
      path: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
    }));

  const isDiffStatTruncated = diffStat.truncated || diffStat.stat.length > MAX_UAT_CONTEXT_DIFF_STAT_LENGTH;
  const limitedDiffStat = {
    stat: diffStat.stat.slice(0, MAX_UAT_CONTEXT_DIFF_STAT_LENGTH),
    truncated: isDiffStatTruncated,
  };

  return {
    changedFiles: limitedChangedFiles,
    changedFilesTotal: changedFiles.length,
    changedFilesOmitted: Math.max(0, changedFiles.length - limitedChangedFiles.length),
    diffStat: limitedDiffStat,
    source: { files: 'git' },
  };
}

async function readWorkspaceUatChangedFiles(workspacePath: string): Promise<UatContextGitFields> {
  if (!existsSync(workspacePath)) return emptyUatContextGitFields();

  try {
    const env = await hostGitEnv(workspacePath);
    const base = await getDiffBase(workspacePath, undefined, env);
    const [changedFiles, diffStat] = await Promise.all([
      getChangedFiles(workspacePath, base, undefined, env),
      getDiffStat(workspacePath, base, env),
    ]);

    return assembleUatContextGitFields(changedFiles, diffStat);
  } catch {
    return emptyUatContextGitFields();
  }
}
// ─── Route: GET /api/workspace-stack-health ──────────────────────────────────

export interface WorkspaceStacksRead {
  /** By upper-case issue id; without `stackHealth` when the workspace is on another machine or does not exist. */
  workspaces: Record<string, { exists: boolean; issueId: string; stackHealth?: WorkspaceStackHealth }>;
  containers: DockerContainerLifecycle[] | undefined;
}

/** The stack health of each workspace, from one listing of the containers, which it also gives: absent when no project here has a stack. An id that is not an issue id is left out. */
export async function readWorkspaceStackHealth(issueIds: readonly string[]): Promise<WorkspaceStacksRead> {
  const workspaceRequests = issueIds.flatMap((issueId) => parseIssueId(issueId) ?? []).map((parsed) => {
    const normalizedIssueId = parsed.raw.toUpperCase();
    const workspaceMetadata = (() => {
      try {
        return loadWorkspaceMetadata(normalizedIssueId);
      } catch {
        return null;
      }
    })();
    if (workspaceMetadata?.location === 'remote') {
      return {
        kind: 'response' as const,
        normalizedIssueId,
        response: { exists: true, issueId: normalizedIssueId, location: 'remote', isRemote: true },
      };
    }

    const resolved = resolveProjectFromIssueSync(normalizedIssueId);
    if (!resolved) {
      return {
        kind: 'response' as const,
        normalizedIssueId,
        response: { exists: false, issueId: normalizedIssueId },
      };
    }

    const projectConfig = getProjectSync(resolved.projectKey);
    if (!projectConfig) {
      return {
        kind: 'response' as const,
        normalizedIssueId,
        response: { exists: false, issueId: normalizedIssueId },
      };
    }
    const workspacePath = join(
      resolved.projectPath,
      projectConfig.workspace?.workspaces_dir ?? 'workspaces',
      `feature-${parsed.normalized}`,
    );
    if (!existsSync(workspacePath)) {
      return {
        kind: 'response' as const,
        normalizedIssueId,
        response: { exists: false, issueId: normalizedIssueId },
      };
    }

    return {
      kind: 'local' as const,
      normalizedIssueId,
      projectConfig,
      projectPath: resolved.projectPath,
      workspacePath,
    };
  });

  const listedContainers = workspaceRequests.some((request) =>
    request.kind === 'local' && Boolean(request.projectConfig.workspace?.docker?.compose_template)
  )
    ? await Effect.runPromise(
        collectDockerContainerLifecycleSnapshot().pipe(Effect.orElseSucceed(() => null)),
      )
    : undefined;
  const containers: DockerContainerLifecycle[] | undefined = listedContainers === null ? [] : listedContainers;

  const entries = await Promise.all(workspaceRequests.map(async (request) => {
    if (request.kind === 'response') {
      return [request.normalizedIssueId, request.response] as const;
    }

    const stackHealth = await Effect.runPromise(getWorkspaceStackHealth(request.normalizedIssueId, {
      projectConfig: { ...request.projectConfig, path: request.projectPath },
      workspacePath: request.workspacePath,
      containers,
      // A failed listing says nothing about a stack that was removed on purpose.
      reclaimAware: listedContainers !== null,
    }));

    return [request.normalizedIssueId, {
      exists: true,
      issueId: request.normalizedIssueId,
      path: request.workspacePath,
      stackHealth,
      hasDocker: Boolean(request.projectConfig.workspace?.docker?.compose_template),
      location: 'local',
    }] as const;
  }));
  return { workspaces: Object.fromEntries(entries), containers };
}

const getWorkspaceStackHealthBatchRoute = HttpRouter.add(
  'GET',
  '/api/workspace-stack-health',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, 'http://localhost');
    const issueIds = Array.from(new Set((url.searchParams.get('issueIds') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)))
      .slice(0, 100);

    const invalid = issueIds.find((issueId) => !parseIssueId(issueId));
    if (invalid !== undefined) {
      return jsonResponse({ error: `Invalid issue ID: ${invalid}` }, { status: 400 });
    }

    const { workspaces } = yield* Effect.promise(() => readWorkspaceStackHealth(issueIds));
    return jsonResponse({ workspaces });
  })),
);
// ─── Route: GET /api/workspaces/:issueId ─────────────────────────────────────

const execFileAsync = promisify(execFile);

/** PAN-7991: when Overdeck removed the folder of the issue, and whether a repository of the project still has its branch. */
async function readRemoval(issueId: string, projectPath: string): Promise<{ at: string; branch: string | null; branchKept: boolean } | undefined> {
  const record = readRemovedFolder(issueId);
  if (!record) return undefined;
  const { removedAt: at, branch } = record;
  const repositories = [projectPath, ...(issueProjectConfig(issueId)?.workspace?.repos ?? []).map((repo) => join(projectPath, repo.path))];
  const found = branch === null ? [] : await Promise.all(repositories.flatMap((cwd) => [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].map(async (ref) => {
    try {
      await execFileAsync('git', ['show-ref', '--verify', '--quiet', ref], { cwd, env: await hostGitEnv(cwd), timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  })));
  return { at, branch, branchKept: found.includes(true) };
}

const getWorkspaceRoute = HttpRouter.add(
  'GET',
  '/api/workspaces/:issueId',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const issueLower = issueId.toLowerCase();

    const workspaceInfo = getWorkspaceInfoForIssue(issueId);

        if (workspaceInfo.isRemote && workspaceInfo.vmName) {
          return jsonResponse({
            exists: true,
            issueId,
            isRemote: true,
            vmName: workspaceInfo.vmName,
            remotePath: workspaceInfo.remotePath,
            agentId: workspaceInfo.agentId,
            path: `${workspaceInfo.vmName}:${workspaceInfo.remotePath}`,
            location: 'remote',
            message: `Workspace is on remote Fly machine: ${workspaceInfo.vmName}`,
          });
        }

        const workspaceName = `feature-${issueLower}`;
        const projectPath = issueProjectPath(issueId);
        const workspacePath = projectPath ? join(projectPath, 'workspaces', workspaceName) : null;

        if (!projectPath || !workspacePath || !existsSync(workspacePath)) {
          const removed = projectPath ? yield* Effect.promise(() => readRemoval(issueId, projectPath)) : undefined;
          return jsonResponse({ exists: false, issueId, ...(removed ? { removed } : {}) });
        }

        const gitFile = join(workspacePath, '.git');
        const apiGit = join(workspacePath, 'api', '.git');
        const feGit = join(workspacePath, 'fe', '.git');
        const srcGit = join(workspacePath, 'src', '.git');
        const devcontainer = join(workspacePath, '.devcontainer');
        const overdeckState = join(workspacePath, '.overdeck');

        const hasValidStructure =
          existsSync(gitFile) ||
          existsSync(apiGit) ||
          existsSync(feGit) ||
          existsSync(srcGit) ||
          existsSync(devcontainer) ||
          existsSync(overdeckState);

        if (!hasValidStructure) {
          const location = getWorkspaceLocation(issueId);
          return jsonResponse({
            exists: true,
            corrupted: true,
            issueId,
            path: workspacePath,
            message: 'Workspace exists but is not a valid git worktree or containerized workspace',
            location,
          });
        }

        const projectConfig = issueProjectConfig(issueId);
        const dnsDomain = projectConfig?.workspace?.dns?.domain || 'localhost';
        const featureFolder = `feature-${issueLower}`;

        let frontendUrl = `https://${featureFolder}.${dnsDomain}`;
        let apiUrl = `https://api-${featureFolder}.${dnsDomain}`;

        if (projectConfig?.workspace?.dns?.entries) {
          const entries = projectConfig.workspace.dns.entries;
          if (entries[0]) {
            frontendUrl = `https://${entries[0]
              .replace('{{FEATURE_FOLDER}}', featureFolder)
              .replace('{{DOMAIN}}', dnsDomain)}`;
          }
          if (entries[1]) {
            apiUrl = `https://${entries[1]
              .replace('{{FEATURE_FOLDER}}', featureFolder)
              .replace('{{DOMAIN}}', dnsDomain)}`;
          }
        }

        let services: { name: string; url?: string }[] = [];
        const panContinueFile = join(workspacePath, PAN_DIRNAME, PAN_CONTINUE_FILENAME);
        const workspaceMd = join(workspacePath, 'WORKSPACE.md');
        const dockerCompose = join(workspacePath, 'docker-compose.yml');

        const urlSourceFile = existsSync(panContinueFile)
          ? panContinueFile
          : existsSync(workspaceMd)
          ? workspaceMd
          : null;

        if (urlSourceFile) {
          try {
            const content = yield* Effect.promise(() => readFile(urlSourceFile, 'utf-8'));
            const urlMatches = content.matchAll(/(\w+):\s*(https?:\/\/[^\s\n]+)/gi);
            for (const match of urlMatches) {
              services.push({ name: match[1], url: match[2] });
            }
          } catch {}
        }

        if (services.length === 0) {
          services = [
            { name: 'Frontend', url: frontendUrl },
            { name: 'API', url: apiUrl },
          ];
        }

        const devcontainerPath = join(workspacePath, '.devcontainer');
        let hasDocker =
          existsSync(dockerCompose) ||
          existsSync(join(workspacePath, 'compose.yaml')) ||
          existsSync(join(devcontainerPath, 'docker-compose.yml')) ||
          existsSync(join(devcontainerPath, 'docker-compose.devcontainer.yml')) ||
          existsSync(join(devcontainerPath, 'compose.yaml')) ||
          existsSync(join(devcontainerPath, 'compose.infra.yml')) ||
          existsSync(devcontainerPath);

        // For polyrepo workspaces, also check compose files inside sub-repos
        if (!hasDocker && projectConfig?.workspace?.repos) {
          for (const repo of projectConfig.workspace.repos) {
            const repoPath = join(workspacePath, repo.path);
            if (
              existsSync(join(repoPath, 'docker-compose.yml')) ||
              existsSync(join(repoPath, 'docker-compose.yaml')) ||
              existsSync(join(repoPath, 'compose.yaml'))
            ) {
              hasDocker = true;
              break;
            }
          }
        }

        const canContainerize = false;

        const pendingOperation = getPendingOperation(issueId);
        const [facts, stackHealth] = yield* Effect.promise(() => Promise.all([
          readWorkspaceDetailFacts({ issueId, workspacePath, projectPath, hasDocker, pendingOperation }),
          Effect.runPromise(getWorkspaceStackHealth(issueId, { projectConfig, emitTransitionActivity: true, reclaimAware: true })),
        ]));
        const { shellGit, repoGit, containers, mrUrl, paneOutput } = facts;
        // The issue-scoped DB read only runs when Git inspection actually
        // found nothing — every request with a real .git checkout skips it
        // entirely (review finding, PAN-3362 UAT cycle 4: it previously ran
        // unconditionally inside the Promise.all above, on every request).
        const git = shellGit ?? (yield* Effect.promise(() => getPersistedBranchFallbackAsync(issueId)));

        let hasAgent = false;
        let agentSessionId: string | null = null;
        let agentModel: string | undefined;
        let agentModelFull: string | undefined;

        if (facts.hasTmuxSession) {
          hasAgent = true;
          agentSessionId = `agent-${issueLower}`;

          // Match Anthropic models: [Opus], [Sonnet 4.6], [Haiku 4.5]
          // Also match OpenAI models: [gpt-5.4], [oai@gpt-5.4], [o3], [cx@o3], [o4-mini]
          const modelMatch = paneOutput.match(
            /\[((?:oai|cx|go)?@?(?:gpt-[0-9.]+(?:-mini|-nano|-pro)?|o[1-4](?:-mini)?(?:-high)?|gemini-[0-9.]+(?:-pro|-flash|-lite)?))[^\]]*\]/i
          ) || paneOutput.match(/\[(Opus|Sonnet|Haiku)[^\]]*\]/i);
          agentModel = modelMatch ? modelMatch[1] : undefined;

          const fullModel = getActiveSessionModel(workspacePath);
          if (fullModel) agentModelFull = fullModel;
        }

        const location = getWorkspaceLocation(issueId);
        // PAN-3917: a failed merge used to trigger a GitHub reconcile that
        // repaired the stored merge status. There is no stored merge status —
        // `services/derived-issue-state.ts` reads the PR every time, so a
        // merge that actually landed shows as `merged` on the next read.

        // PAN-6895: null when git is refused here (the worktree record is gone): unknown, not "none".
        const stashes = yield* Effect.tryPromise({
          try: () => listStashesCached(workspacePath).catch((error: unknown) => {
            if (error instanceof GitRefusedError) return null;
            throw error;
          }),
          catch: (cause) => new VcsError({
            operation: 'git stash list',
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
        });
        const salvageableStashes = stashes
          ?.filter(isSalvageableStash)
          .filter((entry) => entry.issueId === issueId.toUpperCase()) ?? null;

        const planPath = yield* findPlan(workspacePath);
        const hasPlan = planPath !== null;
        const planningComplete = hasPlan ? yield* isPlanningComplete(workspacePath) : false;
        const hasTasks = planningComplete;

        const issueData = getIssueCostFromRollup(issueId);
        const agents = yield* Effect.promise(() => getCachedRunningAgents());
        const resolvedCost = resolveIssueHeadlineCost({
          issueId: issueId,
          aggregateCost: issueData?.totalCost,
          agents,
        });

        return jsonResponse({
          exists: true,
          issueId,
          path: workspacePath,
          frontendUrl,
          apiUrl,
          mrUrl,
          hasAgent,
          agentSessionId,
          agentModel,
          agentModelFull,
          git,
          repoGit,
          services,
          containers,
          stackHealth,
          hasDocker,
          canContainerize,
          pendingOperation,
          location,
          salvageableStashes,
          planningState: {
            hasPlan,
            hasTasks,
            tasksCount: 0,
            planningComplete,
            workspacePath,
          },
          costs: issueData
            ? {
                issueId: issueId.toUpperCase(),
                totalCost: issueData.totalCost,
                resolvedTotalCost: resolvedCost.resolvedTotalCost,
                aggregateCost: resolvedCost.aggregateCost,
                liveCost: resolvedCost.liveCost,
                totalTokens: issueData.inputTokens + issueData.outputTokens + issueData.cacheReadTokens + issueData.cacheWriteTokens,
                inputTokens: issueData.inputTokens,
                outputTokens: issueData.outputTokens,
                cacheReadTokens: issueData.cacheReadTokens,
                cacheWriteTokens: issueData.cacheWriteTokens,
                models: issueData.models,
                providers: issueData.providers,
                byModel: Object.fromEntries(
                  Object.entries(issueData.models).map(([model, stats]: [string, { cost: number; tokens: number }]) => [
                    model,
                    { cost: stats.cost, tokens: stats.tokens },
                  ])
                ),
                sessions: (issueData as unknown as { sessions?: unknown[] }).sessions ?? [],
                byStage: Object.fromEntries(
                  Object.entries(issueData.stages || {}).map(([stage, stats]: [string, { cost: number; tokens: number }]) => [
                    stage,
                    { cost: stats.cost, tokens: stats.tokens },
                  ])
                ),
                budget: issueData.budget,
                budgetWarning: issueData.budgetWarning,
                lastUpdated: issueData.lastUpdated,
              }
            : {
                issueId: issueId.toUpperCase(),
                totalCost: 0,
                resolvedTotalCost: resolvedCost.resolvedTotalCost,
                aggregateCost: resolvedCost.aggregateCost,
                liveCost: resolvedCost.liveCost,
                totalTokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                models: {},
                providers: {},
                byModel: {},
                sessions: [],
                byStage: {},
                budget: undefined,
                budgetWarning: false,
              },
        });
  }))
);
// ─── Route: POST /api/workspaces ─────────────────────────────────────────────

const postWorkspacesRoute = HttpRouter.add(
  'POST',
  '/api/workspaces',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { issueId } = body as { issueId?: string };

    if (!issueId) {
      return jsonResponse({ error: 'issueId required' }, { status: 400 });
    }

    const projectPath = requireIssueProjectPath(issueId);
    const activityId = spawnPanCommand(
      ['workspace', 'create', issueId],
      `Create workspace for ${issueId}`,
      projectPath
    );
    return jsonResponse({
      success: true,
      message: `Creating workspace for ${issueId}`,
      activityId,
      projectPath,
    });
  }))
);
const getWorkspacePlanRoute = HttpRouter.add(
  'GET',
  '/api/workspaces/:issueId/plan',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const projectPath = issueProjectPath(issueId);

    const plan = projectPath ? yield* Effect.tryPromise(() => readIssuePlan(projectPath, issueId)) : null;
    if (!plan) {
      return jsonResponse(
        { error: 'No xBRIEF plan found for this workspace' },
        { status: 404 }
      );
    }

    const cp = criticalPath(actionableDoc(plan.doc));
    // The plan viewer takes the file's own text, and the live statuses beside it (PAN-7198).
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (new URL(request.url, 'http://localhost').searchParams.get('source') === 'file') {
      const source = yield* Effect.tryPromise(plan.readText);
      return jsonResponse({ source, statuses: planStatuses(plan.doc), criticalPath: cp, readFrom: plan.readFrom });
    }

    return jsonResponse({ ...plan.doc, criticalPath: cp, readFrom: plan.readFrom });
  }))
);
const getWorkspaceUatContextRoute = HttpRouter.add(
  'GET',
  '/api/workspaces/:issueId/uat-context',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    const parsed = parseIssueId(issueId);
    if (!parsed) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    const projectPath = requireIssueProjectPath(issueId);
    const { parsedIssueId, workspacePath } = getWorkspacePathForIssue(projectPath, issueId);

    const plan = yield* Effect.promise(() => readIssuePlan(projectPath, parsedIssueId).catch(() => null));
    const planFields = assembleUatContextPlanFields(plan?.doc ?? null);
    const gitFields = yield* Effect.promise(() => readWorkspaceUatChangedFiles(workspacePath));

    return jsonResponse({
      issueId: parsedIssueId,
      ...planFields,
      changedFiles: gitFields.changedFiles,
      changedFilesTotal: gitFields.changedFilesTotal,
      changedFilesOmitted: gitFields.changedFilesOmitted,
      diffStat: gitFields.diffStat,
      source: {
        plan: plan ? 'vbrief' : 'none',
        ...(plan ? { planReadFrom: plan.readFrom } : {}),
        files: gitFields.source.files,
      },
    });
  }))
);
const patchWorkspacePlanInspectionPolicyRoute = HttpRouter.add(
  'PATCH',
  '/api/workspaces/:issueId/plan/inspection-policy',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originError = requireTrustedMutationOrigin(request);
    if (originError) return originError;

    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    const body = yield* readJsonBody;
    const policy = (body as { inspectionPolicy?: unknown }).inspectionPolicy;
    if (!XBRIEF_INSPECTION_POLICIES.includes(policy as XBriefInspectionPolicy)) {
      return jsonResponse({ error: 'Invalid inspection policy' }, { status: 400 });
    }

    const projectPath = requireIssueProjectPath(issueId);
    const plan = yield* Effect.tryPromise(() => readIssuePlan(projectPath, issueId));
    // A plan that is only on the remote default branch, or on the issue's own, cannot be written.
    if (!plan || plan.readFrom === 'origin' || plan.readFrom === 'branch') {
      return jsonResponse(
        { error: 'No xBRIEF plan found for this workspace' },
        { status: 404 }
      );
    }

    const now = new Date().toISOString();
    const withPolicy = (doc: XBriefDocument): XBriefDocument => ({
      ...doc,
      xBRIEFInfo: { ...doc.xBRIEFInfo, inspectionPolicy: policy as XBriefInspectionPolicy, updated: now },
      plan: { ...doc.plan, updated: now },
    });

    // PAN-7198: write the file's own document. `plan.doc` carries live statuses, which
    // do not belong in a spec, and `in_progress` makes the file an invalid plan.
    yield* Effect.promise(async () => {
      const saved = parseXBriefDocument(await readFile(plan.path, 'utf8'), plan.path);
      await writeFile(plan.path, `${serializeXBriefDocument(withPolicy(saved))}\n`, 'utf-8');
    });
    const updated = withPolicy(plan.doc);
    const cp = criticalPath(updated);
    return jsonResponse({ ...updated, criticalPath: cp, readFrom: plan.readFrom });
  }))
);
// PAN-3917: `PATCH /api/workspaces/:issueId/tiered-execution` is deleted. The
// per-issue override was a record field (`writeRecordTieredExecutionOverride`)
// and the record plane is gone. Tiered execution resolves from the plan's
// `metadata.tiered_execution` and the global config (D11 keeps the swarm
// machinery in the tree but off the default work path).

export const workspaceDataRouteLayer = Layer.mergeAll(
  getWorkspaceStackHealthBatchRoute,
  getWorkspaceRoute,
  postWorkspacesRoute,
  getWorkspacePlanRoute,
  getWorkspaceUatContextRoute,
  patchWorkspacePlanInspectionPolicyRoute,
);

export default workspaceDataRouteLayer;
