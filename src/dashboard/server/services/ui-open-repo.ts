/**
 * Resolve a portable code link (PAN-6657) to this machine's checkout.
 *
 * A portable link names a repo key and a repo-relative path. `locateRepoLink`
 * finds the checkouts whose origin repo key matches, in a fixed order, and
 * returns the first that holds the path: every matching primary checkout in
 * registry order, then each matching project's `workspaces/feature-*` dirs in
 * ascending name order. The path is joined to the git top level, never the
 * registered project path, because links are made relative to the top level.
 *
 * The link comes from a page someone else wrote, so `parseRepoForm` validates
 * every field before any git call, and a path whose real location leaves the
 * checkout (a symlink pointing out) does not count as inside it. Only
 * `git remote get-url`, `git rev-parse`, `git diff --quiet`, `realpath` and a
 * listing of `<project>/workspaces` run here.
 *
 * `checkLinkRef` compares the link's `ref` with the checkout: it reports a
 * notice only when the commit is missing here or the file or folder differs
 * between that commit and the work tree, not merely because HEAD moved on.
 */
import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import {
  isSafeLinkRef,
  isSafeRepoRelativePath,
  normalizeRepoKey,
  repoKeysEqual,
  type UiOpenRefNotice,
} from '@overdeck/contracts';

import { readRepoIdentity } from '../../../lib/code-links.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { runGit } from './explorer/git-exec.js';

export interface RepoLinkCheckout {
  projectKey: string;
  dir: string;
  kind: 'primary' | 'workspace';
}

export type RepoLinkLocation =
  | { kind: 'found'; abs: string; checkout: RepoLinkCheckout }
  | { kind: 'repo-not-found' }
  | { kind: 'not-in-checkout'; projectKey: string };

export interface RepoLinkDeps {
  listProjects: () => Promise<readonly { key: string; path: string; repos: readonly { name: string; path: string }[] }[]>;
  readRepoIdentity: (dir: string) => Promise<{ top: string; repo: string } | null>;
  /** Names under `<projectPath>/workspaces` starting `feature-`, dirs only, sorted ascending; `[]` when missing. */
  listFeatureWorkspaceDirs: (projectPath: string) => Promise<string[]>;
  realpath: (path: string) => Promise<string>;
}

async function listFeatureWorkspaceDirs(projectPath: string): Promise<string[]> {
  try {
    const entries = await readdir(join(projectPath, 'workspaces'), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('feature-'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

const defaultDeps: RepoLinkDeps = {
  listProjects: async () =>
    (await listProjectsAsync()).map((p) => ({
      key: p.key,
      path: p.config.path,
      repos: (p.config.workspace?.repos ?? []).map((repo) => ({ name: repo.name, path: repo.path })),
    })),
  readRepoIdentity,
  listFeatureWorkspaceDirs,
  realpath: (path) => realpath(path),
};

/** The validated fields of a repo-form open request. */
export interface RepoForm {
  repo: string;
  path: string;
  ref?: string;
}

/** Validate `{ repo, path?, ref? }`; on failure, name the bad field. */
export function parseRepoForm(
  body: Record<string, unknown>,
): { ok: true; form: RepoForm } | { ok: false; field: 'repo' | 'path' | 'ref' } {
  const repo = typeof body['repo'] === 'string' ? normalizeRepoKey(body['repo']) : null;
  if (!repo) return { ok: false, field: 'repo' };
  const path = body['path'] === undefined ? '' : body['path'];
  if (typeof path !== 'string' || !isSafeRepoRelativePath(path)) return { ok: false, field: 'path' };
  const ref = body['ref'];
  if (ref !== undefined && (typeof ref !== 'string' || !isSafeLinkRef(ref))) return { ok: false, field: 'ref' };
  return { ok: true, form: { repo, path, ...(typeof ref === 'string' ? { ref } : {}) } };
}

interface Candidate {
  projectKey: string;
  projectPath: string;
  repoName: string | null;
  top: string;
}

/** Find this machine's checkout of `repo` that holds `path`. */
export async function locateRepoLink(
  repo: string,
  path: string,
  overrides: Partial<RepoLinkDeps> = {},
): Promise<RepoLinkLocation> {
  const deps = { ...defaultDeps, ...overrides };
  const projects = await deps.listProjects();
  const sources = projects.flatMap((project) => [
    { projectKey: project.key, projectPath: project.path, repoName: null as string | null, dir: project.path },
    ...project.repos.map((r) => ({
      projectKey: project.key,
      projectPath: project.path,
      repoName: r.name,
      dir: join(project.path, r.path),
    })),
  ]);
  const identities = await Promise.all(sources.map((source) => deps.readRepoIdentity(source.dir).catch(() => null)));

  const matched: Candidate[] = [];
  const seenTops = new Set<string>();
  sources.forEach((source, index) => {
    const identity = identities[index];
    if (!identity || !repoKeysEqual(identity.repo, repo) || seenTops.has(identity.top)) return;
    seenTops.add(identity.top);
    matched.push({ projectKey: source.projectKey, projectPath: source.projectPath, repoName: source.repoName, top: identity.top });
  });
  const first = matched[0];
  if (!first) return { kind: 'repo-not-found' };

  /** The real path of `path` under `root`, or null when it is missing or resolves outside `root`. */
  const contains = async (root: string): Promise<string | null> => {
    try {
      const [real, realRoot] = await Promise.all([deps.realpath(join(root, path)), deps.realpath(root)]);
      return real === realRoot || real.startsWith(`${realRoot}/`) ? real : null;
    } catch {
      return null;
    }
  };

  for (const candidate of matched) {
    const abs = await contains(candidate.top);
    if (abs) return { kind: 'found', abs, checkout: { projectKey: candidate.projectKey, dir: candidate.top, kind: 'primary' } };
  }
  for (const candidate of matched) {
    for (const name of await deps.listFeatureWorkspaceDirs(candidate.projectPath)) {
      const dir = join(candidate.projectPath, 'workspaces', name, ...(candidate.repoName ? [candidate.repoName] : []));
      const abs = await contains(dir);
      if (abs) return { kind: 'found', abs, checkout: { projectKey: candidate.projectKey, dir, kind: 'workspace' } };
    }
  }
  return { kind: 'not-in-checkout', projectKey: first.projectKey };
}

/** The notice for a link's `ref` in checkout `dir`, or null when the file or folder at `path` matches it. */
export async function checkLinkRef(
  dir: string,
  path: string,
  ref: string,
  run: typeof runGit = runGit,
): Promise<UiOpenRefNotice | null> {
  const head = await run(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.code !== 0) return null;
  const localCommit = head.stdout.toString('utf8').trim();
  const target = await run(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (target.code !== 0) return { linkRef: ref, localCommit, state: 'missing' };
  const targetCommit = target.stdout.toString('utf8').trim();
  if (targetCommit === localCommit) return null;
  const diff = await run(dir, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', targetCommit, '--', path || '.']);
  return diff.code === 1 ? { linkRef: ref, localCommit, state: 'changed', linkCommit: targetCommit } : null;
}
