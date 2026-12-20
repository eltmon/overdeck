/**
 * Reads a repository's history into timelapse events.
 *
 * History follows the first-parent chain (`--first-parent -m`): each merge is
 * diffed against its first parent, so replaying the events in order gives a
 * consistent file set that ends equal to the ref's tree. A plain `--no-merges`
 * log does not, because branch commits interleave out of order. A commit dated
 * before its predecessor plays at the predecessor's time, so the order is kept.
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
  /** The environment git runs with; the process's, without its repository variables, by default. */
  env?: NodeJS.ProcessEnv;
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
function runGit(repo: string, args: readonly string[], onChunk: (text: string) => void, env: NodeJS.ProcessEnv = gitEnv()): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repo, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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

async function gitText(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  let text = '';
  await runGit(repo, args, (chunk) => {
    text += chunk;
  }, env);
  return text;
}

async function resolveRef(repo: string, ref: string, env?: NodeJS.ProcessEnv): Promise<{ sha: string; date: number }> {
  const out = await gitText(repo, ['show', '-s', '--format=%H%x1f%ct', '--end-of-options', `${ref}^{commit}`], env);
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

interface CurrentCommit {
  t: number;
  author: string;
  hash: string;
}

/**
 * Incremental parser for `git log -z --name-status` with LOG_FORMAT. Output is NUL-framed
 * tokens. A token at a token boundary that starts with RECORD_SEPARATOR is a commit header;
 * any other boundary token is a status (one leading "\n" stripped). Path tokens are consumed
 * by count (two for R/C, else one) and never inspected, so a path may contain any byte but NUL.
 */
export class GitLogParser {
  private pending = '';
  private commit: CurrentCommit | null = null;
  private status = '';
  private owedCount = 0;
  private collected: string[] = [];

  constructor(private readonly context: ParseContext) {}

  push(chunk: string): void {
    this.pending += chunk;
    let index: number;
    while ((index = this.pending.indexOf('\0')) !== -1) {
      const token = this.pending.slice(0, index);
      this.pending = this.pending.slice(index + 1);
      this.token(token);
    }
  }

  end(): void {
    if (this.pending !== '') this.token(this.pending);
    this.pending = '';
    if (this.owedCount > 0) throw new Error(`truncated ${this.status} entry in commit ${this.commit?.hash ?? ''}`);
  }

  private pushEvent(path: string, action: TimelapseEvent['action']): void {
    if (!this.commit) return;
    if (isExcluded(path, this.context.excludes)) return;
    const event: TimelapseEvent = { t: this.commit.t, path, action, commit: this.commit.hash };
    if (this.commit.author !== '') event.author = this.commit.author;
    this.context.events.push(event);
  }

  private emit(): void {
    const kind = this.status[0];
    if (kind === 'R' || kind === 'C') {
      const [from, to] = this.collected;
      if (kind === 'R') this.pushEvent(from, 'D');
      this.pushEvent(to, 'A');
    } else {
      const [path] = this.collected;
      if (kind === 'A') this.pushEvent(path, 'A');
      else if (kind === 'D') this.pushEvent(path, 'D');
      // M (modified), T (type change) and anything else git may report as a change.
      else this.pushEvent(path, 'M');
    }
    this.status = '';
    this.collected = [];
  }

  private token(text: string): void {
    if (this.owedCount > 0) {
      this.collected.push(text);
      this.owedCount -= 1;
      if (this.owedCount === 0) this.emit();
      return;
    }
    if (text === '') return;
    if (text[0] === RECORD_SEPARATOR) {
      const header = text.slice(1);
      const [marker, ct, rawAuthor, hash] = header.split(FIELD_SEPARATOR);
      if (marker !== 'C' || hash === undefined) throw new Error(`unexpected git log record header: ${JSON.stringify(header)}`);
      // Own keys only: an author named "constructor" must not map to Object.prototype's value.
      const author = Object.hasOwn(this.context.authorMap, rawAuthor) ? this.context.authorMap[rawAuthor] : rawAuthor;
      this.commit = { t: Number(ct), author, hash };
      return;
    }
    if (!this.commit) throw new Error('unexpected git log status before a header');
    this.status = text.replace(/^\n/, '');
    const kind = this.status[0];
    this.owedCount = kind === 'R' || kind === 'C' ? 2 : 1;
    this.collected = [];
  }
}

export async function readGitEvents(options: ReadGitEventsOptions): Promise<GitEventsResult> {
  const { repo, ref = 'HEAD', from, excludes = DEFAULT_EXCLUDES, authorMap = {}, env } = options;
  const { sha, date } = await resolveRef(repo, ref, env);
  const revision = from === undefined ? sha : `${(await resolveRef(repo, from, env)).sha}..${sha}`;
  const context: ParseContext = { excludes: compileGlobs(excludes), authorMap, events: [] };

  const parser = new GitLogParser(context);
  await runGit(
    repo,
    ['-c', 'core.quotePath=false', 'log', '--root', '--reverse', '--first-parent', '-m', '-z', '-M', '--name-status', LOG_FORMAT, revision],
    (chunk) => parser.push(chunk),
    env,
  );
  parser.end();

  // Committer times are normally monotonic along the first-parent chain, but a rewritten
  // history can break that. Never reorder: a child's delete must stay after its parent's
  // add. Clamp each time up to the latest time so far, which keeps `events` sorted.
  const events = context.events;
  let latest = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    if (event.t < latest) event.t = latest;
    else latest = event.t;
  }
  return { events, refSha: sha, refDate: date };
}
