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

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { GitRefusedError, hostGitEnv } from '../../../../lib/git/folder-git.js';
import { parseIssueId, extractPrefix } from '../../../../lib/issue-id.js';
import { runGh } from '../../../../lib/github-quota/run-gh.js';
import {
  resolveProjectFromIssueSync,
  getProjectSync,
  findProjectByTeam,
} from '../../../../lib/projects.js';
import { loadWorkspaceMetadata } from '../../../../lib/remote/workspace-metadata.js';
import {
  collectDockerContainerLifecycleSnapshot,
  getWorkspaceStackHealth,
} from '../../../../lib/workspace/stack-health.js';
import type { DockerContainerLifecycle } from '../../../../lib/docker-stats.js';
import { capturePane } from '../../../../lib/tmux.js';
import { tmuxSessionNameSnapshot } from '../../../../lib/tmux-session-snapshot.js';
import { getActiveSessionModel } from '../../../../lib/cost-parsers/jsonl-parser.js';
import type { AgentState } from '../../../../lib/agents/agent-state.js';
import { listStashesCached, isSalvageableStash } from '../../../../lib/stashes.js';
import { VcsError } from '../../../../lib/errors.js';
import { applyItemStatuses, findPlan, isPlanningComplete, mergeContinueItemStatuses, parseXBriefDocument, readPlan, serializeXBriefDocument } from '../../../../lib/xbrief/io.js';
import { getCostsForIssue } from '../../../../lib/costs/index.js';
import { resolveIssueHeadlineCost } from '../../services/issue-cost-resolver.js';
import { getCachedRunningAgents } from '../../services/running-agents-cache.js';
import { PAN_CONTINUE_FILENAME, PAN_DIRNAME } from '../../../../lib/pan-dir/types.js';
import { getWorkspacePathForIssue } from '../../workspace-paths.js';
import { criticalPath, actionableDoc } from '../../../../lib/xbrief/dag.js';
import { findXBriefByIssue, readXBriefDocument } from '../../../../lib/xbrief/xbrief-index.js';
import { readOriginPlan } from '../../../../lib/xbrief/origin-plans.js';
import { subItemsOf, XBRIEF_INSPECTION_POLICIES } from '../../../../lib/xbrief/types.js';
import type { XBriefDocument, XBriefInspectionPolicy } from '../../../../lib/xbrief/types.js';
import { getChangedFiles, getDiffBase, getDiffStat } from '../../../../lib/cloister/review-context.js';
import type { ChangedFile } from '../../../../lib/cloister/review-context.js';
import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import {
  getProjectPath,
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
async function getMrUrlAsync(issueId: string, workspacePath: string): Promise<string | null> {
  try {
    const issueLower = issueId.toLowerCase();
    const branchName = `feature/${issueLower}`;
    const { stdout } = await runGh(['pr', 'view', branchName, '--json', 'url', '--jq', '.url'], { caller: 'ui', cwd: workspacePath, timeout: 0, env: await hostGitEnv(workspacePath) });
    const url = stdout.trim();
    if (url) return url;
  } catch {
    // fall through to the derived read below
  }
  // `gh pr view` needs a real GitHub-backed remote and a workspace checkout to
  // shell in. When there is neither, ask the derived read door, which resolves
  // the project itself and caches one `gh pr list` per repo (PAN-3917 FR-6).
  try {
    const { getDerivedIssueState } = await import('../../services/derived-issue-state.js');
    return (await getDerivedIssueState(issueId)).pr?.url ?? null;
  } catch {
    return null;
  }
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
    readMrUrlCached(input.issueId, () => getMrUrlAsync(input.issueId, input.workspacePath)),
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
function resolvePlanLocation(projectPath: string, issueId: string): Effect.Effect<{ path: string; lifecycleDir: string; doc: XBriefDocument } | null, unknown> {
  return Effect.gen(function* () {
    // PAN-2401: every doc this route returns gets the per-issue record's
    // continue-file item statuses applied — merged tasks must read 'completed', not the
    // spec's immutable 'pending'.
    const issueLower = issueId.toLowerCase();
    const workspacePath = join(projectPath, 'workspaces', `feature-${issueLower}`);

    const found = yield* findXBriefByIssue(projectPath, issueId);
    if (found) {
      const doc = yield* readXBriefDocument(found.path);
      return {
        path: found.path,
        lifecycleDir: found.lifecycleDir,
        doc: mergeContinueItemStatuses(doc, workspacePath),
      };
    }

    const planPath = yield* findPlan(workspacePath);
    if (!planPath) return null;
    const doc = yield* readPlan(planPath);
    return {
      path: planPath,
      lifecycleDir: 'workspace',
      doc: mergeContinueItemStatuses(doc, workspacePath),
    };
  });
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

/**
 * PAN-7198: the plan the GET route shows. A plan that is in no checkout here is
 * read from the remote default branch and marked `originOnly`: it cannot be written.
 */
function readPlanForDisplay(projectPath: string, issueId: string) {
  return Effect.gen(function* () {
    const location = yield* resolvePlanLocation(projectPath, issueId);
    if (location) {
      return { doc: location.doc, lifecycleDir: location.lifecycleDir, readText: () => readFile(location.path, 'utf8'), mark: {} };
    }
    const origin = yield* Effect.promise(() => readOriginPlan(projectPath, issueId));
    if (!origin) return null;
    return {
      doc: applyItemStatuses(origin.doc, origin.statuses),
      lifecycleDir: 'origin',
      readText: () => Promise.resolve(origin.text),
      mark: { originOnly: true as const },
    };
  });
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

    const parsedIds = issueIds.map((issueId) => ({ issueId, parsed: parseIssueId(issueId) }));
    const invalid = parsedIds.find(({ parsed }) => !parsed);
    if (invalid) {
      return jsonResponse({ error: `Invalid issue ID: ${invalid.issueId}` }, { status: 400 });
    }

    const workspaceRequests = parsedIds.map(({ parsed }) => {
      const normalizedIssueId = parsed!.raw.toUpperCase();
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
        `feature-${parsed!.normalized}`,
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

    const entries = yield* Effect.promise(async () => {
      const containers = workspaceRequests.some((request) =>
        request.kind === 'local' && Boolean(request.projectConfig.workspace?.docker?.compose_template)
      )
        ? await Effect.runPromise(
            collectDockerContainerLifecycleSnapshot().pipe(Effect.orElseSucceed(() => [] as DockerContainerLifecycle[])),
          )
        : undefined;

      return Promise.all(workspaceRequests.map(async (request) => {
        if (request.kind === 'response') {
          return [request.normalizedIssueId, request.response] as const;
        }

        const stackHealth = await Effect.runPromise(getWorkspaceStackHealth(request.normalizedIssueId, {
          projectConfig: { ...request.projectConfig, path: request.projectPath },
          workspacePath: request.workspacePath,
          containers,
          reclaimAware: true,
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
    });

    return jsonResponse({ workspaces: Object.fromEntries(entries) });
  })),
);
// ─── Route: GET /api/workspaces/:issueId ─────────────────────────────────────

const getWorkspaceRoute = HttpRouter.add(
  'GET',
  '/api/workspaces/:issueId',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
    const projectPath = getProjectPath(undefined, issuePrefix);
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
        const workspacePath = join(projectPath, 'workspaces', workspaceName);

        if (!existsSync(workspacePath)) {
          return jsonResponse({ exists: false, issueId });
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

        const projectConfig = findProjectByTeam(issuePrefix);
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

        const issueData = getCostsForIssue(issueId);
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
    const { issueId, projectId } = body as { issueId?: string; projectId?: string };

    if (!issueId) {
      return jsonResponse({ error: 'issueId required' }, { status: 400 });
    }

    const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
    const projectPath = getProjectPath(projectId, issuePrefix);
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
    const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
    const projectPath = getProjectPath(undefined, issuePrefix);

    const plan = yield* readPlanForDisplay(projectPath, issueId);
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
      return jsonResponse({ source, statuses: planStatuses(plan.doc), criticalPath: cp, ...plan.mark });
    }

    return jsonResponse({ ...plan.doc, criticalPath: cp, lifecycleDir: plan.lifecycleDir, ...plan.mark });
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

    const issuePrefix = parsed.prefix ?? extractPrefix(issueId) ?? issueId.split('-')[0];
    const projectPath = getProjectPath(undefined, issuePrefix);
    const { parsedIssueId, workspacePath } = getWorkspacePathForIssue(projectPath, issueId);

    const location = yield* Effect.promise(() =>
      Effect.runPromise(resolvePlanLocation(projectPath, parsedIssueId)).catch(() => null)
    );
    const planFields = assembleUatContextPlanFields(location?.doc ?? null);
    const gitFields = yield* Effect.promise(() => readWorkspaceUatChangedFiles(workspacePath));

    return jsonResponse({
      issueId: parsedIssueId,
      ...planFields,
      changedFiles: gitFields.changedFiles,
      changedFilesTotal: gitFields.changedFilesTotal,
      changedFilesOmitted: gitFields.changedFilesOmitted,
      diffStat: gitFields.diffStat,
      source: {
        plan: location ? 'vbrief' : 'none',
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

    const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
    const projectPath = getProjectPath(undefined, issuePrefix);
    const location = yield* resolvePlanLocation(projectPath, issueId);
    if (!location) {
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

    // PAN-7198: write the file's own document. `location.doc` carries live statuses, which
    // do not belong in a spec, and `in_progress` makes the file an invalid plan.
    yield* Effect.promise(async () => {
      const saved = parseXBriefDocument(await readFile(location.path, 'utf8'), location.path);
      await writeFile(location.path, `${serializeXBriefDocument(withPolicy(saved))}\n`, 'utf-8');
    });
    const updated = withPolicy(location.doc);
    const cp = criticalPath(updated);
    return jsonResponse({ ...updated, criticalPath: cp, lifecycleDir: location.lifecycleDir });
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
