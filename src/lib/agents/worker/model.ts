/**
 * The model a worker runs when its start names a harness (PAN-6595).
 * Only roles.worker.model can supply a substitute; nothing here names a model.
 */
import {
  derefWorkhorse,
  loadConfigSync,
  pickPercentModelRef,
  resolveModel,
  type NormalizedConfig,
  type WeightedModelRef,
} from '../../config-yaml.js';
import { canUseHarness, googleHarnessRefusal, type HarnessPolicyDecision } from '../../harness-policy.js';
import { resolveCodexPolicyContext } from '../../codex/policy-context.js';
import { normalizeModelOverride } from '../../model-validation.js';
import { getProviderForModel } from '../../providers.js';
import { getHarnessBehavior } from '../../runtimes/behavior.js';
import type { RuntimeName } from '../../runtimes/types.js';

export interface ResolveWorkerModelInput {
  issueId: string;
  harness: RuntimeName;
  model?: string;
}

export interface ResolveWorkerModelDeps {
  config?: Pick<NormalizedConfig, 'roles' | 'workhorses'>;
  /** Terms-of-service and CLI-version policy for a configured pick. */
  policy?: (harness: RuntimeName, model: string) => Promise<HarnessPolicyDecision>;
}

const VOWEL_START = /^[aeiouAEIOU]/;

function endWithPeriod(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

/** Why `harness` cannot serve `model`'s provider, or null when it can. */
function unservedReason(harness: RuntimeName, model: string): string | null {
  const behavior = getHarnessBehavior(harness);
  const served = behavior.capabilities.servedModelProviders;
  if (served === null) return null;
  const provider = getProviderForModel(model);
  if (served.includes(provider.name)) return null;
  const article = VOWEL_START.test(provider.displayName) ? 'an' : 'a';
  return `${model} is ${article} ${provider.displayName} model that ${behavior.displayName} cannot run`;
}

async function defaultPolicy(harness: RuntimeName, model: string): Promise<HarnessPolicyDecision> {
  const { getProviderAuthMode } = await import('../../agents.js');
  const authMode = await getProviderAuthMode(model);
  const context = await resolveCodexPolicyContext(harness, model, authMode);
  return canUseHarness(harness, model, authMode, context);
}

/** Why `model` does not fit `harness`, or null when it does. */
export async function unfit(
  harness: RuntimeName,
  model: string,
  policy: (harness: RuntimeName, model: string) => Promise<HarnessPolicyDecision> = defaultPolicy,
): Promise<string | null> {
  const servedReason = unservedReason(harness, model);
  if (servedReason) return servedReason;
  const decision = await policy(harness, model);
  if (decision.allowed) return null;
  return `${model} cannot run on ${getHarnessBehavior(harness).displayName}: ${decision.reason}`;
}

export async function resolveWorkerModel(
  input: ResolveWorkerModelInput,
  deps: ResolveWorkerModelDeps = {},
): Promise<string> {
  const { issueId, harness } = input;
  const policy = deps.policy ?? defaultPolicy;

  const explicitModel = normalizeModelOverride(input.model);
  if (explicitModel) {
    // Only the Gemini rule (PAN-7431): resolveHarness runs the sign-in and version policy for an explicit model (PAN-6595).
    const reason = unservedReason(harness, explicitModel) ?? googleHarnessRefusal(harness, explicitModel);
    if (reason) {
      throw new Error(`--harness ${harness} cannot run --model ${explicitModel}: ${endWithPeriod(reason)}`);
    }
    return explicitModel;
  }

  const config = deps.config ?? loadConfigSync().config;
  const spawnKey = `worker:${issueId}`;
  const pick = resolveModel('worker', undefined, config, spawnKey);

  const pickReason = await unfit(harness, pick, policy);
  if (!pickReason) return pick;

  const roleModel = config.roles?.worker?.model;
  if (Array.isArray(roleModel)) {
    const fitting: WeightedModelRef[] = [];
    const reasons: string[] = [];
    for (const entry of roleModel) {
      const dereffed = derefWorkhorse(entry.model, config, 'roles.worker.model');
      const reason = await unfit(harness, dereffed, policy);
      if (reason) {
        if (!reasons.includes(reason)) reasons.push(reason);
      } else {
        fitting.push({ model: dereffed, weight: entry.weight });
      }
    }
    if (fitting.length > 0) return pickPercentModelRef(fitting, spawnKey);
    throw new Error(`--harness ${harness} needs --model: roles.worker.model ${endWithPeriod(reasons.join('; '))}`);
  }

  throw new Error(`--harness ${harness} needs --model: roles.worker.model ${endWithPeriod(pickReason)}`);
}
