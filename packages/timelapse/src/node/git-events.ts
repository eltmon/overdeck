/**
 * Reads a repository's history into timelapse events.
 *
 * History follows the first-parent chain (`--first-parent -m`): each merge is
 * diffed against its first parent, so replaying the events in order gives a
 * consistent file set that ends equal to the ref's tree. A plain `--no-merges`
 * log does not, because branch commits interleave out of order.
 *
 * Authors are display names only (`%an`); this module never reads emails.
 * git runs through async `spawn`, never a blocking exec.
 */

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { TimelapseEvent } from '../core/schema.js';
import { DEFAULT_EXCLUDES, compileGlobs, isExcluded } from './globs.js';

export interface ReadGitEventsOptions {
  repo: string;
  /** Any revision git accepts; default HEAD. It is resolved to a full commit sha first. */
  ref?: string;
  /**
   * Exclusive base revision: when set, only commits after it are read (the
   * log range `<from>..<ref>`). It is resolved like `ref`; `refSha` and
   * `refDate` stay those of `ref`.
   */
  from?: string;
  /** Glob patterns (see globs.ts) for paths to drop; default DEFAULT_EXCLUDES. */
  excludes?: readonly string[];
  /** Maps a git author name to the name written into events. */
  authorMap?: Readonly<Record<string, string>>;
}

export interface GitEventsResult {
  events: TimelapseEvent[];
  /** The full sha `ref` resolved to. */
  refSha: string;
  /** That commit's committer time, epoch seconds. */
  refDate: number;
}

const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x1f';
// %x1e starts each commit record; the "C" guards against an empty first record.
const LOG_FORMAT = '--format=%x1eC%x1f%ct%x1f%an%x1f%H';

/** Variables that would point git at another repository than `repo`. */
const REPO_OVERRIDE_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of REPO_OVERRIDE_VARS) delete env[name];
  return env;
}

/**
 * Runs git and streams stdout to `onChunk` as decoded UTF-8 text. Resolves
 * when git exits 0; rejects with git's stderr otherwise.
 */
function runGit(repo: string, args: readonly string[], onChunk: (text: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], { env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const decoder = new StringDecoder('utf8');
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => onChunk(decoder.write(chunk)));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => reject(new Error(`git ${args[0]} failed to start: ${error.message}`)));
    child.on('close', (code) => {
      const rest = decoder.end();
      if (rest) onChunk(rest);
      if (code === 0) resolve();
      else reject(new Error(`git ${args[0]} exited with code ${code}: ${Buffer.concat(stderr).toString('utf8').trim()}`));
    });
  });
}

async function gitText(repo: string, args: readonly string[]): Promise<string> {
  let text = '';
  await runGit(repo, args, (chunk) => {
    text += chunk;
  });
  return text;
}

async function resolveRef(repo: string, ref: string): Promise<{ sha: string; date: number }> {
  const out = await gitText(repo, ['show', '-s', '--format=%H%x1f%ct', '--end-of-options', `${ref}^{commit}`]);
  const [sha, ct] = out.trim().split(FIELD_SEPARATOR);
  const date = Number(ct);
  if (!/^[0-9a-f]{40,64}$/.test(sha ?? '') || !Number.isFinite(date)) {
    throw new Error(`git show could not resolve ${JSON.stringify(ref)} to a commit: ${JSON.stringify(out)}`);
  }
  return { sha, date };
}

interface ParseContext {
  excludes: RegExp[];
  authorMap: Readonly<Record<string, string>>;
  events: TimelapseEvent[];
}

/**
 * Parses one commit record: `C\x1f<ct>\x1f<author>\x1f<hash>\0\n` followed by
 * NUL-terminated name-status tokens (`<status>\0<path>\0`, with two paths for
 * renames and copies).
 */
function parseRecord(record: string, context: ParseContext): void {
  const headerEnd = record.indexOf('\0');
  const header = headerEnd === -1 ? record.trimEnd() : record.slice(0, headerEnd);
  const [marker, ct, rawAuthor, hash] = header.split(FIELD_SEPARATOR);
  if (marker !== 'C' || hash === undefined) throw new Error(`unexpected git log record header: ${JSON.stringify(header)}`);
  const t = Number(ct);
  // Own keys only: an author named "constructor" must not map to Object.prototype's value.
  const author = Object.hasOwn(context.authorMap, rawAuthor) ? context.authorMap[rawAuthor] : rawAuthor;
  if (headerEnd === -1) return;

  const tokens = record.slice(headerEnd + 1).replace(/^\n/, '').split('\0');
  const push = (path: string, action: TimelapseEvent['action']): void => {
    if (isExcluded(path, context.excludes)) return;
    const event: TimelapseEvent = { t, path, action, commit: hash };
    if (author !== '') event.author = author;
    context.events.push(event);
  };

  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (status === '') {
      i += 1;
      continue;
    }
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const from = tokens[i + 1];
      const to = tokens[i + 2];
      if (from === undefined || to === undefined) throw new Error(`truncated ${kind} entry in commit ${hash}`);
      if (kind === 'R') push(from, 'D');
      push(to, 'A');
      i += 3;
      continue;
    }
    const path = tokens[i + 1];
    if (path === undefined) throw new Error(`truncated ${status} entry in commit ${hash}`);
    if (kind === 'A') push(path, 'A');
    else if (kind === 'D') push(path, 'D');
    // M (modified), T (type change) and anything else git may report as a change.
    else push(path, 'M');
    i += 2;
  }
}

export async function readGitEvents(options: ReadGitEventsOptions): Promise<GitEventsResult> {
  const { repo, ref = 'HEAD', from, excludes = DEFAULT_EXCLUDES, authorMap = {} } = options;
  const { sha, date } = await resolveRef(repo, ref);
  const revision = from === undefined ? sha : `${(await resolveRef(repo, from)).sha}..${sha}`;
  const context: ParseContext = { excludes: compileGlobs(excludes), authorMap, events: [] };

  let pending = '';
  await runGit(
    repo,
    ['-c', 'core.quotePath=false', 'log', '--root', '--reverse', '--first-parent', '-m', '-z', '-M', '--name-status', LOG_FORMAT, revision],
    (chunk) => {
      pending += chunk;
      const records = pending.split(RECORD_SEPARATOR);
      // The last piece may be an incomplete record; keep it for the next chunk.
      pending = records.pop() ?? '';
      for (const record of records) if (record !== '') parseRecord(record, context);
    },
  );
  if (pending !== '') parseRecord(pending, context);

  // Committer times are normally monotonic along the first-parent chain, but a
  // rewritten history can break that. Stable-sort so ties keep commit order.
  const events = context.events;
  for (let i = 1; i < events.length; i++) {
    if (events[i].t < events[i - 1].t) {
      events.sort((a, b) => a.t - b.t);
      break;
    }
  }
  return { events, refSha: sha, refDate: date };
}
