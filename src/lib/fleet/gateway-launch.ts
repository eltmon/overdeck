/**
 * Starting a harness on a custom gateway's model (PAN-8204, FR-2).
 *
 * `launchGateway` decides for every role, worker and conversation: the gateway
 * must be configured, the harness must take another base URL
 * (`HarnessCapabilities.customGateway`), and a key must be stored. A refusal
 * names the fix. Nothing falls back to another model, provider or sign-in.
 *
 * The key goes into the launcher script only (0700, `writeLauncherScriptAtomic`).
 * It stays out of the pane env, because tmux takes that as `-e NAME=value`
 * arguments, which `ps` shows. The harness registry names the variable.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseDocument } from 'yaml';

import { loadConfigSync } from '../config-yaml.js';
import { type GatewayConfig, type GatewayModelConfig, NO_GATEWAYS } from '../config-yaml/gateways.js';
import { gatewayHarnessRefusal } from '../harness-policy.js';
import { getPiFamilyProfile } from '../runtimes/pi-family.js';
import type { RuntimeName } from '../runtimes/types.js';
import { readGatewayKey } from './gateway-keys.js';
import { gatewayProviderId, parseGatewayModel } from './gateway-model-id.js';

const SETTINGS_PLACE = 'Settings → Providers → Custom gateways';

/** A launch that was refused. The message names the fix and never holds a key. */
export class GatewayLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayLaunchError';
  }
}

export interface GatewayLaunch {
  gateway: GatewayConfig;
  /** The id the gateway knows. */
  modelId: string;
  /** The one variable the harness reads the key from. */
  env: Record<string, string>;
}

/** The configured gateway of `model`, or a refusal. */
export function gatewayForModel(model: string): { gateway: GatewayConfig; modelId: string } {
  const ref = parseGatewayModel(model);
  if (!ref) throw new GatewayLaunchError(`${model} is no gateway model id. Write custom:<gateway name>/<model id>, for example custom:acme/vendor/model.`);
  const { gateways, problems } = loadConfigSync().config.customGateways ?? NO_GATEWAYS;
  const gateway = gateways.get(ref.gateway);
  if (!gateway) {
    const problem = problems.get(ref.gateway);
    throw new GatewayLaunchError(problem
      ? `The custom gateway ${ref.gateway} is not usable: ${problem}. Correct it in ${SETTINGS_PLACE}.`
      : `No custom gateway is named ${ref.gateway}. Add it in ${SETTINGS_PLACE}, or choose another model.`);
  }
  if (gateway.models.length > 0 && !gateway.models.some((listed) => listed.id === ref.modelId)) {
    throw new GatewayLaunchError(`The custom gateway ${gateway.name} does not list the model ${ref.modelId}. Add it in ${SETTINGS_PLACE}, or choose a listed one.`);
  }
  return { gateway, modelId: ref.modelId };
}

export async function launchGateway(model: string, harness: RuntimeName): Promise<GatewayLaunch> {
  const refusal = gatewayHarnessRefusal(harness, model);
  if (refusal) throw new GatewayLaunchError(refusal);
  const { gateway, modelId } = gatewayForModel(model);
  const key = await readGatewayKey(gateway.keyRef);
  if (key === null) {
    throw new GatewayLaunchError(`No key is stored for the custom gateway ${gateway.name}. Store it in ${SETTINGS_PLACE}; an agent can ask for it with request_secret and the name ${gateway.keyRef}.`);
  }
  return { gateway, modelId, env: { [gateway.keyRef]: key } };
}

const DEFAULT_CONTEXT_WINDOW = 128_000;
const MAX_OUTPUT_TOKENS = 32_000;

function registryModel(model: GatewayModelConfig): Record<string, unknown> {
  const contextWindow = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  return {
    id: model.id,
    name: model.id,
    // A gateway may refuse a reasoning field for a model that has none, and its list does not say which do.
    reasoning: false,
    input: ['text'],
    contextWindow,
    maxTokens: Math.min(MAX_OUTPUT_TOKENS, Math.floor(contextWindow / 4)),
    // Overdeck prices the run itself (`gateway-cost.ts`): a zero here cannot say "unknown".
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** Without these, a harness sends OpenAI-only fields and the `developer` role, which other servers refuse. */
const STRICT_SERVER = { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens' };

/**
 * Write the gateway's entry in the harness's user registry, so
 * that `--model custom-<name>/<id>` is an exact match: pi would bind a missing id
 * to another provider's model. The entry holds the variable's name, not the key.
 */
export function provisionGatewayModel(harness: string | undefined, model: string, agentDir?: string): void {
  const profile = getPiFamilyProfile(harness);
  const { gateway, modelId } = gatewayForModel(model);
  const providerId = gatewayProviderId(gateway.name);
  const dir = agentDir ?? profile.userAgentDir();
  const files = profile.registryFiles.map((name) => join(dir, name));
  const file = files.find((candidate) => existsSync(candidate)) ?? files.at(-1)!;
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '{}';
  // JSON is YAML, so one parser reads both; a document keeps the comments of a hand-written models.yml.
  const doc = parseDocument(before);
  const registry = doc.errors.length > 0 ? null : doc.toJS() as { providers?: Record<string, { models?: Array<Record<string, unknown>> }> | null } | null;
  if (registry === null || typeof registry !== 'object') {
    throw new GatewayLaunchError(`Cannot register the custom gateway ${gateway.name}: ${file} does not hold a valid map. Correct or remove it; Overdeck does not overwrite it.`);
  }

  // Without a list, keep the models of earlier launches: a session that runs on one may read the file again.
  // Not another spelling of this one: the harnesses ignore letter case, so they could not tell the two apart.
  const models = gateway.models.length > 0
    ? gateway.models.map(registryModel)
    : [...(registry.providers?.[providerId]?.models ?? []).filter((known) => String(known['id']).toLowerCase() !== modelId.toLowerCase()), registryModel({ id: modelId })];
  const entry = {
    baseUrl: gateway.baseUrl,
    api: 'openai-completions',
    apiKey: profile.keyReference(gateway.keyRef),
    compat: STRICT_SERVER,
    ...(Object.keys(gateway.headers).length > 0 ? { headers: gateway.headers } : {}),
    models,
  };
  let after: string;
  if (file.endsWith('.yml')) {
    if (!registry.providers) doc.set('providers', doc.createNode({}));
    doc.setIn(['providers', providerId], doc.createNode(entry));
    after = doc.toString();
  } else {
    after = `${JSON.stringify({ ...registry, providers: { ...registry.providers, [providerId]: entry } }, null, 2)}\n`;
  }
  if (after === before) return;
  mkdirSync(dir, { recursive: true });
  const partial = `${file}.${randomUUID()}.partial`;
  // The registry can hold the user's own keys: keep its mode.
  writeFileSync(partial, after, { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o600 });
  renameSync(partial, file);
}
