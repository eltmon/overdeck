// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-tier-fitness.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}
import type { NormalizedConfig } from '../../lib/config-yaml/schema.js';
import { configuredOllamaModels } from '../../lib/ollama-usage.js';
import {
  checkOllamaHealth,
  isOllamaInstalled,
  MIN_OLLAMA_VERSION,
  OLLAMA_SETTINGS_PATH,
  stripOllamaPrefix,
  type OllamaHealth,
} from '../../lib/ollama.js';

/** Bound on the diagnostic `/api/ps` read; same budget as the health probe. */
const PS_TIMEOUT_MS = 5_000;

/** Smallest window a work agent's first prompt reliably fits in (D5). */
const RECOMMENDED_CONTEXT_LENGTH = 65_536;

export interface CheckOllamaOptions {
  config: NormalizedConfig;
  detectInstalled?: () => Promise<boolean>;
  checkHealth?: typeof checkOllamaHealth;
  fetchImpl?: typeof fetch;
}

interface OllamaPsResponse {
  models?: Array<{ name?: string; model?: string; context_length?: number }>;
}

/**
 * Report on the local Ollama server, but only when it is part of this install: a host
 * with no `ollama:` model configured and no binary gets no rows at all, because every
 * extra row in `pan doctor` costs an operator attention they could spend on a real one.
 *
 * Doctor never warm-loads a model — that would pull 8 GB into VRAM as a side effect of
 * asking a diagnostic question. It reports the window of whatever is already resident.
 */
export async function checkOllama(options: CheckOllamaOptions): Promise<CheckResult[]> {
  const models = configuredOllamaModels(options.config);
  const installed = await (options.detectInstalled ?? isOllamaInstalled)();

  if (models.length === 0 && !installed) return [];

  const { baseUrl } = options.config.ollama;
  const tags = models.map(stripOllamaPrefix);
  const checkHealth = options.checkHealth ?? checkOllamaHealth;
  // Probing with one configured tag (or a placeholder) answers reachability and
  // version in one round trip; per-tag presence is resolved below.
  //
  // The probe runs even with no host binary: Ollama in a container with 11434
  // published is a working local endpoint, and reporting "not installed" without
  // looking would be wrong for that host.
  const health: OllamaHealth = await checkHealth(tags[0] ?? '', baseUrl, { fetchImpl: options.fetchImpl });

  if (!installed && !health.endpointReachable) {
    return [{
      name: 'Ollama',
      status: 'warn',
      message: `Not installed, but ${models.length} local model${models.length === 1 ? ' is' : 's are'} configured (${models.join(', ')})`,
      fix: `Install it in ${OLLAMA_SETTINGS_PATH}.`,
    }];
  }

  if (!health.endpointReachable) {
    return [{
      name: 'Ollama',
      status: 'warn',
      message: `Installed but not reachable at ${baseUrl}`,
      fix: `Download a model in ${OLLAMA_SETTINGS_PATH}; that starts it. An agent on a local model starts it too.`,
    }];
  }

  if (!health.versionSupported) {
    return [{
      name: 'Ollama',
      status: 'error',
      message: `${health.version ?? 'Unknown version'} at ${baseUrl} cannot serve the Anthropic Messages API`,
      fix: `Upgrade Ollama to ${MIN_OLLAMA_VERSION} or newer.`,
    }];
  }

  const checks: CheckResult[] = [{
    name: 'Ollama',
    status: 'ok',
    message: installed
      ? `${health.version ?? 'reachable'} at ${baseUrl}`
      : `${health.version ?? 'reachable'} at ${baseUrl} (no host binary — served from elsewhere, e.g. a container)`,
  }];

  for (const tag of tags) {
    const tagHealth = await checkHealth(tag, baseUrl, { fetchImpl: options.fetchImpl });
    if (!tagHealth.modelPresent) {
      checks.push({
        name: `Ollama model ${tag}`,
        status: 'warn',
        message: `Configured but not pulled at ${baseUrl}`,
        fix: `Download it in ${OLLAMA_SETTINGS_PATH}.`,
      });
    }
  }

  for (const [tag, contextLength] of await loadedContextLengths(baseUrl, tags, options.fetchImpl)) {
    if (contextLength < RECOMMENDED_CONTEXT_LENGTH) {
      checks.push({
        name: `Ollama context ${tag}`,
        status: 'warn',
        message: `Loaded with a ${contextLength}-token window; an agent's first prompt alone can exceed it`,
        fix: `Restart the server with OLLAMA_CONTEXT_LENGTH=${RECOMMENDED_CONTEXT_LENGTH}, or set ollama.context_length in config.yaml and let \`pan up\` start it.`,
      });
    }
  }

  return checks;
}

/**
 * Windows of the tags already resident, from `/api/ps`. A failure here is silence, not a row.
 *
 * Bounded by its own AbortController: a server that answers the health probes and then
 * stalls on `/api/ps` would otherwise hang `pan doctor` forever, since this read has no
 * other timeout. The abort also rejects the body read, not just the headers.
 */
async function loadedContextLengths(
  baseUrl: string,
  tags: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Array<[string, number]>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PS_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${baseUrl}/api/ps`, { method: 'GET', signal: controller.signal });
    if (!response.ok) return [];
    const body = await readJsonWithin<OllamaPsResponse>(response, controller.signal);
    const found: Array<[string, number]> = [];
    for (const tag of tags) {
      const entry = body.models?.find((model) => model.name === tag || model.model === tag);
      if (entry && typeof entry.context_length === 'number') found.push([tag, entry.context_length]);
    }
    return found;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** Reject on abort as well as on the body's own failure, so a stalled body cannot hang. */
function readJsonWithin<T>(response: Response, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    (response.json() as Promise<T>).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}
