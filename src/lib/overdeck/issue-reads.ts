import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import {
  getCachedResourceAllocatedIssues,
  getResourceScan,
  getResourceDetailIdentifiers,
  sanitizeResourceAllocatedIssues,
} from '../../dashboard/server/services/resource-discovery.js';
import { getGitHubConfig } from '../../dashboard/server/services/tracker-config.js';
import { extractPrefix, parseIssueId } from '../issue-id.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { loadRemoteAgentState } from '../remote/remote-agents.js';
import { loadWorkspaceMetadata as loadWorkspaceMetadataStatic } from '../remote/workspace-metadata.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { readWorkspacePlanSync } from '../xbrief/io.js';
import { readContinueState } from '../xbrief/continue-state.js';
import { readPipelineJournal } from '../cloister/pipeline-journal.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { findPrdAnywhere, readPrdContent } from '../prd-locations.js';

function isGitHubIssue(issueId: string): {
  isGitHub: boolean;
  owner?: string;
  repo?: string;
  number?: number;
} {
  const resolved = resolveGitHubIssue(issueId);
  if (resolved.isGitHub) {
    return { isGitHub: true, owner: resolved.owner, repo: resolved.repo, number: resolved.number };
  }
  return { isGitHub: false };
}

function getGitHubLocalPaths(): Record<string, string> {
  const ghConfig = getGitHubConfig();
  if (!ghConfig) return {};
  const out: Record<string, string> = {};
  for (const r of ghConfig.repos) {
    const localPath = (r as { localPath?: unknown }).localPath;
    if (typeof localPath === 'string') {
      out[`${r.owner}/${r.repo}`] = localPath;
    }
  }
  return out;
}

function getProjectPath(linearProjectId?: string, issuePrefix?: string): string {
  if (issuePrefix) {
    const issueId = `${issuePrefix}-1`;
    const resolved = resolveProjectFromIssueSync(issueId);
    if (resolved) return resolved.projectPath;
  }
  if (issuePrefix) {
    const config = getGitHubConfig();
    if (config) {
      for (const { owner, repo, prefix } of config.repos) {
        const repoPrefix = prefix || repo.toUpperCase().replace(/-CLI$/, '').replace(/-/g, '');
        if (repoPrefix.toUpperCase() === issuePrefix.toUpperCase()) {
          const possiblePaths = [
            join(homedir(), 'Projects', repo),
            join(homedir(), 'Projects', repo.replace(/-cli$/, '')),
            join(homedir(), 'Projects', owner, repo),
          ];
          for (const path of possiblePaths) {
            if (existsSync(path)) return path;
          }
        }
      }
    }
  }
  return join(homedir(), 'Projects');
}

export function resolveIssueProjectPath(id: string): string {
  const githubCheck = isGitHubIssue(id);
  let projectPath = '';
  if (githubCheck.isGitHub && githubCheck.owner && githubCheck.repo) {
    const localPaths = getGitHubLocalPaths();
    projectPath = localPaths[`${githubCheck.owner}/${githubCheck.repo}`] || '';
  }
  if (!projectPath) {
    const issuePrefix = extractPrefix(id) ?? id.split('-')[0];
    try { projectPath = getProjectPath(undefined, issuePrefix); } catch { projectPath = ''; }
  }
  return projectPath;
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export function getIssueTasks(id: string) {
  return Effect.gen(function* () {
    const issueLower = id.toLowerCase();
    const resolvedProject = resolveProjectFromIssueSync(id);
    const projectPath = resolvedProject?.projectPath ?? resolveIssueProjectPath(id);
    const workspacePath = projectPath ? join(projectPath, 'workspaces', `feature-${issueLower}`) : '';

    // Check for remote workspace (reads non-fatal state files)
    const { isRemoteWorkspace, remoteVmName } = yield* Effect.promise(async (): Promise<{ isRemoteWorkspace: boolean; remoteVmName: string | null }> => {
      const planningSessionName = `planning-${issueLower}`;
      try {
        const remoteState = loadRemoteAgentState(planningSessionName);
        if (remoteState?.vmName) return { isRemoteWorkspace: true, remoteVmName: remoteState.vmName };
      } catch { /* Ignore */ }

      try {
        const remoteMetadataPath = join(homedir(), '.overdeck', 'agents', planningSessionName, 'remote-workspace.json');
        if (existsSync(remoteMetadataPath)) {
          const remoteMetadata = JSON.parse(await readFile(remoteMetadataPath, 'utf-8'));
          if (remoteMetadata.vmName) return { isRemoteWorkspace: true, remoteVmName: remoteMetadata.vmName };
        }
      } catch { /* Ignore parse errors */ }

      try {
        const wsMetadata = loadWorkspaceMetadataStatic(id);
        if (wsMetadata?.vmName) return { isRemoteWorkspace: true, remoteVmName: wsMetadata.vmName };
      } catch { /* Not a remote workspace */ }

      return { isRemoteWorkspace: false, remoteVmName: null };
    });

    const doc = workspacePath ? readWorkspacePlanSync(workspacePath) : null;
    if (!doc) return jsonResponse({ error: `The xBRIEF for ${id} is missing or unreadable.` }, { status: 404 });
    const items = workspacePath ? (readContinueState(resolvePlanHome(workspacePath), id)?.items ?? {}) : {};
    // PAN-7128: an item closed on a local commit is "not pushed" until a later operator.push-observed
    // entry. The journal is read only when some item carries commit evidence.
    const lastPushObservedAt = Object.values(items).some((state) => state?.evidence?.kind === 'commit')
      ? readPipelineJournal(workspacePath).filter((entry) => entry.type === 'operator.push-observed').at(-1)?.at ?? null
      : null;
    const blockers = new Map<string, string[]>();
    for (const edge of doc.plan.edges) if (edge.type === 'blocks') blockers.set(edge.to, [...(blockers.get(edge.to) ?? []), edge.from]);
    // The dashboard task views (TasksRail/TasksPanel) contract is
    // labels: string[]. xBRIEF items carry difficulty in metadata, not labels,
    // and raw items may serialize labels as null — normalize here at the read
    // door so no consumer iterates a null.
    const tasks = doc.plan.items.map((item) => {
      const rawLabels = (item as { labels?: unknown }).labels;
      const labels = Array.isArray(rawLabels)
        ? rawLabels.filter((l): l is string => typeof l === 'string')
        : item.metadata?.difficulty
          ? [`difficulty:${item.metadata.difficulty}`]
          : [];
      const state = items[item.id];
      const claim = state?.claimedBy ? { agentId: state.claimedBy, claimedAt: state.claimedAt } : undefined;
      const evidence = state?.evidence;
      const notPushed = evidence?.kind === 'commit' && !!state?.doneAt && !(lastPushObservedAt && lastPushObservedAt > state.doneAt);
      return { ...item, labels, blockedBy: blockers.get(item.id) ?? [], claim, ...(evidence ? { evidence } : {}), ...(notPushed ? { notPushed: true } : {}) };
    });

    // Suppress unused variable warning — remoteVmName available for callers if needed
    void remoteVmName;

    return jsonResponse({
      tasks,
      workspacePath,
      count: tasks.length,
      source: 'vbrief',
      isRemote: isRemoteWorkspace,
    });
  });
}

export function getIssuePrd(id: string) {
  return Effect.gen(function* () {
    const resolvedProject = resolveProjectFromIssueSync(id);
    const projectPath = resolvedProject?.projectPath ?? resolveIssueProjectPath(id);
    const workspacePath = projectPath ? join(projectPath, 'workspaces', `feature-${id.toLowerCase()}`) : '';
    const location = projectPath ? findPrdAnywhere(projectPath, id, workspacePath) : null;
    if (!location) {
      return jsonResponse({ hasPrd: false, error: `No PRD draft for ${id}.` }, { status: 404 });
    }

    const content = yield* Effect.promise(() => readPrdContent(location));
    if (content === null) {
      return jsonResponse({ hasPrd: false, error: `The PRD draft for ${id} is unreadable.` }, { status: 404 });
    }

    return jsonResponse({
      hasPrd: true,
      content,
      path: location.path,
      status: location.status,
      format: location.format,
    });
  });
}

/**
 * PAN-7251: `withScan` answers `{ issues, scan }`, so a reader can tell "nothing is running" from
 * "not scanned yet". Without it the body stays the plain list, for tabs opened before an update.
 * `withKept` adds the rows from before the server's start, marked `kept`: only for a page that shows them as old.
 */
export function getResourceAllocatedIssues(withScan = false, withKept = false) {
  return Effect.gen(function* () {
    // Read before the list: a project that is ready here has its scanned rows in the list.
    const scan = withScan ? getResourceScan(withKept) : null;
    const issues = yield* Effect.tryPromise({
      try: async () => sanitizeResourceAllocatedIssues(await getCachedResourceAllocatedIssues(withScan && withKept)),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    return jsonResponse(scan ? { issues, scan } : issues);
  });
}

export function getIssueResourceDetails(rawId: string) {
  return Effect.gen(function* () {
    const parsedIssueId = parseIssueId(rawId);
    if (!parsedIssueId) {
      return jsonResponse({ error: 'Invalid issue id: ' + rawId }, { status: 400 });
    }
    const id = parsedIssueId.raw.toUpperCase();

    const details = yield* Effect.tryPromise({
      try: () => getResourceDetailIdentifiers(id),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });

    if (!details) {
      return jsonResponse({ error: `No resource details found for ${id}` }, { status: 404 });
    }

    return jsonResponse(details);
  });
}
export { deriveIssueState, getDerivedIssueState, loadIssueStateFacts, type IssueStateFacts } from './derived-issue-state.js';
