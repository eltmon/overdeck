/**
 * PAN-7576: what a request to GitHub is about, for the ledger on this machine: who wanted a pulse, or which pull
 * requests, issues or branches a question names. `at` says which code sent it, and stops where several askers share one request.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_NAMES = 20;
interface Note { text: string; onRecord?: (() => void) | undefined }
const notes = new AsyncLocalStorage<Note>();

/** `work` sends one request, or several about the same. `onRecord` runs when one of them is written down, so it was sent. */
export function aboutRequest<T>(kind: string, names: ReadonlyArray<string | number>, work: () => T, onRecord?: () => void): T {
  const more = names.length - MAX_NAMES;
  return notes.run({ text: `${kind}: ${names.slice(0, MAX_NAMES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`, onRecord }, work);
}

/** For the ledger, when it writes the line of a request. */
export function recordedAbout(): string | undefined {
  const note = notes.getStore();
  note?.onRecord?.();
  return note?.text;
}

/** `#7`, or `repo#7` when the question is about several repositories. */
export function numbersOf(refs: ReadonlyArray<{ repository: string; number: number }>): string[] {
  const several = new Set(refs.map(({ repository }) => repository.toLowerCase())).size > 1;
  return refs.map(({ repository, number }) => `${several ? repository.slice(repository.indexOf('/') + 1) : ''}#${number}`);
}
