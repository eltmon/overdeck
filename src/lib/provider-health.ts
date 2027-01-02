/**
 * Provider Health Probing
 *
 * Pre-flight check for non-Anthropic direct providers before spawning agents.
 * Sends a minimal request to detect quota exhaustion, auth failures, and
 * network issues BEFORE the agent enters Claude Code's opaque retry loop.
 */

import { getProviderEnv, getProviderForModel, type ProviderConfig } from './providers.js';
import { loadConfigSync as loadYamlConfig } from './config-yaml.js';
import { ensureOpenAICompatibleProxyRunning } from './openai-compatible-proxy.js';
import type { ModelId } from './settings.js';
import { networkFetch } from './network/outbound.js';
import { XAI_BETA_MODELS, xaiNotAvailableReason } from './xai-model-access.js';

export type ProbeResultKind = 'quota' | 'auth' | 'access' | 'timeout' | 'network' | 'server' | 'unknown';

export type ProbeResult =
  /** `modelIds` is the key's own model list, where the probe read one. */
  | { ok: true; modelIds?: readonly string[] }
  | { ok: false; kind: ProbeResultKind; status?: number; message: string };

interface CacheEntry {
  result: ProbeResult;
  expires: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes — for durable results (ok, auth, quota)
const TRANSIENT_CACHE_TTL_MS = 15 * 1000; // timeout/network/server/unknown are often a one-off blip
const PROBE_TIMEOUT_MS = 8000;
const cache = new Map<string, CacheEntry>();

function cacheKey(provider: string, apiKey: string): string {
  // Hash the key to avoid storing raw secrets in memory map keys
  const keyHash = apiKey.slice(0, 8) + '...' + apiKey.slice(-4);
  return `${provider}:${keyHash}`;
}

function classifyError(status: number, body: string): ProbeResult {
  const lower = body.toLowerCase();

  if (status === 429) {
    if (lower.includes('quota') || lower.includes('exhausted') || lower.includes('limit')) {
      return { ok: false, kind: 'quota', status, message: parseErrorMessage(body) || 'Quota exhausted' };
    }
    return { ok: false, kind: 'quota', status, message: parseErrorMessage(body) || 'Rate limited (429)' };
  }

  if (status === 401 || status === 403) {
    return { ok: false, kind: 'auth', status, message: parseErrorMessage(body) || 'Invalid API key' };
  }

  if (status >= 500) {
    return { ok: false, kind: 'server', status, message: parseErrorMessage(body) || `Server error (${status})` };
  }

  return { ok: false, kind: 'unknown', status, message: parseErrorMessage(body) || `Unexpected status ${status}` };
}

function parseErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body);
    return parsed?.error?.message || parsed?.message || '';
  } catch {
    return body.slice(0, 200);
  }
}

export function buildAnthropicMessagesUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, '');
  return normalized.endsWith('/v1')
    ? `${normalized}/messages`
    : `${normalized}/v1/messages`;
}

/**
 * Probe a provider with a minimal request. Never rejects: probe results,
 * including error classifications, are returned as a `ProbeResult`.
 */
export async function probeProvider(
  provider: ProviderConfig,
  apiKey: string,
  model: string,
): Promise<ProbeResult> {
  const key = cacheKey(provider.name, apiKey);
  const cached = cache.get(key);
  if (cached && Date.now() < cached.expires) {
    return cached.result;
  }

  const result = await doProbe(provider, apiKey, model);

  // Auth/quota failures are durable (a bad key or exhausted quota won't
  // resolve itself in seconds) and are worth caching for the full TTL.
  // timeout/network/server/unknown are frequently a one-off blip — caching
  // those for 5 minutes would keep telling the user a healthy provider is
  // down for the full window, blocking every retry with a stale verdict.
  const isTransientFailure = !result.ok && (result.kind === 'timeout' || result.kind === 'network' || result.kind === 'server' || result.kind === 'unknown');
  const ttl = isTransientFailure ? TRANSIENT_CACHE_TTL_MS : CACHE_TTL_MS;
  cache.set(key, { result, expires: Date.now() + ttl });
  return result;
}

/**
 * Clear cached probe result for a provider (e.g. after key change).
 *
 * Test seam: no production caller; tests use it to set up or observe module state (PAN-3958 CH-8).
 */
export function invalidateProbeCache(provider?: string): void {
  if (provider) {
    for (const k of cache.keys()) {
      if (k.startsWith(`${provider}:`)) cache.delete(k);
    }
  } else {
    cache.clear();
  }
}

async function doProbe(
  provider: ProviderConfig,
  apiKey: string,
  model: string,
): Promise<ProbeResult> {
  if (provider.name === 'xai') {
    // PAN-6367: Grok 4.x reasons before answering, so a one-token prompt can outlast the
    // probe timeout; listing models proves network and auth for free.
    return probeModelsEndpoint(provider, apiKey);
  }

  // Nous Portal and DashScope route through the local OpenAI-compatible proxy
  // sidecar at 127.0.0.1:12436. Without this, the probe runs before the proxy
  // is booted on the first spawn after every dashboard restart and surfaces a
  // spurious "Cannot reach <provider>: fetch failed" toast.
  if (provider.name === 'nous' || provider.name === 'dashscope') {
    await ensureOpenAICompatibleProxyRunning();
    // Use GET /v1/models instead of POST /v1/messages. These providers serve
    // reasoning models (qwen/qwen3.6-plus; qwen3.8-max has always-on thinking)
    // that ignore max_tokens for their reasoning phase and routinely take >8s
    // to answer a one-character probe, blowing the timeout. /v1/models
    // verifies network + auth without burning reasoning tokens.
    return probeModelsEndpoint(provider, apiKey);
  }

  const providerEnv = getProviderEnv(provider, apiKey);
  const baseUrl = providerEnv.ANTHROPIC_BASE_URL ?? provider.baseUrl;
  if (!baseUrl) return { ok: true };

  const url = buildAnthropicMessagesUrl(baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  try {
    const response = await networkFetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: '.' }],
      }),
    });

    clearTimeout(timer);
    const body = await response.text();

    // 2xx = provider is working (even if it returned empty/short content)
    if (response.ok) {
      return { ok: true };
    }

    return classifyError(response.status, body);
  } catch (err: unknown) {
    clearTimeout(timer);
    return classifyFetchError(err, provider);
  }
}

async function probeModelsEndpoint(
  provider: ProviderConfig,
  apiKey: string,
): Promise<ProbeResult> {
  const baseUrl = provider.baseUrl;
  if (!baseUrl) return { ok: true };

  const normalized = baseUrl.replace(/\/+$/, '');
  const url = normalized.endsWith('/v1') ? `${normalized}/models` : `${normalized}/v1/models`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  try {
    const response = await networkFetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        accept: 'application/json',
      },
    }, { lane: 'foreground' });

    if (response.ok) {
      const modelIds = await listedModelIds(response);
      return modelIds.length > 0 ? { ok: true, modelIds } : { ok: true };
    }
    return classifyError(response.status, await response.text());
  } catch (err: unknown) {
    return classifyFetchError(err, provider);
  } finally {
    // The time limit covers the body too: headers alone must not let a stalled answer hang.
    clearTimeout(timer);
  }
}

/** The ids of a `GET /models` answer; empty when the body is not one. */
async function listedModelIds(response: Response): Promise<string[]> {
  try {
    const body = await response.json() as { data?: Array<{ id?: unknown }> };
    return (body.data ?? []).flatMap((entry) => (typeof entry?.id === 'string' ? [entry.id] : []));
  } catch {
    return [];
  }
}

function classifyFetchError(err: unknown, provider: ProviderConfig): ProbeResult {
  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      return { ok: false, kind: 'timeout', message: `Provider did not respond within ${PROBE_TIMEOUT_MS / 1000}s` };
    }
    if (err.message.includes('ECONNREFUSED') || err.message.includes('ENOTFOUND') || err.message.includes('fetch failed')) {
      return { ok: false, kind: 'network', message: `Cannot reach ${provider.displayName}: ${err.message}` };
    }
  }
  return { ok: false, kind: 'unknown', message: `Probe failed: ${(err as Error).message ?? err}` };
}

/**
 * User-facing error message for a failed probe, suitable for dashboard display.
 */
function formatProbeError(provider: ProviderConfig, model: string, result: ProbeResult & { ok: false }): string {
  const prefix = `${provider.displayName} (${model})`;

  switch (result.kind) {
    case 'quota':
      return `${prefix}: quota exhausted — top up credits or switch to a different model`;
    case 'auth':
      return `${prefix}: authentication failed — check your API key in Settings`;
    case 'access':
      return `${prefix}: ${result.message} No other model was started.`;
    case 'timeout':
      return `${prefix}: endpoint unreachable (timeout) — the provider may be down`;
    case 'network':
      return `${prefix}: network error — ${result.message}`;
    case 'server':
      return `${prefix}: provider returned ${result.status} server error — try again later or switch models`;
    default:
      return `${prefix}: pre-flight check failed — ${result.message}`;
  }
}

async function validateProviderHealthBody(
  model: string,
  apiKey?: string,
): Promise<void> {
  const provider = getProviderForModel(model as ModelId);

  // Skip: Anthropic native and OpenAI subscription routing have their own checks.
  if (provider.name === 'anthropic' || provider.name === 'openai') {
    return;
  }

  const key = apiKey ?? resolveApiKey(provider);
  if (!key) return; // No key configured — let downstream handle the "no key" error

  const result = await probeProvider(provider, key, model);
  if (!result.ok) {
    throw new ProviderHealthError(provider, model, result);
  }
  // PAN-8565: a working key can still lack a beta model; say so before anything starts.
  const notAvailable = xaiNotAvailableReason(model, result.modelIds);
  if (notAvailable) {
    throw new ProviderHealthError(provider, model, { ok: false, kind: 'access', message: notAvailable });
  }
}

/**
 * The beta models the configured xAI key does not offer, each with its reason
 * (the Settings pickers). Empty when there is no key or its list cannot be read.
 */
export async function xaiUnavailableModels(apiKey?: string): Promise<Record<string, string>> {
  const provider = getProviderForModel(Object.keys(XAI_BETA_MODELS)[0] as ModelId);
  const key = apiKey ?? resolveApiKey(provider);
  if (!key) return {};
  const result = await probeProvider(provider, key, provider.tierModels?.opus ?? '');
  if (!result.ok) return {};
  return Object.fromEntries(Object.keys(XAI_BETA_MODELS).flatMap((model) => {
    const reason = xaiNotAvailableReason(model, result.modelIds);
    return reason ? [[model, reason]] : [];
  }));
}

function resolveApiKey(provider: ProviderConfig): string | undefined {
  const { config } = loadYamlConfig();
  return config.apiKeys[provider.name as keyof typeof config.apiKeys];
}

export class ProviderHealthError extends Error {
  public readonly provider: ProviderConfig;
  public readonly model: string;
  public readonly probeResult: ProbeResult & { ok: false };

  constructor(provider: ProviderConfig, model: string, result: ProbeResult & { ok: false }) {
    super(formatProbeError(provider, model, result));
    this.name = 'ProviderHealthError';
    this.provider = provider;
    this.model = model;
    this.probeResult = result;
  }
}

/**
 * Probe the provider for `model` before a spawn. Rejects only with
 * {@link ProviderHealthError}: any other throw is re-wrapped as kind `'unknown'`,
 * so a caller that blocks on failure fails closed.
 */
export async function validateProviderHealth(model: string, apiKey?: string): Promise<void> {
  try {
    await validateProviderHealthBody(model, apiKey);
  } catch (cause) {
    if (cause instanceof ProviderHealthError) throw cause;
    const provider = getProviderForModel(model as ModelId);
    throw new ProviderHealthError(provider, model, {
      ok: false,
      kind: 'unknown',
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }
}
