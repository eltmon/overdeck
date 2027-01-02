/**
 * Per-model harness-policy decision builder (PAN-2528).
 *
 * Builds the `Record<model, Record<harness, decision>>` map served by
 * GET /api/settings/harness-policy. The previous in-route implementation
 * emitted a 'pi' decision key while the pickers queried 'ohmypi', so the
 * ohmypi + Anthropic + subscription ToS block was silently dropped before
 * the picker UI could read it. Keys are RuntimeNames; since PAN-5212 that
 * includes 'pi' as its own harness, with its own decision.
 *
 * The auth-mode resolver is injected so this helper is pure and can be
 * unit-tested without spinning up an Effect HTTP server.
 */

import { API_KEY_ONLY_OPENAI_MODELS, SUBSCRIPTION_ONLY_OPENAI_MODELS } from './openai-auth-models.js';
import { getProviderForModel } from './providers.js';
import { canUseHarness, type HarnessPolicyDecision } from './harness-policy.js';
import type { RuntimeName } from './runtimes/types.js';
import type { AuthMode } from './subscription-types.js';

/**
 * Per-model decisions, exhaustive over RuntimeName: adding a harness without a
 * policy entry here is a type error, not a silently-allowed picker option.
 */
export type HarnessPolicyDecisionMap = Record<
  string,
  Record<RuntimeName, HarnessPolicyDecision>
>;

export type HarnessPolicyAuthModeResolver = (model: string, harness?: RuntimeName) => Promise<AuthMode | undefined>;

/**
 * Model ids legal in the `?models=` query of GET /api/settings/harness-policy.
 *
 * Square brackets are significant: the long-context variants are named
 * `k3[1m]` and `claude-opus-5[1m]`. The pickers batch every known model id
 * into one request, so rejecting a single bracketed id 400s the whole batch
 * and leaves every model without a policy decision.
 */
const SAFE_MODEL_PATTERN = /^[a-zA-Z0-9_.:@\/[\]-]+$/;
const MAX_HARNESS_POLICY_MODELS = 250;
const MAX_HARNESS_POLICY_MODEL_LENGTH = 200;

/** Parse and validate the `models` query value; `null` means reject with 400. */
export function parseHarnessPolicyModels(rawModels: string | null): string[] | null {
  const models = (rawModels ?? '')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);

  if (models.length === 0 || models.length > MAX_HARNESS_POLICY_MODELS) return null;
  if (
    models.some(
      (model) =>
        model.length > MAX_HARNESS_POLICY_MODEL_LENGTH || !SAFE_MODEL_PATTERN.test(model),
    )
  ) {
    return null;
  }
  return models;
}

/**
 * Resolve a per-model harness-policy decision map for `models`.
 *
 * Caches the auth-mode resolver per provider (and per kind of OpenAI model) so
 * multiple models under one provider only pay one resolver call. Order of `models` is preserved via
 * the `Set` dedup pass before iteration.
 */
export async function buildHarnessPolicyDecisions(
  models: readonly string[],
  resolveAuthMode: HarnessPolicyAuthModeResolver,
): Promise<HarnessPolicyDecisionMap> {
  const decisions: HarnessPolicyDecisionMap = {};
  const authModes = new Map<string, AuthMode | undefined>();
  for (const model of Array.from(new Set(models))) {
    const providerName = getProviderForModel(model).name;
    // PAN-8474: OpenAI serves some models with one kind of sign-in only, and those can get another answer.
    const cacheKey = `${providerName}:${API_KEY_ONLY_OPENAI_MODELS.has(model)}:${SUBSCRIPTION_ONLY_OPENAI_MODELS.has(model)}`;
    const cached = async (key: string, resolve: () => Promise<AuthMode | undefined>) => {
      if (!authModes.has(key)) authModes.set(key, await resolve());
      return authModes.get(key);
    };
    const authMode = await cached(cacheKey, () => resolveAuthMode(model));
    // PAN-8535: a tool with a ChatGPT login of its own can hold the subscription that Codex has not.
    const ownAuthMode = async (harness: RuntimeName) =>
      SUBSCRIPTION_ONLY_OPENAI_MODELS.has(model) ? cached(`${cacheKey}:${harness}`, () => resolveAuthMode(model, harness)) : authMode;
    decisions[model] = {
      'claude-code': canUseHarness('claude-code', model, authMode),
      pi: canUseHarness('pi', model, await ownAuthMode('pi')),
      ohmypi: canUseHarness('ohmypi', model, await ownAuthMode('ohmypi')),
      codex: canUseHarness('codex', model, authMode),
      acp: canUseHarness('acp', model, authMode),
      opencode: canUseHarness('opencode', model, authMode),
      'kimi-code': canUseHarness('kimi-code', model, authMode),
      muse: canUseHarness('muse', model, authMode),
      'prime-agent': canUseHarness('prime-agent', model, await ownAuthMode('prime-agent')),
      grok: canUseHarness('grok', model, authMode),
      antigravity: canUseHarness('antigravity', model, authMode),
    };
  }
  return decisions;
}