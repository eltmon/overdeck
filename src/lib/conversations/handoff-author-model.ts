/** PAN-7121: the one rule for which model writes an external handoff document. */
import { Effect } from 'effect';
import { getClaudeAuthStatus } from '../claude-auth.js';
import { loadConfigSync } from '../config-yaml.js';
import { CONFIGURABLE_PROVIDER_SET } from '../configurable-providers.js';
import { canUseHarness } from '../harness-policy.js';
import { resolveModelId } from '../model-capabilities.js';
import { MODEL_ID_PATTERN } from '../model-validation.js';
import { getOpenAIAuthStatus } from '../openai-auth.js';
import { getProviderForModel, type ProviderConfig } from '../providers.js';

export type HandoffAuthorOrigin = 'request' | 'setting' | 'source-conversation';
export interface HandoffAuthorModel { model: string; from: HandoffAuthorOrigin }

/** No model can write the document. Never degraded to a summary fork (PAN-3860). */
export class HandoffAuthorModelError extends Error {
  constructor(reason: string) {
    super(`${reason}${/[.?!]$/.test(reason) ? '' : '.'} Pick another author model (--author-model <model>, or Advanced options in the dashboard dialog), or set conversations.handoff_author_model in ~/.overdeck/config.yaml (Settings → Conversations → Handoff author model).`);
    this.name = 'HandoffAuthorModelError';
  }
}

/** Why `model` cannot author, or null. Reads config and sign-in state; starts and probes nothing. */
async function sourceModelRefusal(model: string): Promise<string | null> {
  let provider: ProviderConfig;
  try {
    provider = getProviderForModel(model);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  // Authoring runs `claude -p`, whatever harness the source uses.
  if (!canUseHarness('claude-code', model, 'subscription').allowed) return 'Claude Code writes the document and cannot run this model';
  const { config } = loadConfigSync();
  if (CONFIGURABLE_PROVIDER_SET.has(provider.name) && !(config.enabledProviders as ReadonlySet<string>).has(provider.name)) {
    return `${provider.displayName} is turned off in Settings → Providers`;
  }
  if (provider.name === 'anthropic') {
    const status = await Effect.runPromise(getClaudeAuthStatus());
    return status.loggedIn || status.hasAnthropicApiKey ? null : 'Claude Code is not signed in';
  }
  if (provider.name === 'openai') {
    return (await getOpenAIAuthStatus()).loggedIn ? null : 'OpenAI is not signed in with a ChatGPT subscription';
  }
  if (provider.name === 'ollama') return null;
  const keys = config.apiKeys as Record<string, string | undefined>;
  return keys[provider.name] ? null : `${provider.displayName} has no API key`;
}

export async function resolveHandoffAuthorModel(input: {
  requested?: string;
  sourceModel: () => Promise<string | null>;
}): Promise<HandoffAuthorModel> {
  if (input.requested) return { model: input.requested, from: 'request' };
  const configured = loadConfigSync().config.conversations.handoffAuthorModel;
  if (configured) return { model: configured, from: 'setting' };
  const recorded = await input.sourceModel();
  if (!recorded || !MODEL_ID_PATTERN.test(recorded)) {
    throw new HandoffAuthorModelError('No model can write the handoff document: the source conversation has no recorded model');
  }
  const model = resolveModelId(recorded);
  const refusal = await sourceModelRefusal(model);
  if (refusal) throw new HandoffAuthorModelError(`The source conversation's model ${model} cannot write the handoff document: ${refusal}`);
  return { model, from: 'source-conversation' };
}
