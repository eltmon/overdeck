/**
 * Hume EVI Config Management
 *
 * Manages per-workspace Hume EVI configs for BYOLLM (Bring Your Own LLM).
 * Called during workspace create (createHumeConfig) and workspace remove/deep-wipe (deleteHumeConfig).
 *
 * Pattern mirrors tunnel.ts — stateless CRUD against external API.
 *
 * The API key (env var `api_key_env`, default HUME_API_KEY) is resolved at the
 * moment of use, in order (PAN-5489): the running process's environment, the
 * project's `workspace.env.secrets_file`, then a fresh read of this home's .overdeck.env.
 * The key is passed as a value and never written to process.env, because the
 * dashboard process launches every project's agents (PAN-5061 D-7).
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { readOverdeckEnvFile } from './env-loader.js';
import { readProjectSecrets, type SecretsFileOwner } from './projects/launch-env.js';
import { userAccess } from './user-access.js';
import { HumeConfig, TemplatePlaceholders, replacePlaceholders } from './workspace-config.js';

export interface HumeResult {
  success: boolean;
  steps: string[];
  /** Populated on successful create */
  configId?: string;
  configName?: string;
}

export interface HumeKeyOptions {
  /** The project whose secrets_file may hold the key. */
  project?: SecretsFileOwner;
}

export type HumeKeyResolution =
  | { apiKey: string; source: 'process-env' | 'secrets-file' | 'overdeck-env' }
  | { apiKey: null; checked: string[] };

/**
 * Resolve the Hume API key: process env, then the project's secrets_file, then
 * this home's .overdeck.env. An empty value counts as absent. `checked` names the sources
 * looked at, never a value.
 */
export async function resolveHumeApiKey(
  config: HumeConfig,
  options: HumeKeyOptions = {},
): Promise<HumeKeyResolution> {
  const envName = config.api_key_env || 'HUME_API_KEY';
  const checked = ['the process environment'];

  const fromProcess = process.env[envName];
  if (fromProcess) return { apiKey: fromProcess, source: 'process-env' };

  const secretsFile = options.project?.config.workspace?.env?.secrets_file;
  if (options.project && secretsFile !== undefined) {
    checked.push(secretsFile.startsWith('~/') ? join(homedir(), secretsFile.slice(2)) : secretsFile);
    const fromSecrets = (await readProjectSecrets(options.project))[envName];
    if (fromSecrets) return { apiKey: fromSecrets, source: 'secrets-file' };
  }

  checked.push(userAccess().envFile);
  const fromOverdeckEnv = (await readOverdeckEnvFile())[envName];
  if (fromOverdeckEnv) return { apiKey: fromOverdeckEnv, source: 'overdeck-env' };

  return { apiKey: null, checked };
}

/** The not-found step line: names the env var and the sources, never a value. */
function keyNotFoundStep(config: HumeConfig, checked: string[]): string {
  return `[hume] API key not found: ${config.api_key_env || 'HUME_API_KEY'} is not set in ${checked.join(', ')}`;
}

const HUME_API = 'https://api.hume.ai/v0/evi';
const FETCH_TIMEOUT = 15_000;

/**
 * Make an authenticated Hume API request.
 * Auth via X-Hume-Api-Key header.
 */
async function humeFetch(
  path: string,
  apiKey: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: any }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT);

  try {
    const resp = await fetch(`${HUME_API}${path}`, {
      method,
      headers: {
        'X-Hume-Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    // DELETE returns 204 No Content
    if (resp.status === 204) {
      return { ok: true, status: 204, data: null };
    }

    const json = await resp.json();
    return { ok: resp.ok, status: resp.status, data: json };
  } catch (err: any) {
    return { ok: false, status: 0, data: { message: err.message } };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Create the Hume EVI config for a workspace. Step failures are reported in the
 * `success: false` result with step logs; it rejects only when the call itself
 * throws (a network exception, or JSON parsing outside humeFetch).
 */
export async function createHumeConfig(
  config: HumeConfig,
  placeholders: TemplatePlaceholders,
  options: HumeKeyOptions = {},
): Promise<HumeResult> {
  const steps: string[] = [];

  // Resolve API key (process env, project secrets_file, the env file)
  const resolved = await resolveHumeApiKey(config, options);
  if (resolved.apiKey === null) {
    return { success: false, steps: [keyNotFoundStep(config, resolved.checked)] };
  }
  const apiKey = resolved.apiKey;

  // Resolve config name and BYOLLM URL
  const configName = replacePlaceholders(config.name_pattern, placeholders);
  const byollmUrl = replacePlaceholders(config.byollm_url_pattern, placeholders);
  steps.push(`[hume] Target config: ${configName}`);
  steps.push(`[hume] BYOLLM URL: ${byollmUrl}`);

  // Check if config already exists (idempotent)
  const listResult = await humeFetch(`/configs?name=${encodeURIComponent(configName)}`, apiKey);
  if (listResult.ok) {
    const configs = listResult.data?.configs_page ?? [];
    const existing = Array.isArray(configs)
      ? configs.find((c: any) => c.name === configName)
      : null;
    if (existing) {
      steps.push(`[hume] Config "${configName}" already exists (ID: ${existing.id}), skipping creation`);
      return { success: true, steps, configId: existing.id, configName };
    }
  }

  // GET template config (API returns paginated format even for single-config lookup)
  const templateResult = await humeFetch(`/configs/${config.template_config_id}`, apiKey);
  if (!templateResult.ok) {
    steps.push(`[hume] Failed to get template config ${config.template_config_id}: ${JSON.stringify(templateResult.data)}`);
    return { success: false, steps };
  }

  // Extract config from paginated response
  const templatePage = templateResult.data?.configs_page;
  const template = Array.isArray(templatePage) ? templatePage[0] : templateResult.data;
  if (!template || !template.id) {
    steps.push(`[hume] Template config ${config.template_config_id} not found in response`);
    return { success: false, steps };
  }
  steps.push(`[hume] Read template config: ${template.name || config.template_config_id}`);

  // Build new config payload — clone template but override name and BYOLLM URL
  const newConfig: Record<string, any> = {
    name: configName,
    evi_version: template.evi_version || '3',
    language_model: {
      model_provider: 'CUSTOM_LANGUAGE_MODEL',
      model_resource: byollmUrl,
    },
  };

  // Preserve voice from template
  if (template.voice) {
    newConfig.voice = template.voice;
  }

  // Preserve prompt from template
  if (template.prompt) {
    newConfig.prompt = template.prompt;
  }

  // Preserve event messages from template
  if (template.event_messages) {
    newConfig.event_messages = template.event_messages;
  }

  // Preserve timeouts from template
  if (template.timeouts) {
    newConfig.timeouts = template.timeouts;
  }

  // Preserve tools from template
  if (template.tools) {
    newConfig.tools = template.tools;
  }

  // Preserve builtin_tools from template
  if (template.builtin_tools) {
    newConfig.builtin_tools = template.builtin_tools;
  }

  // Preserve ellm_model (quick responses) from template
  if (template.ellm_model) {
    newConfig.ellm_model = template.ellm_model;
  }

  // Create new config
  const createResult = await humeFetch('/configs', apiKey, 'POST', newConfig);
  if (!createResult.ok) {
    steps.push(`[hume] Failed to create config: ${JSON.stringify(createResult.data)}`);
    return { success: false, steps };
  }

  const newId = createResult.data?.id;
  steps.push(`[hume] Created config "${configName}" (ID: ${newId})`);

  return { success: true, steps, configId: newId, configName };
}

/**
 * Delete the Hume EVI config for a workspace. Step failures stay in the returned
 * payload; it rejects only on a transport-level throw.
 */
export async function deleteHumeConfig(
  config: HumeConfig,
  placeholders: TemplatePlaceholders,
  options: HumeKeyOptions = {},
): Promise<HumeResult> {
  const steps: string[] = [];

  // Resolve API key (process env, project secrets_file, the env file)
  const resolved = await resolveHumeApiKey(config, options);
  if (resolved.apiKey === null) {
    return { success: false, steps: [keyNotFoundStep(config, resolved.checked)] };
  }
  const apiKey = resolved.apiKey;

  const configName = replacePlaceholders(config.name_pattern, placeholders);
  steps.push(`[hume] Looking for config: ${configName}`);

  // List configs matching the name
  const listResult = await humeFetch(`/configs?name=${encodeURIComponent(configName)}`, apiKey);
  if (!listResult.ok) {
    steps.push(`[hume] Failed to list configs: ${JSON.stringify(listResult.data)}`);
    return { success: false, steps };
  }

  const configs = listResult.data?.configs_page ?? [];
  const matches = Array.isArray(configs)
    ? configs.filter((c: any) => c.name === configName)
    : [];

  if (matches.length === 0) {
    steps.push(`[hume] No config found with name "${configName}"`);
    return { success: true, steps };
  }

  let allOk = true;
  for (const match of matches) {
    const delResult = await humeFetch(`/configs/${match.id}`, apiKey, 'DELETE');
    if (delResult.ok) {
      steps.push(`[hume] Deleted config "${configName}" (ID: ${match.id})`);
    } else {
      steps.push(`[hume] Failed to delete config ${match.id}: ${JSON.stringify(delResult.data)}`);
      allOk = false;
    }
  }

  return { success: allOk, steps };
}
