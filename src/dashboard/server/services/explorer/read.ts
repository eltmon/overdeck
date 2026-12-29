/**
 * Explorer directory listing and file reads (PAN-5183, FR-2, NFR-4).
 *
 * `listDir` lists one directory lazily (no recursion, no sort) and flags
 * git-ignored entries. `readFile` reads a file from disk, or its version at
 * `ref: 'HEAD'` or a full commit id, and classifies it as text, binary or
 * large-text. Both resolve paths through `resolveInsideRoot`. A committed
 * read runs git in the repository that actually owns the path (`gitOwnerOf`,
 * PAN-6706), not blindly in the explorer root, so it still works when the
 * root is a polyrepo wrapper and the file lives in a nested sub-repo.
 */
import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir, type FileHandle } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { isFullCommitId, shortCommitId, type ExplorerEntry, type ExplorerListDirResult, type ExplorerReadFileResult } from '@overdeck/contracts';
import { languageForPath } from '../read-workspace-file.js';
import { explorerError, toExplorerRpcError } from './errors.js';
import { runGit } from './git-exec.js';
import { resolveInsideRoot } from './paths.js';
import type { ExplorerRoot } from './roots.js';
import { diskSignature } from './signature.js';

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_LARGE_TEXT_BYTES = 5 * 1024 * 1024;
const LSTAT_BATCH = 64;
const SNIFF_BYTES = 8192;
/** A committed read never triggers a partial clone's lazy fetch. */
const NO_LAZY_FETCH = { env: { GIT_NO_LAZY_FETCH: '1' } };

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function entryKind(stats: Stats): ExplorerEntry['kind'] {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'dir';
  return 'file';
}

/** Root-relative paths git ignores, or an empty set when git cannot say (not a repo). */
async function ignoredPaths(root: ExplorerRoot, rel: string, paths: readonly string[]): Promise<Set<string> | 'all'> {
  if (paths.length === 0) return new Set();
  if (rel !== '') {
    const self = await runGit(root.absPath, ['check-ignore', '-q', '--', rel]);
    if (self.code === 0) return 'all';
  }
  const result = await runGit(root.absPath, ['check-ignore', '-z', '--stdin'], { input: `${paths.join('\0')}\0` });
  if (result.code !== 0 && result.code !== 1) return new Set();
  return new Set(result.stdout.toString('utf8').split('\0').filter((p) => p !== ''));
}

export async function listDir(
  root: ExplorerRoot,
  rel: string,
  opts: { maxEntries?: number } = {},
): Promise<ExplorerListDirResult> {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const dir = await resolveInsideRoot(root, rel, { forWrite: false, allowRoot: true });

  let handle;
  try {
    handle = await opendir(dir);
  } catch (error) {
    if (isMissing(error)) throw explorerError('NOT_FOUND', `${JSON.stringify(rel)} is not a directory`);
    throw toExplorerRpcError(error);
  }

  const names: string[] = [];
  let truncated = false;
  for await (const dirent of handle) {
    if (names.length >= maxEntries) {
      truncated = true;
      break; // ends the iterator, which closes the handle
    }
    names.push(dirent.name);
  }

  const entries: ExplorerEntry[] = [];
  for (let i = 0; i < names.length; i += LSTAT_BATCH) {
    const batch = names.slice(i, i + LSTAT_BATCH);
    const stats = await Promise.all(
      batch.map((name) =>
        lstat(join(dir, name)).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; // deleted meanwhile
          throw toExplorerRpcError(error);
        }),
      ),
    );
    batch.forEach((name, j) => {
      const s = stats[j];
      if (!s) return;
      const kind = entryKind(s);
      entries.push({
        name,
        path: rel === '' ? name : `${rel}/${name}`,
        kind,
        ...(kind === 'file' ? { size: s.size } : {}),
        mtimeMs: s.mtimeMs,
        ignored: false,
      });
    });
  }

  const ignored = await ignoredPaths(root, rel, entries.map((e) => e.path));
  const flagged = entries.map((e) => ({ ...e, ignored: ignored === 'all' || ignored.has(e.path) }));

  return { entries: flagged, truncated, absPath: dir };
}

function classify(
  sniff: Uint8Array,
  size: number,
  largeTextBytes: number,
): 'binary' | 'large-text' | 'text' {
  if (sniff.includes(0)) return 'binary';
  if (size > largeTextBytes) return 'large-text';
  return 'text';
}

/**
 * The git repository that actually owns `abs`: the explorer root for a plain
 * checkout, or a nested sub-repo when the root is a polyrepo wrapper (a
 * project's `repos[]` entry, or a feature workspace of one). Walks up from
 * the nearest existing ancestor directory of `abs` and asks git for its
 * toplevel, so a committed read never runs git with its cwd in a repository
 * that doesn't hold the commit. Falls back to the explorer root when nothing
 * above `abs` is a git repository at all.
 */
async function gitOwnerOf(root: ExplorerRoot, abs: string): Promise<{ cwd: string; rel: string }> {
  let dir = dirname(abs);
  for (;;) {
    try {
      if ((await lstat(dir)).isDirectory()) break;
    } catch {
      // missing; keep walking up to find an existing ancestor
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const top = await runGit(dir, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { cwd: root.absPath, rel: relative(root.absPath, abs) };
  const toplevel = top.stdout.toString('utf8').trim();
  return { cwd: toplevel, rel: relative(toplevel, abs) };
}

/**
 * Reads `rel` (the explorer root-relative path, used only in messages) as it
 * exists at `rev` (`HEAD` or a full commit id), running every git command in
 * `gitCwd` against `gitRel` — the path relative to the repository that owns
 * it (`gitOwnerOf`), which differs from `rel` in a polyrepo sub-repo.
 * `missing` governs the absent-or-non-blob case: `'empty'` answers an empty
 * text file (the HEAD behavior untracked files have always had), `'throw'`
 * raises NOT_FOUND naming the path and `rev`'s short form.
 */
async function readCommittedFile(
  gitCwd: string,
  gitRel: string,
  rel: string,
  abs: string,
  largeTextBytes: number,
  rev: string,
  missing: 'empty' | 'throw',
): Promise<ExplorerReadFileResult> {
  const lang = languageForPath(abs);
  const spec = `${rev}:./${gitRel}`;
  const typed = await runGit(gitCwd, ['cat-file', '-t', spec], NO_LAZY_FETCH);
  const isBlob = typed.code === 0 && typed.stdout.toString('utf8').trim() === 'blob';
  if (!isBlob) {
    if (missing === 'empty') {
      return { kind: 'text', text: '', size: 0, mtimeMs: 0, signature: diskSignature(''), lang, writable: false };
    }
    throw explorerError('NOT_FOUND', `${JSON.stringify(rel)} doesn't exist at ${shortCommitId(rev)}`);
  }
  const sized = await runGit(gitCwd, ['cat-file', '-s', spec], NO_LAZY_FETCH);
  if (sized.code !== 0) {
    throw explorerError('EXPLORER_FAILED', `git cat-file -s ${spec} failed: ${sized.stderr.trim()}`);
  }
  const size = Number.parseInt(sized.stdout.toString('utf8').trim(), 10);
  if (size > largeTextBytes) {
    return { kind: 'large-text', size, mtimeMs: 0, signature: '', lang, writable: false };
  }
  const shown = await runGit(gitCwd, ['show', spec], { maxBytes: largeTextBytes + 1, ...NO_LAZY_FETCH });
  if (shown.code !== 0) {
    throw explorerError('EXPLORER_FAILED', `git show ${spec} failed: ${shown.stderr.trim()}`);
  }
  const bytes = shown.stdout;
  const kind = classify(bytes.subarray(0, SNIFF_BYTES), size, largeTextBytes);
  if (kind !== 'text') return { kind, size, mtimeMs: 0, signature: '', lang, writable: false };
  const text = new TextDecoder('utf-8').decode(bytes);
  return { kind, text, size, mtimeMs: 0, signature: diskSignature(text), lang, writable: false };
}

/** Reads and classifies an open file. `abs` gives the language; `rel` names the file in messages. The caller closes the handle. */
export async function readOpenFile(
  handle: FileHandle,
  abs: string,
  opts: { rel: string; writable: boolean; largeTextBytes?: number },
): Promise<ExplorerReadFileResult> {
  const largeTextBytes = opts.largeTextBytes ?? DEFAULT_LARGE_TEXT_BYTES;
  const stats = await handle.stat();
  if (!stats.isFile()) throw explorerError('NOT_FOUND', `${JSON.stringify(opts.rel)} is not a regular file`);
  const lang = languageForPath(abs);
  const base = { size: stats.size, mtimeMs: stats.mtimeMs, lang, writable: opts.writable };

  const sniff = new Uint8Array(Math.min(stats.size, SNIFF_BYTES));
  const { bytesRead } = await handle.read(sniff, 0, sniff.length, 0);
  const kind = classify(sniff.subarray(0, bytesRead), stats.size, largeTextBytes);
  if (kind !== 'text') return { kind, signature: '', ...base };

  const bytes = await handle.readFile();
  const text = new TextDecoder('utf-8').decode(bytes);
  return { kind, text, signature: diskSignature(text), ...base };
}

export async function readFile(
  root: ExplorerRoot,
  rel: string,
  opts: { ref?: string; largeTextBytes?: number } = {},
): Promise<ExplorerReadFileResult> {
  const largeTextBytes = opts.largeTextBytes ?? DEFAULT_LARGE_TEXT_BYTES;
  const abs = await resolveInsideRoot(root, rel, { forWrite: false });
  if (opts.ref === 'HEAD') {
    const owner = await gitOwnerOf(root, abs);
    return readCommittedFile(owner.cwd, owner.rel, rel, abs, largeTextBytes, 'HEAD', 'empty');
  }
  if (opts.ref !== undefined) {
    if (!isFullCommitId(opts.ref)) throw explorerError('INVALID_TARGET', `${JSON.stringify(opts.ref)} is not a full commit id`);
    const owner = await gitOwnerOf(root, abs);
    const resolved = await runGit(owner.cwd, ['rev-parse', '--verify', '--quiet', `${opts.ref}^{commit}`], NO_LAZY_FETCH);
    if (resolved.code !== 0) {
      throw explorerError('REF_NOT_FOUND', `This checkout doesn't have commit ${shortCommitId(opts.ref)}`);
    }
    const sha = resolved.stdout.toString('utf8').trim();
    return readCommittedFile(owner.cwd, owner.rel, rel, abs, largeTextBytes, sha, 'throw');
  }

  let handle;
  try {
    // O_NONBLOCK: opening a FIFO must not hang the read.
    handle = await open(abs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (isMissing(error)) throw explorerError('NOT_FOUND', `${JSON.stringify(rel)} does not exist`);
    throw toExplorerRpcError(error);
  }
  try {
    return await readOpenFile(handle, abs, { rel, writable: root.writable, largeTextBytes });
  } finally {
    await handle.close();
  }
}
