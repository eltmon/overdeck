/**
 * Plans that are only on the remote default branch (PAN-7198).
 *
 * The main checkout lags behind `origin/<default>`, so a merged issue whose
 * workspace is gone can have a plan that is on no disk. These reads answer from
 * the remote branch as the last fetch left it. They never fetch, and answer
 * `null` instead of throwing when git cannot answer.
 *
 * One `git ls-tree` per repository answers for every issue. It is reused for
 * `ORIGIN_SPECS_CACHE_TTL_MS`, and concurrent callers share one running read.
 */
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { resolveDefaultBranchForRepo } from '../project-repos.js';
import { itemStatusesOf, type ContinueState } from './continue-state.js';
import { parseXBriefDocument } from './io.js';
import { parseXBriefFilename } from './lifecycle.js';
import type { XBriefDocument } from './types.js';

const execFileAsync = promisify(execFile);

/** How long a settled listing, or a failed one, is reused. */
export const ORIGIN_SPECS_CACHE_TTL_MS = 60_000;

/** Runs git in `repo` and returns its output. Rejects when git fails. */
export type OriginGitRunner = (repo: string, args: readonly string[]) => Promise<string>;

export interface OriginPlan {
  /** The spec file's text, exactly as committed. */
  text: string;
  doc: XBriefDocument;
  /** `itemId` / `itemId.subItemId` → status, from the continue file on the same branch. */
  statuses: Record<string, string>;
}

const runGit: OriginGitRunner = async (repo, args) => {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: repo,
    encoding: 'utf-8',
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    env: await hostGitEnv(repo),
  });
  return stdout;
};

interface SpecListing {
  promise: Promise<ReadonlyMap<string, string> | null>;
  /** `null` while the read is running. */
  settledAt: number | null;
}

const listings = new Map<string, SpecListing>();

async function readSpecListing(repo: string, git: OriginGitRunner): Promise<ReadonlyMap<string, string> | null> {
  try {
    const ref = `origin/${resolveDefaultBranchForRepo(repo)}`;
    const out = await git(repo, ['ls-tree', '-z', '--name-only', ref, '.pan/specs/']);
    const specs = new Map<string, string>();
    // The first name in order wins, as `findSpecByIssue` does on disk.
    for (const path of out.split('\0').filter(Boolean).sort()) {
      const issueId = parseXBriefFilename(basename(path))?.issueId.toUpperCase();
      if (issueId && !specs.has(issueId)) specs.set(issueId, path);
    }
    return specs;
  } catch {
    return null;
  }
}

/** Issue ID (upper case) → repository path of its spec on origin/<default>; null when git could not answer. */
export async function listOriginSpecs(
  projectPath: string,
  git: OriginGitRunner = runGit,
): Promise<ReadonlyMap<string, string> | null> {
  let repo: string;
  try {
    repo = resolvePlanHome(projectPath);
  } catch {
    return null;
  }
  const hit = listings.get(repo);
  if (hit && (hit.settledAt === null || Date.now() - hit.settledAt < ORIGIN_SPECS_CACHE_TTL_MS)) return hit.promise;
  const listing: SpecListing = { promise: readSpecListing(repo, git), settledAt: null };
  listings.set(repo, listing);
  const specs = await listing.promise;
  listing.settledAt = Date.now();
  return specs;
}

/** A plan that is only on origin/<default>: the file text, its document, and the item statuses recorded there. */
export async function readOriginPlan(
  projectPath: string,
  issueId: string,
  git: OriginGitRunner = runGit,
): Promise<OriginPlan | null> {
  try {
    const id = issueId.toUpperCase();
    const path = (await listOriginSpecs(projectPath, git))?.get(id);
    if (!path) return null;
    const repo = resolvePlanHome(projectPath);
    const ref = `origin/${resolveDefaultBranchForRepo(repo)}`;
    const [text, statuses] = await Promise.all([
      git(repo, ['show', `${ref}:${path}`]),
      // No continue file, or an unreadable one, means that no status is recorded.
      git(repo, ['show', `${ref}:.pan/continues/${id}.xbrief.json`])
        .then((raw) => itemStatusesOf(JSON.parse(raw) as ContinueState))
        .catch(() => ({})),
    ]);
    return { text, doc: parseXBriefDocument(text, `${ref}:${path}`), statuses };
  } catch {
    return null;
  }
}

export function _resetOriginSpecsForTests(): void {
  listings.clear();
}
