/**
 * What the message of a question or a permission request says (PAN-6602 WI-3, shared since PAN-7719 WI-1).
 * Pure functions, and nothing here knows a provider: `askView` and `closedAskView` say what there is to
 * show, and the provider writes its message from it.
 *
 * The buttons carry the ask's id and indexes, never a label. Allow is left out when the request is too
 * long for the message, because nobody should allow what they cannot read (PAN-6602 D-9). Sending a long
 * request in parts is not built yet.
 *
 * The message of a closed ask keeps the question or the command and says what was answered (PAN-7905).
 *
 * `askedInPlace` is a question as others read it, for an owner who wants that (PAN-8481).
 *
 * `CHAT_ASK_TEXT` holds the sentences that the asks post, which a provider may put in its own words.
 */
import type { Question } from '../../../lib/ask-user-question-signals.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import type { GivenAnswer, PendingAsk } from './chat-ask-sources.js';
import type { ChatAskOutcome } from './chat-ask-store.js';
import type { ChatButton } from './chat-request.js';

export type { GivenAnswer };

/** How much of a question or a request one message shows (PAN-6602 D-9). */
export const CHAT_ASK_DETAILS_MAX_CHARS = 2_900;
/** How much of one question and of one answer a closed message shows, so that four pairs fit. */
const CLOSED_PAIR_MAX_CHARS = 300;
const CLOSED_SECRET_NOTE = 'The command is not shown, because it holds a secret.';
/** The most answers that one message offers as buttons. */
export const CHAT_ASK_CHOICES_MAX = 25;
/** The note of a permission request that is not shown whole, which Allow is not offered for. */
export const ASK_HIDDEN_NOTE = 'Part of it is hidden here. Open it in Overdeck to allow it.';
const ASK_TOO_LONG_NOTE = 'It is too long to show here. Open it in Overdeck to allow it.';
/** PAN-7876: the screen can hold leftovers or miss a part, so its text is named as such. */
const ASK_FROM_SCREEN_NOTE = 'This text was read from the terminal screen and may be incomplete.';

export const CHAT_ASK_TEXT = {
  askClosed: 'That request is already answered.',
  askBusy: 'Overdeck is already passing on your answer.',
  askNotYours: 'Only the person who started this work can answer.',
  askNotAllowed: 'You are not on the Overdeck allowlist of this workspace any more.',
  askFailed: 'Your answer did not arrive. Try again, or answer in Overdeck.',
  askEmpty: 'That reply has no text. Write your answer in this thread.',
  askAgain: 'Overdeck cannot tell which question that answers. Look at the message above and answer again.',
} as const;

export type ChatAskTexts = { readonly [K in keyof typeof CHAT_ASK_TEXT]: string } & {
  /** For a click on a message that is still being sent; without it such a click hears `askClosed`. */
  readonly askNotReady?: string;
};

export interface ChatAskButton extends ChatButton {
  readonly style?: 'primary' | 'danger';
}

export type ChatAskView =
  | {
      readonly kind: 'question';
      /** Who waits: the issue id, or "Your conversation". */
      readonly who: string;
      /** The index of the question that is shown, and how many the set has. */
      readonly question: number;
      readonly of: number;
      /** The buttons answer it; otherwise only a written answer does. */
      readonly clickable: boolean;
      readonly details: string;
      readonly buttons: readonly ChatAskButton[];
    }
  | {
      readonly kind: 'permission';
      readonly who: string;
      readonly tool: string;
      /** Sentences about the request: how long it has waited, where its text is from, and why Allow is missing. */
      readonly notes: readonly string[];
      readonly details: string;
      readonly buttons: readonly ChatAskButton[];
    }
  /** `text` goes on after `who`: "answered.". `details` stands alone; null when the text of the ask is not known. */
  | { readonly kind: 'closed'; readonly who: string; readonly text: string; readonly details: string | null };

/** What a clicked button of an ask stands for. */
export type AskValue =
  | { readonly kind: 'question'; readonly askId: string; readonly question: number; readonly option: number }
  | { readonly kind: 'permission'; readonly askId: string; readonly choice: 'allow' | 'deny' | 'confirm' };

/** Null for a button of another kind. The value comes from outside, so only its exact forms count. */
export function parseAskValue(value: string): AskValue | null {
  const asked = /^ask:([\w-]+):(\d{1,3}):(\d{1,2})$/.exec(value);
  if (asked !== null) return { kind: 'question', askId: asked[1]!, question: Number(asked[2]), option: Number(asked[3]) };
  const permission = /^perm:([\w-]+):(allow|deny|confirm)$/.exec(value);
  if (permission !== null) return { kind: 'permission', askId: permission[1]!, choice: permission[2] as 'allow' | 'deny' | 'confirm' };
  return null;
}

function whoOf(issueId: string | null): string {
  return issueId ?? 'Your conversation';
}

function shortened(text: string): string {
  return text.length <= CHAT_ASK_DETAILS_MAX_CHARS ? text : `${text.slice(0, CHAT_ASK_DETAILS_MAX_CHARS)}…`;
}

/** A question and its options, below it. */
function questionText({ question, options }: Question): string {
  const choices = options.map(({ label, description }) => (description ? `- ${label}: ${description}` : `- ${label}`)).join('\n');
  return [question, choices].filter((part) => part !== '').join('\n\n');
}

/** Without buttons: only the owner can answer. `owner` is null when nobody can tell their name. */
export function askedInPlace({ questions }: Extract<PendingAsk, { kind: 'question' }>, owner: string | null): string {
  const asked = shortened(redactSensitiveText(questions.map(questionText).join('\n\n')));
  return `${asked}\n\nOnly ${owner ?? 'the person who runs Overdeck'} can answer this.`;
}

function questionView(askId: string, who: string, { questions }: Extract<PendingAsk, { kind: 'question' }>, index: number): ChatAskView {
  const shown = questions[index]!;
  const { options, multiSelect } = shown;
  const clickable = !multiSelect && options.length > 0 && options.length <= CHAT_ASK_CHOICES_MAX;
  return {
    kind: 'question',
    who,
    question: index,
    of: questions.length,
    clickable,
    details: shortened(redactSensitiveText(questionText(shown))),
    buttons: clickable ? options.map(({ label }, option) => ({ label, value: `ask:${askId}:${index}:${option}` })) : [],
  };
}

function permissionView(askId: string, who: string, pending: Extract<PendingAsk, { kind: 'permission' }>, waitedMs: number | null): ChatAskView {
  const details = redactSensitiveText(pending.details);
  const tooLong = pending.cut || details.length > CHAT_ASK_DETAILS_MAX_CHARS;
  const hidden = details !== pending.details;
  const hours = waitedMs === null ? 0 : Math.max(1, Math.floor(waitedMs / 3_600_000));
  const allow: ChatAskButton =
    hours > 0
      ? { label: 'Allow anyway', value: `perm:${askId}:confirm`, style: 'primary' }
      : { label: 'Allow', value: `perm:${askId}:allow`, style: 'primary' };
  return {
    kind: 'permission',
    who,
    tool: pending.tool,
    notes: [
      ...(hours > 0 ? [`It has waited ${hours === 1 ? '1 hour' : `${hours} hours`}, and the files may have changed since.`] : []),
      ...(pending.fromScreen ? [ASK_FROM_SCREEN_NOTE] : []),
      ...(tooLong ? [ASK_TOO_LONG_NOTE] : hidden ? [ASK_HIDDEN_NOTE] : []),
    ],
    details: shortened(details),
    buttons: [...(tooLong || hidden ? [] : [allow]), { label: 'Deny', value: `perm:${askId}:deny`, style: 'danger' }],
  };
}

/**
 * What the message of an ask shows. `question` is the question of a set to show, and `waitedMs` how long a
 * permission request has waited, once the door has asked for a confirmation (PAN-6602 D-10).
 */
export function askView(
  ask: { readonly id: string; readonly issueId: string | null },
  pending: PendingAsk,
  view: { readonly question: number; readonly waitedMs: number | null },
): ChatAskView {
  const who = whoOf(ask.issueId);
  return pending.kind === 'question' ? questionView(ask.id, who, pending, view.question) : permissionView(ask.id, who, pending, view.waitedMs);
}

const CLOSED_TEXT: Record<ChatAskOutcome, string> = {
  answered: 'answered.',
  allowed: 'allowed.',
  denied: 'denied.',
  elsewhere: 'answered in Overdeck, or no longer needed.',
  lost: 'your answer did not reach the agent. Open it in Overdeck.',
};

/** The headline's end when `details` says the rest: a notification or a chat list can show it. */
const CLOSED_HEADLINE: Record<ChatAskOutcome, string> = { ...CLOSED_TEXT, elsewhere: 'closed.', lost: 'not delivered.' };

/** At most `max` characters, the mark of the cut included. */
function cutTo(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Redacted before it is cut: a cut secret is not recognized. */
function closedPart(text: string): string {
  return cutTo(redactSensitiveText(text), CLOSED_PAIR_MAX_CHARS);
}

/** One block per question: the question, and its answer when one is known. */
function closedQuestions({ questions }: Extract<PendingAsk, { kind: 'question' }>, answers: readonly string[] | null, label: string): string[] {
  return questions.map(({ question }, index) => {
    const answer = answers?.[index];
    return [question.trim() === '' ? '' : closedPart(question), answer === undefined ? '' : `${label}: ${closedPart(answer)}`]
      .filter((line) => line !== '')
      .join('\n');
  });
}

/** The tool and the command. A command is not cut short: whoever reads "Allowed" sees what was allowed. */
function closedRequest(pending: Extract<PendingAsk, { kind: 'permission' }>): string[] {
  const command = redactSensitiveText(pending.details) === pending.details ? pending.details : CLOSED_SECRET_NOTE;
  return [`${pending.tool}.${pending.fromScreen ? ` ${ASK_FROM_SCREEN_NOTE}` : ''}`, command];
}

/** The outcome and the body of a closed message whose question or command is known. */
function closedBody(outcome: ChatAskOutcome, pending: PendingAsk, given: GivenAnswer | null): { readonly shown: ChatAskOutcome; readonly parts: readonly string[] } {
  const elsewhere = outcome === 'elsewhere';
  const answers = given !== null && 'answers' in given && pending.kind === 'question' ? given.answers : null;
  const behavior = given !== null && 'behavior' in given && pending.kind === 'permission' ? given.behavior : null;
  // An answer given somewhere else reads like one given here, when it is known.
  let shown = outcome;
  if (elsewhere && answers !== null) shown = 'answered';
  if (elsewhere && behavior !== null) shown = behavior === 'allow' ? 'allowed' : 'denied';

  let lead = '';
  if (shown === 'allowed') lead = elsewhere ? 'Allowed in Overdeck.' : 'Allowed.';
  else if (shown === 'denied') lead = elsewhere ? 'Denied in Overdeck.' : 'Denied.';
  else if (shown === 'elsewhere') lead = 'Answered in Overdeck, or no longer needed.';
  else if (shown === 'lost') lead = 'Your answer did not reach the agent. Open it in Overdeck.';

  const asked = pending.kind === 'question' ? closedQuestions(pending, answers, elsewhere ? 'Answered in Overdeck' : 'You answered') : closedRequest(pending);
  return { shown, parts: [lead, ...asked] };
}

/**
 * What replaces the message of a closed ask: no button and no field. With `shown`, the question or the
 * command as it was read last, the message keeps it and names the answer; `given` is null when no answer is
 * known. Without `shown` one fixed line is all that is left.
 */
export function closedAskView(
  issueId: string | null,
  outcome: ChatAskOutcome,
  shown?: { readonly pending: PendingAsk; readonly given: GivenAnswer | null },
): ChatAskView {
  const who = whoOf(issueId);
  if (shown === undefined) return { kind: 'closed', who, text: CLOSED_TEXT[outcome], details: null };
  const body = closedBody(outcome, shown.pending, shown.given);
  const details = cutTo(body.parts.filter((part) => part !== '').join('\n\n'), CHAT_ASK_DETAILS_MAX_CHARS);
  return { kind: 'closed', who, text: CLOSED_HEADLINE[body.shown], details };
}
