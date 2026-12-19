/**
 * Explorer roots (PAN-5183, FR-1, FR-A2).
 *
 * A root id names the directory tree the explorer shows:
 *   - `project:<key>`  the project's primary checkout, read-only;
 *   - `issue:<ID>`     the issue's feature workspace, writable;
 *   - `workspace:<id>` a scratch edit workspace, writable, accepted only
 *     under the D-A4 rule (see resolveWorkspaceRoot);
 *   - `knowledge:<key>` the project's OKF bundle when it lies outside the project, read-only (PAN-6388).
 *   - `target:<key>:<enc>` a project's registered secondary target, or an active
 *     scratch row's directory refused by D-A4, read-only (PAN-6653).
 * Any failure to resolve is ROOT_NOT_FOUND.
 */
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { parseTargetRootValue } from '@overdeck/contracts';
import { parseIssueId } from '../../../../lib/issue-id.js';
import { resolveKnowledgeBundleRoot } from '../../../../lib/memory/injection.js';
import { defaultBranchForRepo } from '../../../../lib/project-repos.js';
import { listProjectsAsync, resolveProjectFromIssue } from '../../../../lib/projects.js';
import { isWikiRoot } from '../../../../lib/wiki/scan.js';
import { getWorkspaceById, listProjectTargets, listWorkspaces } from '../../../../lib/workspaces/resolver.js';
import { getWorkspacePathForIssue } from '../../workspace-paths.js';
import { isInsidePath } from '../file-at-path.js';
import { explorerError } from './errors.js';

export interface ExplorerRoot {
  kind: 'project' | 'issue' | 'workspace' | 'knowledge' | 'target';
  /** Canonical root id: project:<key> | issue:<UPPER-ID> | workspace:<id> | knowledge:<key> | target:<key>:<enc>. */
  id: string;
  /** realpath of the root directory. */
  absPath: string;
  /** false for project, knowledge and target roots. */
  writable: boolean;
  projectKey: string;
  issueId?: string;
  workspaceId?: string;
  defaultBranch: string;
}

function notFound(message: string): never {
  throw new Error(message);
}

async function realDirectory(path: string): Promise<string> {
  const real = await realpath(path);
  if (!(await stat(real)).isDirectory()) notFound(`${path} is not a directory`);
  return real;
}

async function findProject(key: string) {
  return (await listProjectsAsync()).find((p) => p.key === key) ?? null;
}

async function resolveProjectRoot(key: string): Promise<ExplorerRoot> {
  const project = await findProject(key);
  if (!project) notFound(`unknown project ${key}`);
  const absPath = await realDirectory(project.config.path);
  return {
    kind: 'project',
    id: `project:${key}`,
    absPath,
    writable: false,
    projectKey: key,
    defaultBranch: defaultBranchForRepo(project.config, absPath),
  };
}

/**
 * PAN-6388 D14: the real path of a project's OKF bundle, when it is a wiki root
 * (index.md + log.md) inside the operator's real home directory; otherwise null.
 * The knowledge root and pan.wikiRoots both use it, so they always agree.
 */
export async function resolveProjectBundle(key: string): Promise<string | null> {
  const project = await findProject(key);
  if (!project) return null;
  const bundle = await resolveKnowledgeBundleRoot({ projectPath: project.config.path });
  if (!bundle) return null;
  const absPath = await realpath(bundle).catch(() => null);
  if (!absPath || !(await stat(absPath)).isDirectory()) return null;
  if (!isInsidePath(await realpath(homedir()), absPath)) return null;
  return (await isWikiRoot(absPath)) ? absPath : null;
}

/** PAN-6388 D2: a project's OKF bundle as a read-only root. */
async function resolveKnowledgeRoot(key: string): Promise<ExplorerRoot> {
  const project = await findProject(key);
  if (!project) notFound(`unknown project ${key}`);
  const absPath = await resolveProjectBundle(key);
  if (!absPath) notFound(`project ${key} has no knowledge bundle with index.md and log.md inside the home directory`);
  return {
    kind: 'knowledge',
    id: `knowledge:${key}`,
    absPath,
    writable: false,
    projectKey: key,
    defaultBranch: defaultBranchForRepo(project.config, absPath),
  };
}

async function resolveIssueRoot(rawId: string): Promise<ExplorerRoot> {
  if (!parseIssueId(rawId)) notFound(`invalid issue id ${rawId}`);
  const resolved = await Effect.runPromise(resolveProjectFromIssue(rawId));
  if (!resolved) notFound(`no project for ${rawId}`);
  const { workspacePath } = getWorkspacePathForIssue(resolved.projectPath, rawId);
  const absPath = await realDirectory(workspacePath);
  const issueId = rawId.toUpperCase();
  const project = await findProject(resolved.projectKey);
  return {
    kind: 'issue',
    id: `issue:${issueId}`,
    absPath,
    writable: true,
    projectKey: resolved.projectKey,
    issueId,
    defaultBranch: defaultBranchForRepo(project?.config ?? null, absPath),
  };
}

/**
 * D-A4: a scratch row may point at the project's primary checkout or at any
 * directory. Only an active scratch row on a `scratch/` branch whose path is
 * a real directory strictly inside the project's workspaces dir, and is not
 * the primary checkout, becomes a writable root.
 */
async function resolveWorkspaceRoot(id: string): Promise<ExplorerRoot> {
  const row = getWorkspaceById(id);
  if (!row) notFound(`unknown workspace ${id}`);
  if (row.kind !== 'scratch') notFound(`workspace ${id} is not a scratch workspace`);
  if (row.isArchived) notFound(`workspace ${id} is archived`);
  if (!row.branchName?.startsWith('scratch/')) notFound(`workspace ${id} is not on a scratch/ branch`);
  const project = await findProject(row.projectId);
  if (!project) notFound(`unknown project ${row.projectId}`);
  const absPath = await realDirectory(row.path);
  const primary = await realpath(project.config.path);
  if (absPath === primary) notFound(`workspace ${id} is the primary checkout`);
  const workspacesDir = await realpath(join(project.config.path, project.config.workspace?.workspaces_dir || 'workspaces'));
  if (absPath === workspacesDir || !isInsidePath(workspacesDir, absPath)) {
    notFound(`workspace ${id} is outside ${workspacesDir}`);
  }
  return {
    kind: 'workspace',
    id: `workspace:${id}`,
    absPath,
    writable: true,
    projectKey: row.projectId,
    workspaceId: id,
    defaultBranch: row.parentBranch ?? defaultBranchForRepo(project.config, absPath),
  };
}

/**
 * PAN-6653: a project's secondary target, or the directory of an active scratch row
 * (a `--target-path` workspace that D-A4 refuses as a writable root), as a read-only root.
 */
async function resolveTargetRoot(value: string): Promise<ExplorerRoot> {
  const parsed = parseTargetRootValue(value);
  if (!parsed) notFound(`invalid target root ${value}`);
  const project = await findProject(parsed.projectKey);
  if (!project) notFound(`unknown project ${parsed.projectKey}`);
  const absPath = await realDirectory(parsed.path);
  if (absPath !== parsed.path) notFound(`target path ${parsed.path} is not a real path`);
  if (absPath === (await realpath(project.config.path))) notFound(`target ${absPath} is the primary checkout`);
  const registered = [
    ...listProjectTargets(parsed.projectKey).map((t) => t.path),
    ...listWorkspaces({ projectId: parsed.projectKey, kind: 'scratch' }).map((w) => w.path),
  ];
  const reals = await Promise.all(registered.map((p) => realpath(p).catch(() => null)));
  if (!reals.includes(absPath)) notFound(`${absPath} is not a registered target of ${parsed.projectKey}`);
  return {
    kind: 'target',
    id: `target:${value}`,
    absPath,
    writable: false,
    projectKey: parsed.projectKey,
    defaultBranch: defaultBranchForRepo(project.config, absPath),
  };
}

export async function resolveExplorerRoot(rootId: string): Promise<ExplorerRoot> {
  const colon = rootId.indexOf(':');
  const prefix = colon < 0 ? '' : rootId.slice(0, colon);
  const rest = colon < 0 ? '' : rootId.slice(colon + 1);
  try {
    if (rest === '') notFound('empty root id');
    switch (prefix) {
      case 'project':
        return await resolveProjectRoot(rest);
      case 'issue':
        return await resolveIssueRoot(rest);
      case 'workspace':
        return await resolveWorkspaceRoot(rest);
      case 'knowledge':
        return await resolveKnowledgeRoot(rest);
      case 'target':
        return await resolveTargetRoot(rest);
      default:
        return notFound(`unknown root kind ${JSON.stringify(prefix)}`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw explorerError('ROOT_NOT_FOUND', `Explorer root ${JSON.stringify(rootId)} not found: ${reason}`);
  }
}
