/**
 * postNewConversation — plan and POST a new conversation (PAN-6405 WI-1,
 * split out of useCreateConversation.create so the wiki Extract control can
 * create a conversation without opening it).
 *
 * `planNewConversation` resolves the model, harness and payload a new
 * conversation would send, with no request made. `postNewConversation` plans
 * it, toasts the plan-usage fallback when one applies, POSTs
 * `/api/conversations`, and resolves to the created conversation (or rejects
 * with the server's error text).
 */

import { toast } from 'sonner';
import type { QueryClient } from '@tanstack/react-query';
import { MODEL_EFFORT_SUPPORT } from '../../chat/ModelPicker';
import { pickerEffortLevels, type Harness } from '../../shared/ModelPicker';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { useNewConversationDefaults } from './newConversationDefaults';
import { resolveNewConversationModel } from '../../../lib/fallbackModel';
import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { usageSettingsFrom } from '../../plan-usage/useUsageSettings';
import { formatClock } from '../../plan-usage/usageFormat';
import type { SettingsConfig } from '../../Settings/types';
import { saveDraft } from '../../../lib/composerDraft';
import { rememberFirstMessage } from '../../../lib/firstMessage';
import { writePendingComposerCommand } from '../../../lib/pendingComposerCommand';

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

export interface NewConversationRequest {
  projectKey?: string;
  harnessOverride?: Harness;
  message?: string;
  /** PAN-6041: first-message attachments from a draft folder, and the issue to link. */
  extras?: {
    attachments?: readonly string[];
    draftId?: string;
    issueId?: string | null;
    /** PAN-7493: a `/pan` command that waits in the new conversation's composer and runs once its session is alive. */
    command?: string;
  };
}

export interface NewConversationPlan {
  payload: Record<string, unknown>;
  model: string;
  /** The harness in the payload; undefined when the plan-usage fallback applies (the server picks it). */
  harness: Harness | undefined;
  fallbackFrom: ReturnType<typeof resolveNewConversationModel>['fallbackFrom'];
}

/** What create would send, with no request made. */
export function planNewConversation(queryClient: QueryClient, request: NewConversationRequest): NewConversationPlan {
  const { projectKey, harnessOverride, message, extras } = request;
  const { model: defaultModel, harness: defaultHarness, effort } = useNewConversationDefaults.getState();
  const harness = harnessOverride ?? defaultHarness;
  // PAN-6057 (D-12): the fallback model when the default's plan is used up; unset = never.
  const nowMs = Date.now();
  const { model, fallbackFrom } = resolveNewConversationModel({
    defaultModel,
    harness,
    fallbackModel: usageSettingsFrom(queryClient.getQueryData<SettingsConfig>(['settings'])).fallbackModel,
    snapshot: selectPlanUsage(useDashboardStore.getState()),
    nowMs,
  });
  // The fallback belongs to another provider: send no harness, so the server picks the
  // fallback's provider harness instead of pairing it with the default model's.
  const payload: Record<string, unknown> = fallbackFrom ? { model } : { model, harness };
  const effortLevels = pickerEffortLevels(model) ?? MODEL_EFFORT_SUPPORT[model as keyof typeof MODEL_EFFORT_SUPPORT];
  if (effortLevels?.length !== 0) payload.effort = effort;
  if (projectKey) payload.projectKey = projectKey;
  const trimmedMessage = message?.trim();
  if (trimmedMessage) payload.message = trimmedMessage;
  if (extras?.attachments?.length) payload.attachments = extras.attachments;
  if (extras?.draftId) payload.draftId = extras.draftId;
  if (extras?.issueId) payload.issueId = extras.issueId;
  return { payload, model, harness: fallbackFrom ? undefined : harness, fallbackFrom };
}

/** POSTs /api/conversations; resolves to the created conversation, rejects with the server's error text. */
export async function postNewConversation(queryClient: QueryClient, request: NewConversationRequest): Promise<Conversation> {
  const { payload, model, fallbackFrom } = planNewConversation(queryClient, request);
  if (fallbackFrom) {
    const nowMs = Date.now();
    const reset = fallbackFrom.resetsAt ? ` · resets ${formatClock(fallbackFrom.resetsAt, nowMs)}` : '';
    toast(`Using ${model}: ${PROVIDER_NAMES[fallbackFrom.provider] ?? fallbackFrom.provider} is out of usage${reset}`);
  }
  const res = await fetch('/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    throw new Error((err as { error?: string }).error || 'Failed to create conversation');
  }
  const conv = await res.json() as Conversation & { attachments?: string[] };
  // PAN-7143: keep the first message in the browser until the transcript has it.
  rememberFirstMessage(conv, { text: request.message, attachments: request.extras?.attachments });
  // Before the caller opens the conversation: its composer reads the draft once, when it mounts.
  const command = request.extras?.command;
  if (command !== undefined) {
    saveDraft(conv.name, command);
    writePendingComposerCommand({ conversationName: conv.name, command });
  }
  return conv;
}
