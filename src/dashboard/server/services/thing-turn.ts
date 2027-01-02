/** Whether the AI still works on a simple thing (PAN-8319, PAN-8320): beside the conversation, and in the list of Home. */
import { existsSync } from 'node:fs';

import { conversationSessionAlive } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { readConversationWork } from '../../../lib/overdeck/conversation-working.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { summarizeConversationActivity } from './conversation/activity-summary.js';

/** A conversation that is older than this and has neither a session nor a transcript does not start any more. */
const START_LIMIT_MS = 10 * 60_000;

/** Both the transcript and the live session must say so: some programs write whole messages in the middle of a turn. */
export async function turnEnded(conv: LegacyConversation): Promise<boolean> {
  try {
    const transcript = await resolveSessionFile(conv);
    if (!transcript || !existsSync(transcript)) return false;
    if (!(await summarizeConversationActivity(transcript, { harness: conv.harness })).turnEnded) return false;
    if (!(await conversationSessionAlive(conv.tmuxSession))) return true;
    const { isWorking, isKnown } = await readConversationWork(conv, transcript);
    return isKnown && !isWorking;
  } catch {
    return false;
  }
}

/** `live` is `listLiveConversationSessions()`. When it is null, nobody knows the list, so ask for this one alone. */
export const sessionAliveIn = async (conv: LegacyConversation, live: ReadonlySet<string> | null): Promise<boolean> =>
  live ? live.has(conv.tmuxSession) : conversationSessionAlive(conv.tmuxSession);

/**
 * Whether a turn runs. Without a session it can only be one that starts just now: `turnEnded` also says no when a
 * restart of the computer ended the session in the middle of a turn, and that one never goes on by itself.
 */
export async function turnRuns(conv: LegacyConversation, live: ReadonlySet<string> | null): Promise<boolean> {
  if (await sessionAliveIn(conv, live)) return !(await turnEnded(conv));
  if (conv.status !== 'active' || conv.spawnError || Date.now() - Date.parse(conv.createdAt) >= START_LIMIT_MS) return false;
  const transcript = await resolveSessionFile(conv);
  return !transcript || !existsSync(transcript);
}
