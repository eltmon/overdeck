/**
 * PAN-6057 WI-25 (D-12): the model a new conversation starts on.
 *
 * The server applies no default model, so the substitution lives here, on the
 * create paths. With `usage.fallback_model` unset nothing is ever substituted.
 * When it is set and the default model's plan window is used up
 * (`modelExhaustion`), the conversation starts on the fallback instead —
 * unless the fallback is the default itself or is used up too.
 */
import { modelExhaustion, type PlanUsageProviderId, type PlanUsageSnapshot } from '@overdeck/contracts';
import { getProviderForPickerModel, type Harness, type ModelGroup } from '../components/shared/ModelPicker';
import type { SettingsConfig } from '../components/Settings/types';
import { settingModelId } from '../../../../lib/model-retirements.js';

export interface FallbackFrom {
  model: string;
  provider: PlanUsageProviderId;
  resetsAt: string | null;
  windowLabel: string;
}

export interface NewConversationModel {
  model: string;
  fallbackFrom: FallbackFrom | null;
}

export function resolveNewConversationModel(input: {
  defaultModel: string;
  harness: string | null;
  fallbackModel: string | null;
  snapshot: PlanUsageSnapshot | null;
  nowMs: number;
}): NewConversationModel {
  const { defaultModel, harness, snapshot, nowMs } = input;
  const fallbackModel = input.fallbackModel && settingModelId(input.fallbackModel); // PAN-8044
  const unchanged = { model: defaultModel, fallbackFrom: null };
  if (!fallbackModel || fallbackModel === defaultModel) return unchanged;
  const exhausted = modelExhaustion(snapshot, defaultModel, harness, nowMs);
  if (!exhausted) return unchanged;
  // The fallback runs on its own provider's harness; judge it without the default's harness.
  if (modelExhaustion(snapshot, fallbackModel, null, nowMs)) return unchanged;
  return { model: fallbackModel, fallbackFrom: { model: defaultModel, ...exhausted } };
}

/**
 * The harness the server picks for `model` when none is sent: the operator's
 * per-provider choice (Settings → Providers), else the provider default the
 * settings API reports. Null when the model or its provider's harness is
 * unknown (as before the model list has loaded). A fallback model belongs to another provider than the exhausted
 * default, so a draft that switches to it must switch harness too.
 */
export function providerHarnessForModel(
  model: string,
  groups: ModelGroup[],
  settings: SettingsConfig | null | undefined,
): Harness | null {
  const provider = getProviderForPickerModel(model, groups);
  if (!provider) return null;
  const key = provider as keyof NonNullable<SettingsConfig['models']['provider_harnesses']>;
  const chosen = settings?.models?.provider_harnesses?.[key];
  return chosen || settings?.models?.provider_default_harnesses?.[key] || null;
}
