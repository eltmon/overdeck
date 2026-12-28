/**
 * PAN-7684: the one rule for all periodic checks. A project rests while a
 * person has it asleep and nothing keeps it awake; a repository rests while all
 * its projects rest. The dashboard works that out each minute
 * (`src/dashboard/server/services/project-sleep.ts`), and the Deacon gets it
 * with the local GitHub state (`lib/github-state/remote-local-state.ts`).
 *
 * Resting means "not due: its rows and marks stay". It never means "not
 * registered": a missing project loses its rows, and a missing mark starts the
 * slower fallback reads. A list that is too old counts for nothing, so a look
 * that fails never stops a check.
 *
 * A leaf: it imports nothing.
 */
export interface Resting {
  /** Registry keys. */
  projects: readonly string[];
  /** `owner/name`, in any case. */
  repositories: readonly string[];
  /** Every project with its tickets in Linear rests, and there is one. */
  linear: boolean;
}

export const NOTHING_RESTS: Resting = { projects: [], repositories: [], linear: false };

let resting = NOTHING_RESTS;
let projects: ReadonlySet<string> = new Set();
let repositories: ReadonlySet<string> = new Set();
let validUntilMs = 0;
const listeners = new Set<(woken: Pick<Resting, 'projects' | 'repositories'>) => void>();

const isValid = (): boolean => Date.now() < validUntilMs;

/** Takes the newest list. After `validMs` without another one, nothing rests. */
export function setResting(next: Resting, validMs: number): void {
  const before = resting;
  resting = next;
  projects = new Set(next.projects);
  repositories = new Set(next.repositories.map((name) => name.toLowerCase()));
  validUntilMs = Date.now() + validMs;
  const woken = {
    projects: before.projects.filter((key) => !projects.has(key)),
    repositories: before.repositories.filter((name) => !repositories.has(name.toLowerCase())),
  };
  if (woken.projects.length + woken.repositories.length > 0) for (const listener of listeners) listener(woken);
}

export function currentResting(): Resting {
  return isValid() ? resting : NOTHING_RESTS;
}

export function isProjectResting(key: string): boolean {
  return isValid() && projects.has(key);
}

export function isRepositoryResting(name: string): boolean {
  return isValid() && repositories.has(name.toLowerCase());
}

/** Linear is read with one request for all projects, so it rests only with all of them. */
export function isLinearResting(): boolean {
  return isValid() && resting.linear;
}

export function withoutResting<T extends { key: string }>(all: readonly T[]): T[] {
  return all.filter(({ key }) => !isProjectResting(key));
}

/** Called with what a new list no longer names. Returns the stop function. */
export function onWoken(listener: (woken: Pick<Resting, 'projects' | 'repositories'>) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
