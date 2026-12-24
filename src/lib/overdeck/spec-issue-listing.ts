/** Which issues have a spec in a plan home, for the batch reads of issue state (PAN-6480, PAN-7176). */
import { readdir, stat } from 'node:fs/promises';

import { getProjectPanPaths } from '../pan-dir/paths.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';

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
