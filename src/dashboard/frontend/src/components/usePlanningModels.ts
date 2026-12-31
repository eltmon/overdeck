/** The models that the plan window offers, and the default model and harness of the plan role. */
import { useQuery } from '@tanstack/react-query';
import { KNOWN_HARNESSES } from '@overdeck/contracts';
import type { Harness, HarnessPolicyDecisions, ModelGroup } from './shared/ModelPicker';

type SettingsResponse = {
  workhorses?: Record<string, string>;
  roles?: {
    // PAN-1055: per-role harness override surfaced through Settings → Model Routing → Role Models.
    plan?: { model?: string; harness?: Harness };
  };
};

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  minimax: 'MiniMax',
  zai: 'Z.AI',
  kimi: 'Kimi',
  nous: 'Nous Portal',
  dashscope: 'Alibaba DashScope',
  meta: 'Meta (Muse)',
  openrouter: 'OpenRouter',
  custom: 'Custom gateways',
};

function resolveSettingsModelRef(modelRef: string | undefined, workhorses: Record<string, string> | undefined): string | undefined {
  if (!modelRef) return undefined;
  if (!modelRef.startsWith('workhorse:')) return modelRef;
  return workhorses?.[modelRef.slice('workhorse:'.length)] ?? modelRef;
}

export interface PlanningModels {
  groups: ModelGroup[];
  policy: HarnessPolicyDecisions | undefined;
  defaultModel: string | undefined;
  /**
   * PAN-1055: the harness configured for the plan role. Without it and without a pick, the request names no harness and
   * the server applies the provider default (PAN-7431).
   */
  roleHarness: Harness | undefined;
}

export function usePlanningModels(): PlanningModels {
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: async () => {
      const res = await fetch('/api/settings');
      if (!res.ok) throw new Error('Failed to load settings');
      return res.json() as Promise<SettingsResponse>;
    },
    staleTime: 60000,
  });
  const availableModels = useQuery({
    queryKey: ['available-models'],
    queryFn: async () => {
      const res = await fetch('/api/settings/available-models');
      if (!res.ok) throw new Error('Failed to load available models');
      return res.json() as Promise<Record<string, Array<{ id: string; name: string; costPer1MTokens: number; harness?: Harness }>>>;
    },
    staleTime: 60000,
  });
  const groups: ModelGroup[] = Object.entries(availableModels.data ?? {})
    .filter(([, models]) => models.length > 0)
    .map(([provider, models]) => ({
      provider,
      label: PROVIDER_LABELS[provider] || provider,
      models: models.map((model) => ({
        id: model.id,
        label: model.name,
        provider,
        costPer1MTokens: model.costPer1MTokens,
        ...(model.harness ? { harness: model.harness } : {}),
      })),
    }));
  const policy = useQuery({
    queryKey: ['harness-policy', groups.map((group) => group.models.map((model) => model.id).join('|')).join('|')],
    queryFn: async () => {
      const modelIds = groups.flatMap((group) => group.models.map((model) => model.id));
      const res = await fetch(`/api/settings/harness-policy?models=${encodeURIComponent(modelIds.join(','))}`);
      if (!res.ok) throw new Error('Failed to load harness policy');
      const data = await res.json() as { decisions?: HarnessPolicyDecisions };
      return data.decisions ?? {};
    },
    enabled: groups.length > 0,
    staleTime: 60000,
  });

  const plan = settings.data?.roles?.plan;
  return {
    groups,
    policy: policy.data,
    defaultModel: resolveSettingsModelRef(plan?.model, settings.data?.workhorses),
    roleHarness: plan?.harness && KNOWN_HARNESSES.has(plan.harness) ? plan.harness : undefined,
  };
}
