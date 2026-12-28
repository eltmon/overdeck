/** The one rule for "a turn of this conversation runs now": the conversation list and the settle pass ask it. */
import { existsSync } from 'node:fs';

import { summarizeConversationActivity } from '../../dashboard/server/services/conversation-service.js';
import { getAgentRuntimeStateSync } from '../agents.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { transcriptEndsOnUsageLimit } from './conversation-usage-limit.js';
import type { LegacyConversation } from './conversations.js';

export interface ConversationWork {
  isWorking: boolean;
  currentTool: string | null;
  stalledSince?: string | undefined;
  /** False when the only source could not be read, so `isWorking: false` is a guess. */
  isKnown: boolean;
}

export const NOT_WORKING: ConversationWork = { isWorking: false, currentTool: null, isKnown: true };

/** `conv` must be live. `transcript` is its session file, or null. */
export async function readConversationWork(
  conv: Pick<LegacyConversation, 'tmuxSession' | 'harness'>,
  transcript: string | null,
): Promise<ConversationWork> {
  const work = await readTurn(conv, transcript);
  // PAN-4918 D-12: a turn that ended on a usage limit is not running, whatever the activity says.
  if (work.isWorking && transcript && existsSync(transcript) && await transcriptEndsOnUsageLimit(conv.harness, transcript)) {
    return { ...work, isWorking: false, currentTool: null };
  }
  return work;
}

async function readTurn(conv: Pick<LegacyConversation, 'tmuxSession' | 'harness'>, transcript: string | null): Promise<ConversationWork> {
  const state = getAgentRuntimeStateSync(conv.tmuxSession);
  const fromRuntime: ConversationWork | null = state && state.state !== 'uninitialized'
    ? { isWorking: state.state === 'active', currentTool: state.currentTool ?? null, isKnown: true }
    : null;
  const { transcriptKind } = getHarnessBehavior(conv.harness);
  const hasTranscript = transcript !== null && existsSync(transcript);
  const transcriptDecides = hasTranscript && (transcriptKind === 'codex-rollout-jsonl' || transcriptKind === 'acp-jsonl');
  if (fromRuntime && !transcriptDecides) return fromRuntime;
  if (!hasTranscript) return NOT_WORKING;
  try {
    const { isWorking, currentTool, stalledSince } = await summarizeConversationActivity(transcript, { harness: conv.harness });
    return { isWorking, currentTool, ...(transcriptDecides ? { stalledSince } : {}), isKnown: true };
  } catch {
    return fromRuntime ?? { ...NOT_WORKING, isKnown: false };
  }
}
