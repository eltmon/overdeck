/**
 * PAN-8192 WI-1: the rules that give a managed bot work at a time or for an event, without a person writing to it. See docs/managed-bots/automation.md.
 *
 * - The person a rule is for, and the operator, read and change it. The session of a bot reads, proposes and pauses rules for the
 *   person who is alone with it in its chat. Everybody else gets the answer for a rule that does not exist.
 * - Saving starts nothing. An edit makes a new version, and the rule stands still until the operator confirms that version from
 *   their own sign-in. The confirmation repeats a digest of everything the operator read: the rule, for whom it runs, and who reads
 *   its answers. Neither a chat text, nor a schedule, nor the CLI, nor an agent can stand in for it.
 * - A rule gives no right. A run works with the rights its person has then, and can do less than usual: only what the rule names
 *   (`managedBotAutomationLimit`).
 * - A rule belongs to the bot and the person. It names a chat and never a conversation, so it does not end with one.
 *
 * What starts a rule for an event is in `automation-events.ts`. What happens when its time comes is in `automation-runs.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  canonicalPullRequestUrl,
  isConfiguredPullRequestRepo,
  isManagedBotId,
  IssueState,
  MANAGED_BOT_RULE_ACTION_LABELS,
  MANAGED_BOT_RULE_ACTIONS,
  MANAGED_BOT_RULE_EVENTS,
  MANAGED_BOT_RULE_FILTER_MAX,
  MANAGED_BOT_RULE_INTERVAL_MAX,
  MANAGED_BOT_RULE_INTERVAL_MIN,
  MANAGED_BOT_RULE_MAX,
  MANAGED_BOT_RULE_NAME_MAX,
  MANAGED_BOT_RULE_TASK_MAX,
  MANAGED_BOT_ITEM_THREAD_DOORS,
  type ManagedBotPrincipal,
  type ManagedBotProfile,
  type ManagedBotRule,
  type ManagedBotRuleAction,
  type ManagedBotRuleDestination,
  type ManagedBotRuleDetail,
  type ManagedBotRuleEventSource,
  type ManagedBotRuleEventTrigger,
  type ManagedBotRuleFields,
  type ManagedBotRulePrecheck,
  type ManagedBotRulePreview,
  type ManagedBotRuleRoom,
  type ManagedBotRuleRun,
  type ManagedBotRuleTrigger,
  managedBotRuleWhen,
  parsePullRequestRef,
  PrChecksState,
  presetToCron,
  PullRequestState,
  type SchedulePreset,
} from '@overdeck/contracts';

import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { defaultScheduleTimeZone, nextRunAfter, nextRunsAfter, validateRecurrence } from '../../../../lib/overdeck/conversation-schedule-recurrence.js';
import { getManagedBotJob, managedBotJobAccess } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import {
  changeManagedBotRule,
  getManagedBotRule,
  getManagedBotRuleRun,
  insertManagedBotRule,
  listManagedBotRuleHistory,
  listManagedBotRuleRuns,
  listManagedBotRules,
  managedBotAutomationLimit,
  type ManagedBotRuleActor,
  managedBotRuleFields,
  type ManagedBotRuleOutcome,
  type ManagedBotRuleRecord,
  managedBotRuleReplay,
  type ManagedBotRuleRunRecord,
  managedBotUsdPerAnswer,
  moveManagedBotRuleDelivery,
  moveManagedBotRuleRun,
} from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { getManagedBotChat, listManagedBotChatMembers, listManagedBotChats, managedBotChatMembership, managedBotChatOfJob } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ChatRoomPort, chatRoomsOf } from '../chat-rooms.js';
import { ADDRESS } from './apps-google-parts.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { chatAnswer as answer, isSamePrincipal, mayUseManagedBotProject } from './chats-binding.js';
import { managedBotRuleRoom } from './automation-delivery.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import { BAD_ITEM_OPERATION, defaultManagedBotItemsDeps, isManagedBotChatOfOne, managedBotItemActor, managedBotItemOperation, managedBotItemText, type ManagedBotItemSources } from './items-commitments.js';
import { mayHave } from './items-resume.js';

export interface ManagedBotRulesDeps {
  now: () => number;
  selfId: () => Promise<string>;
  sources: Pick<ManagedBotItemSources, 'projectOfIssue' | 'repositoriesOf'>;
  /** What an answer of this bot has cost on average; null while nobody knows. */
  usdPerRun: (botId: string) => number | null;
  /** The zone of a rule that names none. */
  timeZone: () => string;
  /** A run waits (`automation-runs.ts`). */
  wake: () => void;
  /** Takes the message of a run back, or ends the turn that works on it (`chats-resume.ts`). */
  stopMessage: (messageId: string) => Promise<'stopped' | 'too-late' | 'failed'>;
  /** The threads of the connected chats. */
  rooms: (door: (typeof MANAGED_BOT_ITEM_THREAD_DOORS)[number]) => ChatRoomPort | null;
}

export interface ManagedBotRules {
  /** The rules the caller may see. */
  list(credential: DashboardCredential | null, query: URLSearchParams): Promise<ManagedBotAnswer>;
  read(credential: DashboardCredential | null, ruleId: string): Promise<ManagedBotAnswer>;
  /** The threads of connected chats the caller can choose for a rule. */
  listRooms(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  /** What saving this rule would make. Writes nothing. The session of a bot calls its own bot `me`. */
  preview(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** Saves a rule as a draft. */
  save(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotRuleChange`. */
  change(credential: DashboardCredential | null, ruleId: string, body: unknown): Promise<ManagedBotAnswer>;
}

const RULES_SHOWN = 300;
const RUNS_SHOWN = 30;
const HISTORY_SHOWN = 50;
const ROOMS_SHOWN = 30;
const FIRES_SHOWN = 3;
const WEEK_MS = 7 * 86_400_000;
const ONCE_MAX_MS = 366 * 86_400_000;
const ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/;
/** A moment without an offset means another one in each zone. */
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Logins, and the ids of people in a chat as `slack:U0123`. */
const ACTOR = /^[A-Za-z0-9][\w.:/@+-]{0,99}(?:\[bot\])?$/;
const BRANCH = /^[A-Za-z0-9_][\w./-]{0,199}\*?$/;
const INPUT_FIELDS = ['name', 'trigger', 'task', 'project', 'precheck', 'actions', 'destination'];

const UNKNOWN_RULE = answer(404, 'unknown-rule', 'There is no such rule.');
const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot.');
const TOO_MANY_RULES = answer(409, 'too-many-rules', `This bot has ${MANAGED_BOT_RULE_MAX} rules for you already. Remove one first.`);
const NO_ACCESS = answer(409, 'no-access', 'The person this rule is for may not use this bot on this project now.');
const NOT_ENABLED = answer(409, 'not-enabled', 'This rule is not switched on. The operator has to confirm it first.');
const OTHER_DIGEST = answer(409, 'other-digest', 'This is not the rule you looked at. Look again, then confirm it.');
const IN_A_RUN = answer(403, 'in-a-run', 'You work on a rule now. A rule cannot make or change rules.');
const SHARED_CHAT = answer(403, 'shared-chat', 'Other people read this chat, so you cannot see or change rules here. Tell the person to write to you alone.');

/** Why a run waits, was skipped or failed, for whoever reads the rule. */
const RUN_REASONS: Readonly<Record<string, string>> = {
  'rule-changed': 'The rule was changed, paused or removed before this run began.',
  'rule-stopped': 'The rule was changed, paused or removed before its answer was sent.',
  'bot-gone': 'The bot is archived.',
  'bot-unavailable': 'The bot is paused.',
  'budget-reached': 'The budget of the bot is used up. This starts after the reset, when that is within a day.',
  'budget-busy': 'The bot works on as much as its budget allows at once.',
  'budget-not-enforceable': 'The bot has a ceiling, and Overdeck cannot keep to it here: the bot runs on another computer, or its model has no known price.',
  'budget-stopped': 'The budget of the bot was used up in the middle of it.',
  'no-access': 'The person this rule is for may not use this bot on this project now.',
  'unknown-chat': 'The chat of this rule is not there any more.',
  'chat-closed': 'The chat of this rule is closed.',
  'other-project': 'The chat of this rule works on another project now.',
  'new-readers': 'Somebody came into the chat after the operator confirmed this rule, so nothing was sent there.',
  'head-moved': 'The pull request had another commit before this run began.',
  'older-head': 'This answer is about the commit of the event. The pull request has another one now.',
  'too-many-waiting': 'Too many messages wait in the chat.',
  'room-not-reached': 'The connected chat is not reached now.',
  'room-gone': 'Overdeck does not know this thread any more, or its chat is not connected.',
  'room-off': 'Work from this chat is switched off in the settings.',
  'room-not-theirs': 'The person this rule is for may not use Overdeck from this thread.',
  'room-other-project': 'The thread works on another project.',
  'room-refused': 'The chat did not take it. Overdeck may not write there any more.',
  'room-cannot-tell': 'The chat gave no answer, so nobody can tell whether it is there.',
  'gave-up': 'The chat did not take it in time.',
  'no-answer': 'The answer is not there any more.',
  'canceled': 'Somebody stopped it.',
  'cannot-tell': 'Nobody can tell whether the bot got it. Open the chat to send it again or to cancel it.',
};
const RUN_FAILED = 'The bot did not finish it. The chat shows why.';

const OPEN_RUN_STATES: readonly string[] = ['due', 'claimed', 'admitted'];
const UNKNOWN_RUN = answer(404, 'unknown-run', 'This rule has no such run.');
const RUN_OVER = answer(409, 'run-over', 'This run is over already, and its answer is sent or nobody can take it back.');

const isAnswer = (value: object): value is ManagedBotAnswer => 'status' in value && 'body' in value;
const isOneOf = <T extends string>(allowed: readonly T[], value: unknown): value is T => (allowed as readonly unknown[]).includes(value);
const invalid = (error: string): ManagedBotAnswer => answer(400, 'invalid-rule', error);

/** The next time of a rule after `afterMs`; null when none comes. */
export function nextManagedBotRuleFire(trigger: ManagedBotRuleTrigger, anchorMs: number, afterMs: number): number | null {
  switch (trigger.kind) {
    case 'once': return Date.parse(trigger.at) > afterMs ? Date.parse(trigger.at) : null;
    case 'interval': {
      const step = trigger.minutes * 60_000;
      return anchorMs + step * (Math.max(0, Math.floor((afterMs - anchorMs) / step)) + 1);
    }
    case 'event': return null;
    case 'cron': return nextRunAfter(trigger.cron, trigger.timeZone, new Date(afterMs))?.getTime() ?? null;
  }
}

/** The moment on the clock of `timeZone`, such as `Fri, Mar 12, 2027, 09:00 EST`. */
export function localManagedBotRuleTime(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  }).format(ms);
}

const audienceId = ({ kind, id }: Pick<ManagedBotPrincipal, 'kind' | 'id'>): string => `${kind}:${id}`;

export type ManagedBotRuleDestinationState =
  | { readonly ok: true; readonly label: string; readonly readers: readonly string[]; readonly audience: readonly string[] | null }
  | { readonly ok: false; readonly code: string };

/**
 * Whether a run of this rule may work and answer there now. It is asked when the rule is saved, when it is confirmed and before each
 * run. `confirmed` is who was in the chat when the operator confirmed it: nobody else may have come in since.
 */
export function managedBotRuleDestination(
  { destination, projectKey, botId, hostId, owner }: Pick<ManagedBotRuleRecord, 'destination' | 'projectKey' | 'botId' | 'hostId' | 'owner'>,
  confirmed: readonly string[] | null = null,
): ManagedBotRuleDestinationState {
  if (destination.kind === 'new') return { ok: true, label: 'A new chat for each run', readers: [owner.label], audience: null };
  if (destination.kind === 'home') {
    const home = listManagedBotChats(owner).find((chat) => chat.kind === 'home' && chat.botId === botId && chat.hostId === hostId && isSamePrincipal(chat.owner, owner));
    if (home && home.projectKey !== projectKey) return { ok: false, code: 'other-project' };
    return { ok: true, label: 'Home', readers: [owner.label], audience: null };
  }
  if (destination.kind === 'room') {
    const label = destination.label ?? 'a thread';
    return { ok: true, label: `A thread in ${label}`, readers: [`everybody who can read ${label}`], audience: null };
  }
  const chat = getManagedBotChat(destination.chat);
  // A chat of somebody else gets the answer of one that does not exist.
  if (!chat || chat.botId !== botId || !isSamePrincipal(chat.owner, owner)) return { ok: false, code: 'unknown-chat' };
  if (chat.closedAtMs !== null) return { ok: false, code: 'chat-closed' };
  if (chat.projectKey !== projectKey) return { ok: false, code: 'other-project' };
  const members = listManagedBotChatMembers(chat.id).map(({ principal }) => principal);
  const audience = members.map(audienceId).sort();
  if (confirmed !== null && audience.some((id) => !confirmed.includes(id))) return { ok: false, code: 'new-readers' };
  return { ok: true, label: chat.title ?? 'New chat', readers: members.map(({ label }) => label), audience };
}

const DESTINATION_ERRORS: Readonly<Record<string, string>> = {
  'unknown-chat': 'The person this rule is for has no such chat with this bot.',
  'chat-closed': 'This chat is closed.',
  'other-project': 'The rule and its chat must have the same project. Choose a new chat for each run, or the project of the chat.',
};
const badDestination = (code: string): ManagedBotAnswer => answer(400, 'destination-not-allowed', DESTINATION_ERRORS[code] ?? (code.startsWith('room-') ? RUN_REASONS[code] : undefined) ?? 'This destination is not allowed.');

/** Names one version of a rule, for whom it runs and who reads it. */
function digestOf(rule: ManagedBotRuleRecord, audience: readonly string[] | null): string {
  return createHash('sha256').update(JSON.stringify([rule.id, rule.version, rule.botId, rule.hostId, rule.owner.kind, rule.owner.id, managedBotRuleFields(rule), audience])).digest('hex');
}

function precheckText(precheck: ManagedBotRulePrecheck): string {
  const either = (words: readonly string[]): string => words.map((word) => `"${word}"`).join(' or ');
  switch (precheck.kind) {
    case 'issue': return `Only while ${precheck.issue} is ${either(precheck.states)}.`;
    case 'pull-request': return `Only while ${precheck.ref} is ${either(precheck.states)}${precheck.checks.length > 0 ? ` and its checks are ${either(precheck.checks)}` : ''}.`;
    case 'open-items': return 'Only while the bot has an open item for this person.';
  }
}

interface RuleAccess {
  readonly caller: ManagedBotCaller;
  readonly rule: ManagedBotRuleRecord;
  readonly bot: ManagedBotProfile;
}

export function rulesManagedBotAutomation(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>,
  deps: ManagedBotRulesDeps,
): ManagedBotRules {
  /** Null for somebody nobody knows, and for the session of a bot whose job may do nothing now, or works for a caller from outside. */
  async function identify(credential: DashboardCredential | null): Promise<ManagedBotCaller | null> {
    const caller = await admission.identify({ via: 'credential', credential });
    if (caller === null || caller.parentJobId === null) return caller;
    const access = managedBotJobAccess(caller.parentJobId, deps.now());
    return access.ok && access.job.mode === 'brokered' && access.job.principal.kind !== 'a2a' ? caller : null;
  }

  /** The chat of a session, when its person is alone in it. Others in a chat could ask the bot what the rules say. */
  function privateChatOf(caller: ManagedBotCaller): string | null {
    const chat = caller.parentJobId === null ? null : managedBotChatOfJob(caller.parentJobId);
    return chat && isManagedBotChatOfOne(chat.id) && isSamePrincipal(chat.owner, caller.principal) ? chat.id : null;
  }

  function accessOf(caller: ManagedBotCaller, rule: ManagedBotRuleRecord | null, right: 'view' | 'request'): RuleAccess | null {
    const bot = rule && getManagedBot(rule.botId);
    if (!rule || !bot || rule.state === 'removed') return null;
    if (caller.parentJobId !== null) {
      const job = getManagedBotJob(caller.parentJobId);
      const isIts = job !== null && job.botId === rule.botId && job.projectKey === rule.projectKey && isSamePrincipal(rule.owner, job.principal) && privateChatOf(caller) !== null;
      return isIts ? { caller, rule, bot } : null;
    }
    if (!admission.rightsAt(caller, rule.botId).includes(right) || !mayUseManagedBotProject(caller, bot, rule.projectKey, deps.now())) return null;
    return caller.own !== null || isSamePrincipal(rule.owner, caller.principal) ? { caller, rule, bot } : null;
  }

  function runView(run: ManagedBotRuleRunRecord, reader: ManagedBotCaller): ManagedBotRuleRun {
    return {
      id: run.id, ruleId: run.ruleId, ruleVersion: run.ruleVersion, cause: run.cause, subject: run.subject, state: run.state, code: run.code,
      reason: run.reason ?? (run.code === null ? null : RUN_REASONS[run.code] ?? (run.state === 'failed' ? RUN_FAILED : null)),
      dueAt: new Date(run.dueAtMs).toISOString(), updatedAt: new Date(run.updatedAtMs).toISOString(),
      chat: run.chatId !== null && reader.parentJobId === null && managedBotChatMembership(run.chatId, reader.principal) ? run.chatId : null,
      delivery: run.delivery === null ? null : {
        state: run.delivery, to: run.room?.label ?? 'a thread', reason: run.deliveryCode === null ? null : RUN_REASONS[run.deliveryCode] ?? null,
        nextAt: run.deliveryNextMs === null ? null : new Date(run.deliveryNextMs).toISOString(),
      },
    };
  }

  function view({ caller, rule, bot }: RuleAccess): ManagedBotRule {
    const [last] = listManagedBotRuleRuns(rule.id, 1);
    return {
      ...managedBotRuleFields(rule), id: rule.id, botId: rule.botId, botName: bot.name, state: rule.state, version: rule.version, approvedVersion: rule.approvedVersion,
      owner: rule.owner, mine: isSamePrincipal(rule.owner, caller.principal), proposedByBot: rule.proposedByBot,
      nextFireAt: rule.nextFireMs === null ? null : new Date(rule.nextFireMs).toISOString(), lastRun: last ? runView(last, caller) : null,
      createdAt: new Date(rule.createdAtMs).toISOString(), updatedAt: new Date(rule.updatedAtMs).toISOString(),
    };
  }

  function runsPerWeek(trigger: ManagedBotRuleTrigger, nowMs: number): number | null {
    if (trigger.kind === 'once' || trigger.kind === 'event') return null;
    if (trigger.kind === 'interval') return WEEK_MS / (trigger.minutes * 60_000);
    const runs = nextRunsAfter(trigger.cron, trigger.timeZone, new Date(nowMs), 700).map((at) => at.getTime());
    const inWeek = runs.filter((at) => at <= nowMs + WEEK_MS).length;
    if (inWeek > 0 || runs.length < 2) return inWeek;
    return WEEK_MS / (runs[1]! - runs[0]!);
  }

  function previewOf(rule: ManagedBotRuleFields, bot: ManagedBotProfile, destination: ManagedBotRuleDestinationState, digest: string | null, anchorMs: number | null): ManagedBotRulePreview {
    const nowMs = deps.now();
    const zone = rule.trigger.kind === 'cron' ? rule.trigger.timeZone : deps.timeZone();
    const nextFires: { at: string; local: string }[] = [];
    for (let at = nextManagedBotRuleFire(rule.trigger, anchorMs ?? nowMs, nowMs); at !== null && nextFires.length < FIRES_SHOWN; at = nextManagedBotRuleFire(rule.trigger, anchorMs ?? nowMs, at)) {
      nextFires.push({ at: new Date(at).toISOString(), local: localManagedBotRuleTime(at, zone) });
    }
    return {
      when: managedBotRuleWhen(rule.trigger), nextFires, precheck: rule.precheck && precheckText(rule.precheck),
      actions: ['Answer in its chat', ...rule.actions.map((action) => MANAGED_BOT_RULE_ACTION_LABELS[action])],
      destination: destination.ok ? { label: destination.label, readers: destination.readers } : { label: DESTINATION_ERRORS[destination.code] ?? 'This destination cannot be used now.', readers: [] },
      runtime: bot.runtime, cost: { runsPerWeek: runsPerWeek(rule.trigger, nowMs), usdPerRun: deps.usdPerRun(bot.id) }, digest,
    };
  }

  const isConfirmer = (credential: DashboardCredential | null, caller: ManagedBotCaller): boolean => isPersonCredential(credential) && caller.own?.includes('approve') === true;

  function detail(access: RuleAccess, credential: DashboardCredential | null): ManagedBotRuleDetail {
    const { caller, rule, bot } = access;
    const destination = managedBotRuleDestination(rule);
    return {
      rule: view(access),
      // Somebody who cannot confirm gets no digest, so that no agent can pass one on as if it had been read.
      preview: previewOf(rule, bot, destination, isConfirmer(credential, caller) && destination.ok ? digestOf(rule, destination.audience) : null, rule.anchorMs),
      runs: listManagedBotRuleRuns(rule.id, RUNS_SHOWN).map((run) => runView(run, caller)),
      history: listManagedBotRuleHistory(rule.id, HISTORY_SHOWN, (id) => getManagedBot(id)?.name ?? 'A bot'),
      mayConfirm: isConfirmer(credential, caller),
    };
  }

  function eventTriggerFrom(value: object): ManagedBotRuleEventTrigger | ManagedBotAnswer {
    const input = objectWith(value, ['kind', 'source', 'events', 'actors', 'branches']);
    const source = Object.keys(MANAGED_BOT_RULE_EVENTS).find((name): name is ManagedBotRuleEventSource => name === input?.['source']);
    if (!input || !source) return invalid('an event rule names `source` (github, webhook, chat, mail, calendar or app), `events`, `actors` and `branches`');
    const possible: readonly string[] = MANAGED_BOT_RULE_EVENTS[source];
    const { events = possible.length === 1 ? possible : [], actors = [], branches = [] } = input;
    const isList = (list: unknown, pattern: RegExp): list is string[] => Array.isArray(list) && list.length <= MANAGED_BOT_RULE_FILTER_MAX && list.every((entry) => typeof entry === 'string' && pattern.test(entry));
    if (!Array.isArray(events) || events.length === 0 || !events.every((event) => possible.includes(event as string))) return invalid(`events must name one or more of: ${possible.join(', ')}`);
    if (!isList(actors, source === 'mail' ? ADDRESS : ACTOR)) return invalid(`actors must be at most ${MANAGED_BOT_RULE_FILTER_MAX} ${source === 'mail' ? 'mail addresses, such as ada@example.com' : 'names, such as a GitHub login or slack:U0123'}`);
    // Anybody can write to a public repository, and a rule that says nothing about it should not run for them.
    // What reaches a connected account of the bot was chosen by its labels, calendars and events (PAN-8197).
    const isOwnAccount = source === 'mail' || source === 'calendar' || source === 'app';
    if (actors.length > 0 && isOwnAccount && source !== 'mail') return invalid('a rule for a calendar or an app names no actors');
    if (actors.length === 0 && source !== 'webhook' && !isOwnAccount) return invalid('name the people who can start this rule in `actors`');
    if (!isList(branches, BRANCH) || (source !== 'github' && source !== 'webhook' && branches.length > 0)) return invalid(`branches must be at most ${MANAGED_BOT_RULE_FILTER_MAX} names of branches, such as main or feature/*; only GitHub and a webhook have them`);
    return { kind: 'event', source, events: possible.filter((event) => events.includes(event)), actors: [...new Set(actors)], branches: [...new Set(branches)] };
  }

  function triggerFrom(value: unknown): ManagedBotRuleTrigger | ManagedBotAnswer {
    if (typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'event') return eventTriggerFrom(value);
    const input = objectWith(value, ['kind', 'at', 'minutes', 'cron', 'timeZone', 'time', 'day']);
    const { kind, at, minutes, cron, timeZone = deps.timeZone(), time, day, ...rest } = input ?? {};
    const nowMs = deps.now();
    const named = input ? Object.keys(input).sort().join(' ') : '';
    if (!input || Object.keys(rest).length > 0) return invalid('trigger must be an object with a kind and its fields');
    if (kind === 'once') {
      const ms = typeof at === 'string' && MOMENT.test(at) ? Date.parse(at) : Number.NaN;
      if (named !== 'at kind' || !(ms > nowMs && ms <= nowMs + ONCE_MAX_MS)) return invalid('a one-time rule names `at`: a moment in the next year, with its offset, such as 2027-01-31T09:00:00-05:00');
      return { kind, at: new Date(ms).toISOString() };
    }
    if (kind === 'interval') {
      if (named !== 'kind minutes' || !Number.isSafeInteger(minutes) || (minutes as number) < MANAGED_BOT_RULE_INTERVAL_MIN || (minutes as number) > MANAGED_BOT_RULE_INTERVAL_MAX) {
        return invalid(`an interval names \`minutes\`: ${MANAGED_BOT_RULE_INTERVAL_MIN} (an hour) to ${MANAGED_BOT_RULE_INTERVAL_MAX} (a week)`);
      }
      return { kind, minutes: minutes as number };
    }
    if (typeof timeZone !== 'string') return invalid('timeZone must be the name of a zone, such as America/New_York');
    let pattern: string;
    if (kind === 'cron') {
      if (typeof cron !== 'string' || time !== undefined || day !== undefined) return invalid('a cron names `cron`: minute, hour, day of month, month and day of week, such as 0 9 * * 1-5');
      pattern = cron.trim().replace(/\s+/g, ' ');
    } else if (kind === 'hourly' || kind === 'daily' || kind === 'weekdays' || kind === 'weekly') {
      try {
        pattern = presetToCron({ kind, time: typeof time === 'string' ? time : '', day: typeof day === 'string' ? day : '' } as SchedulePreset);
      } catch (error) {
        return invalid((error as Error).message);
      }
    } else return invalid('the kind of a trigger is once, interval, hourly, daily, weekdays, weekly, cron or event');
    const checked = validateRecurrence(pattern, timeZone, new Date(nowMs));
    return checked.ok ? { kind: 'cron', cron: pattern, timeZone } : invalid(checked.error);
  }

  async function precheckFrom(value: unknown, projectKey: string | null): Promise<ManagedBotRulePrecheck | null | ManagedBotAnswer> {
    if (value === null || value === undefined) return null;
    const input = objectWith(value, ['kind', 'issue', 'ref', 'states', 'checks']);
    const { kind, issue, ref, states, checks = [] } = input ?? {};
    if (kind === 'open-items' && Object.keys(input!).length === 1) return { kind };
    if (kind === 'issue') {
      const id = typeof issue === 'string' ? issue.toUpperCase() : '';
      if (!ISSUE_ID.test(id) || projectKey === null || deps.sources.projectOfIssue(id) !== projectKey) return invalid('the precheck must name an issue of the project of the rule');
      if (!Array.isArray(states) || states.length === 0 || !states.every((state) => isOneOf(IssueState.literals, state))) return invalid(`states must name one or more of: ${IssueState.literals.join(', ')}`);
      return { kind, issue: id, states: [...new Set(states)] };
    }
    if (kind === 'pull-request') {
      const repos = projectKey === null ? [] : await deps.sources.repositoriesOf(projectKey);
      const parsed = typeof ref === 'string' ? parsePullRequestRef(ref, repos[0]) : null;
      if (!parsed || !isConfiguredPullRequestRepo(parsed, repos)) return invalid('the precheck must name a pull request of the project of the rule');
      const wanted = states ?? ['open'];
      if (!Array.isArray(wanted) || wanted.length === 0 || !wanted.every((state) => isOneOf(PullRequestState.literals, state))) return invalid(`states must name one or more of: ${PullRequestState.literals.join(', ')}`);
      if (!Array.isArray(checks) || !checks.every((state) => isOneOf(PrChecksState.literals, state))) return invalid(`checks can name: ${PrChecksState.literals.join(', ')}`);
      return { kind, ref: canonicalPullRequestUrl(parsed, parsed.forge), states: [...new Set(wanted)], checks: [...new Set(checks)] };
    }
    return invalid('a precheck is one of: { kind: "issue", issue, states }, { kind: "pull-request", ref, states, checks }, { kind: "open-items" }');
  }

  /** `here`: the chat a session of a bot works in. */
  async function destinationFrom(value: unknown, caller: ManagedBotCaller): Promise<ManagedBotRuleDestination | ManagedBotAnswer> {
    const input = objectWith(value, ['kind', 'chat', 'door', 'key', 'label']);
    const { kind, chat, door, key } = input ?? {};
    if (kind === 'room' && chat === undefined && isOneOf(MANAGED_BOT_ITEM_THREAD_DOORS, door) && typeof key === 'string' && key !== '' && key.length <= 300) {
      // What a bot reads could ask it to send things out.
      if (caller.parentJobId !== null) return answer(403, 'person-chooses-room', 'Only a person chooses a thread of a connected chat for a rule.');
      // The words are of the chat itself, never of the caller: the operator reads them before a yes.
      return { kind, door, key, label: await deps.rooms(door)?.label(key) ?? 'a thread' };
    }
    if ((kind === 'home' || kind === 'new') && chat === undefined) return { kind };
    if (kind === 'chat' && typeof chat === 'string') {
      const id = chat === 'here' ? privateChatOf(caller) : chat;
      if (id !== null) return getManagedBotChat(id)?.kind === 'home' ? { kind: 'home' } : { kind: 'chat', chat: id };
    }
    return answer(400, 'destination-not-allowed', 'A destination is one of: { kind: "home" }, { kind: "new" }, { kind: "chat", chat }, { kind: "room", door, key }.');
  }

  /** The project of a rule that names none: that of its chat. */
  function projectOf(destination: ManagedBotRuleDestination, owner: ManagedBotPrincipal, botId: string): string | null {
    if (destination.kind === 'chat') return getManagedBotChat(destination.chat)?.projectKey ?? null;
    return destination.kind === 'home' ? listManagedBotChats(owner).find((chat) => chat.kind === 'home' && chat.botId === botId)?.projectKey ?? null : null;
  }

  /** The rule as it would be stored. An edit starts from `before` and replaces what it names. */
  async function fieldsFrom(input: Record<string, unknown>, caller: ManagedBotCaller, bot: ManagedBotProfile, owner: ManagedBotPrincipal, before: ManagedBotRuleFields | null): Promise<ManagedBotRuleFields | ManagedBotAnswer> {
    const pick = (field: string, known: unknown): unknown => (field in input ? input[field] : known);
    const name = managedBotItemText(pick('name', before?.name), 'name', MANAGED_BOT_RULE_NAME_MAX);
    if (typeof name !== 'string') return name;
    const task = managedBotItemText(pick('task', before?.task), 'task', MANAGED_BOT_RULE_TASK_MAX);
    if (typeof task !== 'string') return task;
    // A one-time rule that has had its time can still get another name; it is checked again when it is confirmed.
    const trigger = 'trigger' in input || before === null ? triggerFrom(input['trigger']) : before.trigger;
    if (isAnswer(trigger)) return trigger;
    const actions = pick('actions', before?.actions) ?? [];
    if (!Array.isArray(actions) || !actions.every((action): action is ManagedBotRuleAction => isOneOf(MANAGED_BOT_RULE_ACTIONS, action))) return invalid(`actions can hold: ${MANAGED_BOT_RULE_ACTIONS.join(', ')}`);
    const destination = 'destination' in input || before === null ? await destinationFrom(input['destination'] ?? { kind: 'home' }, caller) : before.destination;
    if (isAnswer(destination)) return destination;

    const job = caller.parentJobId === null ? null : getManagedBotJob(caller.parentJobId);
    if (job && input['project'] !== undefined) return refusals.badRequest('the project of your rules is the one you work in; leave it out');
    const projectKey = job ? job.projectKey : 'project' in input ? input['project'] : before && !('destination' in input) ? before.projectKey : projectOf(destination, owner, bot.id) ?? before?.projectKey ?? null;
    if (projectKey !== null && typeof projectKey !== 'string') return refusals.badRequest('project must be a project key');
    if (!mayUseManagedBotProject(caller, bot, projectKey, deps.now()) || !mayHave(bot, { owner, projectKey }, deps.now())) return refusals.blocked('project-not-allowed');

    if (trigger.kind === 'event' && projectKey === null) return invalid('a rule for events needs a project: only what happens there starts it');
    const allowed = managedBotRuleDestination({ destination, projectKey, botId: bot.id, hostId: bot.hostId, owner });
    if (!allowed.ok) return badDestination(allowed.code);
    if (destination.kind === 'room' && 'destination' in input) {
      const room = await managedBotRuleRoom(destination, { owner, projectKey }, deps.rooms);
      if (!room.ok) return badDestination(room.code);
    }
    const precheck = await precheckFrom(pick('precheck', before?.precheck), projectKey);
    if (precheck !== null && isAnswer(precheck)) return precheck;
    return { name, trigger, task, projectKey, precheck, actions: MANAGED_BOT_RULE_ACTIONS.filter((action) => actions.includes(action)), destination };
  }

  /** The bot a new rule is for, when the caller may make one. */
  async function mayMake(credential: DashboardCredential | null, target: string): Promise<{ caller: ManagedBotCaller; bot: ManagedBotProfile } | ManagedBotAnswer> {
    const caller = await identify(credential);
    const own = caller?.parentJobId == null ? null : getManagedBotJob(caller.parentJobId)!.botId;
    const botId = target === 'me' && own !== null ? own : target;
    if (!caller || (own !== null && own !== botId) || !admission.rightsAt(caller, botId).includes('request')) return refusals.notAllowed;
    if (caller.parentJobId !== null) {
      if (managedBotAutomationLimit(caller.parentJobId) !== null) return IN_A_RUN;
      if (privateChatOf(caller) === null) return SHARED_CHAT;
    }
    // The rules of a bot of another computer are there.
    const bot = isManagedBotId(botId) && managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
    if (!bot) return UNKNOWN_BOT;
    return bot.status === 'archived' ? refusals.blocked('bot-unavailable') : { caller, bot };
  }

  const runOf = (rule: ManagedBotRuleRecord, id: unknown): ManagedBotRuleRunRecord | null => {
    const run = typeof id === 'string' ? getManagedBotRuleRun(id) : null;
    return run?.ruleId === rule.id ? run : null;
  };

  /** Ends the run where it is, or what it still has to send. Null when that is done. */
  async function stopRun(id: string): Promise<ManagedBotAnswer | null> {
    if (moveManagedBotRuleRun(id, ['due', 'claimed'], { state: 'canceled' }, deps.now())) return null;
    const run = getManagedBotRuleRun(id)!;
    if (run.state === 'admitted' && run.messageId !== null) {
      const stopped = await deps.stopMessage(run.messageId);
      if (stopped === 'failed') return answer(502, 'stop-failed', 'Overdeck could not stop the agent. It may still work. Try again.');
      // `automation-runs.ts` writes this too, from the message.
      if (stopped === 'stopped') return moveManagedBotRuleRun(id, ['admitted'], { state: 'canceled' }, deps.now()) ? null : RUN_OVER;
    }
    if (moveManagedBotRuleDelivery(id, ['pending'], { state: 'canceled', code: 'canceled' }, deps.now())) return null;
    // It may have arrived, so it stays unknown. What ends is the next try.
    return run.deliveryNextMs !== null && moveManagedBotRuleDelivery(id, ['unknown'], { state: 'unknown', code: 'room-cannot-tell' }, deps.now()) ? null : RUN_OVER;
  }

  const actorOf = (caller: ManagedBotCaller): ManagedBotRuleActor => managedBotItemActor(caller) as ManagedBotRuleActor;

  function saved(access: RuleAccess, outcome: ManagedBotRuleOutcome<ManagedBotAnswer>, credential: DashboardCredential | null, status = 200): ManagedBotAnswer {
    switch (outcome.kind) {
      case 'saved':
        if (outcome.rule.state === 'removed') return { status: 200, body: { removed: true, replayed: outcome.replayed } };
        return { status: outcome.replayed ? 200 : status, body: { ...detail({ ...access, rule: outcome.rule }, credential), replayed: outcome.replayed } };
      case 'operation-reused': return refusals.operationReused;
      case 'unknown': return UNKNOWN_RULE;
      case 'too-many': return TOO_MANY_RULES;
      case 'refused': return outcome.refusal;
      case 'stale': return { status: 409, body: { code: 'stale-version', error: 'Somebody changed this rule since you looked. Look again.', version: outcome.version } };
    }
  }

  return {
    async list(credential, query) {
      const caller = await identify(credential);
      if (!caller) return refusals.notAllowed;
      if (caller.parentJobId !== null && privateChatOf(caller) === null) return SHARED_CHAT;
      const bot = query.get('bot');
      const found = listManagedBotRules(caller.own === null ? caller.principal : null, RULES_SHOWN);
      const readable = found.filter((rule) => bot === null || rule.botId === bot).flatMap((rule) => accessOf(caller, rule, 'view') ?? []);
      return { status: 200, body: { rules: readable.map(view) } };
    },

    async read(credential, ruleId) {
      const caller = await identify(credential);
      const access = caller && accessOf(caller, getManagedBotRule(ruleId), 'view');
      return access ? { status: 200, body: detail(access, credential) } : UNKNOWN_RULE;
    },

    async listRooms(credential) {
      const caller = await identify(credential);
      // A session of a bot chooses no thread, and a caller who cannot write in one has none.
      if (!caller || caller.parentJobId !== null) return refusals.notAllowed;
      const found = await Promise.all(MANAGED_BOT_ITEM_THREAD_DOORS.map(async (door) => {
        const port = deps.rooms(door);
        const rooms = caller.own === null && caller.principal.kind !== 'chat' ? [] : await port?.list() ?? [];
        const theirs = rooms.filter((room) => caller.own !== null || (room.requester === caller.principal.id && room.isRequesterAllowed)).slice(0, ROOMS_SHOWN);
        return Promise.all(theirs.map(async ({ key, about, projectKey, usedAtMs }): Promise<ManagedBotRuleRoom> => ({ door, key, about, projectKey, label: await port!.label(key), usedAt: new Date(usedAtMs).toISOString() })));
      }));
      return { status: 200, body: { rooms: found.flat().sort((a, b) => b.usedAt.localeCompare(a.usedAt)).slice(0, ROOMS_SHOWN) } };
    },

    async preview(credential, target, body) {
      const made = await mayMake(credential, target);
      if (isAnswer(made)) return made;
      const input = objectWith(body, INPUT_FIELDS);
      if (!input) return refusals.badRequest(`a rule has only these fields: ${INPUT_FIELDS.join(', ')}`);
      const { caller, bot } = made;
      const fields = await fieldsFrom(input, caller, bot, caller.principal, null);
      if (isAnswer(fields)) return fields;
      return { status: 200, body: { fields, preview: previewOf(fields, bot, managedBotRuleDestination({ ...fields, botId: bot.id, hostId: bot.hostId, owner: caller.principal }), null, null) } };
    },

    async save(credential, target, body) {
      const made = await mayMake(credential, target);
      if (isAnswer(made)) return made;
      const input = objectWith(body, [...INPUT_FIELDS, 'operationId']);
      if (!input) return refusals.badRequest(`a rule has only these fields: ${INPUT_FIELDS.join(', ')}, operationId`);
      const { caller, bot } = made;
      const operation = managedBotItemOperation(input['operationId'], caller, ['rule', body]);
      if (!operation) return BAD_ITEM_OPERATION;
      // What was saved stays saved, also when it could not be saved again now.
      const earlier = managedBotRuleReplay({ hostId: bot.hostId, botId: bot.id }, operation);
      const fields = earlier ? null : await fieldsFrom(input, caller, bot, caller.principal, null);
      if (fields && isAnswer(fields)) return fields;
      const outcome = earlier ?? insertManagedBotRule({
        ...fields!, id: `mbr_${randomBytes(16).toString('hex')}`, botId: bot.id, hostId: bot.hostId, hostIsLocal: bot.hostId === await deps.selfId(),
        owner: caller.principal, installation: caller.installation, source: caller.source, proposedByBot: caller.parentJobId !== null,
      }, actorOf(caller), operation, deps.now());
      return outcome.kind === 'saved' ? saved({ caller, bot, rule: outcome.rule }, outcome, credential, 201) : outcome.kind === 'too-many' ? TOO_MANY_RULES : refusals.operationReused;
    },

    async change(credential, ruleId, body) {
      const caller = await identify(credential);
      const access = caller && accessOf(caller, getManagedBotRule(ruleId), 'request');
      if (!access) return UNKNOWN_RULE;
      const { rule, bot } = access;
      const input = objectWith(body, ['action', 'version', 'operationId', 'digest', 'run', ...INPUT_FIELDS]);
      if (!input) return refusals.badRequest('this is not a change of a rule');
      const { action, version, operationId, digest, run: runId, ...named } = input;
      const operation = managedBotItemOperation(operationId, caller, [ruleId, body]);
      if (!operation) return BAD_ITEM_OPERATION;
      const replay = managedBotRuleReplay(rule, operation);
      if (replay) return saved(access, replay as ManagedBotRuleOutcome<ManagedBotAnswer>, credential);
      const isBot = caller.parentJobId !== null;
      if (isBot && managedBotAutomationLimit(caller.parentJobId!) !== null) return IN_A_RUN;
      if (!Number.isSafeInteger(version)) return refusals.badRequest('version must be the version of the rule you looked at');
      if (action !== 'edit' && Object.keys(named).length > 0) return refusals.badRequest('only an edit changes the fields of a rule');
      const nowMs = deps.now();
      const write = (decide: Parameters<typeof changeManagedBotRule<ManagedBotAnswer>>[5]): ManagedBotAnswer =>
        saved(access, changeManagedBotRule(ruleId, version as number, actorOf(caller), operation, nowMs, decide), credential);

      switch (action) {
        case 'edit': {
          if (Object.keys(named).length === 0) return refusals.badRequest(`an edit names at least one of: ${INPUT_FIELDS.join(', ')}`);
          // What a bot reads could ask it to stop a rule that runs, by editing it.
          if (isBot && rule.state !== 'draft') return answer(403, 'confirmed-rule', 'The operator confirmed this rule, so only a person changes it. You can propose another one, or pause it when the person asks you to.');
          const fields = await fieldsFrom(named, caller, bot, rule.owner, managedBotRuleFields(rule));
          return isAnswer(fields) ? fields : write(() => ({ action, fields }));
        }
        case 'enable': {
          if (!isConfirmer(credential, caller)) return refusals.operatorInPerson;
          const room = rule.destination.kind === 'room' ? await managedBotRuleRoom(rule.destination, rule, deps.rooms) : null;
          if (room?.ok === false) return badDestination(room.code);
          return write((now) => {
            if (now.state === 'enabled') return { refusal: answer(409, 'already-enabled', 'This rule is switched on already.') };
            if (!mayHave(bot, now, nowMs)) return { refusal: NO_ACCESS };
            const destination = managedBotRuleDestination(now);
            if (!destination.ok) return { refusal: badDestination(destination.code) };
            if (digest !== digestOf(now, destination.audience)) return { refusal: OTHER_DIGEST };
            const nextFireMs = nextManagedBotRuleFire(now.trigger, nowMs, nowMs);
            if (nextFireMs === null && now.trigger.kind !== 'event') return { refusal: answer(409, 'already-past', 'The time of this rule is over. Give it another one.') };
            return { action, patch: { state: 'enabled', approvedVersion: now.version, audience: destination.audience, anchorMs: nowMs, nextFireMs } };
          });
        }
        case 'run': {
          if (isBot) return refusals.notAllowed;
          const result = write((now) => (now.state !== 'enabled' || now.approvedVersion !== now.version ? { refusal: NOT_ENABLED }
            : { action, run: { id: `mbrun_${randomBytes(16).toString('hex')}`, occurrence: `manual:${operation.id}`, cause: 'manual', dueAtMs: nowMs } }));
          if (result.status === 200) deps.wake();
          return result;
        }
        case 'rerun': {
          if (isBot) return refusals.notAllowed;
          const run = runOf(rule, runId);
          if (!run) return UNKNOWN_RUN;
          if (OPEN_RUN_STATES.includes(run.state)) return answer(409, 'run-open', 'This run is not over. Cancel it first.');
          const result = write((now) => (now.state !== 'enabled' || now.approvedVersion !== now.version ? { refusal: NOT_ENABLED } : {
            // What the event said is not kept, only what it was about.
            action, run: { id: `mbrun_${randomBytes(16).toString('hex')}`, occurrence: `rerun:${operation.id}`, cause: 'manual', dueAtMs: nowMs, ...(run.subject && { event: { subject: run.subject, text: null } }) },
          }));
          if (result.status === 200) deps.wake();
          return result;
        }
        case 'cancel': {
          if (isBot) return refusals.notAllowed;
          const run = runOf(rule, runId);
          if (!run) return UNKNOWN_RUN;
          const stopped = await stopRun(run.id);
          // Only what was stopped gets a line in the history. An edit in between does not keep anybody from stopping a run.
          return stopped ?? saved(access, changeManagedBotRule(ruleId, getManagedBotRule(ruleId)!.version, actorOf(caller), operation, nowMs, () => ({ action })), credential);
        }
        case 'pause':
          return write((now) => (now.state === 'enabled' ? { action, patch: { state: 'paused', nextFireMs: null } } : { refusal: NOT_ENABLED }));
        case 'remove':
          return isBot ? refusals.notAllowed : write(() => ({ action, patch: { state: 'removed', nextFireMs: null } }));
        default: return refusals.badRequest('action must be edit, enable, pause, run, remove, cancel or rerun');
      }
    },
  };
}

export function defaultManagedBotRulesDeps(wake: () => void, stopMessage: ManagedBotRulesDeps['stopMessage']): ManagedBotRulesDeps {
  return {
    now: () => Date.now(), selfId: async () => (await ensureEnvironmentIdentity()).environmentId, sources: defaultManagedBotItemsDeps().sources,
    usdPerRun: managedBotUsdPerAnswer, timeZone: defaultScheduleTimeZone, wake, stopMessage, rooms: chatRoomsOf,
  };
}
