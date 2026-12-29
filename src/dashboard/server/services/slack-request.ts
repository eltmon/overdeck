/**
 * What a Slack message asks for, and what Overdeck writes back (PAN-6601 WI-5): `chat-request.ts` with
 * Slack's syntax, texts and limits. Pure functions.
 *
 * `readSlackRequest` splits a message into its words, its issue links and its plain text, and adds the
 * channel's default project. `chat-request.ts` says what they ask for.
 *
 * `askMessage` writes the direct message of a question or a permission request (PAN-6602) from the view of
 * `chat-ask-message.ts`: the headline says what waits, and the details hold the question or the command.
 *
 * `SLACK_TEXT` holds every fixed text the handler, the relay and the asks post.
 */
import { parseTrackerIssueUrl, type DelegationCommand } from '@overdeck/contracts';

import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import { askView, CHAT_ASK_DETAILS_MAX_CHARS, CHAT_ASK_TEXT, closedAskView, type ChatAskView } from './chat-ask-message.js';
import * as chat from './chat-request.js';
import type { GitHubProjectLookups } from './factory-github.js';
import type { ProjectEntry } from './linear-project-choice.js';
import type { SlackDirectMessage, SlackThread } from './slack-web-api.js';

export { parseAskValue, type AskValue } from './chat-ask-message.js';
export { parseProjectChoice } from './chat-request.js';
export type SlackRequest = chat.ChatRequest;

/** How the prompts name Slack. */
export const SLACK_NAME: chat.ChatName = { source: 'slack', label: 'Slack', place: 'channel' };

/** Slack's limit for `markdown_text`. */
export const SLACK_ANSWER_MAX_CHARS = 12_000;
/** Slack's limit for the elements of one `actions` block. */
export const SLACK_BUTTONS_MAX = 25;
/** D-9: how much of a question or a request one direct message shows. */
export const ASK_DETAILS_MAX_CHARS = CHAT_ASK_DETAILS_MAX_CHARS;

export const SLACK_TEXT = {
  off: 'Nothing started: Slack requests are off on this machine. Overdeck recorded it.',
  ...chat.CHAT_TEXT,
  ...CHAT_ASK_TEXT,
  askUseButtons: 'Use the buttons to answer a permission request.',
} as const;

export type SlackStart = Extract<DelegationCommand, { action: 'start' }>;

export interface SlackRequestLookups {
  /** Every registered project. */
  readonly projects: readonly ProjectEntry[];
  /** `integrations.slack.channel_projects`. */
  readonly channelProjects: Readonly<Record<string, string>>;
  /** The project that claims the issue id's prefix, else null (`resolveProjectFromIssueSync`). */
  projectOf(issueId: string): object | null;
  /** How to choose a project for an issue without a home, else null. */
  missingHome(issueId: string): string | null;
  readonly github: GitHubProjectLookups;
  /** A file that can be loaded came with the message. */
  readonly withFile?: boolean;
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

/** Plain text that a person edited, in Slack's syntax, so that its links are read as links. */
export function slackSyntax(text: string): string {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return escaped.replace(/https?:\/\/[^\s()|]+[^\s()|.,;:!?]/g, '<$&>');
}

/** The message as the owner reads it on the card (PAN-7881): without the mention that opens it. */
export function shownSlackText(raw: string): string {
  return plainSlackText(raw.replace(/^\s*<@[^<>]*>/, '')).trim();
}

/** What the person who wrote the message asks for. */
export function readSlackRequest(command: Pick<SlackStart, 'text' | 'subject' | 'replyTo'>, lookups: SlackRequestLookups): SlackRequest {
  const text = command.text ?? '';
  const channel = command.replyTo.kind === 'slack-thread' ? command.replyTo.channel : '';
  return chat.readChatRequest(
    { words: ownWords(text), links: issueLinks(text), text: plainSlackText(text.replace(/<@[^<>]*>/g, ' ')).replace(EMOJI, ' ') },
    { projects: lookups.projects, defaultProject: lookups.channelProjects[channel] ?? null, projectOf: lookups.projectOf, missingHome: lookups.missingHome, github: lookups.github, withFile: lookups.withFile },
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

/** The direct message that shows `view`. */
export function askMessageOf(view: ChatAskView): SlackDirectMessage {
  const { who } = view;
  switch (view.kind) {
    case 'question': {
      const position = view.of > 1 ? ` Question ${view.question + 1} of ${view.of}.` : '';
      const how = view.clickable ? "Click an answer, or reply in this message's thread." : "Reply in this message's thread.";
      return { headline: `${who} has a question.${position} ${how}`, details: view.details, buttons: view.buttons };
    }
    case 'permission':
      return { headline: [`${who} asks for permission: ${view.tool}.`, ...view.notes].join(' '), details: view.details, buttons: view.buttons };
    case 'closed':
      return { headline: `${who}: ${view.text}`, details: null, buttons: [] };
  }
}

/** The direct message of an ask; see `askView`. */
export function askMessage(...ask: Parameters<typeof askView>): SlackDirectMessage {
  return askMessageOf(askView(...ask));
}

/** D-13: the one line that replaces the direct message of a closed ask, its details included. */
export function closedAskMessage(...ask: Parameters<typeof closedAskView>): SlackDirectMessage {
  return askMessageOf(closedAskView(...ask));
}
