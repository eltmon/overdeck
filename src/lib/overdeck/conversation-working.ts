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

/** An event this old is compared with the transcript. A read of it for each younger event would cost too much. */
const QUIET_BEFORE_TRANSCRIPT_MS = 5_000;

/**
 * PAN-8540: an activity event from before the end of the turn says nothing about the time after it. Such an event can
 * be the last one: the start of a turn can arrive after its end, and the Stop of a turn can be lost. Hooks tell whole
 * seconds, so an event in the second of the end still counts: Stop says "working" there while subagents run.
 */
async function endedSince(transcript: string, harness: LegacyConversation['harness'], lastActivity: string): Promise<boolean> {
  const eventMs = Date.parse(lastActivity);
  if (!(Date.now() - eventMs >= QUIET_BEFORE_TRANSCRIPT_MS)) return false;
  try {
    const { turnEndedAtMs } = await summarizeConversationActivity(transcript, { harness });
    return turnEndedAtMs !== null && eventMs < Math.floor(turnEndedAtMs / 1_000) * 1_000;
  } catch {
    return false;
  }
}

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
  const hasTranscript = transcript !== null && existsSync(transcript);
  const transcriptDecides = hasTranscript && getHarnessBehavior(conv.harness).capabilities.transcriptShowsRunningTurn;
  if (fromRuntime && !transcriptDecides) {
    const outdated = fromRuntime.isWorking && hasTranscript && await endedSince(transcript, conv.harness, state!.lastActivity);
    return outdated ? NOT_WORKING : fromRuntime;
  }
  if (!hasTranscript) return NOT_WORKING;
  try {
    const { isWorking, currentTool, stalledSince } = await summarizeConversationActivity(transcript, { harness: conv.harness });
    return { isWorking, currentTool, ...(transcriptDecides ? { stalledSince } : {}), isKnown: true };
  } catch {
    return fromRuntime ?? { ...NOT_WORKING, isKnown: false };
  }
}
