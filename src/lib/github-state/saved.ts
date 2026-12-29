/**
 * PAN-7396: the last known GitHub state on disk, so a start shows something at
 * once, marked `restored`, before GitHub is asked, or without a network.
 *
 * It never enters the store: waits, webhooks and decisions cannot see it. One
 * thing is reused: the check rows of a head commit whose checks had all passed,
 * once GitHub confirms that this commit's checks still have passed. Without
 * that, every restart would read the checks of every pull request again.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { asRestored, type RepositoryView } from './local-view.js';
import type { CheckRunRecord, StatusRecord } from './types.js';

const FORMAT = 1;
/** Older data tells the operator nothing about today. */
export const SAVED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const SAVE_DELAY_MS = 30_000;

export interface SavedChecks {
  runs: CheckRunRecord[];
  statuses: StatusRecord[];
}

export interface SavedRepository {
  view: RepositoryView;
  /** By head commit, only commits whose rolled-up state was `success`. */
  passed: Record<string, SavedChecks>;
}

export type SavedState = Record<string, SavedRepository>;

export function savedStatePath(): string {
  return join(getOverdeckHome(), 'github-quota', 'state.json');
}

function isAnswer(value: unknown, holds: (inner: unknown) => boolean): boolean {
  if (value === null) return true;
  const answer = value as { value?: unknown; confirmedAt?: unknown } | undefined;
  return typeof answer === 'object' && typeof answer.confirmedAt === 'number' && holds(answer.value);
}

function isSavedRepository(value: unknown): value is SavedRepository {
  const { view, passed } = (value ?? {}) as Partial<SavedRepository>;
  return typeof passed === 'object' && passed !== null && typeof view === 'object' && view !== null
    && (view.own == null || (isAnswer(view.own, Array.isArray) && Array.isArray(view.own.branches))) // Absent from an older version's file.
    && isAnswer(view.open, Array.isArray) && isAnswer(view.finished, Array.isArray)
    && isAnswer(view.issuesChangedAt, (inner) => typeof inner === 'string')
    && isAnswer(view.defaultBranch, (inner) => typeof (inner as { sha?: unknown } | null)?.sha === 'string');
}

/**
 * When GitHub last confirmed any of it (ms). The file's own time does not say
 * that: a start without a network writes the same answers again.
 */
export function confirmedAtOf(saved: SavedState): number | null {
  const times = Object.values(saved).flatMap(({ view }) => Object.values(view).flatMap((answer) => (answer ? [(answer as { confirmedAt: number }).confirmedAt] : [])));
  return times.length === 0 ? null : Math.max(...times);
}

/** Before PAN-7420 a status was saved without its link. Such a commit is read again, or its test check would never be seen. */
function withStatusLinks(passed: SavedRepository['passed']): SavedRepository['passed'] {
  return Object.fromEntries(Object.entries(passed).filter(([, checks]) => checks.statuses.every((status) => status.targetUrl !== undefined)));
}

/** Empty when there is no file, or it is damaged, of another format, or too old. */
export async function readSavedState(path: string = savedStatePath()): Promise<SavedState> {
  try {
    const file = JSON.parse(await readFile(path, 'utf-8')) as { format?: unknown; savedAt?: unknown; repositories?: unknown } | null;
    if (file?.format !== FORMAT || typeof file.savedAt !== 'number' || Date.now() - file.savedAt > SAVED_MAX_AGE_MS) return {};
    return Object.fromEntries(Object.entries(file.repositories ?? {}).flatMap(([repository, saved]) => (
      isSavedRepository(saved) ? [[repository, { view: asRestored(saved.view), passed: withStatusLinks(saved.passed) }]] : []
    )));
  } catch {
    return {};
  }
}

export async function writeSavedState(repositories: SavedState, path: string = savedStatePath()): Promise<void> {
  const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify({ format: FORMAT, savedAt: Date.now(), repositories }), { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Writes at most once per `SAVE_DELAY_MS`. A failed write is reported once and tried again with the next change. */
export class StateSaver {
  #timer: NodeJS.Timeout | null = null;
  #writing: Promise<void> = Promise.resolve();
  #failed = false;

  constructor(private readonly collect: () => SavedState, private readonly write: (state: SavedState) => Promise<void> = (state) => writeSavedState(state)) {}

  schedule(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => void this.flush(), SAVE_DELAY_MS);
    this.#timer.unref?.();
  }

  /** Write what is due now. */
  flush(): Promise<void> {
    if (!this.#timer) return this.#writing;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#writing = this.#writing.then(() => this.write(this.collect())).then(() => { this.#failed = false; }, (error: unknown) => {
      if (!this.#failed) console.warn(`[github-state] the last known state could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      this.#failed = true;
    });
    return this.#writing;
  }
}
