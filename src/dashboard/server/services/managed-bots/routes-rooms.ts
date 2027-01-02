/**
 * PAN-8194 WI-3: the four kinds of places that a named bot answers in, each behind the same few calls. `routes-reply.ts` decides what
 * goes out and when. See docs/managed-bots/routes.md.
 *
 * Every post has an id and a mark that come from its row in the delivery list, so an unsure one can be looked for. Slack has
 * neither ids nor hidden text, so the mark stands in the post. Google Chat makes no second post with the same id. Overdeck itself
 * makes none in Telegram, Discord, Feishu, Lark and Messages (`messengers-door.ts`). GitHub keeps the mark in a hidden comment. Linear takes an id for an activity. Whichever bot answers, the service shows Overdeck's own account
 * there; the first line of an answer names the bot.
 *
 * Here the words are cleaned: no secret goes out, and nobody is notified by a name in an answer.
 */
import { createHash } from 'node:crypto';

import type { ManagedBotItemThreadDoor, ManagedBotRouteProvider } from '@overdeck/contracts';

import { createIssueComment, createReviewNotes, deleteIssueComment, deleteReviewComment, GitHubIssueApiError, type GitHubReviewNote, hasBotPost, replyToReviewComment } from '../../../../lib/github-issue-comments.js';
import { redactMessageText, redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { chatRoomsOf, type ChatRoomFileSent, type ChatRoomSent } from '../chat-rooms.js';
import type { ChatStatusPost } from '../chat-status-line.js';
import { safeGoogleChatText } from '../google-chat-text.js';
import { isTextName } from '../google-chat-file-text.js';
import type { IntegrationTokens } from '../integration-tokens.js';
import { createLinearAgentApi, LinearApiError, type LinearAgentApi } from '../linear-agent-api.js';
import { safeAnswer } from '../slack-request.js';
import { safeLarkText } from './localchat-lark-text.js';
import { safeDiscordText } from './messengers-discord-text.js';
import { safeTelegramText } from './messengers-telegram-text.js';

/** Where an answer goes on GitHub: under the issue or pull request, or into one discussion of its review. */
export interface GitHubRoom {
  readonly installationId: string;
  /** `owner/name`, lower case. */
  readonly repository: string;
  readonly number: number;
  /** The comment that opened the discussion of a line. */
  readonly discussion: number | null;
}

/** `owner/name#42`, or `owner/name#42/r<comment>`. */
export const gitHubRoomKey = ({ repository, number, discussion }: GitHubRoom): string => `${repository}#${number}${discussion === null ? '' : `/r${discussion}`}`;

export function gitHubRoomOf(installationId: string, key: string): GitHubRoom | null {
  const match = /^([^#\s]+\/[^#\s]+)#(\d+)(?:\/r(\d+))?$/.exec(key);
  return match && { installationId, repository: match[1]!, number: Number(match[2]), discussion: match[3] === undefined ? null : Number(match[3]) };
}

export interface RoutePlaceRef {
  readonly installationId: string;
  readonly roomKey: string;
}

export interface RoutePost {
  /** The same for every try. */
  readonly id: string;
  readonly mark: string;
  /** The line above an answer, in Markdown; null for a sentence of Overdeck. */
  readonly title: string | null;
  readonly body: string;
}

export interface RouteFile {
  readonly id: string;
  readonly mark: string;
  readonly title: string;
  readonly name: string;
  readonly bytes: Buffer;
}

export interface RouteRoomPort {
  send(at: RoutePlaceRef, post: RoutePost): Promise<ChatRoomSent>;
  sendFile(at: RoutePlaceRef, file: RouteFile): Promise<ChatRoomFileSent>;
  /** Notes on the lines of a commit. Null: there are none in this service. */
  readonly sendNotes: ((at: RoutePlaceRef, commit: string, post: RoutePost, notes: readonly GitHubReviewNote[]) => Promise<ChatRoomSent>) | null;
  /** Whether the post stands there. Rejects when nobody can tell. Null: a post with the same id is never made twice. */
  readonly holds: ((at: RoutePlaceRef, post: Pick<RoutePost, 'id' | 'mark'>, kind: 'text' | 'file' | 'notes', sinceMs: number) => Promise<boolean>) | null;
  /** The words without secrets and without anything that notifies people. */
  safe(text: string): string;
}

/** GitHub takes 65,536 characters. */
const GITHUB_MAX_CHARS = 60_000;
const LINEAR_MAX_CHARS = 60_000;
const CUT = '\n\n(The rest was cut.)';
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - CUT.length).replace(/[\uD800-\uDBFF]$/, '')}${CUT}`);

/** Code stays as it is, because GitHub notifies nobody from there. */
export const safeGitHubText = (text: string): string =>
  cut(redactSensitiveText(text).split(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/).map((part, index) => (index % 2 === 1 ? part : part.replace(/(^|[^\w`])@(?=[\w-])/g, '$1@\u200b'))).join(''), GITHUB_MAX_CHARS);

const safeLinearText = (text: string): string => cut(redactSensitiveText(text), LINEAR_MAX_CHARS);

const withTitle = ({ title, body }: Pick<RoutePost, 'title' | 'body'>): string => (title === null ? body : `${title}\n\n${body}`);

/** A text file as a block of code, for a service that takes no files from Overdeck. Null: it is no text, or too long. */
function fileAsText({ name, bytes, title }: RouteFile): string | null {
  if (!isTextName(name)) return null;
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (content.includes('\0') || content.length > GITHUB_MAX_CHARS - 2_000) return null;
  const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${title}\n\n${fence}\n${content}${content.endsWith('\n') ? '' : '\n'}${fence}`;
}

const SAFE_OF: Readonly<Record<ManagedBotItemThreadDoor, (text: string) => string>> = {
  slack: safeAnswer, 'google-chat': safeGoogleChatText, telegram: safeTelegramText, discord: safeDiscordText, feishu: safeLarkText, lark: safeLarkText, imessage: redactMessageText,
};

function chatRoom(door: ManagedBotItemThreadDoor): RouteRoomPort | null {
  const rooms = chatRoomsOf(door);
  if (rooms === null) return null;
  const isMarked = rooms.holds !== null;
  return {
    send: ({ roomKey }, { id, mark, title, body }) => {
      const markdown = !isMarked ? withTitle({ title, body }) : title === null ? `${body} (${mark})` : `${title} (${mark})\n\n${body}`;
      return rooms.send(roomKey, { id, markdown });
    },
    sendFile: ({ roomKey }, { id, mark, title, name, bytes }) => rooms.sendFile(roomKey, { id, name, bytes, words: `${title.replace(/[*`]/g, '')}${isMarked ? ` (${mark})` : ''}` }),
    sendNotes: null,
    holds: rooms.holds && (({ roomKey }, { mark }, _kind, sinceMs) => rooms.holds!(roomKey, mark, sinceMs)),
    safe: SAFE_OF[door],
  };
}

/** Marks what Overdeck wrote for a bot on GitHub. */
const gitHubMark = (mark: string): string => `<!-- overdeck-bot ${mark} -->`;

async function toGitHub({ installationId, roomKey }: RoutePlaceRef, post: (room: GitHubRoom, owner: string, repo: string) => Promise<unknown>): Promise<ChatRoomSent> {
  const room = gitHubRoomOf(installationId, roomKey);
  if (room === null) return 'refused';
  const [owner, repo] = room.repository.split('/') as [string, string];
  try {
    await post(room, owner, repo);
    return 'posted';
  } catch (error) {
    if (!(error instanceof GitHubIssueApiError)) return 'unsure';
    if (error.kind === 'transient') return error.status === 429 ? 'later' : 'unsure';
    return error.kind === 'not_found' ? 'gone' : 'refused';
  }
}

const comment = ({ discussion, number }: GitHubRoom, owner: string, repo: string, body: string): Promise<number> =>
  (discussion === null ? createIssueComment(owner, repo, number, body) : replyToReviewComment(owner, repo, number, discussion, body));

/** One text as the user's own GitHub App, outside the delivery list: a refusal, and an answer that the owner let through. */
export async function sayOnGitHub(room: GitHubRoom, text: string): Promise<void> {
  await sayText(room, text);
}

/** Gives the id of the comment. */
function sayText(room: GitHubRoom, text: string): Promise<number> {
  const [owner, repo] = room.repository.split('/') as [string, string];
  return comment(room, owner, repo, `${gitHubMark('text')}\n${safeGitHubText(text)}`);
}

/** How the line that a request waits is posted and deleted (PAN-8484). Its `ref` says which of the two kinds of comment it is. */
export function gitHubStatusPost(room: GitHubRoom): ChatStatusPost {
  const [owner, repo] = room.repository.split('/') as [string, string];
  return {
    post: async (text) => `${room.discussion === null ? 'issue' : 'review'}:${await sayText(room, text)}`,
    async remove(ref) {
      const [kind, id] = ref.split(':');
      await (kind === 'review' ? deleteReviewComment : deleteIssueComment)(owner, repo, Number(id));
    },
    // Without an answer nobody knows whether the comment stands there.
    mayRetry: (error) => error instanceof GitHubIssueApiError && error.status === 429,
  };
}

const gitHubRoom: RouteRoomPort = {
  send: (at, post) => toGitHub(at, (room, owner, repo) => comment(room, owner, repo, `${gitHubMark(post.mark)}\n${safeGitHubText(withTitle(post))}`)),
  async sendFile(at, file) {
    const text = fileAsText(file);
    return text === null ? 'refused' : toGitHub(at, (room, owner, repo) => comment(room, owner, repo, `${gitHubMark(file.mark)}\n${text}`));
  },
  sendNotes: (at, commit, post, notes) => toGitHub(at, ({ number }, owner, repo) =>
    createReviewNotes(owner, repo, number, commit, `${gitHubMark(post.mark)}\n${safeGitHubText(withTitle(post))}`, notes.map((note) => ({ ...note, body: safeGitHubText(note.body) })))),
  async holds({ installationId, roomKey }, { mark }, kind, sinceMs) {
    const room = gitHubRoomOf(installationId, roomKey);
    if (room === null) return false;
    const [owner, repo] = room.repository.split('/') as [string, string];
    return hasBotPost(owner, repo, room.number, kind === 'notes' ? 'review' : room.discussion === null ? 'issue' : 'discussion', mark, sinceMs);
  },
  safe: safeGitHubText,
};

/** Linear wants a UUID of version 4; this one is the same for every try. */
function activityId(id: string): string {
  const hex = createHash('sha256').update(id).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** `type`: a response ends the turn in Linear, a thought does not. */
function linearRoom(api: Pick<LinearAgentApi, 'postActivity' | 'hasActivity'>): RouteRoomPort {
  const post = async ({ installationId, roomKey }: RoutePlaceRef, id: string, type: 'thought' | 'response', body: string): Promise<ChatRoomSent> => {
    try {
      await api.postActivity(installationId, roomKey, { type, body }, activityId(id));
      return 'posted';
    } catch (error) {
      return error instanceof LinearApiError && error.code === 'graphql' ? 'refused' : 'unsure';
    }
  };
  return {
    send: (at, { id, title, body }) => post(at, id, title === null ? 'thought' : 'response', withTitle({ title, body: safeLinearText(body) })),
    async sendFile(at, file) {
      const text = fileAsText(file);
      return text === null ? 'refused' : post(at, file.id, 'thought', text);
    },
    sendNotes: null,
    holds: ({ installationId }, { id }) => api.hasActivity(installationId, activityId(id)),
    safe: safeLinearText,
  };
}

let linear: RouteRoomPort | null = null;

/** `anywhere-boot.ts` calls it once the sign-ins of the connected services are there. */
export function setLinearRouteRoom(tokens: Pick<IntegrationTokens, 'withToken'> | null): void {
  linear = tokens && linearRoom(createLinearAgentApi({ tokens }));
}

/** Null: the service is not connected now. */
export function routeRoomOf(provider: ManagedBotRouteProvider): RouteRoomPort | null {
  return provider === 'github' ? gitHubRoom : provider === 'linear' ? linear : chatRoom(provider);
}
