/**
 * PAN-8193: runs what a managed bot does for itself by the clock: it looks around (`upkeep-suggest.ts`) and tidies its memory
 * (`upkeep-tidy.ts`). See docs/managed-bots/upkeep.md.
 *
 * A time that has come moves on first and starts one run. Times that passed while nobody looked make one run together. Each run is
 * written down before anything else, and ends in one of these ways:
 *
 * - skipped, with the reason: the bot is paused or not here, its runtime could do more than read, or its budget has no room.
 *   Nothing was read and no model was asked.
 * - done without a model, when there is nothing new.
 * - done with an answer. The amount was set aside before the question (`upkeep-limits.ts`).
 * - failed. What it cost is then unknown, or what its receipt says.
 *
 * `conversation-schedule-service.ts` gives the beat, on the one server that may start something.
 */
import { randomBytes } from 'node:crypto';

import { canRunManagedBot, type ManagedBotProfile, type ManagedBotSpendKind, type ManagedBotUpkeepCode, type ManagedBotUpkeepRun } from '@overdeck/contracts';

import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { bindManagedBotSpend, closeManagedBotSpend, getManagedBotBudget, listManagedBotSpendOfRun } from '../../../../lib/overdeck/managed-bot-spend-records.js';
import {
  beginManagedBotUpkeepRun,
  claimManagedBotUpkeepTime,
  endManagedBotUpkeepRun,
  listDueManagedBotUpkeep,
  listManagedBotUpkeepRuns,
  listRunningManagedBotUpkeep,
  type ManagedBotUpkeepPart,
  type ManagedBotUpkeepRunRecord,
} from '../../../../lib/overdeck/managed-bot-upkeep-records.js';
import { isShutdownDrainingSync } from '../../../../lib/shutdown/drain-record.js';
import { managedBotHostAvailability, defaultManagedBotDirectoryDeps } from './identity-directory.js';
import { gateManagedBotSpend, type ManagedBotSpendGate } from './upkeep-limits.js';
import { askManagedBotModel, type AskManagedBotModel } from './upkeep-model.js';

export interface ManagedBotUpkeepQuestion {
  readonly system: string;
  readonly prompt: string;
  readonly schema: Record<string, unknown>;
  readonly found: number;
  /** Stores what the answer gives, and says how much that is. Throws when it is no answer. */
  apply(answer: unknown): number | Promise<number>;
}

/** One part of the upkeep. */
export interface ManagedBotUpkeepTask<Settings> {
  readonly part: ManagedBotUpkeepPart;
  readonly kind: ManagedBotSpendKind;
  /** The next time after this moment; null when there is none. */
  nextAt(settings: Settings, afterMs: number): number | null;
  /** Why the clock may not start it now. A person who asks for it is not held by this. */
  quiet?(settings: Settings, nowMs: number): ManagedBotUpkeepCode | null;
  /** Whether it has to wait until the bot is idle. A time that has come then stays due. */
  mustWait?(bot: ManagedBotProfile): boolean;
  /** The questions, one after the other, or why there is none. Asks no model. `made`: what there is without one. */
  prepare(bot: ManagedBotProfile, settings: Settings | null): Promise<{ readonly questions: readonly ManagedBotUpkeepQuestion[]; readonly code: ManagedBotUpkeepCode | null; readonly made?: number }>;
}

export interface ManagedBotUpkeepDeps {
  now: () => number;
  selfId: () => Promise<string>;
  isHostThere: (hostId: string) => Promise<boolean>;
  limits: ManagedBotSpendGate;
  ask: AskManagedBotModel;
  isDraining: () => boolean;
}

export interface ManagedBotUpkeepRuns {
  /** Starts what is due. Returns when that has ended. */
  pass(): Promise<void>;
  /** Starts one run because a person asked. `ended` is for who wants to wait. */
  start(bot: ManagedBotProfile, operationId: string): { readonly outcome: 'begun' | 'known' | 'busy'; readonly ended: Promise<void> };
  /** Why a run would be skipped now, or null. */
  blocked(bot: ManagedBotProfile): Promise<{ readonly code: ManagedBotUpkeepCode; readonly reason: string } | null>;
  list(botId: string): ManagedBotUpkeepRun[];
  stop(): void;
}

/** At most this much for one question. A budget with less for each turn gives less. */
export const MANAGED_BOT_UPKEEP_MAX_USD = 0.5;
export const managedBotUpkeepMaxUsd = (botId: string): number => Math.min(MANAGED_BOT_UPKEEP_MAX_USD, getManagedBotBudget(botId)?.turnUsd ?? MANAGED_BOT_UPKEEP_MAX_USD);
const RUNS_SHOWN = 10;

const REASONS: Record<ManagedBotUpkeepCode, string> = {
  'bot-paused': 'The bot is paused.',
  'bot-archived': 'The bot is archived.',
  'host-offline': 'The computer of the bot cannot be reached.',
  'other-computer': 'The bot runs on a linked computer. Only a bot of this computer can do this.',
  'runtime-not-read-only': 'Overdeck cannot take every tool away from a bot that runs with this program, so this is not done. Use Claude Code for it.',
  'quiet-hours': 'It was a quiet hour.',
  'nothing-new': 'There was nothing new, so no model was asked.',
  'sources-unread': 'Overdeck could not read any of the sources now, so no model was asked.',
  'some-sources-unread': 'Overdeck could not read all of the sources. What it could not read is missing here.',
  'bot-busy': 'The bot was working. It is tried again when the bot is idle.',
  'model-failed': 'The model gave no answer that could be used. Nothing was changed.',
  'some-failed': 'For one part the model gave no answer that could be used. Nothing was changed there, and it is asked again the next time.',
  interrupted: 'Overdeck stopped in the middle of it. Nothing was changed.',
  'budget-reached': 'The budget of the bot is used up.',
  'budget-busy': 'The bot works on as much as its budget allows at once.',
  'budget-not-enforceable': 'The bot has a ceiling, and its model has no known price, so Overdeck cannot keep to it.',
};
export const managedBotUpkeepReason = (code: ManagedBotUpkeepCode): string => REASONS[code];

const describe = (error: unknown): string => (error instanceof Error ? error.name : 'error');

export function runManagedBotUpkeep<Settings>(task: ManagedBotUpkeepTask<Settings>, settingsOf: (botId: string) => Settings | null, deps: ManagedBotUpkeepDeps = defaultManagedBotUpkeepDeps()): ManagedBotUpkeepRuns {
  const { limits } = deps;
  /** The runs of this process. Any other one that still says "running" was cut off. */
  const live = new Map<string, AbortController>();
  let passing: Promise<void> | null = null;

  async function refusal(bot: ManagedBotProfile): Promise<ManagedBotUpkeepCode | null> {
    if (bot.status !== 'active') return bot.status === 'paused' ? 'bot-paused' : 'bot-archived';
    if (bot.hostId !== await deps.selfId()) return await deps.isHostThere(bot.hostId) ? 'other-computer' : 'host-offline';
    if (!canRunManagedBot(bot.runtime.harness)) return 'runtime-not-read-only';
    return limits.refusal(bot.id, { ...bot.runtime, isLocal: true }, deps.now())?.code ?? (task.mustWait?.(bot) ? 'bot-busy' : null);
  }

  /** Asks one question for money that was set aside. Returns why it was not asked, or how much it gave. */
  async function ask(bot: ManagedBotProfile, run: { id: string; cause: string }, question: ManagedBotUpkeepQuestion, nth: number, signal: AbortSignal): Promise<ManagedBotUpkeepCode | number> {
    const agentId = `mbupkeep-${run.id}-${nth}`;
    const admitted = limits.admit({
      key: `${run.id}.${nth}`, botId: bot.id, hostId: bot.hostId, kind: task.kind, jobId: null, requester: { kind: 'operator', id: bot.hostId, label: 'You' }, installation: 'local', source: run.cause,
      model: bot.runtime.model, harness: bot.runtime.harness, isLocal: true, unattended: true, chatId: null, subject: run.id, attempt: nth,
    }, deps.now());
    if (!admitted.ok) return admitted.code;
    bindManagedBotSpend(admitted.spendId, { agentId, jobId: null });
    let isOver = false;
    try {
      const { system, prompt, schema } = question;
      const answer = await deps.ask({ bot, agentId, system, prompt, schema, capUsd: managedBotUpkeepMaxUsd(bot.id), signal });
      isOver = true;
      return await question.apply(answer);
    } finally {
      closeManagedBotSpend(admitted.spendId, { unused: false, code: isOver ? null : 'model-failed' }, deps.now());
    }
  }

  /** The message of a model can hold what it was asked, so only its kind is logged. */
  const log = (runId: string, error: unknown): void => console.error(`[managed-bot-upkeep] ${task.part} ${runId} failed: ${describe(error)}`);

  async function work(bot: ManagedBotProfile, run: { id: string; cause: ManagedBotUpkeepRun['cause'] }, settings: Settings | null, signal: AbortSignal): Promise<void> {
    const end = (state: 'done' | 'skipped' | 'failed', code: ManagedBotUpkeepCode | null, found = 0, made = 0) => endManagedBotUpkeepRun(run.id, { state, code, found, made }, deps.now());
    let found = 0;
    let made = 0;
    let failed = 0;
    try {
      const code = (run.cause === 'schedule' && settings !== null ? task.quiet?.(settings, deps.now()) : null) ?? await refusal(bot);
      if (code) return end('skipped', code);
      const { questions, code: note, made: already = 0 } = await task.prepare(bot, settings);
      made = already;
      if (questions.length === 0) return end(note === 'sources-unread' ? 'skipped' : 'done', note ?? (made > 0 ? null : 'nothing-new'), made, made);
      found = made + questions.reduce((sum, question) => sum + question.found, 0);
      for (const [index, question] of questions.entries()) {
        try {
          const gave = await ask(bot, run, question, index + 1, signal);
          if (typeof gave === 'string') return end(index === 0 && made === 0 ? 'skipped' : 'done', gave, found, made);
          made += gave;
        } catch (error) {
          // One part that fails each time must not keep the others from their turn.
          if (signal.aborted || (made === 0 && failed === questions.length - 1)) throw error;
          log(run.id, error);
          failed += 1;
        }
      }
      end('done', failed > 0 ? 'some-failed' : note, found, made);
    } catch (error) {
      log(run.id, error);
      end('failed', signal.aborted ? 'interrupted' : 'model-failed', found, made);
    }
  }

  function begin(bot: ManagedBotProfile, settings: Settings | null, key: string, cause: ManagedBotUpkeepRun['cause']): ReturnType<ManagedBotUpkeepRuns['start']> {
    const id = `mbu_${randomBytes(16).toString('hex')}`;
    const outcome = beginManagedBotUpkeepRun(bot, task.part, { id, key, cause }, deps.now());
    if (outcome !== 'begun') return { outcome, ended: Promise.resolve() };
    const abort = new AbortController();
    live.set(id, abort);
    return { outcome, ended: work(bot, { id, cause }, settings, abort.signal).finally(() => { live.delete(id); }) };
  }

  function endCutOff(): void {
    for (const run of listRunningManagedBotUpkeep()) {
      const { id, part } = run;
      if (part !== task.part || live.has(id)) continue;
      for (const spend of listManagedBotSpendOfRun(run)) closeManagedBotSpend(spend.id, { unused: false, code: 'interrupted' }, deps.now());
      endManagedBotUpkeepRun(id, { state: 'failed', code: 'interrupted' }, deps.now());
    }
  }

  async function startDue(): Promise<void> {
    if (deps.isDraining()) return;
    endCutOff();
    // A time that comes during another run stays due until that has ended.
    const busy = new Set(listRunningManagedBotUpkeep().filter(({ part }) => part === task.part).map(({ botId }) => botId));
    const started = listDueManagedBotUpkeep<Settings>(task.part, deps.now()).map((due) => {
      const bot = managedBotMirrorOf(due.botId) === null ? getManagedBot(due.botId) : null;
      if (busy.has(due.botId) || (bot?.status === 'active' && task.mustWait?.(bot))) return null;
      if (!claimManagedBotUpkeepTime(task.part, due, bot === null ? null : task.nextAt(due.settings, deps.now())) || bot === null) return null;
      return begin(bot, due.settings, `at:${due.nextAtMs}`, 'schedule').ended;
    });
    await Promise.all(started);
  }

  function view(run: ManagedBotUpkeepRunRecord): ManagedBotUpkeepRun {
    const { id, cause, state, code, startedAtMs, endedAtMs, found, made } = run;
    const spent = listManagedBotSpendOfRun(run);
    /** One amount that nobody knows makes the sum unknown. */
    const sum = (amounts: readonly (number | null)[]): number | null => (amounts.length === 0 || amounts.includes(null) ? null : amounts.reduce<number>((total, amount) => total + amount!, 0));
    return {
      id, cause, state, code, reason: code && REASONS[code], startedAt: new Date(startedAtMs).toISOString(), endedAt: endedAtMs === null ? null : new Date(endedAtMs).toISOString(), found, made,
      estimateUsd: sum(spent.map(({ estimateUsd }) => estimateUsd)), actualUsd: sum(spent.map(({ receipts, unpriced, actualUsd }) => (receipts === 0 || unpriced > 0 ? null : actualUsd))),
    };
  }

  return {
    pass: () => (passing ??= startDue().finally(() => { passing = null; })),
    start: (bot, operationId) => begin(bot, settingsOf(bot.id), `operation:${operationId}`, 'manual'),
    async blocked(bot) {
      const code = await refusal(bot);
      return code && { code, reason: REASONS[code] };
    },
    list: (botId) => listManagedBotUpkeepRuns(botId, task.part, RUNS_SHOWN).map(view),
    stop() { for (const abort of live.values()) abort.abort(); },
  };
}

export function defaultManagedBotUpkeepDeps(): ManagedBotUpkeepDeps {
  const { selfId, links, linkState } = defaultManagedBotDirectoryDeps();
  return {
    now: () => Date.now(), selfId, limits: gateManagedBotSpend(), ask: askManagedBotModel(), isDraining: isShutdownDrainingSync,
    async isHostThere(hostId) {
      const link = (await links()).find((candidate) => candidate.environmentId === hostId && candidate.revokedAt === null);
      return managedBotHostAvailability(hostId, await selfId(), link, linkState) === 'available';
    },
  };
}
