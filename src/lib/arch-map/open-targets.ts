/**
 * Open targets for impact changes (PAN-6711 FR-5, D-5): where the dashboard
 * opens each change's file, as an explorer root id and a `/`-separated path
 * inside that root. A code pane cannot open an absolute path, so the server
 * computes this.
 *
 * Per change, first match wins:
 *   1. a glob path (`*`, `?` or `{`) ⇒ null;
 *   2. a workspace, plan-item or open-PR change of a requested issue whose
 *      file exists in that issue's workspace ⇒ `issue:<ID>`, the workspace copy;
 *   3. a canonical `absolutePath` inside the project root ⇒ `project:<key>`;
 *   4. else null (also when the relative path is empty).
 *
 * Merged-PR and commit changes skip step 2: their files are on the target
 * branch, so the primary checkout is the right copy. Roots are the explorer's
 * own canonical directories, so a target always opens what the explorer shows.
 */
import { access } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import type { ImpactChange, ImpactOpenTarget, ImpactResult, ImpactViewChange, MapImpactResponse } from '@overdeck/contracts';

import { canonicalPathAsync, isWithin } from '../projects/path-containment.js';

export interface OpenRoots {
  projectKey: string;
  /** Canonical (realpath) directory of the `project:<key>` explorer root; null when it cannot be resolved (step 3 is skipped). */
  projectRoot: string | null;
  /** Per requested issue that has a workspace: its canonical `issue:<ID>` root and the canonical directory of each repo key inside it. */
  issues: ReadonlyMap<string, { root: string; repoDirs: ReadonlyMap<string, string> }>;
}

/** What attachOpenTargets learned about one change's files on disk. */
export interface ChangeFiles {
  /** The canonical workspace copy when step 2 of D-5 applies and the file exists; else null. */
  workspaceCopy: string | null;
  /** The canonical absolutePath; null when absolutePath is null. */
  canonical: string | null;
}

const MAX_CHECKS_IN_FLIGHT = 32;
const GLOB_CHARS = /[*?{]/;

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

/** The issue whose workspace copy D-5 step 2 prefers, or null when step 2 does not apply. */
function workspaceIssueOf(change: ImpactChange): string | null {
  const { source } = change;
  if (source.kind === 'workspace') return source.issueId;
  if (source.kind === 'plan-item') return source.issueId;
  if (source.kind === 'pull-request' && source.state === 'open') return source.issueId;
  return null;
}

/** `target` relative to `root`, `/`-separated, or null when it is outside `root` or is `root` itself. */
function inside(root: string, target: string): string | null {
  if (!isWithin(root, target)) return null;
  const rel = relative(root, target);
  return rel === '' ? null : toPosix(rel);
}

/** Pure: the open target for one change (D-5 steps 1-4). */
export function openTargetFor(change: ImpactChange, files: ChangeFiles, roots: OpenRoots): ImpactOpenTarget | null {
  if (GLOB_CHARS.test(change.path)) return null;

  const issueId = workspaceIssueOf(change);
  const issue = issueId === null ? undefined : roots.issues.get(issueId);
  if (issue && files.workspaceCopy !== null) {
    const path = inside(issue.root, files.workspaceCopy);
    if (path !== null) return { rootId: `issue:${issueId}`, path };
  }

  if (roots.projectRoot !== null && files.canonical !== null) {
    const path = inside(roots.projectRoot, files.canonical);
    if (path !== null) return { rootId: `project:${roots.projectKey}`, path };
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function changeFiles(change: ImpactChange, roots: OpenRoots): Promise<ChangeFiles> {
  if (GLOB_CHARS.test(change.path)) return { workspaceCopy: null, canonical: null };
  let workspaceCopy: string | null = null;
  const issueId = workspaceIssueOf(change);
  const repoDir = issueId === null ? undefined : roots.issues.get(issueId)?.repoDirs.get(change.repo);
  if (repoDir !== undefined) {
    const candidate = join(repoDir, change.path);
    if (await exists(candidate)) workspaceCopy = await canonicalPathAsync(candidate);
  }
  const canonical = change.absolutePath === null ? null : await canonicalPathAsync(change.absolutePath);
  return { workspaceCopy, canonical };
}

/** Works out ChangeFiles for every change (fs access + canonicalPathAsync, at most 32 in flight) and returns the result with `open` on every change. */
export async function attachOpenTargets(result: ImpactResult, roots: OpenRoots): Promise<MapImpactResponse> {
  const all = [...new Set([...result.boxes.flatMap((box) => box.changes), ...result.unmapped])];
  const targets = new Map<ImpactChange, ImpactOpenTarget | null>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < all.length) {
      const change = all[next++];
      targets.set(change, openTargetFor(change, await changeFiles(change, roots), roots));
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CHECKS_IN_FLIGHT, all.length) }, worker));

  const view = (change: ImpactChange): ImpactViewChange => ({ ...change, open: targets.get(change) ?? null });
  return {
    ...result,
    boxes: result.boxes.map((box) => ({ ...box, changes: box.changes.map(view) })),
    unmapped: result.unmapped.map(view),
  };
}
