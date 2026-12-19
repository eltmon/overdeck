/**
 * The commits one conversation made (PAN-5288 WI-2, PRD §6.5).
 *
 * Two sources, merged by full sha:
 * - Trailer commits: `Overdeck-Conversation: <session name>` (PAN-5281),
 *   matched exactly on `conv.tmuxSession`, never the bare name (PAN-5284 D-16).
 * - Tool-output commits: git's `[<branch> <sha>] <subject>` line in the result
 *   of the conversation's own `git commit` shell call. A candidate is kept only
 *   when it still resolves and is reachable from `HEAD`, so an amended commit's
 *   old object (which resolves until `git gc`) is dropped (A-D7).
 *
 * Without an upstream, a commit counts as pushed when any remote-tracking ref
 * contains it (`git rev-list HEAD --not --remotes`); with no remote every
 * commit is local. `hasUpstream` means the shas set is meaningful. Async
 * `execFile` only: the dashboard server calls this.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { ChangeCommit, WorkLogEntry } from '@overdeck/contracts';

import { gitEnvForFolder } from '../git/folder-git.js';
import { listAttributedCommits, listCommitFilesBatch } from '../git/attributed-commits.js';
import { readGitRemoteState, resolveGitCommonDir, type GitRemoteState } from '../git/git-dir-fs.js';
import { readRepoState, type RepoState } from './conversation-change-repo-state.js';
import type { ConversationDiffParseResult } from './conversation-diffs.js';

const execFileAsync = promisify(execFile);

/**
 * PAN-5812 FR-5 caches. Local shas depend on the upstream as well as `HEAD`,
 * so they are keyed on `HEAD` and the remote-ref stamp from
 * `readGitRemoteState` (a push or fetch changes it) and live 60 s (PAN-6483);
 * reachability from a fixed head sha and a full sha's subject and date never
 * change, so those have no expiry. All are bounded, oldest evicted.
 */
const LOCAL_SHAS_TTL_MS = 60_000;
const LOCAL_SHAS_CACHE_MAX = 512;
const REACHABLE_CACHE_MAX = 2_048;
const COMMIT_SUMMARY_CACHE_MAX = 4_096;

type LocalShas = { shas: Set<string>; hasUpstream: boolean };
const localShasCache = new Map<string, { at: number; value: Promise<LocalShas> }>();
const reachableCache = new Map<string, string | null>();
const commitSummaryCache = new Map<string, [sha: string, subject: string, authoredAt: string]>();

function remember<V>(cache: Map<string, V>, max: number, key: string, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function __resetCommitLookupCachesForTests(): void {
  localShasCache.clear();
  reachableCache.clear();
  commitSummaryCache.clear();
}

async function git(repoRoot: string, args: string[]): Promise<string> {
  const env = await gitEnvForFolder(repoRoot);
  const { stdout } = await execFileAsync('git', ['-C', repoRoot, ...args], {
    ...(env ? { env } : {}),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

function timeOf(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * The turn containing `at` (A-D6): the assistant messages between the last
 * user message at or before `at` and the next user message. Returns the last
 * of those that is in `editTurnIds` (when given and present), else the last
 * of them, else `undefined`.
 */
export function turnIdAt(
  messages: ConversationDiffParseResult['messages'],
  at: string,
  editTurnIds?: ReadonlySet<string>,
): string | undefined {
  const sorted = [...messages].sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt));
  const atMs = timeOf(at);
  let start = -1;
  for (let i = 0; i < sorted.length; i++) {
    const message = sorted[i]!;
    if (message.role === 'user' && timeOf(message.createdAt) <= atMs) start = i;
  }
  let end = sorted.length;
  for (let i = start + 1; i < sorted.length; i++) {
    if (sorted[i]!.role === 'user') {
      end = i;
      break;
    }
  }
  const candidates = sorted.slice(start + 1, end).filter((m) => m.role === 'assistant');
  if (editTurnIds) {
    const edited = candidates.filter((m) => editTurnIds.has(m.id));
    if (edited.length > 0) return edited[edited.length - 1]!.id;
  }
  return candidates.length > 0 ? candidates[candidates.length - 1]!.id : undefined;
}

const GIT_COMMIT_COMMAND = /\bgit\b[\s\S]*\bcommit\b/;
const COMMIT_RESULT_LINE = /^\[(?<branch>[^\s\]]+)(?: \(root-commit\))? (?<sha>[0-9a-f]{7,40})\] (?<subject>.+)$/gm;

/** Short shas printed by `git commit` in the conversation's own shell tool results (A-D7). */
export function toolOutputCommitCandidates(workLog: ReadonlyArray<WorkLogEntry>): Array<{ shortSha: string; at: string }> {
  const candidates: Array<{ shortSha: string; at: string }> = [];
  for (const entry of workLog) {
    const inputCommand = entry.toolInput?.['command'];
    const command = typeof inputCommand === 'string' ? inputCommand : entry.command;
    if (!command || !GIT_COMMIT_COMMAND.test(command) || !entry.result) continue;
    for (const match of entry.result.matchAll(COMMIT_RESULT_LINE)) {
      const sha = match.groups?.['sha'];
      if (sha) candidates.push({ shortSha: sha, at: entry.createdAt });
    }
  }
  return candidates;
}

/**
 * Commits on `HEAD` not yet on the upstream. A detached `HEAD` has no
 * upstream, so without one this falls back to commits not reachable from any
 * remote-tracking ref; no remote at all (or any failure) ⇒ `hasUpstream: false`.
 * A caller that already holds the `HEAD` sha passes it as `head`, and no repo
 * state is read (PAN-6185).
 */
export async function listLocalShas(repoRoot: string, head?: string): Promise<{ shas: Set<string>; hasUpstream: boolean }> {
  return localShasAt(repoRoot, head ?? (await readRepoState(repoRoot)).head);
}

/**
 * {@link listLocalShas} counted against an explicit head sha, memoized per
 * `(repoRoot, head, refStamp)` for 60 s with in-flight dedup (PAN-5812,
 * PAN-6483). The remote state is read from disk first, spawn-free, so a push or
 * fetch starts a new entry. Each caller gets its own `Set`. A repository
 * without commits (`head` '') has no local shas.
 */
async function localShasAt(repoRoot: string, head: string): Promise<LocalShas> {
  if (head === '') return { shas: new Set(), hasUpstream: false };
  const remoteState = await readGitRemoteState(repoRoot).catch(() => null);
  const key = `${repoRoot}\0${head}\0${remoteState?.refStamp ?? ''}`;
  const now = Date.now();
  let entry = localShasCache.get(key);
  if (!entry || now - entry.at >= LOCAL_SHAS_TTL_MS) {
    entry = { at: now, value: readLocalShas(repoRoot, head, remoteState) };
    remember(localShasCache, LOCAL_SHAS_CACHE_MAX, key, entry);
  }
  const { shas, hasUpstream } = await entry.value;
  return { shas: new Set(shas), hasUpstream };
}

const parseShas = (out: string) => new Set(out.split('\n').map((l) => l.trim()).filter((l) => l !== ''));

/**
 * Decides from the on-disk remote state (PAN-6483): no upstream and no remote
 * ⇒ 0 git processes; no upstream with a remote ⇒ one `rev-list --not
 * --remotes`. A configured upstream, or config `readGitRemoteState` does not
 * model (`null`), takes the `@{u}` path with its `git remote` fallback.
 */
async function readLocalShas(repoRoot: string, head: string, remoteState: GitRemoteState | null): Promise<LocalShas> {
  if (remoteState !== null && !remoteState.hasConfiguredUpstream) {
    if (!remoteState.hasRemotes) return { shas: new Set(), hasUpstream: false };
    try {
      return { shas: parseShas(await git(repoRoot, ['rev-list', head, '--not', '--remotes'])), hasUpstream: true };
    } catch {
      return { shas: new Set(), hasUpstream: false };
    }
  }
  try {
    return { shas: parseShas(await git(repoRoot, ['rev-list', `@{u}..${head}`])), hasUpstream: true };
  } catch {
    try {
      const remotes = (await git(repoRoot, ['remote'])).split('\n').filter((l) => l.trim() !== '');
      if (remotes.length === 0) return { shas: new Set(), hasUpstream: false };
      return { shas: parseShas(await git(repoRoot, ['rev-list', head, '--not', '--remotes'])), hasUpstream: true };
    } catch {
      return { shas: new Set(), hasUpstream: false };
    }
  }
}

/**
 * The full sha of `shortSha` when it resolves to a commit reachable from the
 * explicit `head` sha, else null. Memoized per `(git common dir, head,
 * shortSha)` without expiry: reachability from a fixed sha cannot change
 * (PAN-5812), and every worktree of a repository shares it (PAN-6185).
 */
async function reachableCommit(repoRoot: string, shortSha: string, head: string): Promise<string | null> {
  if (head === '') return null;
  const key = `${await resolveGitCommonDir(repoRoot)}\0${head}\0${shortSha}`;
  const cached = reachableCache.get(key);
  if (cached !== undefined) return cached;
  const full = await resolveReachable(repoRoot, shortSha, head);
  remember(reachableCache, REACHABLE_CACHE_MAX, key, full);
  return full;
}

async function resolveReachable(repoRoot: string, shortSha: string, head: string): Promise<string | null> {
  let full: string;
  try {
    full = (await git(repoRoot, ['rev-parse', '--verify', '--quiet', `${shortSha}^{commit}`])).trim();
  } catch {
    return null;
  }
  if (full === '') return null;
  try {
    await git(repoRoot, ['merge-base', '--is-ancestor', full, head]);
    return full;
  } catch {
    return null;
  }
}

/** Subject and author date of a full sha, memoized per git common dir without expiry (PAN-5812, PAN-6185). */
async function commitSummary(repoRoot: string, full: string): Promise<[sha: string, subject: string, authoredAt: string]> {
  const key = `${await resolveGitCommonDir(repoRoot)}\0${full}`;
  const cached = commitSummaryCache.get(key);
  if (cached) return cached;
  const [sha = full, subject = '', authoredAt = ''] = (await git(repoRoot, ['show', '-s', '--format=%H%x1f%s%x1f%aI', full]))
    .trim()
    .split('\x1f');
  const summary: [string, string, string] = [sha, subject, authoredAt];
  remember(commitSummaryCache, COMMIT_SUMMARY_CACHE_MAX, key, summary);
  return summary;
}

/**
 * Every commit this conversation made, newest first (A-D8), with `pushed`
 * and `turnId`. `toolOutputOnly` holds the full shas found only by tool output.
 */
export async function listConversationCommits(input: {
  repoRoot: string;
  sessionName: string;
  since: string;
  parsed: ConversationDiffParseResult | null;
  /** The caller's shared repository state (PAN-5812 FR-3). */
  repoState?: RepoState;
}): Promise<{ commits: ChangeCommit[]; toolOutputOnly: Set<string> }> {
  const { repoRoot, sessionName, since, parsed } = input;
  const { head } = input.repoState ?? await readRepoState(repoRoot);
  const trailerCommits = await listAttributedCommits({
    repoPath: repoRoot,
    key: 'Overdeck-Conversation',
    value: sessionName,
    since,
    head,
  });

  type Found = { sha: string; subject: string; authoredAt: string; files: ChangeCommit['files']; trailer: boolean; toolAt?: string };
  const found = new Map<string, Found>();
  for (const commit of trailerCommits) {
    found.set(commit.sha, { ...commit, trailer: true });
  }

  // Tool-output commits' files are read together, in one diff-tree, after the loop (PAN-6185).
  const pending: string[] = [];
  for (const candidate of toolOutputCommitCandidates(parsed?.workLog ?? [])) {
    const full = await reachableCommit(repoRoot, candidate.shortSha, head);
    if (!full) continue;
    const existing = found.get(full);
    if (existing) {
      existing.toolAt ??= candidate.at;
      continue;
    }
    const [sha, subject, authoredAt] = await commitSummary(repoRoot, full);
    found.set(full, {
      sha,
      subject,
      authoredAt,
      files: [],
      trailer: false,
      toolAt: candidate.at,
    });
    pending.push(full);
  }
  if (pending.length > 0) {
    const filesBySha = await listCommitFilesBatch(repoRoot, pending);
    for (const full of pending) {
      const entry = found.get(full);
      if (entry) entry.files = filesBySha.get(full) ?? [];
    }
  }

  const local = found.size > 0 ? await localShasAt(repoRoot, head) : { shas: new Set<string>(), hasUpstream: false };
  const editTurnIds = parsed?.fileEditsByAssistantId ? new Set(parsed.fileEditsByAssistantId.keys()) : undefined;
  const toolOutputOnly = new Set<string>();
  const commits: ChangeCommit[] = [];
  for (const commit of found.values()) {
    if (!commit.trailer) toolOutputOnly.add(commit.sha);
    const turnId = parsed ? turnIdAt(parsed.messages, commit.toolAt ?? commit.authoredAt, editTurnIds) : undefined;
    commits.push({
      sha: commit.sha,
      shortSha: commit.sha.slice(0, 7),
      subject: commit.subject,
      authoredAt: commit.authoredAt,
      pushed: local.hasUpstream && !local.shas.has(commit.sha),
      attribution: commit.trailer ? 'trailer' : 'tool-output',
      files: commit.files,
      ...(turnId ? { turnId } : {}),
    });
  }
  commits.sort((a, b) => timeOf(b.authoredAt) - timeOf(a.authoredAt));
  return { commits, toolOutputOnly };
}
