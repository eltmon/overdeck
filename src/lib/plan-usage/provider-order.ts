/**
 * plan-usage/provider-order.ts — the usage snapshot's provider order (PAN-6055, D-9, FR-7).
 *
 * Providers the configured roles route work to come first, in the order the
 * roles first name them; then the fixed FR-7 order; then HTTP-source
 * providers (`http:<sourceId>`) in source order. A role contributes its
 * scalar model, every entry of a percentage array and every sub-role model,
 * each dereferenced through the workhorse slots; a ref that does not resolve
 * is skipped. Each model's provider maps to a usage provider; a provider with
 * no plan allowance here (Google, OpenRouter, OpenCode Zen, …) maps to
 * nothing, so a Gemini model is not an Antigravity plan.
 */

import { DEFAULT_MODEL_REFS, derefWorkhorse } from '../config-yaml/roles.js';
import type { ModelRef, NormalizedConfig, Role } from '../config-yaml/schema.js';
import { getModelProvider, type ModelProvider } from '../model-fallback.js';
import { PLAN_USAGE_PROVIDER_TABLE, type UsageProviderId } from './providers.js';

const USAGE_PROVIDER_OF: Partial<Record<ModelProvider, UsageProviderId>> = {
  anthropic: 'claude',
  openai: 'codex',
  kimi: 'kimi',
  grok: 'grok',
  zai: 'zai',
  'opencode-go': 'opencode-go',
  minimax: 'minimax',
  meta: 'muse',
};

/** The usage provider whose plan answers for a model, or null when it has no plan allowance here. */
export function usageProviderOf(model: string): UsageProviderId | null {
  return USAGE_PROVIDER_OF[getModelProvider(model)] ?? null;
}

const FIXED_ORDER: readonly UsageProviderId[] = PLAN_USAGE_PROVIDER_TABLE.map((row) => row.id);

function roleRefs(config: Pick<NormalizedConfig, 'roles'>, role: Role): ModelRef[] {
  const roleConfig = config.roles?.[role];
  const model = roleConfig?.model ?? DEFAULT_MODEL_REFS[role];
  const refs = Array.isArray(model) ? model.map((entry) => entry.model) : [model];
  for (const sub of Object.values(roleConfig?.sub ?? {})) refs.push(sub.model);
  return refs;
}

/** Usage providers the configured roles route work to, in first-seen order. */
export function routedUsageProviders(config: Pick<NormalizedConfig, 'roles' | 'workhorses'>): UsageProviderId[] {
  const routed: UsageProviderId[] = [];
  for (const role of Object.keys(DEFAULT_MODEL_REFS) as Role[]) {
    for (const ref of roleRefs(config, role)) {
      let model: string;
      try {
        model = derefWorkhorse(ref, config);
      } catch {
        continue;
      }
      const provider = usageProviderOf(model);
      if (provider && !routed.includes(provider)) routed.push(provider);
    }
  }
  return routed;
}

/** `ids` reordered: routed providers, then the fixed FR-7 order, then every other id in its given order. */
export function orderUsageProviders(ids: readonly string[], routed: readonly UsageProviderId[]): string[] {
  const present = new Set(ids);
  const ordered: string[] = [];
  for (const id of [...routed, ...FIXED_ORDER]) {
    if (present.has(id) && !ordered.includes(id)) ordered.push(id);
  }
  for (const id of ids) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}
