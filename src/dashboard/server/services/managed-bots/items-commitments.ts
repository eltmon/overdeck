/**
 * PAN-8190 WI-1: the items of the managed bots: what a bot promised, for whom, and what it hangs on. See docs/managed-bots/items.md.
 *
 * Every call asks who the caller is and what they may do at the bot now (`authority-admission.ts`):
 *
 * - The person an item is for, and the operator, read and change it. The session of a bot does so for the items its own job
 *   filed, and for those of a chat in which that person is alone: others in a chat could ask it what the items say.
 * - A reporting destination reads the state and the summary somebody wrote for it, and nothing else. It needs an access of
 *   its own at the bot, and loses the item with it. Only a person adds one, never the bot.
 * - Everybody else gets the answer for an item that does not exist.
 *
 * An item gives nobody a right. Whoever makes, holds or answers one is a requester; what the bot may do is still decided
 * step by step in `authority-effects.ts`.
 *
 * The state of an issue, a pull request, a worker or a thread is read from its own record each time and never stored here.
 * A link must belong to the project of the item, so that no item shows somebody the state of a project they may not use.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  canonicalPullRequestUrl,
  isConfiguredPullRequestRepo,
  isManagedBotId,
  MANAGED_BOT_ITEM_MAX_LINKS,
  MANAGED_BOT_ITEM_MAX_OPEN,
  MANAGED_BOT_ITEM_REF_MAX,
  MANAGED_BOT_ITEM_TEXT_MAX,
  MANAGED_BOT_ITEM_THREAD_DOORS,
  MANAGED_BOT_ITEM_TITLE_MAX,
  type ManagedBotItem,
  type ManagedBotItemDecision,
  type ManagedBotItemDependency,
  type ManagedBotItemDetail,
  type ManagedBotItemPullRequest,
  type ManagedBotItemSummary,
  type ManagedBotItemThreadDoor,
  type ManagedBotItemWorker,
  type ManagedBotPrincipal,
  type ManagedBotProfile,
  parsePullRequestRef,
  type PrChecksState,
  type PullRequestRepo,
  type PullRequestState,
} from '@overdeck/contracts';

import { getAgentState } from '../../../../lib/agents/agent-state-read.js';
import { isAlive, isConfirmedDead } from '../../../../lib/agents/liveness.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { resolveConversationPullRequestRepos } from '../../../../lib/overdeck/conversation-pull-request-commands.js';
import { managedBotAutomationLimit } from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { getManagedBotJob, liveManagedBotGrant, managedBotJobAccess, managedBotJobChain } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import { getAgentQuestion } from '../../../../lib/overdeck/agent-question-records.js';
import { getManagedBotChat, listManagedBotChatMembers, managedBotChatMembership, managedBotChatOfJob, type ManagedBotChatRecord } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { getManagedBotEffect } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import {
  addManagedBotItemLink,
  changeManagedBotItem,
  getManagedBotItem,
  insertManagedBotItem,
  listManagedBotItemDestinations,
  listManagedBotItemHistory,
  listManagedBotItemLinks,
  listManagedBotItems,
  listManagedBotItemsOfJob,
  type ManagedBotItemActor,
  type ManagedBotItemOutcome,
  type ManagedBotItemPatch,
  type ManagedBotItemPullRequestRef,
  type ManagedBotItemRecord,
  managedBotItemReplay,
  managedBotItemUndelivered,
  removeManagedBotItemDestination,
  setManagedBotItemDestination,
} from '../../../../lib/overdeck/managed-bot-item-records.js';
import { getManagedBot, managedBotMirrorOf, type ManagedBotOperation } from '../../../../lib/overdeck/managed-bot-records.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { chatThreadRequester, type ChatThreadRecord } from '../chat-threads.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { chatAnswer as answer, isSamePrincipal, mayUseManagedBotProject } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';

/** What this computer knows about a pull request now. */
export interface KnownPullRequest {
  readonly state: PullRequestState;
  readonly head: string | null;
  /** Null when nobody has read them. */
  readonly checks: PrChecksState | null;
}

/** The records the links of an item lead to. */
export interface ManagedBotItemSources {
  /** The derived state of an issue; null when it is not known. */
  issueState: (issueId: string) => Promise<string | null>;
  projectOfIssue: (issueId: string) => string | null;
  repositoriesOf: (projectKey: string) => Promise<readonly PullRequestRepo[]>;
  pullRequest: (repository: string, number: number) => KnownPullRequest | null;
  /** Null when there is no such agent or job. */
  worker: (ref: string) => Promise<ManagedBotItemWorker['status'] | null>;
  thread: (door: ManagedBotItemThreadDoor, key: string) => Promise<ChatThreadRecord | null>;
}

export interface ManagedBotItemsDeps {
  now: () => number;
  selfId: () => Promise<string>;
  sources: ManagedBotItemSources;
}

export interface ManagedBotItemAccess {
  readonly caller: ManagedBotCaller;
  readonly item: ManagedBotItemRecord;
  readonly bot: ManagedBotProfile;
}

export interface ManagedBotCommitments {
  /** What the caller may see, open ones first. */
  list(credential: DashboardCredential | null, query: URLSearchParams): Promise<ManagedBotAnswer>;
  read(credential: DashboardCredential | null, itemId: string): Promise<ManagedBotAnswer>;
  /** Files an item; the session of a bot calls its own bot `me`. The same event from outside gives the same item again. */
  create(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotItemChange`. */
  change(credential: DashboardCredential | null, itemId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** The item, when the caller may read all of it and has the right to change it (`items-resume.ts`). */
  open(credential: DashboardCredential | null, itemId: string): Promise<ManagedBotItemAccess | ManagedBotAnswer>;
  /** What is not over, so that the item cannot be done. */
  dependencies(item: ManagedBotItemRecord): Promise<readonly ManagedBotItemDependency[]>;
  /** What a change that was made answers. */
  saved<R extends ManagedBotAnswer>(access: ManagedBotItemAccess, outcome: ManagedBotItemOutcome<R>, status?: number): Promise<ManagedBotAnswer>;
}

const ITEMS_SHOWN = 300;
const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** From 8 characters on, printable, without a space. */
const EVENT = /^[\x21-\x7e]{1,200}$/;

/** The key of the side chat that is about one item. No other chat gets a key that begins like this. */
/** The key of a side chat about the item. There is a second one when somebody else was let into the first, and so on. */
export const managedBotItemThread = (itemId: string, nth: number): string => (nth === 1 ? `item:${itemId}` : `item:${itemId}:${nth}`);
const itemOfThread = (chat: ManagedBotChatRecord): string | null => (chat.threadKey.startsWith('item:') ? chat.threadKey.split(':')[1]! : null);
export const isManagedBotChatOfOne = (chatId: string): boolean => listManagedBotChatMembers(chatId).length === 1;

export const UNKNOWN_ITEM = answer(404, 'unknown-item', 'There is no such item.');
const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot.');
const NOT_IN_PROJECT = answer(409, 'link-not-in-project', 'This is not in the project of the item, so it was not linked.');
const TOO_MANY = answer(409, 'too-many-links', `An item can have ${MANAGED_BOT_ITEM_MAX_LINKS} of these.`);
const TOO_MANY_ITEMS = answer(409, 'too-many-items', `This bot has ${MANAGED_BOT_ITEM_MAX_OPEN} open items for you already. Finish or cancel some first.`);
const ITEMS_OFF = answer(409, 'items-off', 'The operator switched off new items for this bot. Say in the chat what you will do instead.');
const NOT_IN_RULE = answer(403, 'not-in-rule', 'You work on a rule now, and its person did not let it write items. Say in your answer what should be written down.');
const LINK_STAYS = answer(403, 'link-stays', 'Only the operator can take away the issue or the pull request of an item, because it is done only when that is.');
const LOOKS_LIKE_A_CREDENTIAL = answer(400, 'looks-like-a-credential', 'This looks like it holds a password, a token or a key, so it was not saved.');

const isAnswer = (value: object): value is ManagedBotAnswer => 'status' in value && 'body' in value;
export const isManagedBotItemRefusal = isAnswer as (value: ManagedBotItemAccess | ManagedBotAnswer) => value is ManagedBotAnswer;

/** The text as it is stored, or the refusal. */
export function managedBotItemText(value: unknown, field: string, max: number): string | ManagedBotAnswer {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '' || text.length > max || text.includes('\0')) return refusals.badRequest(`${field} must be 1 to ${max} characters`);
  return redactSensitiveText(text) === text ? text : LOOKS_LIKE_A_CREDENTIAL;
}

export function managedBotItemOperation(value: unknown, caller: ManagedBotCaller, request: readonly unknown[]): ManagedBotOperation | null {
  if (typeof value !== 'string' || !OPERATION_ID.test(value)) return null;
  return { id: value, fingerprint: createHash('sha256').update(JSON.stringify([caller.principal.kind, caller.principal.id, caller.parentJobId !== null, ...request])).digest('hex') };
}
export const BAD_ITEM_OPERATION = refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');

export const managedBotItemActor = (caller: ManagedBotCaller): ManagedBotItemActor =>
  ({ principal: caller.principal, botId: caller.parentJobId === null ? null : getManagedBotJob(caller.parentJobId)?.botId ?? null });

export function commitmentsManagedBotItems(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>,
  deps: ManagedBotItemsDeps = defaultManagedBotItemsDeps(),
): ManagedBotCommitments {
  const { sources } = deps;

  /** Null for somebody nobody knows, and for the session of a bot whose job may do nothing now, or works for a caller from outside (PAN-8206). */
  async function identify(credential: DashboardCredential | null): Promise<ManagedBotCaller | null> {
    const caller = await admission.identify({ via: 'credential', credential });
    if (caller === null || caller.parentJobId === null) return caller;
    const access = managedBotJobAccess(caller.parentJobId, deps.now());
    return access.ok && access.job.mode === 'brokered' && access.job.principal.kind !== 'a2a' ? caller : null;
  }

  /** Whether the session of a bot works on a rule that does not let it write items (PAN-8192). */
  const isKeptFromItems = (caller: ManagedBotCaller): boolean =>
    caller.parentJobId !== null && managedBotAutomationLimit(caller.parentJobId)?.includes('items') === false;

  /** The chat of the job, when nobody but its owner is in it. */
  function privateChatOf(jobId: string): ManagedBotChatRecord | null {
    const chat = managedBotChatOfJob(jobId);
    return chat && isManagedBotChatOfOne(chat.id) ? chat : null;
  }

  /** How much of the item the caller may read now. */
  function reach(caller: ManagedBotCaller, item: ManagedBotItemRecord, bot: ManagedBotProfile): { detail: 'full' } | { detail: 'summary'; summary: string } | null {
    if (caller.parentJobId !== null) {
      const job = getManagedBotJob(caller.parentJobId);
      if (!job || job.botId !== item.assigneeBotId || job.projectKey !== item.projectKey) return null;
      const chat = privateChatOf(job.jobId);
      const isOwn = item.jobId === job.jobId || (chat !== null && (item.chatId === chat.id || itemOfThread(chat) === item.id));
      return isOwn && isSamePrincipal(job.principal, item.owner) ? { detail: 'full' } : null;
    }
    if (!admission.rightsAt(caller, item.botId).includes('view') || !mayUseManagedBotProject(caller, bot, item.projectKey, deps.now())) return null;
    if (caller.own !== null || isSamePrincipal(item.owner, caller.principal)) return { detail: 'full' };
    const reported = listManagedBotItemDestinations(item.id).find(({ principal }) => isSamePrincipal(principal, caller.principal));
    return reported ? { detail: 'summary', summary: reported.summary } : null;
  }

  function itemsOfJob(botId: string, jobId: string): ManagedBotItemRecord[] {
    const chat = privateChatOf(jobId);
    return listManagedBotItemsOfJob(botId, jobId, chat?.id ?? null, chat && itemOfThread(chat), ITEMS_SHOWN);
  }

  function accessOf(caller: ManagedBotCaller, item: ManagedBotItemRecord | null): (ManagedBotItemAccess & { reach: NonNullable<ReturnType<typeof reach>> }) | null {
    const bot = item && getManagedBot(item.botId);
    const reached = item && bot ? reach(caller, item, bot) : null;
    return item && bot && reached ? { caller, item, bot, reach: reached } : null;
  }

  async function pullRequestView(link: ManagedBotItemPullRequestRef): Promise<ManagedBotItemPullRequest> {
    const known = link.host === 'github.com' ? sources.pullRequest(link.repository, link.number) : null;
    const superseded = known !== null && known.head !== null && known.head !== link.head;
    return {
      repository: link.repository, number: link.number, url: link.url, head: link.head,
      state: known?.state ?? null, currentHead: known?.head ?? null, checks: superseded ? null : known?.checks ?? null, superseded,
    };
  }

  async function linksOf(item: ManagedBotItemRecord): Promise<{ issueState: string | null; pullRequest: ManagedBotItemPullRequest | null; workers: ManagedBotItemWorker[] }> {
    const [issueState, pullRequest, workers] = await Promise.all([
      item.issueId === null ? null : sources.issueState(item.issueId).catch(() => null),
      item.pullRequest === null ? null : pullRequestView(item.pullRequest),
      Promise.all(listManagedBotItemLinks(item.id, 'worker').map(async (ref): Promise<ManagedBotItemWorker> => ({ ref, status: await sources.worker(ref).catch(() => null) ?? 'unknown' }))),
    ]);
    return { issueState, pullRequest, workers };
  }

  /** The question or the step the item hangs on, while it is open. */
  function decisionOf({ decision }: ManagedBotItemRecord, isYours: boolean): ManagedBotItemDecision | null {
    if (decision === null) return null;
    if (decision.kind === 'effect') {
      const effect = getManagedBotEffect(decision.id);
      return effect && { kind: 'consent', id: effect.id, action: effect.action, expiresAt: effect.expiresAt, yours: isYours };
    }
    const question = getAgentQuestion(decision.id);
    if (!question) return null;
    const { id, title, context, choices, recommended, allowFreeAnswer } = question;
    return { kind: 'question', id, title, context, choices, recommended, allowFreeAnswer, yours: isYours };
  }

  function dependenciesOf(item: ManagedBotItemRecord, { issueState, pullRequest, workers }: Awaited<ReturnType<typeof linksOf>>): ManagedBotItemDependency[] {
    if (item.state === 'done' || item.state === 'canceled') return [];
    const live: ManagedBotItemDependency[] = [];
    if (item.decision) live.push({ kind: item.decision.kind === 'effect' ? 'consent' : 'question', ref: item.decision.id, state: 'waits for the operator' });
    if (item.issueId !== null && issueState !== 'closed' && issueState !== 'merged') live.push({ kind: 'issue', ref: item.issueId, state: issueState ?? 'not known now' });
    if (pullRequest) {
      const ref = `${pullRequest.repository}#${pullRequest.number}`;
      if (pullRequest.superseded) live.push({ kind: 'pull-request', ref, state: 'superseded by another commit' });
      else if (pullRequest.state === null) live.push({ kind: 'pull-request', ref, state: 'not known now' });
      else if (pullRequest.state === 'open') live.push({ kind: 'pull-request', ref, state: pullRequest.checks === null ? 'open' : `open, checks ${pullRequest.checks}` });
    }
    for (const { ref, status } of workers) if (status !== 'ended') live.push({ kind: 'worker', ref, state: status === 'running' ? 'running' : 'not known now' });
    return live;
  }

  function chatOf(caller: ManagedBotCaller, item: ManagedBotItemRecord): ManagedBotItem['chat'] {
    const chat = item.chatId === null ? null : getManagedBotChat(item.chatId);
    return chat && managedBotChatMembership(chat.id, caller.principal) ? { id: chat.id, title: chat.title ?? 'New chat' } : null;
  }

  async function view({ caller, item, bot, reach: reached }: ManagedBotItemAccess & { reach: NonNullable<ReturnType<typeof reach>> }): Promise<ManagedBotItem | ManagedBotItemSummary> {
    const updatedAt = new Date(item.updatedAtMs).toISOString();
    if (reached.detail === 'summary') {
      return { detail: 'summary', id: item.id, botId: bot.id, botName: bot.name, state: item.state, summary: reached.summary, updatedAt };
    }
    const links = await linksOf(item);
    const { issueState, pullRequest, workers } = links;
    const { wait } = item;
    return {
      detail: 'full', id: item.id, botId: bot.id, botName: bot.name, title: item.title, state: item.state, version: item.version, urgent: item.urgent,
      dueAt: item.dueAtMs === null ? null : new Date(item.dueAtMs).toISOString(), projectKey: item.projectKey,
      owner: item.owner, mine: isSamePrincipal(item.owner, caller.principal),
      assignee: item.assigneeBotId === null ? { kind: 'operator' } : { kind: 'bot', id: item.assigneeBotId, name: getManagedBot(item.assigneeBotId)?.name ?? 'A bot' },
      chat: chatOf(caller, item), thread: item.thread, event: item.event,
      issue: item.issueId === null ? null : { id: item.issueId, state: issueState }, pullRequest, workers,
      evidence: listManagedBotItemLinks(item.id, 'evidence'), destinations: listManagedBotItemDestinations(item.id),
      wait: wait && { reason: wait.reason, on: wait.on, since: wait.since, checkAt: wait.checkAt },
      decision: decisionOf(item, caller.own?.includes('approve') === true), dependencies: dependenciesOf(item, links), undelivered: managedBotItemUndelivered(item.id),
      createdAt: new Date(item.createdAtMs).toISOString(), updatedAt,
    };
  }

  async function saved(access: ManagedBotItemAccess, outcome: ManagedBotItemOutcome<ManagedBotAnswer>, status = 200): Promise<ManagedBotAnswer> {
    switch (outcome.kind) {
      case 'saved': {
        // Read again: what the caller may see can depend on what was just changed.
        const now = accessOf(access.caller, outcome.item);
        return { status: outcome.replayed ? 200 : status, body: { item: now && await view(now), replayed: outcome.replayed } };
      }
      case 'stale': return { status: 409, body: { code: 'stale-version', error: 'This item was changed since you looked. Look again.', version: outcome.version } };
      case 'operation-reused': return refusals.operationReused;
      case 'too-many': return TOO_MANY;
      case 'unknown': return UNKNOWN_ITEM;
      case 'refused': return outcome.refusal;
    }
  }

  async function open(credential: DashboardCredential | null, itemId: string): Promise<ManagedBotItemAccess | ManagedBotAnswer> {
    const caller = await identify(credential);
    const access = caller && accessOf(caller, getManagedBotItem(itemId));
    if (!access) return UNKNOWN_ITEM;
    if (isKeptFromItems(access.caller)) return NOT_IN_RULE;
    return access.reach.detail === 'full' && admission.rightsAt(access.caller, access.item.botId).includes('request') ? access : refusals.notAllowed;
  }

  /** The due time; null for none. */
  function dueFrom(value: unknown): number | null | ManagedBotAnswer {
    if (value === null || value === undefined) return null;
    const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    return Number.isFinite(at) ? at : refusals.badRequest('dueAt must be a time such as 2027-01-31T12:00:00Z');
  }

  function issueFrom(value: unknown, projectKey: string | null): string | null | ManagedBotAnswer {
    if (value === null || value === undefined) return null;
    const issueId = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (!ISSUE_ID.test(issueId)) return refusals.badRequest('issue must be the id of an issue, such as PAN-12');
    return projectKey !== null && sources.projectOfIssue(issueId) === projectKey ? issueId : NOT_IN_PROJECT;
  }

  /** The pull request at one commit: the one the caller names, or the one it has now. */
  async function pullRequestFrom(value: unknown, projectKey: string | null): Promise<ManagedBotItemPullRequestRef | null | ManagedBotAnswer> {
    if (value === null || value === undefined) return null;
    const input = objectWith(value, ['ref', 'head']);
    const { ref, head } = input ?? {};
    if (typeof ref !== 'string' || (head !== undefined && (typeof head !== 'string' || !COMMIT.test(head)))) {
      return refusals.badRequest('pullRequest has these fields: ref (an address or #12) and head (a full commit id)');
    }
    const repos = projectKey === null ? [] : await sources.repositoriesOf(projectKey);
    const parsed = parsePullRequestRef(ref, repos[0]);
    if (!parsed || !isConfiguredPullRequestRepo(parsed, repos)) return NOT_IN_PROJECT;
    const { host, repository, number, forge } = parsed;
    const commit = head ?? (forge === 'github' ? sources.pullRequest(repository, number)?.head : null);
    if (!commit) return answer(409, 'unknown-head', 'Overdeck does not know this pull request yet. Name the commit as well.');
    return { host, repository, number, url: canonicalPullRequestUrl(parsed, forge), head: commit };
  }

  /** The thread, when it is known here and the caller started its last work, or is the operator. */
  async function threadFrom(value: unknown, caller: ManagedBotCaller): Promise<ManagedBotItemRecord['thread'] | ManagedBotAnswer> {
    if (value === null || value === undefined) return null;
    const { door, key } = objectWith(value, ['door', 'key']) ?? {};
    const known = MANAGED_BOT_ITEM_THREAD_DOORS.find((name) => name === door);
    if (!known || typeof key !== 'string' || key === '' || key.length > MANAGED_BOT_ITEM_REF_MAX) return refusals.badRequest(`thread has these fields: door (${MANAGED_BOT_ITEM_THREAD_DOORS.join(' or ')}) and key`);
    const record = await sources.thread(known, key);
    const isTheirs = record !== null && (caller.own !== null || (caller.principal.kind === 'chat' && caller.principal.id === chatThreadRequester(known, record)));
    return isTheirs ? { door: known, key } : answer(409, 'unknown-thread', 'Overdeck does not know this thread, or it is not yours.');
  }

  /** The chat and the project of a new item. A session has those of its job. */
  function placeFor(caller: ManagedBotCaller, bot: ManagedBotProfile, input: Record<string, unknown>): { chatId: string | null; jobId: string | null; projectKey: string | null } | ManagedBotAnswer {
    const { chat: chatId = null, project } = input;
    if (caller.parentJobId !== null) {
      if (chatId !== null || project !== undefined) return refusals.badRequest('the chat and the project of your items are those you work in; leave them out');
      const job = getManagedBotJob(caller.parentJobId)!;
      return { chatId: managedBotChatOfJob(job.jobId)?.id ?? null, jobId: job.jobId, projectKey: job.projectKey };
    }
    const chat = typeof chatId === 'string' ? getManagedBotChat(chatId) : null;
    if (chatId !== null && (!chat || chat.botId !== bot.id || !isSamePrincipal(chat.owner, caller.principal))) return answer(409, 'unknown-chat', 'You have no such chat with this bot.');
    const projectKey = project === undefined ? chat?.projectKey ?? null : project;
    if (projectKey !== null && (typeof projectKey !== 'string' || !bot.projects.includes(projectKey) || !mayUseManagedBotProject(caller, bot, projectKey, deps.now()))) return refusals.blocked('project-not-allowed');
    if (chat && chat.projectKey !== projectKey) return refusals.badRequest('the item and its chat must have the same project');
    return { chatId: chat?.id ?? null, jobId: null, projectKey };
  }

  /** The fields that `create` and `edit` share, as far as `input` names them. */
  async function fieldsFrom(input: Record<string, unknown>, projectKey: string | null): Promise<ManagedBotItemPatch | ManagedBotAnswer> {
    const patch: { -readonly [K in keyof ManagedBotItemPatch]: ManagedBotItemPatch[K] } = {};
    if ('title' in input) {
      const title = managedBotItemText(input['title'], 'title', MANAGED_BOT_ITEM_TITLE_MAX);
      if (typeof title !== 'string') return title;
      patch.title = title;
    }
    if ('urgent' in input) {
      if (typeof input['urgent'] !== 'boolean') return refusals.badRequest('urgent must be true or false');
      patch.urgent = input['urgent'];
    }
    if ('dueAt' in input) {
      const due = dueFrom(input['dueAt']);
      if (due !== null && typeof due !== 'number') return due;
      patch.dueAtMs = due;
    }
    if ('issue' in input) {
      const issue = issueFrom(input['issue'], projectKey);
      if (issue !== null && typeof issue !== 'string') return issue;
      patch.issueId = issue;
    }
    if ('pullRequest' in input) {
      const pullRequest = await pullRequestFrom(input['pullRequest'], projectKey);
      if (pullRequest !== null && isAnswer(pullRequest)) return pullRequest;
      patch.pullRequest = pullRequest;
    }
    return patch;
  }

  /** Whether the caller may name this worker: the operator any, everybody else only jobs that were filed for them. */
  function mayLinkWorker(caller: ManagedBotCaller, ref: string): boolean {
    if (caller.own !== null) return true;
    const job = getManagedBotJob(ref);
    if (!job) return false;
    return caller.parentJobId === null ? isSamePrincipal(job.principal, caller.principal) : managedBotJobChain(ref).slice(0, -1).some(({ jobId }) => jobId === caller.parentJobId);
  }

  return {
    open,
    saved,
    dependencies: async (item) => dependenciesOf(item, await linksOf(item)),

    async list(credential, query) {
      const caller = await identify(credential);
      if (!caller) return refusals.notAllowed;
      const bot = query.get('bot');
      const job = caller.parentJobId === null ? null : getManagedBotJob(caller.parentJobId);
      const found = job
        ? itemsOfJob(job.botId, job.jobId)
        : listManagedBotItems(caller.own === null ? caller.principal : null, ITEMS_SHOWN);
      const readable = found.filter((item) => bot === null || item.botId === bot || item.assigneeBotId === bot).flatMap((item) => accessOf(caller, item) ?? []);
      return { status: 200, body: { items: await Promise.all(readable.map(view)) } };
    },

    async read(credential, itemId) {
      const caller = await identify(credential);
      const access = caller && accessOf(caller, getManagedBotItem(itemId));
      if (!access) return UNKNOWN_ITEM;
      const history = access.reach.detail === 'full' ? listManagedBotItemHistory(itemId, (id) => getManagedBot(id)?.name ?? 'A bot') : [];
      return { status: 200, body: { item: await view(access), history } satisfies ManagedBotItemDetail };
    },

    async create(credential, target, body) {
      const caller = await identify(credential);
      const own = caller?.parentJobId == null ? null : getManagedBotJob(caller.parentJobId)!.botId;
      const botId = target === 'me' && own !== null ? own : target;
      const isOwnBot = own === null || own === botId;
      if (!caller || !isOwnBot || !admission.rightsAt(caller, botId).includes('request')) return refusals.notAllowed;
      // The items of a bot of another computer are there.
      const bot = isManagedBotId(botId) && managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
      if (!bot) return UNKNOWN_BOT;
      const input = objectWith(body, ['title', 'project', 'urgent', 'dueAt', 'chat', 'thread', 'event', 'issue', 'pullRequest', 'operationId']);
      if (!input) return refusals.badRequest('an item has only these fields: title, project, urgent, dueAt, chat, thread, event, issue, pullRequest, operationId');
      if (bot.status !== 'active') return refusals.blocked('bot-unavailable');
      if (bot.itemsOff) return ITEMS_OFF;
      if (isKeptFromItems(caller)) return NOT_IN_RULE;
      const operation = managedBotItemOperation(input['operationId'], caller, ['create', body]);
      if (!operation) return BAD_ITEM_OPERATION;
      const { event = null } = input;
      if (event !== null && (typeof event !== 'string' || !EVENT.test(event))) return refusals.badRequest('event must name one event, in 1 to 200 characters without spaces');
      const place = placeFor(caller, bot, input);
      if (isAnswer(place)) return place;
      const thread = await threadFrom(input['thread'], caller);
      if (thread !== null && isAnswer(thread)) return thread;
      const fields = await fieldsFrom({ ...input, title: input['title'] }, place.projectKey);
      if (isAnswer(fields)) return fields;
      const outcome = insertManagedBotItem({
        id: `mbi_${randomBytes(16).toString('hex')}`, botId, hostId: bot.hostId, hostIsLocal: bot.hostId === await deps.selfId(),
        title: fields.title!, urgent: fields.urgent ?? false, dueAtMs: fields.dueAtMs ?? null, issueId: fields.issueId ?? null, pullRequest: fields.pullRequest ?? null,
        ...place, thread, event, owner: caller.principal, installation: caller.installation, source: caller.source,
      }, managedBotItemActor(caller), operation, deps.now());
      if (outcome.kind === 'too-many') return TOO_MANY_ITEMS;
      return outcome.kind === 'saved' ? saved({ caller, bot, item: outcome.item }, outcome, 201) : refusals.operationReused;
    },

    async change(credential, itemId, body) {
      const access = await open(credential, itemId);
      if (isManagedBotItemRefusal(access)) return access;
      const { caller, item } = access;
      const input = objectWith(body, ['action', 'version', 'operationId', 'title', 'urgent', 'dueAt', 'issue', 'pullRequest', 'text', 'worker', 'evidence', 'principal', 'summary']);
      if (!input) return refusals.badRequest('this is not a change of an item');
      const { action, version, operationId } = input;
      const operation = managedBotItemOperation(operationId, caller, [itemId, body]);
      if (!operation) return BAD_ITEM_OPERATION;
      const replay = managedBotItemReplay(item, operation);
      if (replay) return saved(access, replay);
      const by = managedBotItemActor(caller);
      if (action === 'comment') {
        const text = managedBotItemText(input['text'], 'text', MANAGED_BOT_ITEM_TEXT_MAX);
        if (typeof text !== 'string') return text;
        return saved(access, changeManagedBotItem(itemId, null, by, operation, deps.now(), () => ({ action, text })));
      }
      if (!Number.isSafeInteger(version)) return refusals.badRequest('version must be the version of the item you looked at');
      const write = (decide: Parameters<typeof changeManagedBotItem<ManagedBotAnswer>>[5]) => saved(access, changeManagedBotItem(itemId, version as number, by, operation, deps.now(), decide));

      switch (action) {
        case 'edit': {
          const { action: _action, version: _version, operationId: _operationId, ...named } = input;
          if (Object.keys(named).length === 0 || !objectWith(named, ['title', 'urgent', 'dueAt', 'issue', 'pullRequest'])) return refusals.badRequest('an edit names at least one of: title, urgent, dueAt, issue, pullRequest');
          const patch = await fieldsFrom(named, item.projectKey);
          if (isAnswer(patch)) return patch;
          return write((now) => {
            const drops = (patch.issueId !== undefined && now.issueId !== null && patch.issueId !== now.issueId)
              || (patch.pullRequest !== undefined && now.pullRequest !== null && patch.pullRequest?.url !== now.pullRequest.url);
            return drops && !isPersonCredential(credential) ? { refusal: LINK_STAYS } : { action, patch };
          });
        }
        case 'link': {
          const { worker, evidence } = input;
          if ((worker === undefined) === (evidence === undefined)) return refusals.badRequest('a link names one worker or one piece of evidence');
          const ref = managedBotItemText(worker ?? evidence, worker === undefined ? 'evidence' : 'worker', MANAGED_BOT_ITEM_REF_MAX);
          if (typeof ref !== 'string') return ref;
          if (worker !== undefined && (!mayLinkWorker(caller, ref) || await sources.worker(ref) === null)) return answer(409, 'unknown-worker', 'Overdeck does not know this worker, or it is not yours.');
          return write(() => (addManagedBotItemLink(itemId, worker === undefined ? 'evidence' : 'worker', ref, deps.now()) ? { action, text: ref } : 'too-many'));
        }
        case 'share': case 'unshare': {
          // What a bot reads could ask it to tell somebody else, so only a person decides who reads along.
          if (caller.parentJobId !== null) return refusals.notAllowed;
          const who = objectWith(input['principal'], ['kind', 'id']) as Pick<ManagedBotPrincipal, 'kind' | 'id'> | null;
          if (!who || typeof who.kind !== 'string' || typeof who.id !== 'string') return refusals.badRequest('principal must name one person, bot or computer: { kind, id }');
          if (action === 'unshare') {
            return write(() => {
              removeManagedBotItemDestination(itemId, who);
              return { action };
            });
          }
          const summary = managedBotItemText(input['summary'], 'summary', MANAGED_BOT_ITEM_TEXT_MAX);
          if (typeof summary !== 'string') return summary;
          return write(() => {
            // Being named here gives nobody access to the bot. Only the operator does that.
            const grant = liveManagedBotGrant(item.botId, who, deps.now());
            const covers = grant?.rights.includes('view') && (item.projectKey === null || grant.projects === null || grant.projects.includes(item.projectKey));
            if (!grant || !covers) return { refusal: answer(409, 'no-access', 'They cannot use this bot on this project yet. The operator has to allow it first.') };
            return setManagedBotItemDestination(itemId, grant.principal, summary, deps.now()) ? { action } : 'too-many';
          });
        }
        default: return refusals.badRequest('action must be edit, comment, link, share or unshare');
      }
    },
  };
}

/** The work state of a job of a bot or of an agent, from their own records. */
async function defaultWorker(ref: string): Promise<ManagedBotItemWorker['status'] | null> {
  const job = getManagedBotJob(ref);
  if (job) return job.status === 'queued' || job.status === 'running' ? 'running' : 'ended';
  if (getAgentState(ref) === null) return null;
  const verdict = await isAlive(ref);
  if (verdict.alive) return 'running';
  return isConfirmedDead(verdict) ? 'ended' : 'unknown';
}

export function defaultManagedBotItemsDeps(): ManagedBotItemsDeps {
  return {
    now: () => Date.now(),
    selfId: async () => (await ensureEnvironmentIdentity()).environmentId,
    sources: {
      async issueState(issueId) {
        const { getSharedIssueService } = await import('../issue-service-singleton.js');
        return getSharedIssueService().listDerivedStates().find((derived) => derived.issueId.toUpperCase() === issueId)?.state ?? null;
      },
      projectOfIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
      async repositoriesOf(projectKey) {
        const project = getProjectSync(projectKey);
        return project?.path ? (await resolveConversationPullRequestRepos({ cwd: project.path, projectKey })).repos : [];
      },
      pullRequest(repository, number) {
        const known = gitHubLocalState()?.pullRequest(repository, number)?.value;
        return known ? { state: known.state, head: known.headSha, checks: known.checksRead && !known.statusUnknown ? known.checks : null } : null;
      },
      worker: defaultWorker,
      async thread(door, key) {
        // A new store reads the file as it is now; the one of the service keeps its own copy.
        const store = door === 'slack' ? new (await import('../slack-threads.js')).SlackThreadStore() : new (await import('../google-chat-threads.js')).GoogleChatThreadStore();
        return store.get(key);
      },
    },
  };
}
