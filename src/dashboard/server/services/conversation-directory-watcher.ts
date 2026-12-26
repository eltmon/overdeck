import { stat } from 'node:fs/promises';
import { discoverConversationJsonlFiles, listConversationRoot } from '../../../lib/conversation-search/indexer.js';

export type ConversationWatchEvent = 'add' | 'change' | 'unlink';

type FileHandler = (filePath: string) => void;
type ErrorHandler = (error: unknown) => void;

const DEFAULT_POLL_INTERVAL_MS = 15_000;
/** PAN-7176: a project dir without a write for this long is quiet. */
export const QUIET_PROJECT_AFTER_MS = 24 * 60 * 60_000;
/** PAN-7176: every this many scans (5 minutes) the quiet project dirs are walked too. */
export const FULL_SCAN_EVERY = 20;

/** One project dir at its last walk: its transcripts (path → signature), its own mtime, and the newest write in it. */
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
 */
export class ConversationDirectoryWatcher {
  readonly ready: Promise<void>;
  private readonly fileHandlers = new Map<ConversationWatchEvent, FileHandler[]>();
  private readonly errorHandlers: ErrorHandler[] = [];
  private known = new Map<string, ProjectFiles>();
  private scans = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly roots: readonly string[],
    private readonly pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  ) {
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
    for (const root of this.roots) {
      const { dirs, files } = await listConversationRoot(root);
      if (this.stopped) return;
      next.set(root, await this.readFiles(files, 0));
      for (const dir of dirs) {
        if (this.stopped) return;
        const known = this.known.get(dir);
        const dirMtimeMs = await stat(dir).then((info) => info.mtimeMs, () => 0);
        const quiet = known !== undefined && known.dirMtimeMs === dirMtimeMs && known.newestMs < quietBefore;
        next.set(dir, quiet && !full ? known : await this.readFiles(await discoverConversationJsonlFiles([dir]), dirMtimeMs));
      }
    }
    if (this.stopped) return;
    if (emit) this.emitChanges(next);
    this.known = next;
  }

  private async readFiles(paths: readonly string[], dirMtimeMs: number): Promise<ProjectFiles> {
    const files = new Map<string, string>();
    let newestMs = dirMtimeMs;
    for (const path of paths) {
      if (this.stopped) break;
      const info = await stat(path).catch(() => null);
      if (!info) continue;
      files.set(path, `${info.mtimeMs}:${info.size}`);
      newestMs = Math.max(newestMs, info.mtimeMs);
    }
    return { files, dirMtimeMs, newestMs };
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
