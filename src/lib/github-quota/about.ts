/**
 * PAN-7576: what a request to GitHub is about, for the ledger on this machine: who wanted a pulse, or which pull
 * requests, issues or branches a question names. `at` says which code sent it, and stops where several askers share one request.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_NAMES = 20;
const notes = new AsyncLocalStorage<string>();

/** `work` sends one request, or several about the same. */
export function aboutRequest<T>(kind: string, names: ReadonlyArray<string | number>, work: () => T): T {
  const more = names.length - MAX_NAMES;
  return notes.run(`${kind}: ${names.slice(0, MAX_NAMES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`, work);
}

export const currentAbout = (): string | undefined => notes.getStore();
