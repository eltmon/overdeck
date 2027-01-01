/**
 * PAN-8191 WI-1: sends an issue or a pull request to a managed bot. See docs/managed-bots/work.md.
 *
 * One request is one `managed_bot_work` row, and it ends in one of two places:
 *
 * - Work on the issue runs already: the request goes to that agent. Nothing starts. Only the operator can pass a text on this
 *   way, because that agent works outside the boundary of a bot; everybody else is told that work runs.
 * - Else the caller gets a side chat of their own with the bot, and the request is its first message. The chat files one job for
 *   the caller (`chats-binding.ts`), with their access and no more.
 *
 * Before anything is stored, the target needs one project and the bot needs to be able to work: `place` checks the access,
 * the bot, the project, the computer and the hold of the issue, and names the reason. `check` asks the same for every bot, so
 * a choice that is offered and a request that is sent cannot disagree.
 *
 * The text of the issue, the comments, the note and the files are data from outside, also when the operator typed them. They
 * are put between marker lines. None of them gives a right: what the bot may do is decided step by step in
 * `authority-effects.ts`.
 *
 * Without an issue of Overdeck behind the target the work is `investigate`: read and report.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  isManagedBotId,
  MANAGED_BOT_CHAT_MAX_FILES,
  MANAGED_BOT_CHAT_TITLE_MAX,
  MANAGED_BOT_WORK_COMMENTS_MAX,
  MANAGED_BOT_WORK_MAX_COMMENTS,
  MANAGED_BOT_WORK_NOTE_MAX,
  MANAGED_BOT_WORK_TARGET_MAX,
  type ManagedBotAvailability,
  type ManagedBotProfile,
  type ManagedBotWork,
  type ManagedBotWorkChoices,
} from '@overdeck/contracts';

import { getIssuePause, isAgentTroubled, issuePauseAgentId } from '../../../../lib/agents/agent-state.js';
import { sameGitOrigin } from '../../../../lib/anywhere/project-origin.js';
import { managedBotHabitsOf } from '../../../../lib/overdeck/managed-bot-habit-records.js';
import { getManagedBot, listManagedBots, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { insertManagedBotWork, managedBotWorkReplay, type ManagedBotWorkRecord, markManagedBotWorkSent, rerouteManagedBotWork } from '../../../../lib/overdeck/managed-bot-work-records.js';
import { buildTrackerTextEnvelope } from '../../../../lib/tracker/untrusted-text.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { deliverOnce, type MessageAgent, messageIssueAgent, runningAgentOf } from '../delegation-agents.js';
import { currentLinkedProjects } from '../linked-projects-sync.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { chatAnswer as answer, type ManagedBotChats, mayUseManagedBotProject } from './chats-binding.js';
import { defaultManagedBotDirectoryDeps, type ManagedBotAnswer, managedBotHostAvailability } from './identity-directory.js';
import { defaultManagedBotWorkSources, type ManagedBotWorkSources, type ManagedBotWorkText, type ManagedBotWorkUnresolved, type ResolvedManagedBotWork, resolveManagedBotWork } from './work-targets.js';

export interface ManagedBotWorkDispatchDeps {
  now: () => number;
  selfId: () => Promise<string>;
  sources: ManagedBotWorkSources;
  availability: (hostId: string) => Promise<ManagedBotAvailability>;
  /** The projects of a linked computer; null when it has not told them. */
  hostProjects: (hostId: string) => ReadonlyArray<{ readonly key: string; readonly gitOrigin: string | null }> | null;
  /** Why the issue is held, for the operator; null when it is not. */
  hold: (issueId: string) => string | null;
  runningAgent: (issueId: string) => Promise<string | null>;
  messageAgent: MessageAgent;
}

export interface ManagedBotWorkDispatch {
  /** `ManagedBotWorkInput`. */
  dispatch(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotWorkChoices`: which bots can take it, and why the others cannot. Writes nothing. */
  check(credential: DashboardCredential | null, query: URLSearchParams): Promise<ManagedBotAnswer>;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const BODY_SHOWN = 10_000;

const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot.');
const UNRESOLVED: Record<ManagedBotWorkUnresolved, ManagedBotAnswer> = {
  'unknown-target': answer(400, 'unknown-target', 'This is not the address of an issue, a pull request or a merge request, and no issue id.'),
  'row-without-issue': answer(409, 'row-without-issue', 'This row of the GitHub project does not name an issue. Turn it into an issue, or paste the address of the issue.'),
  'no-project': answer(409, 'no-project', 'No project of this Overdeck keeps this issue or this repository. Add the project first.'),
  'ambiguous-project': answer(409, 'ambiguous-project', 'More than one project fits. Choose the project of the issue in Overdeck first, then send it again.'),
  unreadable: answer(503, 'unreadable', 'Overdeck could not read this pull request now, so nothing started. Try again.'),
};
const HOST_AWAY: Record<Exclude<ManagedBotAvailability, 'available'>, ManagedBotAnswer> = {
  connecting: answer(409, 'host-unavailable', 'Overdeck is still connecting to the computer of this bot. Try again in a moment.'),
  unavailable: answer(409, 'host-unavailable', 'The computer of this bot cannot be reached now.'),
  'not-linked': answer(409, 'host-not-linked', 'The computer of this bot is not linked any more.'),
};
const BOT_PAUSED = answer(409, 'bot-paused', 'This bot is paused, so it takes no work. Resume it first.');
const BOT_ARCHIVED = answer(409, 'bot-archived', 'This bot is archived, so it takes no work.');
const NOT_ON_HOST = answer(409, 'project-not-on-host', 'The computer of this bot does not have this project, or the bot may not work on it there.');
const HOST_PROJECTS_UNKNOWN = answer(409, 'host-projects-unknown', 'The computer of this bot has not said yet which projects it has. Try again in a moment.');
const WORK_RUNS = answer(409, 'work-runs', 'An agent works on this issue already, and only the operator can write to it. Nothing was sent.');
const NO_FILES = answer(409, 'files-not-passed', 'An agent works on this issue already, and it cannot be given files here. Send the note without them.');
const NOT_DELIVERED = answer(503, 'not-delivered', 'The agent that works on this issue did not get your message. Send it again.');

const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isAnswer = (value: object): value is ManagedBotAnswer => 'status' in value && 'body' in value;

interface Request {
  readonly target: string;
  readonly note: string;
  readonly comments: readonly string[];
  readonly files: readonly unknown[];
  /** Undefined: the habits of the bot say it (PAN-8200). */
  readonly workers: boolean | undefined;
  readonly track: boolean | undefined;
  readonly operationId: string;
}

function requestFrom(body: unknown): Request | ManagedBotAnswer {
  const input = objectWith(body, ['target', 'note', 'comments', 'files', 'workers', 'track', 'operationId']);
  if (!input) return refusals.badRequest('work has only these fields: target, note, comments, files, workers, track, operationId');
  const { target, note = '', comments = [], files = [], workers, track, operationId } = input;
  if (typeof target !== 'string' || target.length > MANAGED_BOT_WORK_TARGET_MAX) return refusals.badRequest('target must be the address or the id of an issue or a pull request');
  if (typeof note !== 'string' || note.length > MANAGED_BOT_WORK_NOTE_MAX) return refusals.badRequest(`note can have at most ${MANAGED_BOT_WORK_NOTE_MAX} characters`);
  const isTexts = Array.isArray(comments) && comments.length <= MANAGED_BOT_WORK_MAX_COMMENTS && comments.every((text) => typeof text === 'string' && text.trim() !== '');
  if (!isTexts || comments.join('').length > MANAGED_BOT_WORK_COMMENTS_MAX) {
    return refusals.badRequest(`comments can hold at most ${MANAGED_BOT_WORK_MAX_COMMENTS} texts with ${MANAGED_BOT_WORK_COMMENTS_MAX} characters together`);
  }
  if (!Array.isArray(files) || files.length > MANAGED_BOT_CHAT_MAX_FILES) return refusals.badRequest(`files can hold at most ${MANAGED_BOT_CHAT_MAX_FILES} files`);
  if (![workers, track].every((choice) => choice === undefined || typeof choice === 'boolean')) return refusals.badRequest('workers and track must be true or false');
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
  return { target, note: note.trim(), comments: comments as string[], files, workers: workers as boolean | undefined, track: track as boolean | undefined, operationId };
}

export function managedBotWorkView(work: ManagedBotWorkRecord): ManagedBotWork {
  const { id, botId, target, projectKey, issueId, mode, route, chatId, agentId, workers, track, createdAtMs } = work;
  return { id, botId, target, projectKey, issueId, mode, route, chatId, agentId, workers, track, createdAt: new Date(createdAtMs).toISOString() };
}

/** What the bot or the agent is told. Only the first lines are Overdeck's. */
function messageFor(work: ManagedBotWorkRecord, request: Request, text: ManagedBotWorkText | null): string {
  const { target, issueId, mode, route } = work;
  const source = target.provider;
  const what = `${target.kind === 'issue' ? 'the issue' : source === 'gitlab' ? 'the merge request' : 'the pull request'} ${target.ref}`;
  const parts = [
    route === 'agent'
      ? `${what[0]!.toUpperCase()}${what.slice(1)} was sent to a bot, but you work on ${issueId} already, so it comes to you. Go on with your work and take it into account.`
      : `You were asked to work on ${what}${issueId !== null && issueId !== target.ref ? ` (${issueId})` : ''}.`,
    `${target.url === null ? '' : `Address: ${target.url}\n`}Work id: ${work.id}`,
  ];
  if (route === 'chat') {
    parts.push(mode === 'investigate'
      ? 'This is an investigation: read, and report in this chat what you found. No issue of Overdeck stands behind it, so change no code, and do not comment, approve or merge.'
      : `A change to code goes through ${issueId} and its review. Do not edit the project yourself: ask for the start of ${issueId} with start_bot_issue${work.workers ? ', and for workers with start_bot_workers' : ''}. The operator decides about it.${work.workers ? '' : ' The person wants no workers for this.'}`);
  }
  if (text) parts.push(buildTrackerTextEnvelope({ source, kind: `${target.kind}-text`, text: `${text.title}\n\n${text.body}`.trim().slice(0, BODY_SHOWN) }));
  else parts.push('Overdeck could not read its text now.');
  if (request.comments.length > 0) parts.push(buildTrackerTextEnvelope({ source, kind: 'selected-comments', text: request.comments.join('\n\n---\n\n') }));
  if (request.note !== '') parts.push(buildTrackerTextEnvelope({ source: 'overdeck', kind: 'note-of-the-requester', text: request.note }));
  return parts.join('\n\n');
}

export function dispatchManagedBotWork(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>,
  chats: Pick<ManagedBotChats, 'open' | 'addFile' | 'send'>,
  deps: ManagedBotWorkDispatchDeps = defaultManagedBotWorkDispatchDeps(),
): ManagedBotWorkDispatch {
  /** The person or the program that asks. The session of a bot asks another bot with a request of its job instead. */
  async function identify(credential: DashboardCredential | null): Promise<ManagedBotCaller | null> {
    const caller = await admission.identify({ via: 'credential', credential });
    return caller?.parentJobId === null ? caller : null;
  }

  /** The key the project has on the computer of the bot. The same key there can be another project. */
  async function projectAt(bot: ManagedBotProfile, projectKey: string): Promise<string | ManagedBotAnswer> {
    if (bot.hostId === await deps.selfId()) return projectKey;
    const there = deps.hostProjects(bot.hostId);
    if (there === null) return HOST_PROJECTS_UNKNOWN;
    const repositories = await deps.sources.repositoriesOf(projectKey);
    const same = there.filter(({ key, gitOrigin }) => bot.projects.includes(key) && repositories.some(({ host, repository }) => sameGitOrigin(`${host}/${repository}`, gitOrigin)));
    if (same.length > 1) return UNRESOLVED['ambiguous-project'];
    return same[0]?.key ?? NOT_ON_HOST;
  }

  function heldBy(caller: ManagedBotCaller, issueId: string): ManagedBotAnswer | null {
    const reason = deps.hold(issueId);
    if (reason === null) return null;
    // The reason is a note of the operator to themselves.
    return answer(409, 'issue-held', caller.own === null ? `${issueId} is held, so nothing started.` : `${issueId} is held, so nothing started: ${reason}`);
  }

  /** The project the bot works on for this target, or why it cannot. */
  async function place(caller: ManagedBotCaller, bot: ManagedBotProfile, work: ResolvedManagedBotWork): Promise<string | ManagedBotAnswer> {
    const projectKey = await projectAt(bot, work.projectKey);
    const mayUse = typeof projectKey === 'string' && mayUseManagedBotProject(caller, bot, projectKey, deps.now());
    // Before everything else: any other answer tells somebody without this right that the project is here.
    if (caller.own === null && !mayUse) return refusals.blocked('project-not-allowed');
    if (bot.status !== 'active') return bot.status === 'paused' ? BOT_PAUSED : BOT_ARCHIVED;
    const availability = await deps.availability(bot.hostId);
    if (availability !== 'available') return HOST_AWAY[availability];
    if (typeof projectKey !== 'string') return projectKey;
    if (!mayUse) return refusals.blocked('project-not-allowed');
    return (work.issueId === null ? null : heldBy(caller, work.issueId)) ?? projectKey;
  }

  /** Somebody who is not the operator must not learn here which projects there are. */
  const unresolvedFor = (caller: ManagedBotCaller, reason: ManagedBotWorkUnresolved): ManagedBotAnswer =>
    (caller.own === null && reason === 'no-project' ? refusals.blocked('project-not-allowed') : UNRESOLVED[reason]);

  const stored = (work: ManagedBotWorkRecord, replayed: boolean): ManagedBotAnswer => ({ status: replayed ? 200 : 202, body: { work: managedBotWorkView(work), replayed } });

  async function toAgent(work: ManagedBotWorkRecord, message: string): Promise<ManagedBotAnswer | null> {
    const result = await deliverOnce(deps.messageAgent, work.agentId!, message, { caller: 'managed-bot-work', dedupKey: work.id });
    return result === 'failed' ? NOT_DELIVERED : null;
  }

  /** The chat of this request. Each step can be repeated: the thread and the operation id are those of the work. */
  async function toChat(credential: DashboardCredential | null, work: ManagedBotWorkRecord, request: Request, message: string, title: string): Promise<string | ManagedBotAnswer> {
    const opened = await chats.open(credential, work.botId, { kind: 'side', title, project: work.projectKey, thread: `work:${work.id}` });
    if (opened.status >= 300) return opened;
    const { id } = (opened.body as { chat: { id: string } }).chat;
    const files: string[] = [];
    for (const file of request.files) {
      const kept = await chats.addFile(credential, id, file);
      if (kept.status !== 201) return kept;
      files.push((kept.body as { file: { id: string } }).file.id);
    }
    const sent = await chats.send(credential, id, { text: message, files, operationId: work.id });
    // Nobody else uses this id, so an earlier try has stored the message, with other markers in it.
    const isThere = sent.status < 300 || (sent.body as { code?: unknown }).code === 'operation-reused';
    return isThere ? id : sent;
  }

  return {
    async dispatch(credential, botId, body) {
      const caller = await identify(credential);
      if (!caller || !admission.rightsAt(caller, botId).includes('request')) return refusals.notAllowed;
      const bot = isManagedBotId(botId) && managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
      if (!bot) return UNKNOWN_BOT;
      const request = requestFrom(body);
      if (isAnswer(request)) return request;
      const operation = { id: request.operationId, fingerprint: sha256([caller.principal.kind, caller.principal.id, request.target, request.note, request.comments, request.files, request.workers ?? true, request.track ?? true]) };
      const before = managedBotWorkReplay({ botId, hostId: bot.hostId }, operation);
      if (before?.kind === 'operation-reused') return refusals.operationReused;
      if (before && before.work.sentAtMs !== null) return stored(before.work, true);

      const resolved = await resolveManagedBotWork(request.target, deps.sources);
      if ('unresolved' in resolved) return unresolvedFor(caller, resolved.unresolved);
      const projectKey = await place(caller, bot, resolved);
      if (typeof projectKey !== 'string') return projectKey;
      const { issueId, targetKey, mode, target } = resolved;
      // A chat of an earlier try stays. An agent that did not get the message and went away never will.
      const agentId = issueId === null || before?.work.agentId === null ? null : await deps.runningAgent(issueId);
      if (agentId !== null && caller.own === null) return WORK_RUNS;
      if (agentId !== null && request.files.length > 0) return NO_FILES;

      const habits = managedBotHabitsOf(botId);
      const text = await resolved.text();
      const outcome = insertManagedBotWork({
        id: `mbw_${randomBytes(16).toString('hex')}`, botId, hostId: bot.hostId, hostIsLocal: bot.hostId === await deps.selfId(), owner: caller.principal,
        targetKey, target, projectKey, issueId, mode, route: agentId === null ? 'chat' : 'agent', agentId, workers: request.workers ?? habits.delegation, track: request.track ?? habits.tracking,
      }, operation, deps.now());
      if (outcome.kind === 'operation-reused') return refusals.operationReused;
      const work = before && before.work.agentId !== agentId ? rerouteManagedBotWork(before.work.id, agentId) : outcome.work;
      const message = messageFor(work, request, text);
      const isToAgent = work.route === 'agent';
      const title = [target.ref, text?.title].filter(Boolean).join(' · ').slice(0, MANAGED_BOT_CHAT_TITLE_MAX);
      const done = isToAgent ? await toAgent(work, message) : await toChat(credential, work, request, message, title);
      if (done !== null && typeof done !== 'string') return done;
      return stored(markManagedBotWorkSent(work.id, done, deps.now()), outcome.replayed);
    },

    async check(credential, query) {
      const caller = await identify(credential);
      if (!caller) return refusals.notAllowed;
      const bots = listManagedBots().filter((bot) => admission.rightsAt(caller, bot.id).includes('request'));
      if (bots.length === 0 && caller.own === null) return refusals.notAllowed;
      const resolved = await resolveManagedBotWork(query.get('target') ?? '', deps.sources);
      if ('unresolved' in resolved) return unresolvedFor(caller, resolved.unresolved);
      const { issueId, mode, target } = resolved;
      const choices = await Promise.all(bots.filter(({ status }) => status !== 'archived').map(async (bot) => {
        const placed = await place(caller, bot, resolved);
        return { botId: bot.id, name: bot.name, hostId: bot.hostId, hostLabel: caller.own === null ? null : bot.hostLabel, refusal: typeof placed === 'string' ? null : placed.body as { code: string; error: string } };
      }));
      // Whoever may use the project at no bot is not told what is on it.
      const isTheirs = caller.own !== null || choices.some(({ refusal }) => refusal?.code !== 'project-not-allowed');
      if (!isTheirs) return refusals.blocked('project-not-allowed');
      const running = issueId !== null && await deps.runningAgent(issueId) !== null;
      return { status: 200, body: { target, issueId, mode, running, bots: choices } satisfies ManagedBotWorkChoices };
    },
  };
}

/** An operator pause, a state nobody can read, and an agent that failed too often. */
export function managedBotIssueHold(issueId: string): string | null {
  const pause = getIssuePause(issueId);
  if (pause.status === 'paused') return pause.pausedReason?.trim() || 'it is paused';
  if (pause.status === 'unknown') return 'the state of its agent cannot be read';
  return isAgentTroubled(issuePauseAgentId(issueId)) ? 'its agent failed too often and waits for you' : null;
}

export function defaultManagedBotWorkDispatchDeps(): ManagedBotWorkDispatchDeps {
  const { selfId, links, linkState } = defaultManagedBotDirectoryDeps();
  return {
    now: () => Date.now(),
    selfId,
    sources: defaultManagedBotWorkSources(),
    async availability(hostId) {
      const link = (await links()).find((candidate) => candidate.environmentId === hostId && candidate.revokedAt === null);
      return managedBotHostAvailability(hostId, await selfId(), link, linkState);
    },
    hostProjects: (hostId) => currentLinkedProjects()?.projectsFor(hostId) ?? null,
    hold: managedBotIssueHold,
    runningAgent: runningAgentOf,
    messageAgent: messageIssueAgent,
  };
}
