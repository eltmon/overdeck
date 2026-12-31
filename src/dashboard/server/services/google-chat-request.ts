/**
 * What a Google Chat message asks for, what it belongs to, and what Overdeck writes back (PAN-7718
 * WI-4): `chat-request.ts` with Google Chat's text and names.
 *
 * `readGoogleChatRequest` splits a message, which is plain text, into its words and its issue links.
 *
 * `locateDirect` says which record a direct message belongs to (D-6). Everything in a direct message is
 * for Overdeck, and there may be no threads, so the message itself has to tell: a thread that is known,
 * then what the message names, then how long ago the person last wrote. A message that reaches the wrong
 * agent is lost silently, while a new conversation at least answers, so the last rule holds for 2 hours.
 */
import { googleChatWords, parseTrackerIssueMention } from '@overdeck/contracts';

import { CHAT_ASK_TEXT } from './chat-ask-message.js';
import { CHAT_TEXT, readChatRequest, type ChatName, type ChatRequest, type ChatRequestLookups } from './chat-request.js';
import type { ChatStopTexts } from './chat-delegation.js';
import { hasWork } from './chat-threads.js';
import type { GoogleChatThreadRecord } from './google-chat-threads.js';
import { matchProjectAnswer, type ProjectEntry } from './linear-project-choice.js';

/** How the prompts name Google Chat. */
export const GOOGLE_CHAT_NAME: ChatName = { source: 'google-chat', label: 'Google Chat', place: 'space' };

export const GOOGLE_CHAT_TEXT = {
  ...CHAT_TEXT,
  ...CHAT_ASK_TEXT,
  off: 'Nothing started: Google Chat requests are off on this machine. Overdeck recorded it.',
  noAgent: (id: string) => `No agent runs for ${id}. Mention Overdeck with ${id} to resume it.`,
  toAgent: (id: string) => `Your message goes to ${id}'s agent. For something else, start with a project, for example "web: why is CI red?".`,
  /** Below the question on the project card. */
  chooseInSpace: 'Click one, or mention Overdeck with its name.',
  chooseInDirect: 'Click one, or answer with its name.',
  asked: 'Overdeck asked the person who started this. Only they can see it.',
  askedOwner: (owner: string) => `Overdeck asked ${owner}. Only they can see it.`,
  askNotAllowed: 'You are not on the Overdeck allowlist of this connection any more.',
  askEmpty: 'The text field is empty. Write your answer in it, then click Send my answer.',
  askAgain: 'The card shows another question now. Look at it and answer again.',
  askNotReady: 'Overdeck is still sending this card. Try again in a few seconds.',
  askOnCard: 'Overdeck does not read a reply to a card. Answer on the card itself.',
} as const;

export const GOOGLE_CHAT_STOP_TEXT: ChatStopTexts = {
  cancelled: 'Cancelled. Nothing was started.',
  nothingRuns: 'Nothing is running here, so nothing was stopped.',
  stopped: (id) => `Stopped ${id}. Its workspace and branch are kept.`,
  unfollowed: (id) => `This thread no longer follows ${id}. Its agent keeps running, because this thread did not start it.`,
  notStopped: (id) => `${id} did not stop. Open it in Overdeck.`,
  conversationStopped: 'Stopped the conversation.',
  conversationNotStopped: 'The conversation did not stop. Open it in Overdeck.',
};

/** D-6: how long a message that names nothing still belongs to the last work. */
export const DIRECT_FOLLOW_UP_MS = 2 * 3_600_000;

/** What the person who wrote the message asks for. `text` has no mention of the app. */
export function readGoogleChatRequest(text: string, lookups: ChatRequestLookups): ChatRequest {
  const links: { readonly tracker: string; readonly ref: string }[] = [];
  const words = text.replace(/\S+/g, (piece) => {
    const [word = ''] = googleChatWords(piece);
    const link = parseTrackerIssueMention(word);
    if (link !== null) links.push({ tracker: link.tracker, ref: link.tracker === 'github' ? `${link.repository}#${link.number}` : link.identifier });
    return link !== null || word.includes('://') ? ' ' : piece;
  });
  return readChatRequest({ words: words.trim(), links, text }, lookups);
}

export interface DirectMessage {
  /** `steer` is a reply in a thread. */
  readonly action: 'start' | 'steer' | 'stop';
  readonly thread: string | null;
  readonly requester: string;
  readonly text: string;
  /** Read without the space's default project: only what the message itself names counts here. */
  readonly request: ChatRequest;
}

export interface DirectLookups {
  readonly projects: readonly ProjectEntry[];
  readonly now: number;
  runningAgentOf(issueId: string): Promise<string | null>;
  /** This process is still starting work for the record. */
  isStarting(key: string): boolean;
}

/** The record a direct message belongs to, and the row of D-6 that says so. */
export interface DirectPlace {
  readonly record: GoogleChatThreadRecord;
  readonly by: 'thread' | 'stop' | 'issue' | 'project_question' | 'small_talk' | 'recent';
}

/** Work that a message can still reach: a start, a conversation, or an issue whose agent runs. */
async function isOpen(record: GoogleChatThreadRecord, { isStarting, runningAgentOf }: DirectLookups): Promise<boolean> {
  if (record.starting !== null || record.conversation !== null || isStarting(record.key)) return true;
  return record.issue !== null && (await runningAgentOf(record.issue.issueId).catch(() => null)) !== null;
}

/** D-6: the first row that fits counts. `records` are those of this direct message; null means a new record. */
export async function locateDirect(message: DirectMessage, records: readonly GoogleChatThreadRecord[], lookups: DirectLookups): Promise<DirectPlace | null> {
  const { action, thread, requester, text, request } = message;
  const newestFirst = [...records].sort((a, b) => b.askedAt - a.askedAt || b.createdAt - a.createdAt);
  const [newest] = newestFirst;
  const place = (by: DirectPlace['by'], record: GoogleChatThreadRecord | undefined): DirectPlace | null => (record === undefined ? null : { record, by });

  if (action !== 'start' && thread !== null) {
    const known = newestFirst.find((record) => record.threads.includes(thread));
    if (known !== undefined) return place('thread', known);
  }
  if (action === 'stop') {
    for (const record of newestFirst) if (await isOpen(record, lookups)) return place('stop', record);
    return null;
  }
  switch (request.kind) {
    case 'issue':
      return place('issue', newestFirst.find((record) => record.issue?.issueId === request.issueId));
    case 'project':
      return null;
    case 'nothing':
      return place('small_talk', newestFirst.find(hasWork));
    // Only the reason is posted, below the message itself.
    case 'several_issues':
    case 'unknown_link':
    case 'no_home':
      return null;
    case 'unresolved':
      break;
  }
  if (newest === undefined) return null;
  if (newest.choice !== null && newest.requestedBy === requester && matchProjectAnswer(text, lookups.projects) !== null) return place('project_question', newest);
  const recent = lookups.now - newest.askedAt <= DIRECT_FOLLOW_UP_MS && (await isOpen(newest, lookups));
  return recent ? place('recent', newest) : null;
}
