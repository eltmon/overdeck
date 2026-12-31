/**
 * One request each for the model list, the OpenRouter list (105 KB) and the
 * harness policy (256 KB) when several pickers mount together (PAN-7440).
 *
 * As in `settingsRead.ts`: joins a read that is under way, and never reuses an
 * answer that has arrived. After a save, `forgetModelCatalogReads` makes the next
 * reader send its own request, because one that is under way can be older. The
 * answers are shared by all joined readers, so do not change them.
 *
 * `modelCatalogChanged` also makes the pickers that are on the screen read again (PAN-8267).
 */
import type { QueryClient } from '@tanstack/react-query';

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

/** The server takes 250 ids, and answers HTTP 431 above 16 KB of request headers. */
const MAX_POLICY_IDS = 200;
const MAX_POLICY_CHARS = 8_000;

/** The encoded id lists of the policy requests, each within both limits. */
function policyBatches(modelIds: readonly string[]): string[] {
  const batches: string[] = [];
  let batch: string[] = [];
  let length = 0;
  const end = (): void => { if (batch.length > 0) batches.push(batch.join('%2C')); };
  for (const id of modelIds.map(encodeURIComponent)) {
    const added = '%2C'.length + id.length;
    if (batch.length === MAX_POLICY_IDS || length + added > MAX_POLICY_CHARS) {
      end();
      batch = [];
      length = 0;
    }
    batch.push(id);
    length += added;
  }
  end();
  return batches;
}

/**
 * What each harness may run, for a list of any length. The ids are sorted and unique, so that pickers with the same
 * models in another order ask the same. One failed request rejects the whole call.
 */
export async function readHarnessPolicy<D>(modelIds: readonly string[]): Promise<{ decisions: Record<string, D> }> {
  const answers = await Promise.all(policyBatches([...new Set(modelIds)].sort())
    .map((batch) => read<{ decisions?: Record<string, D> }>(`/api/settings/harness-policy?models=${batch}`)));
  return { decisions: Object.assign({}, ...answers.map((answer) => answer.decisions)) as Record<string, D> };
}

/** Silent: every settings autosave calls it. */
export function forgetModelCatalogReads(): void {
  underWay.clear();
}

const changeListeners = new Set<() => void>();

/** Calls `listener` after each change of the model lists, in the order of the subscriptions. Returns the unsubscribe function. */
export function onModelCatalogChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

/** The server has other models now, so that every mounted picker reads its lists again. */
export function modelCatalogChanged(): void {
  forgetModelCatalogReads();
  for (const listener of [...changeListeners]) listener();
}

/** The role, workhorse and plan pickers read the models through this query. */
export function installModelCatalogRefresh(queryClient: QueryClient): () => void {
  return onModelCatalogChange(() => { void queryClient.invalidateQueries({ queryKey: ['available-models'] }); });
}
