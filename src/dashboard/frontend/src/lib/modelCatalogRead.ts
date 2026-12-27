/**
 * One request each for the model list, the OpenRouter list (105 KB) and the
 * harness policy (256 KB) when several pickers mount together (PAN-7440).
 *
 * As in `settingsRead.ts`: joins a read that is under way, and never reuses an
 * answer that has arrived. After a save, `forgetModelCatalogReads` makes the next
 * reader send its own request, because one that is under way can be older. The
 * answers are shared by all joined readers, so do not change them.
 */
import { fetchWithTimeout } from './apiFetch';

/** A busy server can take a while after its start; without a limit, a hung read would hold every later reader. */
const TIMEOUT_MS = 60_000;

const underWay = new Map<string, Promise<unknown>>();

function read<T>(path: string): Promise<T> {
  const held = underWay.get(path);
  if (held) return held as Promise<T>;
  const request = fetchWithTimeout(path, { timeoutMs: TIMEOUT_MS }).then((res) => res.json() as Promise<T>);
  underWay.set(path, request);
  // Beside the chain, so that the readers get the answer as early as from a `fetch` of their own.
  const end = (): void => { if (underWay.get(path) === request) underWay.delete(path); };
  request.then(end, end);
  return request;
}

export const readAvailableModels = <T>(): Promise<T> => read<T>('/api/settings/available-models');

export const readOpenRouterModels = <T>(): Promise<T> => read<T>('/api/settings/openrouter/models');

/** The ids are sorted and unique, so that pickers with the same models in another order ask the same. */
export function readHarnessPolicy<T>(modelIds: readonly string[]): Promise<T> {
  return read<T>(`/api/settings/harness-policy?models=${encodeURIComponent([...new Set(modelIds)].sort().join(','))}`);
}

export function forgetModelCatalogReads(): void {
  underWay.clear();
}
