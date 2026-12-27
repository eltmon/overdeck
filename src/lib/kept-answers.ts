/**
 * PAN-7419: answers of GitHub that survive a restart.
 *
 * What was known before the stop is still true until something says that it
 * changed. So each answer is kept with a mark, the state it was read at, and is
 * given back only for that same mark. A kept answer may make Overdeck wait or
 * show something. Whatever closes, merges or deletes asks GitHub itself.
 *
 * One process writes a file. It is a cache: without it, everything is asked once more.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from './paths.js';

const FORMAT = 1;
export const KEPT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const SAVE_DELAY_MS = 5_000;

interface Entry<T> { mark: string; value: T; at: number }

/** The deacon writes the three of the close-out, `reaped-issues` and its own of the pull requests; the dashboard the others. */
export type KeptName = 'close-out' | 'close-out-listings' | 'close-out-searches' | 'reaped-issues' | 'pull-requests' | 'pull-requests-deacon' | 'membership' | 'ci' | 'starts' | 'issues' | 'timeline-jobs' | 'pages';

/** Those with answers that are not on disk yet. */
const unsaved = new Set<{ flush: () => Promise<void> }>();

/** For a process that stops: write what the last seconds brought. Never rejects. */
export async function flushKeptAnswers(): Promise<void> {
  await Promise.all([...unsaved].map((kept) => kept.flush()));
}

export class KeptAnswers<T> {
  #entries: Map<string, Entry<T>> | null = null;
  #changed = false;
  #timer: NodeJS.Timeout | null = null;
  #writing: Promise<void> = Promise.resolve();
  #failed = false;
  readonly #path: () => string;
  readonly #now: () => number;

  constructor(readonly name: KeptName, options: { path?: string; now?: () => number } = {}) {
    this.#path = () => options.path ?? join(getOverdeckHome(), 'github-quota', `kept-${name}.json`);
    this.#now = options.now ?? Date.now;
  }

  /** The value that was kept under this very mark, and when. */
  get(key: string, mark: string): { value: T; at: number } | null {
    const entry = this.#load().get(key);
    if (!entry || entry.mark !== mark || this.#now() - entry.at > KEPT_MAX_AGE_MS) return null;
    return { value: entry.value, at: entry.at };
  }

  /** Whether anything is kept under the key, whatever its mark. */
  has(key: string): boolean {
    return this.#load().has(key);
  }

  keys(): string[] {
    return [...this.#load().keys()];
  }

  set(key: string, mark: string, value: T): void {
    this.#load().set(key, { mark, value, at: this.#now() });
    this.#schedule();
  }

  delete(key: string): void {
    if (this.#load().delete(key)) this.#schedule();
  }

  /** Forget what is in memory; the next call reads the file again. */
  reset(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#entries = null;
    this.#changed = false;
  }

  /** Write now what is not written yet. Never rejects. */
  flush(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#writing = this.#writing.then(() => this.#write());
    return this.#writing;
  }

  /** Read once, at the first question: a file of a few hundred short entries. */
  #load(): Map<string, Entry<T>> {
    if (this.#entries) return this.#entries;
    this.#entries = new Map();
    try {
      const file = JSON.parse(readFileSync(this.#path(), 'utf-8')) as { format?: unknown; entries?: Record<string, Partial<Entry<T>> | null> } | null;
      if (file?.format === FORMAT) {
        for (const [key, entry] of Object.entries(file.entries ?? {})) {
          if (typeof entry?.mark !== 'string' || typeof entry.at !== 'number' || entry.value === undefined || this.#now() - entry.at > KEPT_MAX_AGE_MS) continue;
          this.#entries.set(key, entry as Entry<T>);
        }
      }
    } catch {
      // None yet, or damaged: everything is asked once more.
    }
    return this.#entries;
  }

  #schedule(): void {
    this.#changed = true;
    unsaved.add(this);
    if (this.#timer) return;
    this.#timer = setTimeout(() => void this.flush(), SAVE_DELAY_MS);
    this.#timer.unref?.();
  }

  async #write(): Promise<void> {
    if (!this.#changed || !this.#entries) return;
    this.#changed = false;
    const path = this.#path();
    const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, JSON.stringify({ format: FORMAT, entries: Object.fromEntries(this.#entries) }), { mode: 0o600 });
      await rename(temporary, path);
      this.#failed = false;
      if (!this.#changed) unsaved.delete(this);
    } catch (error) {
      this.#changed = true;
      await rm(temporary, { force: true }).catch(() => undefined);
      if (!this.#failed) console.warn(`[kept-answers] ${this.name} could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      this.#failed = true;
    }
  }
}
