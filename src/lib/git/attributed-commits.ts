/**
 * List the commits an Overdeck conversation or agent made in a repository.
 *
 * Since PAN-5281 the git shims on agent and conversation PATHs add one
 * trailer to every `git commit`: `Overdeck-Agent: <agent id>` from the agent
 * shim (`buildGitGuardLines`) and `Overdeck-Conversation: <session name>`
 * from the conversation shim (`buildConversationShimLines`), both in
 * `src/lib/launcher-git-guard.ts`. `listAttributedCommits` reads those
 * trailers back from the commits reachable from `HEAD` (or the caller's head sha).
 * A project with `commit_trailers: false` (PAN-6715) gets no trailers, so its
 * commits are not listed here.
 *
 * Merge commits are excluded: a merge's diff against its first parent shows
 * everything the merge brought in, not what the session wrote.
 *
 * Async process execution only: the dashboard server calls this, and a
 * synchronous child process would block its event loop.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { gitEnvForFolder } from './folder-git.js';
import { resolveGitCommonDir } from './git-dir-fs.js';

const execFileAsync = promisify(execFile);

export type AttributionKey = 'Overdeck-Conversation' | 'Overdeck-Agent';

export interface AttributedCommitFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R';
  additions: number;
  deletions: number;
}

export interface AttributedCommit {
  sha: string;
  subject: string;
  authoredAt: string;
  files: AttributedCommitFile[];
}

const DEFAULT_MAX_COUNT = 200;

/**
 * PAN-5812: a commit's file list is an immutable fact of its full sha, so it is
 * cached without expiry, keyed by git common dir (PAN-6185) so every worktree
 * of a repository shares one entry; the trailer log is cached per `HEAD` sha,
 * so an unchanged `HEAD` runs no `git log`. Both caches are bounded, oldest
 * evicted.
 */
const COMMIT_FILES_CACHE_MAX = 4_096;
const ATTRIBUTED_CACHE_MAX = 512;
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const DIFF_TREE_ARGS = ['diff-tree', '--always', '--root', '-r', '-M', '-z', '--raw', '--numstat', '--format=%x1e%H'];
const commitFilesCache = new Map<string, AttributedCommitFile[]>();
const attributedCache = new Map<string, AttributedCommit[]>();

function remember<V>(cache: Map<string, V>, max: number, key: string, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function copyFiles(files: readonly AttributedCommitFile[]): AttributedCommitFile[] {
  return files.map((f) => ({ ...f }));
}

function copyCommits(commits: readonly AttributedCommit[]): AttributedCommit[] {
  return commits.map((c) => ({ ...c, files: copyFiles(c.files) }));
}

export function __resetAttributedCommitCachesForTests(): void {
  commitFilesCache.clear();
  attributedCache.clear();
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

function toStatus(raw: string): AttributedCommitFile['status'] {
  if (raw.startsWith('R')) return 'R';
  if (raw === 'A' || raw === 'D') return raw;
  return 'M';
}

function toCount(raw: string): number {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Non-merge commits reachable from `HEAD` whose trailer `key` has the value
 * `value`, newest first, at most `maxCount` (default 200) matching commits.
 * A repository without commits and an empty `value` return `[]`; a path that
 * is not a git repository rejects.
 */
export async function listAttributedCommits(opts: {
  repoPath: string;
  key: AttributionKey;
  value: string;
  since?: string;
  maxCount?: number;
  /** The caller's `HEAD` sha; skips `git rev-parse`. '' means the repository has no commits. */
  head?: string;
}): Promise<AttributedCommit[]> {
  const { repoPath, key, value } = opts;
  if (value.trim() === '') return [];

  const git = async (args: string[]): Promise<string> => {
    const env = await gitEnvForFolder(repoPath);
    const { stdout } = await execFileAsync('git', ['-C', repoPath, '-c', 'log.showSignature=false', ...args], {
      ...(env ? { env } : {}),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  };

  let head: string;
  if (opts.head !== undefined) {
    if (opts.head === '') return [];
    head = opts.head;
  } else {
    try {
      head = (await git(['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
    } catch (error) {
      // No HEAD: an empty repository returns []; anything that is not a repository rejects.
      await git(['rev-parse', '--git-dir']).catch(() => {
        throw error;
      });
      return [];
    }
  }

  // PAN-6185: `git log <head>` depends only on the objects, so worktrees of
  // one repository at the same head share the entry.
  const commonDir = await resolveGitCommonDir(repoPath);
  const cacheKey = [commonDir, head, key, value, opts.since ?? '', opts.maxCount ?? DEFAULT_MAX_COUNT].join('\0');
  const cached = attributedCache.get(cacheKey);
  if (cached) return copyCommits(cached);

  // Filter in git, cap in JS: `--max-count` would apply before the trailer
  // check below, so a body-only match could take the only slot. Git's trailer
  // parser matches keys case-insensitively and allows whitespace before the
  // colon, so the prefilter does too (`-i`); the exact value check stays below.
  const grep = `^${escapeRegExp(key)}[[:space:]]*:[[:space:]]*${escapeRegExp(value)}[[:space:]]*$`;
  const logArgs = [
    'log', head, '--no-merges', '--no-color', '-E', '-i', `--grep=${grep}`,
    ...(opts.since ? [`--since=${opts.since}`] : []),
    `--format=%H%x1f%s%x1f%aI%x1f%(trailers:key=${key},valueonly,separator=%x1d)`,
  ];
  const matches = (await git(logArgs))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [sha = '', subject = '', authoredAt = '', trailers = ''] = line.split('\x1f');
      return { sha, subject, authoredAt, trailers: trailers.split('\x1d').map((v) => v.trim()) };
    })
    // The grep also matches a `Key: value` line outside the final trailer paragraph.
    .filter((commit) => commit.trailers.includes(value))
    .slice(0, opts.maxCount ?? DEFAULT_MAX_COUNT);

  const filesBySha = await listCommitFilesBatch(repoPath, matches.map((m) => m.sha));
  const commits: AttributedCommit[] = matches.map(({ sha, subject, authoredAt }) => ({
    sha, subject, authoredAt, files: filesBySha.get(sha) ?? [],
  }));
  remember(attributedCache, ATTRIBUTED_CACHE_MAX, cacheKey, copyCommits(commits));
  return commits;
}

/**
 * Parses `git diff-tree --always --root -r -M -z --raw --numstat --format=%x1e%H`
 * output, one `\x1e<sha>\0` section per commit: raw records (`:<modes> <shas>
 * <status>\0<path>\0`, or `\0<old>\0<new>\0` for a rename or copy), then
 * numstat records (`<add>\t<del>\t<path>\0`, or `<add>\t<del>\t\0<old>\0<new>\0`).
 * Files keep raw order; rename counts are keyed by the new path.
 * @internal exported for tests.
 */
export function parseBatchedDiffTree(stdout: string): Map<string, AttributedCommitFile[]> {
  const out = new Map<string, AttributedCommitFile[]>();
  for (const chunk of stdout.split('\x1e')) {
    if (chunk === '') continue;
    const tokens = chunk.split('\0');
    const sha = (tokens[0] ?? '').trim();
    if (sha === '') continue;
    const rawEntries: Array<{ path: string; status: AttributedCommitFile['status'] }> = [];
    const counts = new Map<string, { additions: number; deletions: number }>();
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i] ?? '';
      const tok = token.startsWith('\n') ? token.slice(1) : token;
      if (tok === '') continue;
      if (tok.startsWith(':')) {
        const statusRaw = tok.slice(tok.lastIndexOf(' ') + 1);
        let path: string;
        if (statusRaw.startsWith('R') || statusRaw.startsWith('C')) {
          path = tokens[i + 2] ?? '';
          i += 2;
        } else {
          path = tokens[i + 1] ?? '';
          i += 1;
        }
        rawEntries.push({ path, status: toStatus(statusRaw) });
      } else {
        const [add = '', del = '', ...rest] = tok.split('\t');
        let path = rest.join('\t');
        if (path === '') {
          path = tokens[i + 2] ?? '';
          i += 2;
        }
        counts.set(path, { additions: toCount(add), deletions: toCount(del) });
      }
    }
    out.set(sha, rawEntries.map(({ path, status }) => ({
      path, status, ...(counts.get(path) ?? { additions: 0, deletions: 0 }),
    })));
  }
  return out;
}

/** One `git diff-tree --stdin` over `shas`; rejects when git fails. */
async function readCommitFilesBatch(repoPath: string, shas: readonly string[]): Promise<Map<string, AttributedCommitFile[]>> {
  const env = await gitEnvForFolder(repoPath);
  const run = execFileAsync('git', ['-C', repoPath, '-c', 'log.showSignature=false', ...DIFF_TREE_ARGS, '--stdin'], {
    ...(env ? { env } : {}),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  run.child?.stdin?.end(`${shas.join('\n')}\n`);
  const { stdout } = await run;
  return parseBatchedDiffTree(stdout);
}

/**
 * The files each full sha changed, from one `git diff-tree --stdin` for the shas not yet
 * cached. Cached per (git common dir, sha), so every worktree of a repository shares
 * one entry. A sha git printed nothing for (a missing object) maps to [] and is not cached.
 */
export async function listCommitFilesBatch(repoPath: string, shas: readonly string[]): Promise<Map<string, AttributedCommitFile[]>> {
  const wanted = [...new Set(shas)].filter((sha) => FULL_SHA.test(sha));
  const result = new Map<string, AttributedCommitFile[]>();
  if (wanted.length === 0) return result;
  const commonDir = await resolveGitCommonDir(repoPath);
  const misses: string[] = [];
  for (const sha of wanted) {
    const cached = commitFilesCache.get(`${commonDir}\0${sha}`);
    if (cached) result.set(sha, copyFiles(cached));
    else misses.push(sha);
  }
  if (misses.length > 0) {
    const read = await readCommitFilesBatch(repoPath, misses);
    for (const sha of misses) {
      const files = read.get(sha);
      if (files) remember(commitFilesCache, COMMIT_FILES_CACHE_MAX, `${commonDir}\0${sha}`, copyFiles(files));
      result.set(sha, files ?? []);
    }
  }
  return new Map(wanted.map((sha) => [sha, result.get(sha) ?? []]));
}

/**
 * The files one commit changed (diff-tree against its first parent; root commits against the empty tree).
 * A full sha goes through the shared cache; any other ref (for example `HEAD`) is read every time.
 */
export async function listCommitFilesAt(repoPath: string, sha: string): Promise<AttributedCommitFile[]> {
  if (FULL_SHA.test(sha)) return (await listCommitFilesBatch(repoPath, [sha])).get(sha) ?? [];
  const env = await gitEnvForFolder(repoPath);
  const { stdout } = await execFileAsync('git', ['-C', repoPath, ...DIFF_TREE_ARGS, sha], {
    ...(env ? { env } : {}),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return [...parseBatchedDiffTree(stdout).values()][0] ?? [];
}

/**
 * The value of trailer `key` on the newest commit that has it, among the last 50 commits of
 * `HEAD` that `base` does not have, merge commits included. `skip` passes over a value.
 * Null when no such commit exists; a path that is not a git repository, or an unknown
 * `base`, rejects.
 */
export async function newestTrailerValue(opts: {
  repoPath: string;
  key: AttributionKey;
  base: string;
  skip?: (value: string) => boolean;
}): Promise<string | null> {
  const env = await gitEnvForFolder(opts.repoPath);
  const { stdout } = await execFileAsync('git', [
    '-C', opts.repoPath, '-c', 'log.showSignature=false', 'log', '-n', '50',
    `--format=%(trailers:key=${opts.key},valueonly)`, `${opts.base}..HEAD`, '--',
  ], { ...(env ? { env } : {}), encoding: 'utf8', maxBuffer: 1024 * 1024 });
  for (const line of stdout.split('\n')) {
    const value = line.trim();
    if (value !== '' && !opts.skip?.(value)) return value;
  }
  return null;
}
