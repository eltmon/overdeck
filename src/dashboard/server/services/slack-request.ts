/**
 * What a Slack message asks for, and what Overdeck writes back (PAN-6601 WI-5): `chat-request.ts` with
 * Slack's syntax, texts and limits. Pure functions.
 *
 * `readSlackRequest` splits a message into its words, its issue links and its plain text, and adds the
 * channel's default project. `chat-request.ts` says what they ask for.
 *
 * `askMessage` writes the direct message of a question or a permission request (PAN-6602): the headline
 * says what waits, the details hold the question or the command, and the buttons carry the ask's id and
 * indexes, never a label. Allow is offered only when the whole request is in the message (D-9).
 *
 * `SLACK_TEXT` holds every fixed text the handler, the relay and the asks post.
 */
import { parseTrackerIssueUrl, type DelegationCommand } from '@overdeck/contracts';

import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import * as chat from './chat-request.js';
import type { GitHubProjectLookups } from './factory-github.js';
import type { ProjectEntry } from './linear-project-choice.js';
import type { PendingAsk } from './slack-ask-sources.js';
import type { SlackAskOutcome } from './slack-ask-store.js';
import type { SlackButton, SlackDirectMessage, SlackThread } from './slack-web-api.js';

export { parseProjectChoice } from './chat-request.js';
export type SlackRequest = chat.ChatRequest;

/** How the prompts name Slack. */
export const SLACK_NAME: chat.ChatName = { source: 'slack', label: 'Slack', place: 'channel' };

/** Slack's limit for `markdown_text`. */
export const SLACK_ANSWER_MAX_CHARS = 12_000;
/** Slack's limit for the elements of one `actions` block. */
export const SLACK_BUTTONS_MAX = 25;
/** D-9: how much of a question or a request one direct message shows. */
export const ASK_DETAILS_MAX_CHARS = 2_900;

export const SLACK_TEXT = {
  off: 'Nothing started: Slack requests are off on this machine. Overdeck recorded it.',
  ...chat.CHAT_TEXT,
  askClosed: 'That request is already answered.',
  askBusy: 'Overdeck is already passing on your answer.',
  askNotYours: 'Only the person who started this work can answer.',
  askNotAllowed: 'You are not on the Overdeck allowlist of this workspace any more.',
  askFailed: 'Your answer did not arrive. Try again, or answer in Overdeck.',
  askUseButtons: 'Use the buttons to answer a permission request.',
  askEmpty: 'That reply has no text. Write your answer in this thread.',
  askAgain: 'Overdeck cannot tell which question that answers. Look at the message above and answer again.',
  asked: 'Overdeck asked the person who started this in a direct message.',
  askUnreachable: 'Overdeck needs an answer. Open it in Overdeck.',
} as const;

export type SlackStart = Extract<DelegationCommand, { action: 'start' }>;

export interface SlackRequestLookups {
  /** Every registered project. */
  readonly projects: readonly ProjectEntry[];
  /** `integrations.slack.channel_projects`. */
  readonly channelProjects: Readonly<Record<string, string>>;
  /** The project that claims the issue id's prefix, else null (`resolveProjectFromIssueSync`). */
  projectOf(issueId: string): object | null;
  readonly github: GitHubProjectLookups;
}

/** Slack's `<…>` syntax: a link, a person, a channel or a notice, each with an optional label. */
const SLACK_TOKEN = /<([^<>|]+)(?:\|([^<>]*))?>/g;
const EMOJI = /:[a-z0-9_+'-]+:/gi;

function decodeEntities(text: string): string {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

/** Slack message text as a person reads it. */
export function plainSlackText(text: string): string {
  return decodeEntities(
    text.replace(SLACK_TOKEN, (_token, target: string, label: string | undefined) => {
      const name = label ? label : null;
      if (target.startsWith('@')) return target;
      if (target.startsWith('#')) return name === null ? target : `#${name}`;
      if (target.startsWith('!')) return name ?? target.slice(1);
      return name === null || name === target ? target : `${name} (${target})`;
    }),
  );
}

/** The words of the message alone: no link, no link label, no mention. */
function ownWords(text: string): string {
  return decodeEntities(text.replace(SLACK_TOKEN, ' ')).trim();
}

/** Every issue link in the text; the first one is also the command's `subject`. */
function issueLinks(text: string): { readonly tracker: string; readonly ref: string }[] {
  return [...text.matchAll(SLACK_TOKEN)].flatMap((match) => {
    const link = parseTrackerIssueUrl(match[1]!);
    if (link === null) return [];
    return [{ tracker: link.tracker, ref: link.tracker === 'github' ? `${link.repository}#${link.number}` : link.identifier }];
  });
}

/** What the person who wrote the message asks for. */
export function readSlackRequest(command: Pick<SlackStart, 'text' | 'subject' | 'replyTo'>, lookups: SlackRequestLookups): SlackRequest {
  const text = command.text ?? '';
  const channel = command.replyTo.kind === 'slack-thread' ? command.replyTo.channel : '';
  return chat.readChatRequest(
    { words: ownWords(text), links: issueLinks(text), text: plainSlackText(text.replace(/<@[^<>]*>/g, ' ')).replace(EMOJI, ' ') },
    { projects: lookups.projects, defaultProject: lookups.channelProjects[channel] ?? null, projectOf: lookups.projectOf, github: lookups.github },
  );
}

/** D-9: one button per project, by key, at most 25. */
export function projectButtons(choiceId: string, projects: readonly ProjectEntry[]): chat.ChatButton[] {
  return chat.projectButtons(choiceId, projects, SLACK_BUTTONS_MAX);
}

/** D-12: an answer that shows no secret and notifies nobody, within Slack's limit. */
export function safeAnswer(text: string): string {
  return redactSensitiveText(text)
    .replace(/<(?=[!@#])/g, '<\u200b')
    .slice(0, SLACK_ANSWER_MAX_CHARS);
}

/** One message from Slack, with what is needed to tell its author from the others in the thread. */
export interface SlackAsk {
  /** As Slack sent it. */
  readonly text: string;
  /** The Slack user id of the person who wrote it. */
  readonly requester: string;
  /** The messages before it; null when there are none or they could not be read. */
  readonly thread: SlackThread | null;
}

/** The thread with each text as a person reads it. */
export function plainSlackThread({ messages, more }: SlackThread): chat.ChatThreadMessages {
  return { messages: messages.map(({ user, text, fromBot }) => ({ user, text: plainSlackText(text), fromBot })), more };
}

function plainAsk(ask: SlackAsk): chat.ChatPromptInput {
  return { text: plainSlackText(ask.text), requester: ask.requester, thread: ask.thread === null ? null : plainSlackThread(ask.thread) };
}

/** The first message of the conversation that answers a request without an issue (D-15). */
export function conversationPrompt(ask: SlackAsk): string {
  return chat.conversationPrompt(SLACK_NAME, plainAsk(ask));
}

/** A message for the agent of an issue. */
export function agentMessage(issueId: string, ask: SlackAsk): string {
  return chat.agentMessage(SLACK_NAME, issueId, plainAsk(ask));
}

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
  return text.length <= ASK_DETAILS_MAX_CHARS ? text : `${text.slice(0, ASK_DETAILS_MAX_CHARS)}…`;
}

function questionMessage(askId: string, who: string, { questions }: Extract<PendingAsk, { kind: 'question' }>, index: number): SlackDirectMessage {
  const { question, options, multiSelect } = questions[index]!;
  const clickable = !multiSelect && options.length > 0 && options.length <= SLACK_BUTTONS_MAX;
  const position = questions.length > 1 ? ` Question ${index + 1} of ${questions.length}.` : '';
  const choices = options.map(({ label, description }) => (description ? `- ${label}: ${description}` : `- ${label}`)).join('\n');
  return {
    headline: `${who} has a question.${position} ${clickable ? "Click an answer, or reply in this message's thread." : "Reply in this message's thread."}`,
    details: shortened(redactSensitiveText([question, choices].filter((part) => part !== '').join('\n\n'))),
    buttons: clickable ? options.map(({ label }, option) => ({ label, value: `ask:${askId}:${index}:${option}` })) : [],
  };
}

function permissionMessage(askId: string, who: string, pending: Extract<PendingAsk, { kind: 'permission' }>, waitedMs: number | null): SlackDirectMessage {
  const details = redactSensitiveText(pending.details);
  const tooLong = pending.cut || details.length > ASK_DETAILS_MAX_CHARS;
  const hidden = details !== pending.details;
  const hours = waitedMs === null ? 0 : Math.max(1, Math.floor(waitedMs / 3_600_000));
  const headline = [
    `${who} asks for permission: ${pending.tool}.`,
    ...(hours > 0 ? [`It has waited ${hours === 1 ? '1 hour' : `${hours} hours`}, and the files may have changed since.`] : []),
    ...(tooLong ? ['It is too long to show here. Open it in Overdeck to allow it.'] : hidden ? ['Part of it is hidden here. Open it in Overdeck to allow it.'] : []),
  ];
  const allow: SlackButton =
    hours > 0
      ? { label: 'Allow anyway', value: `perm:${askId}:confirm`, style: 'primary' }
      : { label: 'Allow', value: `perm:${askId}:allow`, style: 'primary' };
  return {
    headline: headline.join(' '),
    details: shortened(details),
    buttons: [...(tooLong || hidden ? [] : [allow]), { label: 'Deny', value: `perm:${askId}:deny`, style: 'danger' }],
  };
}

/**
 * The direct message of an ask. `question` is the question of a set to show, and `waitedMs` how long a
 * permission request has waited, once the door has asked for a confirmation (D-10).
 */
export function askMessage(
  ask: { readonly id: string; readonly issueId: string | null },
  pending: PendingAsk,
  view: { readonly question: number; readonly waitedMs: number | null },
): SlackDirectMessage {
  const who = whoOf(ask.issueId);
  return pending.kind === 'question' ? questionMessage(ask.id, who, pending, view.question) : permissionMessage(ask.id, who, pending, view.waitedMs);
}

const CLOSED_TEXT: Record<SlackAskOutcome, string> = {
  answered: 'answered.',
  allowed: 'allowed.',
  denied: 'denied.',
  elsewhere: 'answered in Overdeck, or no longer needed.',
  lost: 'your answer did not reach the agent. Open it in Overdeck.',
};

/** D-13: the one line that replaces the direct message of a closed ask, its details included. */
export function closedAskMessage(issueId: string | null, outcome: SlackAskOutcome): SlackDirectMessage {
  return { headline: `${whoOf(issueId)}: ${CLOSED_TEXT[outcome]}`, details: null, buttons: [] };
}
