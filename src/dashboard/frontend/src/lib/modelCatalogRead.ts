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
 *
 * The model list does not wait for a slow custom gateway: its answer then has the header
 * `x-overdeck-gateways-pending`, and one `?wait=gateways` read asks for the rest. When that
 * read brings other gateway models, the pickers read again.
 */
import type { QueryClient } from '@tanstack/react-query';

import { fetchWithTimeout } from './apiFetch';

/** A busy server can take a while after its start; without a limit, a hung read would hold every later reader. */
const TIMEOUT_MS = 60_000;

const underWay = new Map<string, Promise<unknown>>();

function read<T>(path: string, answerOf: (res: Response) => Promise<T> = (res) => res.json() as Promise<T>): Promise<T> {
  const held = underWay.get(path);
  if (held) return held as Promise<T>;
  const request = fetchWithTimeout(path, { timeoutMs: TIMEOUT_MS }).then(answerOf);
  underWay.set(path, request);
  // Beside the chain, so that the readers get the answer as early as from a `fetch` of their own.
  const end = (): void => { if (underWay.get(path) === request) underWay.delete(path); };
  request.then(end, end);
  return request;
}

const AVAILABLE_MODELS = '/api/settings/available-models';

/** Rejects for an answer that is not OK. */
export const readAvailableModels = <T>(): Promise<T> => read<T>(AVAILABLE_MODELS, (res) => {
  const models = modelsOf<T>(res);
  // A test double can have no headers. Before the readers get the answer, so that they see `gatewaysPending`;
  // beside the chain, so that they do not get it later than without the header.
  if ((res.headers as Headers | undefined)?.get('x-overdeck-gateways-pending') === '1') {
    models.then((answer) => waitForGateways(gatewayRowsOf(answer)), () => {});
  }
  return models;
});

function modelsOf<T>(res: Response): Promise<T> {
  if (res.ok === false) throw new Error('Failed to load the available models');
  return res.json() as Promise<T>;
}

function gatewayRowsOf(models: unknown): ReadonlyArray<{ id: string }> {
  return (models as { custom?: Array<{ id: string }> } | null)?.custom ?? [];
}

/** The gateway rows of each incomplete answer since the wait read began; null while no wait is under way. */
let incomplete: Set<string> | null = null;
const discoveryListeners = new Set<(gatewayModelIds: readonly string[]) => void>();

/** True while the models of a gateway can still arrive. */
export const gatewaysPending = (): boolean => incomplete !== null;

/** Calls `listener` with all gateway model ids when the gateways have answered; with none when the read failed. Returns the unsubscribe function. */
export function onGatewayDiscoveryEnd(listener: (gatewayModelIds: readonly string[]) => void): () => void {
  discoveryListeners.add(listener);
  return () => { discoveryListeners.delete(listener); };
}

/** Not in `underWay`: a settings autosave forgets those reads, and the late models would never appear. */
function waitForGateways(rows: ReadonlyArray<{ id: string }>): void {
  if (incomplete) {
    incomplete.add(JSON.stringify(rows));
    return;
  }
  incomplete = new Set([JSON.stringify(rows)]);
  const end = (late: ReadonlyArray<{ id: string }> | null): void => {
    const shown = [...incomplete ?? []];
    incomplete = null;
    const ids = (late ?? []).map((row) => row.id);
    for (const listener of [...discoveryListeners]) listener(ids);
    if (late && shown.some((known) => known !== JSON.stringify(late))) modelCatalogChanged();
  };
  fetchWithTimeout(`${AVAILABLE_MODELS}?wait=gateways`, { timeoutMs: TIMEOUT_MS })
    .then((res) => modelsOf<unknown>(res))
    .then((models) => end(gatewayRowsOf(models)), () => end(null));
}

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
  const models = { queryKey: ['available-models'] };
  // A first load that is under way would go on through the invalidation, and its answer can be from before the change.
  return onModelCatalogChange(() => { void queryClient.cancelQueries(models).then(() => queryClient.invalidateQueries(models)); });
}
