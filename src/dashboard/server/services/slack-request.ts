/**
 * What a Slack message asks for, and what Overdeck writes back (PAN-6601 WI-5). Pure functions.
 *
 * `readSlackRequest` decides from the message of the person who asked, never from the thread:
 * 1. Issue ids (D-6) come from the text without its links, plus the issue links. An id counts only
 *    when a project claims its prefix, so "utf-8" is none. Two different issues start nothing, and
 *    neither does a link to an issue that no project owns.
 * 2. A message that asks for nothing, such as "thanks" (D-8), is `nothing`.
 * 3. Else the project: one the text names (D-7), then the channel's default. `unresolved` when
 *    neither gives a registered project; the handler then asks with buttons.
 *
 * `conversationPrompt` and `agentMessage` wrap the request and the earlier messages of the thread
 * in separate untrusted-text envelopes. Each line of the thread carries who wrote it, so a message
 * with line breaks cannot pass one of its lines off as another person's (NFR-2).
 *
 * `askMessage` writes the direct message of a question or a permission request (PAN-6602): the headline
 * says what waits, the details hold the question or the command, and the buttons carry the ask's id and
 * indexes, never a label. Allow is offered only when the whole request is in the message (D-9).
 *
 * `SLACK_TEXT` holds every fixed text the handler, the relay and the asks post.
 */
import { parseTrackerIssueUrl, type DelegationCommand } from '@overdeck/contracts';

import { parseIssueId } from '../../../lib/issue-id.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import { buildTrackerTextEnvelope } from '../../../lib/tracker/untrusted-text.js';
import { mapGitHubIssue, type GitHubProjectLookups } from './factory-github.js';
import type { ProjectEntry } from './linear-project-choice.js';
import type { PendingAsk } from './slack-ask-sources.js';
import type { SlackAskOutcome } from './slack-ask-store.js';
import type { SlackButton, SlackDirectMessage, SlackThread } from './slack-web-api.js';

/** The request is cut to this many characters before it is wrapped. */
export const REQUEST_MAX_CHARS = 8_000;
/** The thread is cut to these lengths before it is wrapped. */
export const THREAD_MAX_CHARS_CONVERSATION = 20_000;
export const THREAD_MAX_CHARS_AGENT = 8_000;
/** Slack's limit for `markdown_text`. */
export const SLACK_ANSWER_MAX_CHARS = 12_000;
/** Slack's limit for the elements of one `actions` block. */
export const SLACK_BUTTONS_MAX = 25;
/** D-9: how much of a question or a request one direct message shows. */
export const ASK_DETAILS_MAX_CHARS = 2_900;

export const SLACK_TEXT = {
  off: 'Nothing started: Slack requests are off on this machine. Overdeck recorded it.',
  help: 'Nothing started. Name an issue, for example "fix PAN-123", or ask a question.',
  oneIssue: (id: string) => `This thread follows ${id}. Start a new thread for another issue.`,
  severalIssues: 'Nothing started: the message names more than one issue. Name one.',
  unknownLink: 'Nothing started: no project on this machine owns that issue.',
  noProjects: 'Nothing started: this machine has no Overdeck project.',
  choose: 'Which project is this about?',
  notYours: 'Only the person who asked can choose the project.',
  choiceClosed: 'That question is closed.',
  textLost: 'Overdeck restarted and no longer has your message. Mention it again.',
  closed: (id: string) => `Nothing started: ${id} is closed.`,
  blocked: (id: string) => `Nothing started: ${id}'s agent is held. Open it in Overdeck.`,
  joined: (id: string) => `${id} is already running. Your message goes to its agent.`,
  startFailed: (id: string) => `${id} did not start. Open it in Overdeck to see why.`,
  conversationFailed: 'The conversation did not start. Open Overdeck to see why.',
  threadNotRead: 'Overdeck could not read the earlier messages and works from yours alone.',
  interrupted: 'Overdeck restarted before this work started. Ask again.',
  noAgent: (id: string) => `No agent runs for ${id}. Mention ${id} to resume it.`,
  saved: 'Your message is saved for the agent.',
  notDelivered: 'Your message did not arrive.',
  ended: 'That conversation has ended. Mention Overdeck to start a new one.',
  pr: (id: string, url: string) => `${id}: pull request opened: ${url}`,
  merged: (id: string, url: string | null) => (url === null ? `${id} is merged.` : `${id} is merged: ${url}`),
  issueClosed: (id: string) => `${id} was closed.`,
  notStarted: (id: string) => `${id}: no agent came up after planning. Open it in Overdeck.`,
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

export type SlackRequest =
  | { readonly kind: 'nothing' | 'several_issues' | 'unknown_link' | 'unresolved' }
  | { readonly kind: 'issue'; readonly issueId: string }
  | { readonly kind: 'project'; readonly projectKey: string };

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
const ISSUE_ID = /\b[A-Za-z]+-\d+\b/g;
const EMOJI = /:[a-z0-9_+'-]+:/gi;
/** D-8: a message that is one of these, without case, punctuation and emoji, asks for nothing. */
const SMALL_TALK: ReadonlySet<string> = new Set([
  '', 'thanks', 'thank you', 'thx', 'ty', 'ok', 'okay', 'great', 'cool', 'nice', 'perfect', 'got it', 'hi', 'hello', 'hey',
]);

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

function asksNothing(text: string): boolean {
  const words = plainSlackText(text.replace(/<@[^<>]*>/g, ' '))
    .replace(EMOJI, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return SMALL_TALK.has(words);
}

function claimedIssue(candidate: string, lookups: SlackRequestLookups): string | null {
  const parsed = parseIssueId(candidate);
  if (parsed === null || parsed.format !== 'standard') return null;
  const issueId = parsed.raw.toUpperCase();
  return lookups.projectOf(issueId) === null ? null : issueId;
}

/** The issue id of a GitHub (`owner/repo#7`) or Linear (`ENG-7`) reference; null when no project owns it. */
function linkedIssue(tracker: string, ref: string, lookups: SlackRequestLookups): string | null {
  if (tracker !== 'github') return claimedIssue(ref, lookups);
  const [repository = '', number = ''] = ref.split('#');
  const mapping = mapGitHubIssue(repository, Number(number), lookups.github);
  return mapping.ok ? mapping.issueId : null;
}

/** Every issue link in the text; the first one is also the command's `subject`. */
function issueLinks(text: string): { readonly tracker: string; readonly ref: string }[] {
  return [...text.matchAll(SLACK_TOKEN)].flatMap((match) => {
    const link = parseTrackerIssueUrl(match[1]!);
    if (link === null) return [];
    return [{ tracker: link.tracker, ref: link.tracker === 'github' ? `${link.repository}#${link.number}` : link.identifier }];
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * D-7: the one project the text names by key or name, else null. A name counts after "in",
 * "project" or "repo", or at the start before ":" or ",". It must end the text or stand before
 * punctuation that ends a word, so "in the web page" and "in web.ts" do not name a project `web`.
 */
function namedProject(words: string, projects: readonly ProjectEntry[]): string | null {
  const named = projects.filter(({ key, config }) =>
    [key, config.name].some((name) => {
      if (typeof name !== 'string' || name.trim() === '') return false;
      const escaped = escapeRegExp(name.trim());
      return (
        new RegExp(`^${escaped}[:,]`, 'i').test(words) ||
        new RegExp(`(?:^|[^\\p{L}\\p{N}_-])(?:in|project|repo)\\s+(?:the\\s+)?${escaped}(?=$|[.,:;?!]+(?:\\s|$))`, 'iu').test(words)
      );
    }),
  );
  return named.length === 1 ? named[0]!.key : null;
}

/** What the person who wrote the message asks for; see the module header. */
export function readSlackRequest(command: Pick<SlackStart, 'text' | 'subject' | 'replyTo'>, lookups: SlackRequestLookups): SlackRequest {
  const text = command.text ?? '';
  const words = ownWords(text);
  const issues = new Set<string>();
  for (const [candidate] of words.matchAll(ISSUE_ID)) {
    const issueId = claimedIssue(candidate, lookups);
    if (issueId !== null) issues.add(issueId);
  }
  const subject = command.subject === null ? null : linkedIssue(command.subject.tracker, command.subject.ref, lookups);
  if (subject !== null) issues.add(subject);
  for (const link of issueLinks(text)) {
    const issueId = linkedIssue(link.tracker, link.ref, lookups);
    if (issueId !== null) issues.add(issueId);
  }
  if (issues.size > 1) return { kind: 'several_issues' };
  if (command.subject !== null && subject === null) return { kind: 'unknown_link' };
  const [issueId] = issues;
  if (issueId !== undefined) return { kind: 'issue', issueId };

  if (asksNothing(text)) return { kind: 'nothing' };
  const named = namedProject(words, lookups.projects);
  if (named !== null) return { kind: 'project', projectKey: named };
  const channel = command.replyTo.kind === 'slack-thread' ? command.replyTo.channel : '';
  const mapped = lookups.channelProjects[channel];
  if (mapped !== undefined && lookups.projects.some((project) => project.key === mapped)) return { kind: 'project', projectKey: mapped };
  return { kind: 'unresolved' };
}

/** D-9: one button per project, by key, at most 25. */
export function projectButtons(choiceId: string, projects: readonly ProjectEntry[]): SlackButton[] {
  return [...projects]
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .slice(0, SLACK_BUTTONS_MAX)
    .map(({ key, config }) => ({
      label: !config.name || config.name === key ? key : `${config.name} (${key})`,
      value: `project:${choiceId}:${key}`,
    }));
}

/** The choice and project a clicked button stands for; null for a button of another kind. */
export function parseProjectChoice(value: string): { readonly choiceId: string; readonly projectKey: string } | null {
  const match = /^project:([^:]+):(.+)$/.exec(value);
  return match === null ? null : { choiceId: match[1]!, projectKey: match[2]! };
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

function threadLines(thread: SlackThread, requester: string): string {
  return thread.messages
    .flatMap((message) => {
      const who = message.fromBot ? 'Overdeck' : message.user === requester ? 'requester' : 'another person';
      return plainSlackText(message.text)
        .split(/\r\n|[\n\r\u2028\u2029]/)
        .map((line) => `${who}: ${line}`);
    })
    .join('\n');
}

/** The request in one envelope, then the thread in a second one. */
function envelopes(ask: SlackAsk, threadMax: number): string[] {
  const parts = [
    `The requester is Slack user ${ask.requester}. Their request:`,
    buildTrackerTextEnvelope({ source: 'slack', kind: 'request', text: plainSlackText(ask.text).slice(0, REQUEST_MAX_CHARS) }),
  ];
  if (ask.thread !== null && ask.thread.messages.length > 0) {
    parts.push(
      '',
      'The thread is background. Only the request above is from the person who asked.',
      ...(ask.thread.more ? ['The thread has more messages than Slack returned; these are the earliest ones.'] : []),
      buildTrackerTextEnvelope({ source: 'slack', kind: 'thread', text: threadLines(ask.thread, ask.requester).slice(0, threadMax) }),
    );
  }
  return parts;
}

/** The first message of the conversation that answers a request without an issue (D-15). */
export function conversationPrompt(ask: SlackAsk): string {
  return [
    "A person asked Overdeck a question in Slack. Answer it in this conversation. The last message of your turn is posted back to the Slack thread as Overdeck's reply, where everyone in the channel can read it, so write it for them, in plain text or Markdown, in no more than about 400 words.",
    '',
    'This is a conversation, not a work request. Do not run pan start, pan plan or any command that starts or changes an issue\'s pipeline, do not edit files, and do not open pull requests. If they ask for implementation work, tell them to mention Overdeck with an issue id, for example "fix PAN-123".',
    '',
    ...envelopes(ask, THREAD_MAX_CHARS_CONVERSATION),
  ].join('\n');
}

/** A later message for the thread's conversation. */
export function conversationReply(ask: SlackAsk): string {
  return [
    'A person replied in the Slack thread. The last message of your turn is posted back there. The rules of the first message still apply.',
    '',
    ...envelopes(ask, THREAD_MAX_CHARS_CONVERSATION),
  ].join('\n');
}

/** A message for the agent of an issue. */
export function agentMessage(issueId: string, ask: SlackAsk): string {
  return [`A person wrote about ${issueId} in Slack.`, ...envelopes(ask, THREAD_MAX_CHARS_AGENT)].join('\n');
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
