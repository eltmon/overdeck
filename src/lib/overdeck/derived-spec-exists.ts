/**
 * Whether an issue has a spec, for the derived issue state (`derived-issue-state.ts`),
 * which re-exports `specExistsFor`. Split out of that file to keep it under the
 * file-size ceiling. A spec counts in the local plan store of an operator-push issue
 * (PAN-7128), in the issue workspace's plan home, and in the main checkout's.
 */
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { getProjectPanPaths } from '../pan-dir/paths.js';
import { findSpecByIssue } from '../xbrief/io.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';
import { localPlanSpecExists } from './derived-operator-push.js';

/**
 * `<planHome>/.pan/specs/` holds the issue's spec once it is planned. The
 * filename is whatever planning wrote — `PAN-1.xbrief.json`, or the dated
 * `2026-07-28-PAN-1-title.xbrief.json` — so the shared resolver reads the
 * directory rather than guessing two names. Both plan homes are checked: the
 * issue workspace's, where the planning agent writes, and the main checkout's,
 * where the promoted spec lands, so an absent workspace is not "no spec".
 */
export function specExistsFor(issueId: string, projectPath: string): boolean {
  const workspace = join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  return localPlanSpecExists(issueId) || [projectPath, workspace].some((root) => {
    if (findSpecByIssue(root, issueId) !== null) return true;
    const { specsDir } = getProjectPanPaths(root);
    return existsSync(join(specsDir, `${issueId.toLowerCase()}.xbrief.json`))
      || existsSync(join(specsDir, `${issueId.toUpperCase()}.xbrief.json`));
  });
}

/** A folder that changed this recently may change again without a new mtime, so its listing is not kept. */
const SPEC_LISTING_SETTLE_MS = 2_000;
const specListings = new Map<string, { mtimeMs: number; ids: ReadonlySet<string> }>();

/**
 * PAN-6480: upper-case ids with a spec in `<planHome>/.pan/specs/`, from one async listing.
 * PAN-7176: kept until the folder's mtime changes. A spec added, removed or renamed changes it.
 */
export async function listSpecIssues(root: string): Promise<ReadonlySet<string>> {
  const { specsDir } = getProjectPanPaths(root);
  const mtimeMs = await stat(specsDir).then((info) => info.mtimeMs, () => null);
  if (mtimeMs === null) {
    specListings.delete(specsDir);
    return new Set();
  }
  const kept = specListings.get(specsDir);
  if (kept?.mtimeMs === mtimeMs) return kept.ids;
  const ids = await readSpecIssues(specsDir);
  if (Date.now() - mtimeMs > SPEC_LISTING_SETTLE_MS) specListings.set(specsDir, { mtimeMs, ids });
  else specListings.delete(specsDir);
  return ids;
}

async function readSpecIssues(specsDir: string): Promise<Set<string>> {
  const filenames = await readdir(specsDir).catch(() => [] as string[]);
  const ids = new Set<string>();
  for (const filename of filenames) {
    const parts = parseXBriefFilename(filename);
    if (parts) { ids.add(parts.issueId.toUpperCase()); continue; }
    if (filename.toLowerCase().endsWith('.xbrief.json')) ids.add(filename.slice(0, -'.xbrief.json'.length).toUpperCase());
  }
  return ids;
}

/** `specExistsFor`'s workspace half, for a workspace the batch saw on disk. */
export async function specExistsInWorkspace(workspacePath: string, issueId: string): Promise<boolean> {
  return localPlanSpecExists(issueId) || (await listSpecIssues(workspacePath)).has(issueId.toUpperCase());
}
