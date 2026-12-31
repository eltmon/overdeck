/**
 * Whether a message that was pasted into a new conversation arrived (PAN-8169 D-5). Only the
 * transcript can say so:
 *
 *   delivered  a user row holds the text
 *   absent     there is no user row at all, so the text can be sent again
 *   unknown    only other user rows, or the transcript cannot be read; only a person decides then
 *
 * A later message carries a mark of its own (`readMarkedEvidence`, PAN-8188), so other user rows do not matter there.
 *
 * `absent` is final only after the session was stopped: Pi writes its file with the first answer, and
 * every agent can still be working on the paste.
 */
import { existsSync } from 'node:fs';

import { isSyntheticUserRow, sentSkillForms, type ChatMessage, type HarnessTranscriptKind } from '@overdeck/contracts';

import { readRowsBefore } from '../../dashboard/server/services/conversation/codex-transcript-ranges.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { KIMI_CONTEXT_START, KIMI_TASK_END, KIMI_TASK_START } from '../runtimes/kimi-context-envelope.js';
import { getCachedMessages, isClaudeSessionFile, resolveSessionFile } from './conversation-reads.js';
import type { LegacyConversation } from './conversations.js';

export type KeptStartEvidence = 'delivered' | 'absent' | 'unknown';

/** Transcript kinds that the Claude Code parser reads. */
const READ_AS_CLAUDE: Record<HarnessTranscriptKind, boolean> = {
  'claude-jsonl': true,
  'ohmypi-jsonl': false,
  'codex-rollout-jsonl': false,
  'acp-jsonl': false,
  'kimi-wire-jsonl': false,
  'muse-jsonl': false,
  'prime-agent-jsonl': false,
};

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The user's part of a row; empty for one that holds only Overdeck's context (Kimi Code). */
function userPart(text: string): string {
  if (!text.trimStart().startsWith(KIMI_CONTEXT_START)) return text;
  const start = text.indexOf(KIMI_TASK_START);
  const end = text.lastIndexOf(KIMI_TASK_END);
  return start < 0 || end < start ? '' : text.slice(start + KIMI_TASK_START.length, end);
}

/** `sent`: the forms the text may have, for example as typed and as pasted. */
export function evidenceInMessages(messages: readonly ChatMessage[], sent: readonly string[]): KeptStartEvidence {
  const forms = new Set(sent.flatMap(sentSkillForms).map(collapse).filter(Boolean));
  let others = false;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = collapse(userPart(message.text));
    if (forms.has(text)) return 'delivered';
    others ||= text !== '' && message.kind !== 'system' && !isSyntheticUserRow(message);
  }
  return others ? 'unknown' : 'absent';
}

/** Every message of the file: a long transcript is parsed from its end, and this text is at its start. */
async function allMessages(file: string): Promise<ChatMessage[]> {
  const { messages, historyStartOffset = 0, historyFormat } = await getCachedMessages(file, false);
  const all = [...messages];
  for (let before = historyStartOffset; before > 0;) {
    const page = await readRowsBefore(file, before, 1, {}, historyFormat);
    if (page.rangeStart >= before) throw new Error(`${file} cannot be read before byte ${before}`);
    all.unshift(...page.messages);
    before = page.rangeStart;
  }
  return all;
}

/** Every message of the conversation; empty without a transcript, null when its rows cannot be read. */
async function readAll(conv: LegacyConversation): Promise<readonly ChatMessage[] | null> {
  try {
    const file = await resolveSessionFile(conv);
    if (!file || !existsSync(file)) return [];
    // Another agent's file that only the Claude Code parser would take shows no rows, which proves nothing.
    if (!READ_AS_CLAUDE[getHarnessBehavior(conv.harness).transcriptKind] && isClaudeSessionFile(file)) return null;
    return await allMessages(file);
  } catch (error) {
    console.warn(`[kept-start] ${conv.name}: transcript not read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export async function readKeptStartEvidence(conv: LegacyConversation, sent: readonly string[]): Promise<KeptStartEvidence> {
  const messages = await readAll(conv);
  return messages === null ? 'unknown' : evidenceInMessages(messages, sent);
}

/** Whether a user row holds `mark`, a text that only this delivery has. */
export async function readMarkedEvidence(conv: LegacyConversation, mark: string): Promise<KeptStartEvidence> {
  const messages = await readAll(conv);
  if (messages === null) return 'unknown';
  return messages.some(({ role, text }) => role === 'user' && text.includes(mark)) ? 'delivered' : 'absent';
}
