/**
 * The card of a question or a permission request in Google Chat, and what a click on it answers (PAN-7719
 * WI-3, WI-4). Pure functions.
 *
 * - The title is also the notification, so it says who waits and never what for.
 * - Google reads the text as HTML, which joins several spaces into one, so the spaces that matter are sent
 *   as U+00A0 (D-8). The Worker drops control characters without a word: a command that has one is not
 *   shown whole, so its card has no Allow.
 * - A question has a text field. Its text travels with a click on any button of the card, so it counts only
 *   for **Send my answer** (D-4): at a click on a choice it may still hold the answer to the question before.
 *
 * Every card must pass the Worker's `chatCallOf`, which refuses the whole frame for one empty label.
 */
import type { IntegrationChatCard } from '@overdeck/contracts';

import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import { toWellFormedText } from '../../../lib/well-formed-text.js';
import { ASK_HIDDEN_NOTE, parseAskValue, type ChatAskView } from './chat-ask-message.js';
import type { ChatAnswer } from './chat-asks.js';
import { labelOf } from './google-chat-text.js';

const SEND_LABEL = 'Send my answer';
const NO_BREAK_SPACE = '\u00a0';
/** What the Worker takes out of a text: every control character but the tab and the line feed. */
// eslint-disable-next-line no-control-regex -- these are the characters to find
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

function linesOf(text: string): string {
  return text.replaceAll('\r\n', '\n');
}

/** The text as the card shows it, with its indentation. */
function shown(text: string): string {
  return toWellFormedText(linesOf(text))
    .replaceAll('\t', NO_BREAK_SPACE.repeat(2))
    .replace(/^ +| {2,}/gm, (spaces) => NO_BREAK_SPACE.repeat(spaces.length));
}

function hasControlCharacter(text: string): boolean {
  return linesOf(text).search(CONTROL_RE) !== -1;
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function questionCard(askId: string, view: Extract<ChatAskView, { kind: 'question' }>): IntegrationChatCard {
  const details = shown(linesOf(view.details).replace(CONTROL_RE, ''));
  // A card needs a text, and a question can be blank.
  const position = view.of > 1 || details.trim() === '' ? [`Question ${view.question + 1} of ${view.of}.`] : [];
  return {
    title: `${view.who} has a question`,
    text: [...position, details].join('\n\n'),
    buttons: [
      ...view.buttons.map(({ label, value }, index) => ({ label: labelOf(redactSensitiveText(label)) || `Choice ${index + 1}`, value })),
      { label: SEND_LABEL, value: `ask:${askId}:${view.question}:send` },
    ],
    input: { label: view.clickable ? 'Or write your own answer' : 'Your answer' },
  };
}

function permissionCard(view: Extract<ChatAskView, { kind: 'permission' }>): IntegrationChatCard {
  const isDeny = (value: string): boolean => {
    const answer = parseAskValue(value);
    return answer?.kind === 'permission' && answer.choice === 'deny';
  };
  const mayAllow = view.buttons.some(({ value }) => !isDeny(value));
  const hidden = mayAllow && hasControlCharacter(`${view.tool}\n${view.details}`);
  return {
    title: `${view.who} asks for permission`,
    text: `${shown([`${view.tool}.`, ...view.notes, ...(hidden ? [ASK_HIDDEN_NOTE] : [])].join(' '))}\n\n${shown(view.details)}`,
    buttons: view.buttons.filter(({ value }) => !hidden || isDeny(value)).map(({ label, value }) => ({ label, value })),
    input: null,
  };
}

/** Without the details, the one line of `text`. */
function closedCard({ who, text, details }: Extract<ChatAskView, { kind: 'closed' }>): IntegrationChatCard {
  return { title: who, text: details === null ? upperFirst(text) : shown(linesOf(details).replace(CONTROL_RE, '')), buttons: [], input: null };
}

/** The card that shows `view`. A closed ask keeps no button and no field. */
export function askCard(askId: string, view: ChatAskView): IntegrationChatCard {
  switch (view.kind) {
    case 'question':
      return questionCard(askId, view);
    case 'permission':
      return permissionCard(view);
    case 'closed':
      return closedCard(view);
  }
}

/** What a click on the card of an ask answers; null for a click on another card. `text` is `<value>\n<what the field holds>`. */
export function parseCardAnswer(text: string): ChatAnswer | null {
  const end = text.indexOf('\n');
  const [value, typed] = end === -1 ? [text, ''] : [text.slice(0, end), text.slice(end + 1)];
  const sent = /^ask:([\w-]+):(\d{1,3}):send$/.exec(value);
  return sent === null ? parseAskValue(value) : { kind: 'typed', askId: sent[1]!, question: Number(sent[2]), text: typed };
}
