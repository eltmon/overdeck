/**
 * Plans and PRDs that are only on the remote default branch (PAN-7198, PAN-7324).
 *
 * The main checkout lags behind `origin/<default>`, so a merged issue whose
 * workspace is gone can have a plan and a PRD that are on no disk. These reads
 * answer from the remote branch as the last fetch left it. They never fetch, and
 * answer `null` instead of throwing when git cannot answer. To show an issue's
 * documents, use `readIssuePlan` and `readIssuePrd` (`overdeck/issue-documents.ts`),
 * which look on disk first.
 *
 * One `git ls-tree` per repository answers for every issue. It is reused for
 * `ORIGIN_SPECS_CACHE_TTL_MS`, and concurrent callers share one running read.
 */
import { basename } from 'node:path';

import { hostGitEnv } from '../git/folder-git.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { resolveDefaultBranchForRepo } from '../project-repos.js';
import { itemStatusesOf, type ContinueItemsMap, type ContinueState } from './continue-state.js';
import { parseXBriefDocument } from './io.js';
import { parseXBriefFilename } from './lifecycle.js';
import type { XBriefDocument } from './types.js';
import { execFileRead } from '../spawn-helper/client.js';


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
  /** The continue file's whole item states: claims and evidence beside the status. */
  items: ContinueItemsMap;
  /** `<ref>:<path>`, as `git show` takes it. */
  path: string;
}

export interface OriginPrd {
  text: string;
  /** `<ref>:<path>`, as `git show` takes it. */
  path: string;
}

export const runPlanGit: OriginGitRunner = async (repo, args) => {
  const { stdout } = await execFileRead('git', [...args], {
    cwd: repo,
    encoding: 'utf-8',
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    env: await hostGitEnv(repo),
  });
  return stdout;
};

/** Issue ID (upper case) → repository path, for each kind of document. */
interface OriginDocuments {
  specs: ReadonlyMap<string, string>;
  drafts: ReadonlyMap<string, string>;
}

interface Listing {
  promise: Promise<OriginDocuments | null>;
  /** `null` while the read is running. */
  settledAt: number | null;
}

const listings = new Map<string, Listing>();

async function readListing(repo: string, git: OriginGitRunner): Promise<OriginDocuments | null> {
  try {
    const ref = `origin/${resolveDefaultBranchForRepo(repo)}`;
    const out = await git(repo, ['ls-tree', '-z', '--name-only', ref, '.pan/specs/', '.pan/drafts/']);
    const specs = new Map<string, string>();
    const drafts = new Map<string, string>();
    for (const path of out.split('\0').filter(Boolean).sort()) {
      const name = basename(path);
      if (path.startsWith('.pan/drafts/')) {
        // Upper case sorts first, so the canonical lower-case name wins, as `getIssueDraftPath` does on disk.
        if (name.endsWith('.md')) drafts.set(name.slice(0, -'.md'.length).toUpperCase(), path);
        continue;
      }
      // The first name in order wins, as `findSpecByIssue` does on disk.
      const issueId = parseXBriefFilename(name)?.issueId.toUpperCase();
      if (issueId && !specs.has(issueId)) specs.set(issueId, path);
    }
    return { specs, drafts };
  } catch {
    return null;
  }
}

async function listOriginDocuments(projectPath: string, git: OriginGitRunner): Promise<OriginDocuments | null> {
  let repo: string;
  try {
    repo = resolvePlanHome(projectPath);
  } catch {
    return null;
  }
  const hit = listings.get(repo);
  if (hit && (hit.settledAt === null || Date.now() - hit.settledAt < ORIGIN_SPECS_CACHE_TTL_MS)) return hit.promise;
  const listing: Listing = { promise: readListing(repo, git), settledAt: null };
  listings.set(repo, listing);
  const documents = await listing.promise;
  listing.settledAt = Date.now();
  return documents;
}

/** Issue ID (upper case) → repository path of its spec on origin/<default>; null when git could not answer. */
export async function listOriginSpecs(
  projectPath: string,
  git: OriginGitRunner = runPlanGit,
): Promise<ReadonlyMap<string, string> | null> {
  return (await listOriginDocuments(projectPath, git))?.specs ?? null;
}

/** The plan at `path` on `ref`, with the item states recorded on the same ref. Rejects when git fails or the file is no plan. */
export async function readPlanAt(
  repo: string,
  ref: string,
  path: string,
  issueId: string,
  git: OriginGitRunner = runPlanGit,
): Promise<OriginPlan> {
  const [text, state] = await Promise.all([
    git(repo, ['show', `${ref}:${path}`]),
    // No continue file, or an unreadable one, means that no status is recorded.
    git(repo, ['show', `${ref}:.pan/continues/${issueId.toUpperCase()}.xbrief.json`])
      .then((raw) => JSON.parse(raw) as ContinueState)
      .catch(() => null),
  ]);
  const doc = parseXBriefDocument(text, `${ref}:${path}`);
  return { text, doc, statuses: itemStatusesOf(state), items: state?.items ?? {}, path: `${ref}:${path}` };
}

/** A plan that is only on origin/<default>: the file text, its document, and the item states recorded there. */
export async function readOriginPlan(
  projectPath: string,
  issueId: string,
  git: OriginGitRunner = runPlanGit,
): Promise<OriginPlan | null> {
  try {
    const id = issueId.toUpperCase();
    const path = (await listOriginSpecs(projectPath, git))?.get(id);
    if (!path) return null;
    const repo = resolvePlanHome(projectPath);
    const ref = `origin/${resolveDefaultBranchForRepo(repo)}`;
    return await readPlanAt(repo, ref, path, id, git);
  } catch {
    return null;
  }
}

/** An issue's PRD draft on origin/<default>, or null. */
export async function readOriginPrd(
  projectPath: string,
  issueId: string,
  git: OriginGitRunner = runPlanGit,
): Promise<OriginPrd | null> {
  try {
    const path = (await listOriginDocuments(projectPath, git))?.drafts.get(issueId.toUpperCase());
    if (!path) return null;
    const repo = resolvePlanHome(projectPath);
    const source = `origin/${resolveDefaultBranchForRepo(repo)}:${path}`;
    return { text: await git(repo, ['show', source]), path: source };
  } catch {
    return null;
  }
}

export function _resetOriginSpecsForTests(): void {
  listings.clear();
}
