/**
 * PAN-8193: the budget of a managed bot. See docs/managed-bots/upkeep.md.
 *
 * Every turn of a bot and every worker of it asks `gateManagedBotSpend` right before it starts. `admit` looks at the day, the month
 * and what runs now, and sets the amount of one turn aside, all in one transaction. So two starts at the same moment never get the
 * same money, and what waits in a queue has none. Without a budget nothing is refused, and the turn is still written down, so that
 * its cost has a bot, a job, a person, a source and a computer.
 *
 * What a turn has cost is never stored. It is the sum of its receipts (`managed-bot-spend-records.ts`). A turn that ended without a
 * receipt, or with one that has no price, keeps its estimate against the ceiling and is shown apart as unknown.
 *
 * A turn that reaches its amount takes what is left, and when nothing is, `isOverspent` tells its driver to stop it. Receipts come a
 * few seconds after a call, so the last call of a turn can go over a ceiling. The next turn then finds nothing left.
 *
 * With a ceiling, work that nobody waits for starts only where Overdeck hears in time what it costs: on this computer, with a harness
 * that reports each call, and with a model that has a price. Nothing here changes the account, the model or the computer of a bot.
 *
 * A reset admits nothing by itself. The drivers ask again, and each of them first checks that the work may still be done. Only the
 * operator in person changes a budget.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  canRunManagedBot,
  formatUsd as usd,
  MANAGED_BOT_BUDGET_MAX_USD,
  MANAGED_BOT_MAX_RUNNING_MAX,
  type ManagedBotBudget,
  type ManagedBotBudgetCode,
  type ManagedBotBudgetPause,
  type ManagedBotCosts,
  type ManagedBotLimits,
  type ManagedBotProfile,
  type ManagedBotSpend,
  type ManagedBotSpendGroup,
  type ManagedBotSpendPeriod,
  type ManagedBotSpendShare,
  type RuntimeName,
} from '@overdeck/contracts';

import { isModelPriced } from '../../../../lib/cloister/factory-limits-store.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { defaultScheduleTimeZone, isValidTimeZone, nextRunsAfter } from '../../../../lib/overdeck/conversation-schedule-recurrence.js';
import { managedBotUsdPerAnswer } from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { getManagedBotChatMessage } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { getManagedBot, listManagedBots, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import {
  bindManagedBotSpend,
  closeManagedBotSpend,
  findManagedBotSpend,
  getManagedBotBudget,
  getManagedBotSpend,
  inManagedBotSpendTransaction,
  listManagedBotChatsWithOpenSpend,
  listOpenManagedBotSpend,
  type ManagedBotBudgetRecord,
  type ManagedBotSpendRecord,
  managedBotSpendSince,
  type ManagedBotSpendSince,
  type NewManagedBotSpend,
  openManagedBotSpend,
  raiseManagedBotSpend,
  saveManagedBotBudget,
} from '../../../../lib/overdeck/managed-bot-spend-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { chatAnswer as answer } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';

/** One try of one turn, as the driver that would start it knows it. */
export interface ManagedBotTurn extends Omit<NewManagedBotSpend, 'id' | 'estimateUsd' | 'reservedUsd'> {
  readonly harness: RuntimeName;
  /** Its session runs on this computer. */
  readonly isLocal: boolean;
}

export interface ManagedBotBudgetRefusal {
  readonly code: ManagedBotBudgetCode;
  /** When to ask again. */
  readonly retryAtMs: number;
  /** When a ceiling resets, when that is what it waits for. */
  readonly resetsAtMs: number | null;
}

export interface ManagedBotSpendGate {
  /** Sets the amount of this turn aside. The same key again gives the same answer and sets nothing aside twice. */
  admit(turn: ManagedBotTurn, nowMs: number): { readonly ok: true; readonly spendId: string } | ({ readonly ok: false } & ManagedBotBudgetRefusal);
  /** Why a turn that nobody waits for would not start now, or null. Sets nothing aside. */
  refusal(botId: string, runs: Pick<ManagedBotTurn, 'harness' | 'model' | 'isLocal'>, nowMs: number): ManagedBotBudgetRefusal | null;
  /** Whether a running turn has used up what it may. Takes more for it first when there is some. */
  isOverspent(spendId: string, nowMs: number): boolean;
  /** The chats with a turn that has not ended here. */
  openChats(): string[];
  /** Brings the turns of this chat in line with its messages. `session`: what is behind the chat; its agent is null on another computer. */
  settleChat(chatId: string, session: { readonly agentId: string | null; readonly jobId: string | null }, nowMs: number): void;
}

export interface ManagedBotSpendGateDeps {
  isPriced: (model: string) => boolean;
  /** Whether the cost of each call is in the ledger while the turn still runs. */
  isMetered: (harness: RuntimeName) => boolean;
  /** What a turn of this bot costs usually. */
  usualUsd: (botId: string) => number | null;
}

/** The hooks of Claude Code write each call to the ledger within seconds. The usage of other harnesses is collected every 5 minutes. */
export const defaultManagedBotSpendGateDeps: ManagedBotSpendGateDeps = { isPriced: isModelPriced, isMetered: canRunManagedBot, usualUsd: managedBotUsdPerAnswer };

const BUSY_RETRY_MS = 30_000;
/** How soon a changed budget counts for what waits. */
const LOOK_AGAIN_MS = 60_000;
const NOT_ENFORCEABLE_RETRY_MS = 5 * 60_000;
/** The last receipt of a turn can come after its end. */
export const MANAGED_BOT_RECEIPT_GRACE_MS = 60_000;
const SHOWN = 30;
/** Less than this is nothing. */
const CENT_PART = 1e-6;
const DAY_MS = 86_400_000;

interface Period { readonly fromMs: number; readonly untilMs: number }

/** The day or the month around `nowMs` on the clock of `timeZone`, also when a clock changes. */
export function managedBotBudgetPeriod(unit: 'day' | 'month', timeZone: string, nowMs: number): Period {
  const [cron, back] = unit === 'day' ? ['0 0 * * *', 3 * DAY_MS] as const : ['0 0 1 * *', 64 * DAY_MS] as const;
  const starts = nextRunsAfter(cron, timeZone, new Date(nowMs - back), 6).map((at) => at.getTime());
  return { fromMs: starts.filter((at) => at <= nowMs).at(-1)!, untilMs: starts.find((at) => at > nowMs)! };
}

const isOpen = (spend: ManagedBotSpendRecord, nowMs: number): boolean => spend.closedAtMs === null || nowMs - spend.closedAtMs < MANAGED_BOT_RECEIPT_GRACE_MS;
const restOf = ({ reservedUsd, actualUsd }: ManagedBotSpendRecord): number => Math.max(0, reservedUsd - actualUsd);
/** Nobody knows what it cost: it is over, and a receipt or its price is missing. */
const isUnknown = (spend: ManagedBotSpendRecord, nowMs: number): boolean => !isOpen(spend, nowMs) && (spend.unpriced > 0 || (spend.receipts === 0 && (spend.reservedUsd > 0 || spend.estimateUsd === null)));

function periodOf(unit: 'day' | 'month', spent: readonly ManagedBotSpendSince[], limitUsd: number | null, { fromMs, untilMs }: Period, nowMs: number): ManagedBotSpendPeriod {
  const sum = (amounts: readonly number[]): number => amounts.reduce((total, amount) => total + amount, 0);
  const settledUsd = sum(spent.map((spend) => (unit === 'day' ? spend.dayUsd : spend.monthUsd)));
  // What is set aside for a turn that runs can be spent in this period, whenever it began.
  const heldUsd = sum(spent.filter((spend) => isOpen(spend, nowMs)).map(restOf));
  const unknown = spent.filter((spend) => spend.openedAtMs >= fromMs && isUnknown(spend, nowMs));
  const unknownUsd = sum(unknown.map(restOf));
  return {
    from: new Date(fromMs).toISOString(), resetsAt: new Date(untilMs).toISOString(), limitUsd, settledUsd, heldUsd, unknownUsd, unknownTurns: unknown.length,
    leftUsd: limitUsd === null ? null : limitUsd - settledUsd - heldUsd - unknownUsd,
  };
}

interface Standing {
  readonly budget: ManagedBotBudgetRecord | null;
  readonly spent: readonly ManagedBotSpendSince[];
  readonly day: ManagedBotSpendPeriod;
  readonly month: ManagedBotSpendPeriod;
}

function standingOf(botId: string, nowMs: number): Standing {
  const budget = getManagedBotBudget(botId);
  const timeZone = budget?.timeZone ?? defaultScheduleTimeZone();
  const [day, month] = [managedBotBudgetPeriod('day', timeZone, nowMs), managedBotBudgetPeriod('month', timeZone, nowMs)];
  const spent = managedBotSpendSince(botId, day.fromMs, month.fromMs);
  return { budget, spent, day: periodOf('day', spent, budget?.dailyUsd ?? null, day, nowMs), month: periodOf('month', spent, budget?.monthlyUsd ?? null, month, nowMs) };
}

const hasCeiling = (budget: ManagedBotBudgetRecord | null): budget is ManagedBotBudgetRecord & { readonly turnUsd: number } =>
  budget !== null && budget.turnUsd !== null && (budget.dailyUsd !== null || budget.monthlyUsd !== null);
const leftOf = ({ day, month }: Standing): number => Math.min(day.leftUsd ?? Infinity, month.leftUsd ?? Infinity);

/** What has to reset before enough is left again: the month when both are short, because it ends with a day or after it. */
function shortOf({ day, month }: Standing, neededUsd: number): 'day' | 'month' | null {
  const isShort = ({ leftUsd }: ManagedBotSpendPeriod): boolean => leftUsd !== null && leftUsd < neededUsd - CENT_PART;
  return isShort(month) ? 'month' : isShort(day) ? 'day' : null;
}

export function gateManagedBotSpend(deps: ManagedBotSpendGateDeps = defaultManagedBotSpendGateDeps): ManagedBotSpendGate {
  function refuse(standing: Standing, turn: Pick<ManagedBotTurn, 'harness' | 'model' | 'isLocal' | 'unattended'>, nowMs: number): ManagedBotBudgetRefusal | null {
    const { budget, spent } = standing;
    if (hasCeiling(budget)) {
      const short = shortOf(standing, budget.turnUsd);
      const resetsAtMs = short && Date.parse(standing[short].resetsAt);
      // The operator can raise a ceiling before it resets.
      if (resetsAtMs !== null) return { code: 'budget-reached', retryAtMs: Math.min(resetsAtMs, nowMs + LOOK_AGAIN_MS), resetsAtMs };
      const isEnforceable = turn.isLocal && deps.isMetered(turn.harness) && deps.isPriced(turn.model);
      if (turn.unattended && !isEnforceable) return { code: 'budget-not-enforceable', retryAtMs: nowMs + NOT_ENFORCEABLE_RETRY_MS, resetsAtMs: null };
    }
    const isFull = budget !== null && budget.maxRunning !== null && spent.filter(({ closedAtMs }) => closedAtMs === null).length >= budget.maxRunning;
    return isFull ? { code: 'budget-busy', retryAtMs: nowMs + BUSY_RETRY_MS, resetsAtMs: null } : null;
  }

  return {
    admit: ({ harness, isLocal, ...turn }, nowMs) => inManagedBotSpendTransaction(() => {
      const known = findManagedBotSpend(turn.hostId, turn.botId, turn.key);
      if (known?.closedAtMs === null) return { ok: true, spendId: known.id };
      const standing = standingOf(turn.botId, nowMs);
      const refusal = refuse(standing, { ...turn, harness, isLocal }, nowMs);
      if (refusal) return { ok: false, ...refusal };
      const amount = hasCeiling(standing.budget) ? standing.budget.turnUsd : null;
      const estimateUsd = amount ?? deps.usualUsd(turn.botId);
      const id = known?.id ?? `mbs_${randomBytes(16).toString('hex')}`;
      openManagedBotSpend({ ...turn, id, estimateUsd, reservedUsd: estimateUsd ?? 0 }, nowMs);
      return { ok: true, spendId: id };
    }),

    refusal: (botId, runs, nowMs) => (getManagedBotBudget(botId) === null ? null : refuse(standingOf(botId, nowMs), { ...runs, unattended: true }, nowMs)),

    isOverspent: (spendId, nowMs) => inManagedBotSpendTransaction(() => {
      const spend = getManagedBotSpend(spendId);
      if (!spend || spend.closedAtMs !== null || spend.actualUsd < spend.reservedUsd - CENT_PART) return false;
      const standing = standingOf(spend.botId, nowMs);
      if (!hasCeiling(standing.budget)) return false;
      // It has nothing set aside any more, so what is left does not count anything of it twice.
      const moreUsd = Math.min(standing.budget.turnUsd, leftOf(standing));
      if (moreUsd <= CENT_PART) return true;
      raiseManagedBotSpend(spendId, spend.actualUsd - spend.reservedUsd + moreUsd);
      return false;
    }),

    openChats: listManagedBotChatsWithOpenSpend,

    settleChat(chatId, session, nowMs) {
      for (const spend of listOpenManagedBotSpend({ chatId })) {
        const message = getManagedBotChatMessage(spend.subject);
        const wasTaken = message !== null && message.attempt >= spend.attempt;
        if (wasTaken) bindManagedBotSpend(spend.id, session);
        if (wasTaken && message.attempt === spend.attempt && (message.status === 'sending' || message.status === 'running')) continue;
        // The session took it and was lost, or reached the limit of its account, or nobody can tell: then it can have cost something. Put back or refused, it cost nothing.
        const unused = !wasTaken || (message.status === 'waiting' && message.code !== 'session-ended' && message.code !== 'quota') || (message.status === 'failed' && ['not-accepted', 'not-delivered', 'start-failed'].includes(message.code ?? ''));
        closeManagedBotSpend(spend.id, { unused, code: message?.code === 'budget-stopped' ? 'budget-stopped' : null }, nowMs);
      }
    },
  };
}

// What people read and change.

export interface ManagedBotLimitsService {
  /** `ManagedBotLimits`, for the operator. */
  read(credential: DashboardCredential | null, botId: string): Promise<ManagedBotAnswer>;
  /** `{ budget, revision, operationId }`. Only the operator in person. */
  change(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
}

export interface ManagedBotLimitsDeps {
  now: () => number;
  selfId: () => Promise<string>;
  gate: ManagedBotSpendGate;
  usualUsd: (botId: string) => number | null;
}

const BUDGET_FIELDS = ['dailyUsd', 'monthlyUsd', 'turnUsd', 'maxRunning', 'timeZone'];
const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot.');

/** The budget, or what is wrong with it. */
function budgetFrom(value: unknown): ManagedBotBudget | string {
  const input = objectWith(value, BUDGET_FIELDS);
  if (!input) return `a budget has only these fields: ${BUDGET_FIELDS.join(', ')}`;
  const { dailyUsd = null, monthlyUsd = null, turnUsd = null, maxRunning = null, timeZone } = input;
  const isAmount = (amount: unknown): amount is number | null => amount === null || (typeof amount === 'number' && amount > 0 && amount <= MANAGED_BOT_BUDGET_MAX_USD);
  if (!isAmount(dailyUsd) || !isAmount(monthlyUsd) || !isAmount(turnUsd)) return `dailyUsd, monthlyUsd and turnUsd are amounts above 0 and up to ${MANAGED_BOT_BUDGET_MAX_USD}, or null`;
  if (maxRunning !== null && !(Number.isSafeInteger(maxRunning) && (maxRunning as number) >= 1 && (maxRunning as number) <= MANAGED_BOT_MAX_RUNNING_MAX)) return `maxRunning is a number from 1 to ${MANAGED_BOT_MAX_RUNNING_MAX}, or null`;
  if (typeof timeZone !== 'string' || !isValidTimeZone(timeZone)) return 'timeZone must be a time zone such as Europe/Berlin';
  const ceilings = [dailyUsd, monthlyUsd].filter((amount) => amount !== null);
  if (ceilings.length > 0 && turnUsd === null) return 'a ceiling needs turnUsd, the amount that is set aside before each turn';
  if (turnUsd !== null && ceilings.some((ceiling) => ceiling < turnUsd)) return 'turnUsd must fit into the daily and the monthly ceiling, or no turn could ever start';
  return { dailyUsd, monthlyUsd, turnUsd, maxRunning: maxRunning as number | null, timeZone };
}

function pauseOf({ code, resetsAtMs }: ManagedBotBudgetRefusal, standing: Standing): ManagedBotBudgetPause {
  const { budget } = standing;
  const until = resetsAtMs === null ? null : new Date(resetsAtMs).toISOString();
  switch (code) {
    case 'budget-busy': return { code, until, reason: `${budget!.maxRunning} ${budget!.maxRunning === 1 ? 'turn runs' : 'turns run'} now, and no more may run at once.` };
    case 'budget-not-enforceable':
      return { code, until, reason: 'This bot has a ceiling, but Overdeck would not hear in time what its turns cost: it runs on another computer, or its model has no known price. So it starts nothing by itself. It still answers people.' };
    case 'budget-reached': {
      const name = shortOf(standing, budget!.turnUsd!) ?? 'day';
      const period = standing[name];
      const counted = [`${usd(period.settledUsd)} spent`, ...(period.heldUsd > 0 ? [`${usd(period.heldUsd)} set aside for what runs`] : []), ...(period.unknownUsd > 0 ? [`${usd(period.unknownUsd)} estimated for turns without a receipt`] : [])];
      return { code, until, reason: `The budget of this ${name} is ${usd(period.limitUsd!)}: ${counted.join(', ')}. That leaves ${usd(Math.max(0, period.leftUsd!))}, and a turn needs ${usd(budget!.turnUsd!)}.` };
    }
  }
}

const spendView = (spend: ManagedBotSpendRecord, nowMs: number): ManagedBotSpend => ({
  id: spend.id, kind: spend.kind, requester: spend.requester, source: spend.source, hostId: spend.hostId, jobId: spend.jobId, model: spend.model,
  startedAt: new Date(spend.openedAtMs).toISOString(), endedAt: spend.closedAtMs === null ? null : new Date(spend.closedAtMs).toISOString(), estimateUsd: spend.estimateUsd,
  actualUsd: spend.unpriced > 0 || (spend.receipts === 0 && (isOpen(spend, nowMs) || isUnknown(spend, nowMs))) ? null : spend.actualUsd, code: spend.code,
});

/** What all bots have spent this month, each in its own time zone. */
export function managedBotCosts(nowMs: number): ManagedBotCosts {
  const names = new Map(listManagedBots().map(({ id, name }) => [id, name]));
  const hosts = new Map(listManagedBots().map(({ hostId, hostLabel }) => [hostId, hostLabel]));
  const spent = [...names.keys()].flatMap((botId) => {
    const standing = standingOf(botId, nowMs);
    const fromMs = Date.parse(standing.month.from);
    return standing.spent.filter((spend) => spend.openedAtMs >= fromMs || spend.monthUsd > 0);
  });
  const shares = (of: (spend: ManagedBotSpendSince) => readonly [key: string, label: string]): ManagedBotSpendShare[] => {
    const found = new Map<string, ManagedBotSpendShare>();
    for (const spend of spent) {
      const [key, label] = of(spend);
      const share = found.get(key) ?? { key, label, turns: 0, settledUsd: 0, unknownTurns: 0 };
      found.set(key, { ...share, turns: share.turns + 1, settledUsd: share.settledUsd + spend.monthUsd, unknownTurns: share.unknownTurns + (isUnknown(spend, nowMs) ? 1 : 0) });
    }
    return [...found.values()].sort((a, b) => b.settledUsd - a.settledUsd || b.turns - a.turns);
  };
  const by: Record<ManagedBotSpendGroup, ManagedBotSpendShare[]> = {
    bot: shares(({ botId }) => [botId, names.get(botId)!]),
    job: shares(({ jobId }) => [jobId ?? '', jobId ?? 'No job']),
    requester: shares(({ requester: { kind, id, label } }) => [`${kind}:${id}`, label]),
    host: shares(({ hostId }) => [hostId, hosts.get(hostId) ?? hostId]),
    source: shares(({ source }) => [source, source]),
    kind: shares(({ kind }) => [kind, kind]),
  };
  return { settledUsd: by.bot.reduce((sum, { settledUsd }) => sum + settledUsd, 0), unknownTurns: by.bot.reduce((sum, { unknownTurns }) => sum + unknownTurns, 0), by };
}

export function limitsManagedBotUpkeep(admission: Pick<ManagedBotAdmission, 'identify'>, deps: ManagedBotLimitsDeps = defaultManagedBotLimitsDeps()): ManagedBotLimitsService {
  const botOf = (id: string): ManagedBotProfile | null => (managedBotMirrorOf(id) === null ? getManagedBot(id) : null);

  async function view(bot: ManagedBotProfile, mayChange: boolean): Promise<ManagedBotLimits> {
    const nowMs = deps.now();
    const standing = standingOf(bot.id, nowMs);
    const { budget, spent, day, month } = standing;
    const refusal = deps.gate.refusal(bot.id, { ...bot.runtime, isLocal: bot.hostId === await deps.selfId() }, nowMs);
    return {
      budget: budget && { dailyUsd: budget.dailyUsd, monthlyUsd: budget.monthlyUsd, turnUsd: budget.turnUsd, maxRunning: budget.maxRunning, timeZone: budget.timeZone },
      revision: budget?.revision ?? 0, day, month, running: spent.filter(({ closedAtMs }) => closedAtMs === null).length,
      pause: refusal && pauseOf(refusal, standing), usualUsd: deps.usualUsd(bot.id), recent: spent.slice(0, SHOWN).map((spend) => spendView(spend, nowMs)), mayChange,
    };
  }

  return {
    async read(credential, botId) {
      const caller = await admission.identify({ via: 'credential', credential });
      const bot = botOf(botId);
      // Who else asks a bot for work, and what that cost, is for the operator only.
      if (!caller?.own?.includes('view') || caller.parentJobId !== null) return refusals.notAllowed;
      return bot ? { status: 200, body: await view(bot, caller.own.includes('administer')) } : UNKNOWN_BOT;
    },

    async change(credential, botId, body) {
      const caller = await admission.identify({ via: 'credential', credential });
      // The session of a bot has no rights of its own, so no bot can give itself more.
      if (!caller?.own?.includes('administer') || caller.parentJobId !== null) return refusals.operatorInPerson;
      const bot = botOf(botId);
      if (!bot) return UNKNOWN_BOT;
      const input = objectWith(body, ['budget', 'revision', 'operationId']);
      if (!input) return refusals.badRequest('a change has only these fields: budget, revision, operationId');
      const { revision, operationId } = input;
      if (!Number.isSafeInteger(revision)) return refusals.badRequest('revision must be the revision of the budget you looked at, or 0');
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const budget = budgetFrom(input['budget']);
      if (typeof budget === 'string') return answer(400, 'invalid-budget', budget);
      const fingerprint = createHash('sha256').update(JSON.stringify(['budget', revision, budget])).digest('hex');
      const outcome = saveManagedBotBudget(bot, revision as number, budget, caller.principal, { id: operationId, fingerprint }, deps.now());
      if (outcome.kind === 'operation-reused') return refusals.operationReused;
      if (outcome.kind === 'stale') return { status: 409, body: { code: 'stale-revision', error: 'The budget was changed since you loaded it. Load it again.', revision: outcome.revision } };
      return { status: 200, body: { ...await view(bot, true), replayed: outcome.replayed } };
    },
  };
}

export function defaultManagedBotLimitsDeps(): ManagedBotLimitsDeps {
  return { now: () => Date.now(), selfId: async () => (await ensureEnvironmentIdentity()).environmentId, gate: gateManagedBotSpend(), usualUsd: managedBotUsdPerAnswer };
}
