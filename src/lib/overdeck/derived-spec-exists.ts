/**
 * Whether an issue has a spec, for the derived issue state (`derived-issue-state.ts`),
 * which re-exports `specExistsFor`. Split out of that file to keep it under the
 * file-size ceiling. `planFinalizedAt` says when the plan was finalized, `workspacePlanStatus` what
 * the plan says about itself. A spec counts in the local plan store of an operator-push issue
 * (PAN-7128), in the issue workspace's plan home, and in the main checkout's.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { getProjectPanPaths } from '../pan-dir/paths.js';
import { findSpecByIssue } from '../xbrief/io.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';
import { localPlanSpecPath } from '../xbrief/local-plan-store.js';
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
const specListings = new Map<string, { mtimeMs: number; ids: ReadonlyMap<string, string> }>();

/**
 * PAN-6480: upper-case ids with a spec in `<planHome>/.pan/specs/` and the file's name, from one async listing.
 * PAN-7176: kept until the folder's mtime changes. A spec added, removed or renamed changes it.
 */
export async function listSpecIssues(root: string): Promise<ReadonlyMap<string, string>> {
  const { specsDir } = getProjectPanPaths(root);
  const mtimeMs = await stat(specsDir).then((info) => info.mtimeMs, () => null);
  if (mtimeMs === null) {
    specListings.delete(specsDir);
    return new Map();
  }
  const kept = specListings.get(specsDir);
  if (kept?.mtimeMs === mtimeMs) return kept.ids;
  const ids = await readSpecIssues(specsDir);
  if (Date.now() - mtimeMs > SPEC_LISTING_SETTLE_MS) specListings.set(specsDir, { mtimeMs, ids });
  else specListings.delete(specsDir);
  return ids;
}

/** An issue with several specs has the newest one: the names begin with their date. One without a date counts only alone; it sorts last. */
async function readSpecIssues(specsDir: string): Promise<Map<string, string>> {
  const filenames = await readdir(specsDir).catch(() => [] as string[]);
  const ids = new Map<string, string>();
  for (const filename of filenames.sort()) {
    const parts = parseXBriefFilename(filename);
    if (parts) { ids.set(parts.issueId.toUpperCase(), filename); continue; }
    if (!filename.toLowerCase().endsWith('.xbrief.json')) continue;
    const id = filename.slice(0, -'.xbrief.json'.length).toUpperCase();
    if (!ids.has(id)) ids.set(id, filename);
  }
  return ids;
}

/** `specExistsFor`'s workspace half, for a workspace the batch saw on disk. */
export async function specExistsInWorkspace(workspacePath: string, issueId: string): Promise<boolean> {
  return localPlanSpecExists(issueId) || (await listSpecIssues(workspacePath)).has(issueId.toUpperCase());
}

interface SpecFacts { finalizedAt: number | null; status: string | null }
const specFacts = new Map<string, { mtimeMs: number; facts: SpecFacts }>();

/** What the state needs from a spec; null when the file is gone. It is read again after it changed. */
async function readSpecFacts(path: string): Promise<SpecFacts | null> {
  const mtimeMs = await stat(path).then((info) => info.mtimeMs, () => null);
  if (mtimeMs === null) return null;
  const kept = specFacts.get(path);
  if (kept?.mtimeMs === mtimeMs) return kept.facts;
  const facts = await readFile(path, 'utf-8').then(parseSpecFacts).catch((): SpecFacts => ({ finalizedAt: null, status: null }));
  specFacts.set(path, { mtimeMs, facts });
  return facts;
}

/**
 * PAN-7647: when the issue's plan was finalized, in epoch ms; null when its spec does not say. The local plan store comes
 * first, then `roots` in their order, and the first spec found is the one that counts.
 */
export async function planFinalizedAt(issueId: string, roots: readonly string[]): Promise<number | null> {
  const path = await specPathOf(issueId, roots);
  return path === null ? null : (await readSpecFacts(path))?.finalizedAt ?? null;
}

/** PAN-8011: `plan.status` of the plan in the issue's workspace. Null: it cannot be read. Undefined: no plan there. */
export async function workspacePlanStatus(issueId: string, workspacePath: string): Promise<string | null | undefined> {
  const path = await specPathOf(issueId, [workspacePath]);
  return path === null ? undefined : (await readSpecFacts(path))?.status;
}

async function specPathOf(issueId: string, roots: readonly string[]): Promise<string | null> {
  if (localPlanSpecExists(issueId)) return localPlanSpecPath(issueId);
  for (const root of roots) {
    const filename = (await listSpecIssues(root)).get(issueId.toUpperCase());
    if (filename) return join(getProjectPanPaths(root).specsDir, filename);
  }
  return null;
}

/**
 * `pan plan finalize` stamps `plan.updated` and raises the sequence to 2 or more. Every later status stamps it again, and
 * at sequence 1 the planning agent typed it by hand, so only a proposed plan from 2 on carries the finalize moment.
 */
function finalizedMoment(plan: { status?: unknown; sequence?: unknown; updated?: unknown }): number | null {
  if (plan.status !== 'proposed' || typeof plan.sequence !== 'number' || plan.sequence < 2 || typeof plan.updated !== 'string') return null;
  const at = Date.parse(plan.updated);
  return Number.isNaN(at) ? null : at;
}

function parseSpecFacts(json: string): SpecFacts {
  const { plan } = JSON.parse(json) as { plan: { status?: unknown } };
  return { finalizedAt: finalizedMoment(plan), status: typeof plan.status === 'string' ? plan.status : null };
}
