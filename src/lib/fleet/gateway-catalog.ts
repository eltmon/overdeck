/**
 * The models of a custom gateway (PAN-8204, FR-1): the ones its config.yaml
 * entry lists, else the ones `GET <baseUrl>/models` answers.
 *
 * A listed model needs no network. A discovery carries the gateway's key, so it
 * follows redirects only on the same origin, ends after DISCOVERY_TIMEOUT_MS and
 * reads at most MAX_BODY_BYTES. Its errors are fixed texts with at most a status
 * number: an answer can repeat the key it got.
 */
import { ambiguousModelIds, isUsableGatewayModelId, type GatewayConfig, type GatewayModelConfig, type NormalizedGateways } from '../config-yaml/gateways.js';
import { networkFetch } from '../network/outbound.js';
import { gatewayModelId } from './gateway-model-id.js';
import { readGatewayKey } from './gateway-keys.js';

export const DISCOVERY_TIMEOUT_MS = 5_000;
const CACHE_MS = 60_000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Keeps the pickers usable: a gateway such as OpenRouter's lists hundreds of models. */
const MAX_PICKER_ROWS = 100;

export interface GatewayCatalog {
  source: 'configured' | 'discovered';
  models: readonly GatewayModelConfig[];
  /** How many ids of the answer were left out as malformed or ambiguous. */
  rejected: number;
  /** Why the discovery gave no models. Never holds a key. */
  error?: string;
}

export interface CatalogGatewayDeps {
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  readKey?: (keyRef: string) => Promise<string | null>;
}

/** A reason that is safe to show. */
class DiscoveryError extends Error {}

interface Discovery {
  at: number;
  answer: Promise<GatewayCatalog>;
  /** `answer`, once it is there. */
  settled?: GatewayCatalog;
  /** What the discovery before this one gave, to show until this one ends. */
  last?: GatewayCatalog;
}

const cache = new Map<string, Discovery>();

/** After a saved gateway or key, the next reader asks again. The last lists go too: they are of the old address or key. */
export function forgetGatewayCatalogs(): void {
  cache.clear();
}

export function catalogGateway(gateway: GatewayConfig, deps: CatalogGatewayDeps = {}): Promise<GatewayCatalog> {
  return gateway.models.length > 0 ? Promise.resolve(configuredCatalog(gateway)) : discovery(gateway, deps).answer;
}

function configuredCatalog(gateway: GatewayConfig): GatewayCatalog {
  return { source: 'configured', models: gateway.models, rejected: 0 };
}

/** The discovery of the last 60 seconds, or a new one. */
function discovery(gateway: GatewayConfig, deps: CatalogGatewayDeps): Discovery {
  const cacheKey = JSON.stringify([gateway.name, gateway.baseUrl, gateway.keyRef, gateway.headers]);
  const held = cache.get(cacheKey);
  if (held && Date.now() - held.at < CACHE_MS) return held;
  const started: Discovery = { at: Date.now(), answer: discover(gateway, deps), last: held?.settled ?? held?.last };
  void started.answer.then((catalog) => { started.settled = catalog; });
  cache.set(cacheKey, started);
  return started;
}

async function discover(gateway: GatewayConfig, deps: CatalogGatewayDeps): Promise<GatewayCatalog> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const key = await (deps.readKey ?? readGatewayKey)(gateway.keyRef);
    if (key === null) throw new DiscoveryError(`No key is stored for ${gateway.name}.`);
    const body = await fetchModelList(gateway, key, controller.signal, deps.fetchImpl);
    return { source: 'discovered', ...readModelList(gateway.name, body) };
  } catch (error) {
    const reason = error instanceof DiscoveryError
      ? error.message
      : controller.signal.aborted
        ? `${gateway.name} did not answer within ${DISCOVERY_TIMEOUT_MS / 1000} seconds.`
        : `${gateway.name} could not be reached.`;
    return { source: 'discovered', models: [], rejected: 0, error: reason };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchModelList(
  gateway: GatewayConfig,
  key: string,
  signal: AbortSignal,
  fetchImpl: CatalogGatewayDeps['fetchImpl'],
): Promise<unknown> {
  const { origin } = new URL(gateway.baseUrl);
  let url = `${gateway.baseUrl}/models`;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await networkFetch(
      url,
      { redirect: 'manual', signal, headers: { ...gateway.headers, accept: 'application/json', authorization: `Bearer ${key}` } },
      fetchImpl ? { fetchImpl } : {},
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const target = redirectTarget(response.headers.get('location'), url);
      if (target?.origin !== origin) throw new DiscoveryError(`${gateway.name} redirects to another address, and its key is not sent there.`);
      url = target.href;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new DiscoveryError(response.status === 401 || response.status === 403
        ? `${gateway.name} refused the key (HTTP ${response.status}).`
        : `${gateway.name} answered HTTP ${response.status} to the request for its models.`);
    }
    return parseJson(gateway.name, await readLimited(gateway.name, response));
  }
  throw new DiscoveryError(`${gateway.name} redirects too often.`);
}

function redirectTarget(location: string | null, from: string): URL | null {
  if (location === null) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

async function readLimited(name: string, response: Response): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  if (!response.body) return text;
  // Leaving the loop cancels the body.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new DiscoveryError(`${name} answered with a model list that is too long.`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function parseJson(name: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DiscoveryError(`${name} did not answer with a model list. Check that baseUrl is its OpenAI-compatible API root.`);
  }
}

function readModelList(gateway: string, body: unknown): Pick<GatewayCatalog, 'models' | 'rejected'> {
  const data = typeof body === 'object' && body !== null ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) {
    throw new DiscoveryError(`${gateway} did not answer with a model list. Check that baseUrl is its OpenAI-compatible API root.`);
  }
  const ids = data.map((entry) => (typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined));
  const usable = ids.filter((id): id is string => isUsableGatewayModelId(gateway, id));
  const ambiguous = ambiguousModelIds(usable);
  const kept = usable.filter((id) => !ambiguous.has(id));
  return { models: [...new Set(kept)].map((id) => ({ id })), rejected: ids.length - kept.length };
}

/** One row of the model pickers (`AvailableModel` in settings-model-catalog.ts). */
export interface GatewayPickerRow {
  id: string;
  name: string;
  baseName: string;
  /** Null = the operator gave no prices. */
  costPer1MTokens: number | null;
  contextWindow?: number;
}

/** The mean of both prices, as the built-in rows show it; null unless both are known. */
function pickerPrice(model: GatewayModelConfig): number | null {
  return model.inputPricePer1M === undefined || model.outputPricePer1M === undefined
    ? null
    : (model.inputPricePer1M + model.outputPricePer1M) / 2;
}

/** Gateways with listed models first, so that a long discovered list never pushes out a chosen model. */
function pickerOrder(gateways: NormalizedGateways): GatewayConfig[] {
  return [...gateways.gateways.values()].sort((a, b) => Number(b.models.length > 0) - Number(a.models.length > 0));
}

/** The picker rows of every gateway, after each has answered. One that does not answer has none. */
export async function gatewayPickerRows(gateways: NormalizedGateways, deps: CatalogGatewayDeps = {}): Promise<GatewayPickerRow[]> {
  return pickerRows(await Promise.all(pickerOrder(gateways).map(async (gateway) => ({ gateway, catalog: await catalogGateway(gateway, deps) }))));
}

/** Asks every gateway that has no listed models and no fresh answer, without waiting for it. */
export function startGatewayDiscoveries(gateways: NormalizedGateways, deps: CatalogGatewayDeps = {}): void {
  for (const gateway of gateways.gateways.values()) void catalogGateway(gateway, deps);
}

/** The picker rows that are known now. `pending`: a gateway is still being asked, and its last known models stand in. */
export function readyGatewayRows(gateways: NormalizedGateways, deps: CatalogGatewayDeps = {}): { rows: GatewayPickerRow[]; pending: boolean } {
  let pending = false;
  const ready = pickerOrder(gateways).flatMap((gateway) => {
    if (gateway.models.length > 0) return [{ gateway, catalog: configuredCatalog(gateway) }];
    const { settled, last } = discovery(gateway, deps);
    if (!settled) pending = true;
    const catalog = settled ?? last;
    return catalog ? [{ gateway, catalog }] : [];
  });
  return { rows: pickerRows(ready), pending };
}

function pickerRows(catalogs: ReadonlyArray<{ gateway: GatewayConfig; catalog: GatewayCatalog }>): GatewayPickerRow[] {
  const all = catalogs.flatMap(({ gateway, catalog }) => {
    if (catalog.error) console.warn(`[gateways] ${catalog.error}`);
    return catalog.models.map((model): GatewayPickerRow => ({
      id: gatewayModelId(gateway.name, model.id),
      name: `${model.id} — ${gateway.name}`,
      baseName: model.id,
      costPer1MTokens: pickerPrice(model),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    }));
  });
  if (all.length > MAX_PICKER_ROWS) {
    console.warn(`[gateways] the model pickers show ${MAX_PICKER_ROWS} of ${all.length} gateway models; list the wanted ones under models`);
  }
  return all.slice(0, MAX_PICKER_ROWS);
}
