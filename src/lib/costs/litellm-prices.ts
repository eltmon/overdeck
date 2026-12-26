/**
 * LiteLLM fallback price table (PAN-6056, epic D-7).
 *
 * BerriAI publishes per-token USD prices for several thousand model ids. Read-time
 * pricing (`read-pricing.ts`) uses them only for models missing from
 * `DEFAULT_PRICING`, labelled "inferred". The server fetches the table only when
 * a reader meets an unpriced model (`ensureLiteLlmPrices`), caches the four
 * rates it needs per model in `~/.overdeck/cache/litellm-prices.json` for 24 h,
 * and never retries a failed fetch within 60 s. An offline machine keeps those
 * models unpriced; nothing here throws.
 *
 * `lookupLiteLlmPrice` is synchronous and reads only memory: call
 * `loadLiteLlmPrices` (disk) or `ensureLiteLlmPrices` (disk, then network) first.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { NetworkPausedError } from '../network/network-call.js';
import { networkFetch } from '../network/outbound.js';

export const LITELLM_PRICES_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/** USD per 1M tokens. */
export interface LiteLlmRates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface LiteLlmCacheFile {
  fetchedAt: string;
  models: Record<string, LiteLlmRates>;
}

export interface LiteLlmDeps {
  readonly fetch?: typeof fetch;
  readonly cachePath?: string;
}

const TTL_MS = 24 * 60 * 60 * 1000;
const ATTEMPT_FLOOR_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 10 * 1000;

interface LoadedTable {
  models: Record<string, LiteLlmRates>;
  fetchedAtMs: number;
  /** Lower-cased key after its first `<provider>/` segment ⇒ first matching key (sorted). */
  byStripped: Map<string, string>;
  /** Lower-cased key after its last `/` ⇒ first matching key (sorted). */
  byLastSegment: Map<string, string>;
}

let table: LoadedTable | null = null;
let loadedFromDisk = false;
let lastAttemptMs: number | null = null;
let pending: Promise<void> | null = null;

export function litellmCachePath(): string {
  return join(getOverdeckHome(), 'cache', 'litellm-prices.json');
}

function buildTable(models: Record<string, LiteLlmRates>, fetchedAtMs: number): LoadedTable {
  const byStripped = new Map<string, string>();
  const byLastSegment = new Map<string, string>();
  for (const key of Object.keys(models).sort()) {
    const lower = key.toLowerCase();
    const slash = lower.indexOf('/');
    if (slash >= 0) {
      const stripped = lower.slice(slash + 1);
      if (!byStripped.has(stripped)) byStripped.set(stripped, key);
      const last = lower.slice(lower.lastIndexOf('/') + 1);
      if (!byLastSegment.has(last)) byLastSegment.set(last, key);
    }
  }
  return { models, fetchedAtMs, byStripped, byLastSegment };
}

/** Per-token USD ⇒ per-1M USD, without float noise such as 2.9999999999999996. */
function perMillion(perToken: number): number {
  return Number((perToken * 1_000_000).toPrecision(12));
}

function rateOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Keeps only models with input and output prices, and only the four rates readers use. */
function convertLiteLlmTable(body: unknown): Record<string, LiteLlmRates> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('litellm-prices: malformed response body');
  }
  const models: Record<string, LiteLlmRates> = {};
  for (const [model, raw] of Object.entries(body as Record<string, unknown>)) {
    if (model === 'sample_spec' || typeof raw !== 'object' || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const input = rateOf(entry['input_cost_per_token']);
    const output = rateOf(entry['output_cost_per_token']);
    if (input === undefined || output === undefined) continue;
    const cacheRead = rateOf(entry['cache_read_input_token_cost']);
    const cacheWrite = rateOf(entry['cache_creation_input_token_cost']);
    models[model] = {
      input: perMillion(input),
      output: perMillion(output),
      ...(cacheRead !== undefined ? { cacheRead: perMillion(cacheRead) } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite: perMillion(cacheWrite) } : {}),
    };
  }
  if (Object.keys(models).length === 0) throw new Error('litellm-prices: no priced models in response');
  return models;
}

async function writeCacheFile(cachePath: string, cache: LiteLlmCacheFile): Promise<void> {
  await mkdir(dirname(cachePath), { recursive: true });
  const tmpPath = `${cachePath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(cache), 'utf8');
  await rename(tmpPath, cachePath);
}

/** Reads the cache file into memory. A missing or unreadable file leaves the table as it was. */
export async function loadLiteLlmPrices(deps: LiteLlmDeps = {}): Promise<void> {
  loadedFromDisk = true;
  try {
    const parsed = JSON.parse(await readFile(deps.cachePath ?? litellmCachePath(), 'utf8')) as Partial<LiteLlmCacheFile>;
    const fetchedAtMs = typeof parsed.fetchedAt === 'string' ? Date.parse(parsed.fetchedAt) : NaN;
    if (!Number.isFinite(fetchedAtMs) || typeof parsed.models !== 'object' || parsed.models === null) return;
    table = buildTable(parsed.models, fetchedAtMs);
  } catch {
    // No cache yet: models stay unpriced until a fetch succeeds.
  }
}

async function fetchTable(fetchImpl: typeof fetch): Promise<Record<string, LiteLlmRates>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await networkFetch(LITELLM_PRICES_URL, { signal: controller.signal }, { fetchImpl });
    if (!response.ok) throw new Error(`litellm-prices: HTTP ${response.status}`);
    return convertLiteLlmTable(await response.json());
  } finally {
    clearTimeout(timeout);
  }
}

async function runEnsure(nowMs: number, deps: LiteLlmDeps): Promise<void> {
  if (!loadedFromDisk) await loadLiteLlmPrices(deps);
  if (table && nowMs - table.fetchedAtMs < TTL_MS) return;
  if (lastAttemptMs !== null && nowMs - lastAttemptMs < ATTEMPT_FLOOR_MS) return;
  lastAttemptMs = nowMs;
  try {
    const models = await fetchTable(deps.fetch ?? fetch);
    await writeCacheFile(deps.cachePath ?? litellmCachePath(), { fetchedAt: new Date(nowMs).toISOString(), models });
    table = buildTable(models, nowMs);
  } catch (error) {
    // PAN-7396: not sent (offline or low-data mode) is not a failure to report.
    if (error instanceof NetworkPausedError) return;
    console.warn(`[litellm-prices] price table fetch failed; keeping ${table ? 'the cached table' : 'models unpriced'}:`,
      error instanceof Error ? error.message : String(error));
  }
}

/**
 * Loads the cache, then fetches when it is missing or older than 24 h and the
 * last attempt was at least 60 s ago. Concurrent callers share one attempt. Never throws.
 */
export function ensureLiteLlmPrices(nowMs: number, deps: LiteLlmDeps = {}): Promise<void> {
  if (pending) return pending;
  pending = runEnsure(nowMs, deps).finally(() => {
    pending = null;
  });
  return pending;
}

/**
 * Rates for `model`: the exact key; else the key whose part after its first
 * `<provider>/` segment equals `model`; else the first key (sorted) whose part
 * after its last `/` equals `model`. Null when nothing matches.
 */
export function lookupLiteLlmPrice(model: string): LiteLlmRates | null {
  if (!table || !model) return null;
  const exact = table.models[model];
  if (exact) return exact;
  const lower = model.toLowerCase();
  if (table.models[lower]) return table.models[lower];
  const key = table.byStripped.get(lower) ?? table.byLastSegment.get(lower);
  return key ? table.models[key] ?? null : null;
}

/** Test seam: no production caller; tests use it to reset module state (PAN-6056). */
export function resetLiteLlmPricesForTests(): void {
  table = null;
  loadedFromDisk = false;
  lastAttemptMs = null;
  pending = null;
}
