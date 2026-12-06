import { readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { createSettledTtlPromiseCache } from './concurrency.js';

const execFileAsync = promisify(execFile); // PAN-5702 (F-15): refs and branch names as argv, never through a shell

/**
 * Canonical stash kinds Overdeck creates.
 *
 * PAN-1531: collapsed from four kinds to one. The retired kinds (`pre-merge`,
 * `pre-spawn`, `review-temp`) are no longer created by Overdeck code, but
 * `parseCanonicalStashMessage` still recognizes them so existing stashes in
 * `refs/stash` parse correctly during cleanup. Only `salvageable` may be
 * created going forward — see /home/eltmon/.overdeck/context/global.md
 * "Stash Discipline" and docs/MERGE-WORKFLOW.md.
 */
export type CanonicalStashKind = 'salvageable';
export type LegacyStashKind = 'pre-merge' | 'pre-spawn' | 'review-temp';
export type AnyStashKind = CanonicalStashKind | LegacyStashKind;

export interface ParsedStashEntry {
  /** Stable stash object SHA for persisted references. */
  ref: string;
  /** Current stack position (e.g. stash@{0}) for display and index-based ordering. */
  stackRef?: string;
  message: string;
  createdAt?: Date;
  issueId?: string;
  /**
   * `'salvageable'` for canonical stashes Overdeck creates today.
   * `'pre-merge' | 'pre-spawn' | 'review-temp'` for stashes left behind by
   * the pre-PAN-1531 pipeline; recognized for cleanup but never created anew.
   * `'unknown'` for hand-typed or otherwise unrecognized stashes.
   */
  kind: AnyStashKind | 'unknown';
  shortDescription?: string;
  sequence?: number;
}

export interface SalvageableStashEntry extends ParsedStashEntry {
  kind: 'salvageable';
  issueId: string;
  shortDescription: string;
}

const ISO_STASH_TIMESTAMP_PATTERN = '(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2}))';
const ISSUE_ID_PATTERN = '([A-Z]+(?:-[A-Z]+)*-\\d+)';
const ISSUE_ID_REGEX = new RegExp(`^${ISSUE_ID_PATTERN}$`);

function isoForStash(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function normalizeStashTimestamp(value: string): string {
  return value
    .replace(/\.\d+(Z|[+-]\d{2}:\d{2})$/, '$1')
    .replace(/\+00:00$/, 'Z');
}

function sanitizeShortDescription(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'recovery';
}

function validateIssueId(issueId: string): string {
  const normalizedIssueId = issueId.toUpperCase();
  if (!ISSUE_ID_REGEX.test(normalizedIssueId)) {
    throw new Error(`Invalid issue ID format: ${issueId}`);
  }
  return normalizedIssueId;
}

/**
 * Build a canonical stash message.
 *
 * PAN-1531: `salvageable` is the only canonical kind Overdeck creates.
 * Retired overloads for `pre-merge` / `pre-spawn` / `review-temp` were
 * removed when their callers were deleted. Any human who wants a stash
 * Overdeck will leave alone uses `salvageable:`.
 */
export function buildStashMessage(
  kind: CanonicalStashKind,
  issueId: string,
  date: Date = new Date(),
  shortDescription: string = 'recovery',
): string {
  const normalizedIssueId = validateIssueId(issueId);
  if (kind === 'salvageable') {
    return `salvageable:${normalizedIssueId}:${isoForStash(date)}:${sanitizeShortDescription(shortDescription)}`;
  }
  // Unreachable: type system narrows `kind` to 'salvageable'. Defensive throw
  // so type widening at the call site is caught at runtime rather than
  // silently producing an invalid message.
  throw new Error(`buildStashMessage: unsupported kind ${kind as string}`);
}

export function parseCanonicalStashMessage(message: string): ParsedStashEntry {
  const preTimedMatch = new RegExp(`^(pre-merge|pre-spawn):${ISSUE_ID_PATTERN}:${ISO_STASH_TIMESTAMP_PATTERN}$`).exec(message);
  if (preTimedMatch) {
    return {
      ref: '',
      message,
      kind: preTimedMatch[1] as CanonicalStashKind,
      issueId: preTimedMatch[2].toUpperCase(),
      createdAt: new Date(normalizeStashTimestamp(preTimedMatch[3])),
    };
  }

  const reviewTempMatch = new RegExp(`^review-temp:${ISSUE_ID_PATTERN}:(\\d+)$`).exec(message);
  if (reviewTempMatch) {
    return {
      ref: '',
      message,
      kind: 'review-temp',
      issueId: reviewTempMatch[1].toUpperCase(),
      sequence: parseInt(reviewTempMatch[2], 10),
    };
  }

  const salvageableMatch = new RegExp(`^salvageable:${ISSUE_ID_PATTERN}:${ISO_STASH_TIMESTAMP_PATTERN}:(.+)$`).exec(message);
  if (salvageableMatch) {
    return {
      ref: '',
      message,
      kind: 'salvageable',
      issueId: salvageableMatch[1].toUpperCase(),
      createdAt: new Date(normalizeStashTimestamp(salvageableMatch[2])),
      shortDescription: salvageableMatch[3],
    };
  }

  return { ref: '', message, kind: 'unknown' };
}

export function parseStashListLine(line: string): ParsedStashEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const formattedMatch = /^(stash@\{\d+\})\t([0-9a-f]{40})\t([^\t]+)\t(.*)$/.exec(trimmed);
  if (formattedMatch) {
    const [, stackRef, ref, createdAtRaw, decoratedMessage] = formattedMatch;
    const messageMatch = /^(?:On|WIP on)\s+[^:]*:\s*(.*)$/.exec(decoratedMessage.trim());
    const message = (messageMatch?.[1] ?? decoratedMessage).trim();
    const parsed = parseCanonicalStashMessage(message);
    const createdAt = new Date(normalizeStashTimestamp(createdAtRaw));
    return {
      ...parsed,
      ref,
      stackRef,
      message,
      createdAt: Number.isNaN(createdAt.getTime()) ? parsed.createdAt : createdAt,
    };
  }

  const legacyMatch = /^(stash@\{\d+\}):\s*(?:On|WIP on)\s+[^:]*:\s*(.*)$/.exec(trimmed);
  if (!legacyMatch) return null;
  const stackRef = legacyMatch[1];
  const message = legacyMatch[2].trim();
  const parsed = parseCanonicalStashMessage(message);
  return { ...parsed, ref: stackRef, stackRef, message };
}

/** List parsed stash entries (newest first per git's natural ordering). */
export async function listStashes(repoPath: string): Promise<ParsedStashEntry[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('git', ['stash', 'list', '--format=%gd%x09%H%x09%cI%x09%gs'], {
      cwd: repoPath,
      encoding: 'utf-8',
    }));
  } catch (error) {
    // A polyrepo wrapper workspace has no root git repo (subrepos carry their
    // own); enumerating its stashes is honestly "none", not a 500 on every
    // workspaces read (2026-07-26 MIN-864 GET /api/workspaces storm).
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('not a git repository')) return [];
    throw error;
  }
  return stdout
    .split('\n')
    .map((line) => parseStashListLine(line))
    .filter((entry): entry is ParsedStashEntry => entry !== null);
}

export const STASH_LIST_TTL_MS = 15_000;
const stashListCache = createSettledTtlPromiseCache<string, ParsedStashEntry[]>(STASH_LIST_TTL_MS);

/**
 * PAN-6174: the git dir a repo's worktrees share (`refs/stash` lives there),
 * read from `.git` without spawning. Falls back to `repoPath` itself.
 */
export async function resolveGitCommonDir(repoPath: string): Promise<string> {
  const dotGit = join(repoPath, '.git');
  try {
    if ((await stat(dotGit)).isDirectory()) return dotGit;
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf-8'))?.[1]?.trim();
    if (!pointer) return repoPath;
    const gitDir = resolve(repoPath, pointer);
    const common = (await readFile(join(gitDir, 'commondir'), 'utf-8').catch(() => '')).trim();
    return common ? resolve(gitDir, common) : gitDir;
  } catch {
    return repoPath;
  }
}

/** Display only (the workspace detail route). Stash mutations must call `listStashes`. */
export async function listStashesCached(repoPath: string): Promise<ParsedStashEntry[]> {
  const key = await resolveGitCommonDir(repoPath);
  return stashListCache(key, () => listStashes(repoPath));
}

export function _resetStashListCacheForTests(): void {
  stashListCache.invalidate(undefined, { includeInFlight: true });
}

async function resolveStashOperationRef(repoPath: string, ref: string, stackRef?: string): Promise<string> {
  // Per-workspace stash operations must not run concurrently; callers may
  // resolve a stack slot and immediately consume it, but another stash mutation in between
  // can still shift indices. The rev-parse checks below re-validate the resolved slot
  // against the expected SHA immediately before use.
  const candidateRef = /^stash@\{\d+\}$/.test(ref) ? ref : stackRef;
  if (candidateRef) {
    const { stdout: resolvedSha } = await execFileAsync('git', ['rev-parse', '--verify', '--end-of-options', candidateRef], {
      cwd: repoPath,
      encoding: 'utf-8',
    });
    if (/^stash@\{\d+\}$/.test(ref) || resolvedSha.trim() === ref) {
      return candidateRef;
    }
    throw new Error(`Stash ${ref} no longer matches ${candidateRef}`);
  }

  const stashes = await listStashes(repoPath);
  const matchingEntry = stashes.find((entry) => entry.ref === ref);
  if (!matchingEntry?.stackRef) {
    throw new Error(`Stash ${ref} not found`);
  }

  const { stdout: resolvedSha } = await execFileAsync('git', ['rev-parse', '--verify', '--end-of-options', matchingEntry.stackRef], {
    cwd: repoPath,
    encoding: 'utf-8',
  });
  if (resolvedSha.trim() !== ref) {
    throw new Error(`Stash ${ref} no longer matches ${matchingEntry.stackRef}`);
  }

  return matchingEntry.stackRef;
}

/** Drop a stash by SHA (preferred) or stack ref. */
export async function dropStash(repoPath: string, ref: string, stackRef?: string): Promise<void> {
  const operationRef = await resolveStashOperationRef(repoPath, ref, stackRef);
  await execFileAsync('git', ['stash', 'drop', operationRef], { cwd: repoPath, encoding: 'utf-8' });
  stashListCache.invalidate(await resolveGitCommonDir(repoPath), { includeInFlight: true });
}

/** Materialise a recovery branch from a stash. Returns the new branch name. */
export async function createRecoveryBranchFromStash(
  repoPath: string,
  stashRef: string,
  issueId: string,
  shortDescription: string,
  stackRef?: string,
): Promise<string> {
  const operationRef = await resolveStashOperationRef(repoPath, stashRef, stackRef);
  const normalizedIssueId = validateIssueId(issueId);
  const branchName = `recovery/${normalizedIssueId}-${sanitizeShortDescription(shortDescription)}`;
  await execFileAsync('git', ['branch', branchName, operationRef], {
    cwd: repoPath,
    encoding: 'utf-8',
  });
  return branchName;
}

export function isSalvageableStash(entry: ParsedStashEntry): entry is SalvageableStashEntry {
  return entry.kind === 'salvageable' && !!entry.issueId && !!entry.shortDescription;
}
