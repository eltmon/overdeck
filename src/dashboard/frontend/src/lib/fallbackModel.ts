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
  const { defaultModel, harness, fallbackModel, snapshot, nowMs } = input;
  const unchanged = { model: defaultModel, fallbackFrom: null };
  if (!fallbackModel || fallbackModel === defaultModel) return unchanged;
  const exhausted = modelExhaustion(snapshot, defaultModel, harness, nowMs);
  if (!exhausted) return unchanged;
  // The fallback runs on its own provider's harness; judge it without the default's harness.
  if (modelExhaustion(snapshot, fallbackModel, null, nowMs)) return unchanged;
  return { model: fallbackModel, fallbackFrom: { model: defaultModel, ...exhausted } };
}
