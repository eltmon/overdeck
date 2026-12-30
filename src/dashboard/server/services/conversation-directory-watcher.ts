import { readdir, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { discoverConversationJsonlFiles, listConversationRoot } from '../../../lib/conversation-search/indexer.js';
import type { TranscriptWatchPlan } from '../../../lib/conversation-search/transcript-sources.js';
import { newestIndexedTranscript } from '../../../lib/overdeck/conversation-row-timing.js';

export type ConversationWatchEvent = 'add' | 'change' | 'unlink';

type FileHandler = (filePath: string) => void;
type ErrorHandler = (error: unknown) => void;

const DEFAULT_POLL_INTERVAL_MS = 15_000;
/** PAN-7176: a project dir without a write for this long is quiet. */
export const QUIET_PROJECT_AFTER_MS = 24 * 60 * 60_000;
/** PAN-7176: every this many scans (5 minutes) the quiet project dirs are walked too. */
export const FULL_SCAN_EVERY = 20;
/** PAN-2649: every this many scans (45 seconds) the agent folders are checked for a sign of new work. */
export const AGENT_CHECK_EVERY = 3;
const CHECK_CONCURRENCY = 32;

/**
 * One folder at its last walk: its transcripts (path → signature), its own mtime, and the newest write in it.
 * For an agent folder the mtime is that of its session index, or of the folder when it has none.
 */
interface ProjectFiles {
  files: Map<string, string>;
  dirMtimeMs: number;
  newestMs: number;
}

/**
 * PAN-4193: true for the error a `@parcel/watcher` subscription died with when a
 * signal interrupted its inotify poll. The polling watcher below never raises it;
 * the owner still classifies errors through it.
 */
export function isInterruptedPollError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ((error as NodeJS.ErrnoException).code === 'EINTR') return true;
  const message = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? '');
  return /Interrupted system call|\bEINTR\b/.test(message);
}

/**
 * Watch conversation trees by polling: every interval, walk the roots for
 * `.jsonl` transcripts, compare each file's mtime and size with the last scan,
 * and emit add/change/unlink.
 *
 * This replaced `@parcel/watcher`, which froze the dashboard. SIGCHLD from the
 * dashboard's child processes makes parcel's inotify `poll()` fail with EINTR,
 * and parcel does not retry it. `InotifyBackend::start` (2.6.0) then throws out of
 * its loop without calling `mEndedSignal.notify()`. `~InotifyBackend` waits on
 * that signal, so whichever thread drops the last reference to the dead backend
 * blocks forever. When it was the main thread, the event loop stopped at 0% CPU.
 * Each dead backend also leaked the thread and an unreaped `sh` from parcel's
 * watchman probe.
 *
 * Node's fs.watch is not an option either: it keeps one FSEventWrap per watched
 * path on Linux, and the transcript tree has thousands of directories, which cost
 * more than a gigabyte of native watcher state. Polling holds only a path-to-stat
 * map and uses no native watcher threads.
 *
 * PAN-7176: a walk of the whole tree (12,700 dirs and 18,200 transcripts on the
 * operator's machine, 98 % of them older than a day) every 15 s was one of the
 * largest costs of an idle dashboard. Most scans therefore walk only the project
 * dirs written to in the last 24 hours and those whose own mtime changed, which a
 * new session does. Every 20th scan walks all of them, so an append to an old
 * transcript in a quiet project is seen within 5 minutes.
 *
 * PAN-2649: the other harnesses. Their own folders are small and are listed at
 * every scan. Overdeck's agent folders are many (9,100, of which 1,200 hold a
 * transcript) and mostly dead, so every third scan looks for a sign of work in
 * each: a new folder, a new entry in its `sessions.json` (the folder's own mtime
 * when that file is missing), or a write to a transcript seen before. All three
 * are needed: a resume often leaves the folder's mtime as it was, and an ordinary
 * turn does not touch `sessions.json`. A folder with a sign is walked in the same
 * scan, and then at every scan until a day after its last write. A new session
 * entry also makes the Claude project it names active, so a Claude conversation
 * resumed in a quiet project does not wait for the full scan.
 */
export class ConversationDirectoryWatcher {
  readonly ready: Promise<void>;
  private readonly fileHandlers = new Map<ConversationWatchEvent, FileHandler[]>();
  private readonly errorHandlers: ErrorHandler[] = [];
  private readonly plan: TranscriptWatchPlan;
  private known = new Map<string, ProjectFiles>();
  /** Claude project dirs a session index named, and until when they count as active (epoch ms). */
  private readonly namedProjects = new Map<string, number>();
  private scans = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    /** Folders of project folders, or everything to watch. */
    watched: readonly string[] | TranscriptWatchPlan,
    private readonly pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  ) {
    this.plan = 'projectRoots' in watched ? watched : { projectRoots: watched };
    this.ready = this.scan(false).then(
      () => this.scheduleNextScan(),
      (error: unknown) => {
        if (!this.stopped) this.emitError(error);
      },
    );
  }

  get activeSubscriptionCount(): number {
    return this.timer ? 1 : 0;
  }

  on(event: ConversationWatchEvent, callback: FileHandler): this;
  on(event: 'error', callback: ErrorHandler): this;
  on(event: ConversationWatchEvent | 'error', callback: FileHandler | ErrorHandler): this {
    if (event === 'error') {
      this.errorHandlers.push(callback as ErrorHandler);
    } else {
      const handlers = this.fileHandlers.get(event) ?? [];
      handlers.push(callback as FileHandler);
      this.fileHandlers.set(event, handlers);
    }
    return this;
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.ready.catch(() => undefined);
  }

  private scheduleNextScan(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.scan(true).then(
        () => this.scheduleNextScan(),
        (error: unknown) => {
          this.timer = null;
          if (!this.stopped) this.emitError(error);
        },
      );
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  private async scan(emit: boolean): Promise<void> {
    const full = this.scans % FULL_SCAN_EVERY === 0;
    this.scans += 1;
    const quietBefore = Date.now() - QUIET_PROJECT_AFTER_MS;
    const next = new Map<string, ProjectFiles>();
    // First, because the agent folders name projects to walk below.
    await this.scanAgents(next, full, quietBefore);
    for (const tree of this.plan.trees ?? []) {
      if (this.stopped) return;
      next.set(tree.root, await this.readFiles(await tree.list(), 0));
    }
    for (const root of this.plan.projectRoots) {
      const { dirs, files } = await listConversationRoot(root);
      if (this.stopped) return;
      next.set(root, await this.readFiles(files, 0));
      for (const dir of dirs) {
        if (this.stopped) return;
        const known = this.known.get(dir);
        const dirMtimeMs = await stat(dir).then((info) => info.mtimeMs, () => 0);
        const quiet = known !== undefined && known.dirMtimeMs === dirMtimeMs && known.newestMs < quietBefore && !this.isNamed(dir);
        next.set(dir, quiet && !full ? known : await this.readFiles(await discoverConversationJsonlFiles([dir]), dirMtimeMs));
      }
    }
    if (this.stopped) return;
    await this.keepUnlisted(next);
    if (this.stopped) return;
    if (emit) this.emitChanges(next);
    this.known = next;
  }

  private isNamed(projectDir: string): boolean {
    const until = this.namedProjects.get(projectDir);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.namedProjects.delete(projectDir);
    return false;
  }

  private async scanAgents(next: Map<string, ProjectFiles>, full: boolean, quietBefore: number): Promise<void> {
    const { agents } = this.plan;
    if (!agents) return;
    const check = full || (this.scans - 1) % AGENT_CHECK_EVERY === 0;
    // Between two checks only the active folders are walked; the others keep their last state.
    const folders = check
      ? (await readdir(agents.root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => join(agents.root, entry.name))
      : [...this.known.keys()].filter((dir) => dir.startsWith(agents.root + sep));
    for (let start = 0; start < folders.length; start += CHECK_CONCURRENCY) {
      if (this.stopped) return;
      await Promise.all(folders.slice(start, start + CHECK_CONCURRENCY).map(async (dir) => {
        const known = this.known.get(dir);
        const active = known === undefined || known.newestMs >= quietBefore;
        if (!check && !active) {
          next.set(dir, known);
          return;
        }
        const mtimeMs = check ? await this.agentMtime(dir, known) : known!.dirMtimeMs;
        const walk = active || mtimeMs !== known.dirMtimeMs || (full && known.files.size > 0) || await hasChangedFile(known);
        next.set(dir, walk ? await this.readFiles(await agents.list(dir.slice(agents.root.length + 1)), mtimeMs) : known);
      }));
    }
  }

  /**
   * The mtime of an agent's session index, or of its folder without one. A new entry, or a new folder
   * after the first scan, makes the Claude project it names active.
   */
  private async agentMtime(dir: string, known: ProjectFiles | undefined): Promise<number> {
    const indexPath = join(dir, 'sessions.json');
    const index = await stat(indexPath).catch(() => null);
    if (!index) return stat(dir).then((info) => info.mtimeMs, () => 0);
    if (known ? known.dirMtimeMs !== index.mtimeMs : this.scans > 1) {
      const transcript = await newestIndexedTranscript(indexPath);
      const root = transcript && this.plan.projectRoots.find((projectRoot) => transcript.startsWith(projectRoot + sep));
      if (root) this.namedProjects.set(join(root, transcript.slice(root.length + 1).split(sep)[0]!), Date.now() + QUIET_PROJECT_AFTER_MS);
    }
    return index.mtimeMs;
  }

  private async readFiles(paths: readonly string[], dirMtimeMs: number): Promise<ProjectFiles> {
    const files = new Map<string, string>();
    let newestMs = dirMtimeMs;
    for (const path of paths) {
      if (this.stopped) break;
      const info = await stat(path).catch(() => null);
      if (!info) continue;
      files.set(path, signatureOf(info));
      newestMs = Math.max(newestMs, info.mtimeMs);
    }
    return { files, dirMtimeMs, newestMs };
  }

  /**
   * A folder that could not be listed (too many open files, no permission) looks empty, and an unlink event
   * deletes the transcript's index. So a transcript missing from a listing stays, unless it is really gone.
   */
  private async keepUnlisted(next: Map<string, ProjectFiles>): Promise<void> {
    for (const [dir, before] of this.known) {
      const project = next.get(dir);
      if (project === before) continue;
      const missing = [...before.files].filter(([path]) => !project?.files.has(path));
      const kept: Array<[string, string]> = [];
      for (let start = 0; start < missing.length; start += CHECK_CONCURRENCY) {
        if (this.stopped) return;
        await Promise.all(missing.slice(start, start + CHECK_CONCURRENCY).map(async (entry) => {
          if (!await isGone(entry[0])) kept.push(entry);
        }));
      }
      // With the old mtime, the next scan walks the folder again.
      if (kept.length > 0) next.set(dir, { ...before, files: new Map([...kept, ...project?.files ?? []]) });
    }
  }

  private emitChanges(next: ReadonlyMap<string, ProjectFiles>): void {
    for (const [dir, project] of next) {
      const before = this.known.get(dir);
      if (before === project) continue; // Not walked this time.
      for (const [path, signature] of project.files) {
        const previous = before?.files.get(path);
        if (previous === undefined) this.emitFile('add', path);
        else if (previous !== signature) this.emitFile('change', path);
      }
    }
    for (const [dir, before] of this.known) {
      const project = next.get(dir);
      if (project === before) continue;
      for (const path of before.files.keys()) {
        if (!project?.files.has(path)) this.emitFile('unlink', path);
      }
    }
  }

  private emitFile(event: ConversationWatchEvent, filePath: string): void {
    for (const handler of this.fileHandlers.get(event) ?? []) handler(filePath);
  }

  private emitError(error: unknown): void {
    for (const handler of this.errorHandlers) handler(error);
  }
}

function signatureOf(info: { mtimeMs: number; size: number }): string {
  return `${info.mtimeMs}:${info.size}`;
}

async function isGone(path: string): Promise<boolean> {
  return stat(path).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** Whether a transcript seen at the last walk was written to or removed since. */
async function hasChangedFile(known: ProjectFiles): Promise<boolean> {
  for (const [path, signature] of known.files) {
    const info = await stat(path).catch(() => null);
    if (!info || signatureOf(info) !== signature) return true;
  }
  return false;
}
