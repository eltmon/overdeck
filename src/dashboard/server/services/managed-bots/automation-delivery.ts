/**
 * PAN-8192: takes the answer of a run to the thread of a connected chat that its rule names. See docs/managed-bots/automation.md.
 *
 * The run has ended before this begins, and nothing here starts it again. Every 10 seconds, for each answer that still has to go:
 *
 * 1. The access is checked as it is now: the version the operator confirmed, the bot, the person, and the thread. When one of them
 *    does not hold any more the answer is blocked. It stays in the chat of the run and goes nowhere else.
 * 2. It is `sending` in the database before anything is sent. A try the chat surely did not take is repeated after a growing pause, 8
 *    times at most. One that got no answer, also because the server stopped, is `unknown`: it is looked up in the thread by the name
 *    of the run first, or sent with the same id where the chat makes no second post of it.
 * 3. A chat that is not reached at all counts as no try. After a day it is over.
 */
import { getManagedBot } from '../../../../lib/overdeck/managed-bot-records.js';
import {
  getManagedBotRule,
  getManagedBotRuleRun,
  listDueManagedBotRuleDeliveries,
  listManagedBotRoomRules,
  type ManagedBotRuleDeliveryMove,
  type ManagedBotRuleRecord,
  type ManagedBotRuleRoomRef,
  type ManagedBotRuleRunRecord,
  moveManagedBotRuleDelivery,
} from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { inManagedBotChatTransaction, managedBotChatAnswerTo } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { type ChatRoomPort, chatRoomsOf } from '../chat-rooms.js';
import { mayHave } from './items-resume.js';

export interface ManagedBotDeliveryDeps {
  now: () => number;
  rooms: (door: ManagedBotRuleRoomRef['door']) => ChatRoomPort | null;
}

export interface ManagedBotDelivery {
  /** Looks once at every answer that is due. */
  pass(): Promise<void>;
  /** An answer is due now. */
  wake(): void;
  start(): void;
  stop(): void;
}

export const MANAGED_BOT_DELIVERY_TICK_MS = 10_000;
export const MANAGED_BOT_DELIVERY_TRIES = 8;
const FIRST_PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 30 * 60_000;
const GIVE_UP_MS = 86_400_000;
/** The clock of the chat can be behind this one. */
const CLOCK_SLACK_MS = 120_000;
/** Half of the day after which `chat-rooms.ts` writes a thread down as used. */
const KEEP_MS = 12 * 3_600_000;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const pauseAfter = (tries: number): number => Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (tries - 1));

/**
 * Whether the rule may answer in its thread now. `isPassing`: it can be right again without anybody changing the rule. It is asked
 * when the rule is saved, when it is confirmed, before each run and before each answer.
 */
export async function managedBotRuleRoom(
  { door, key }: ManagedBotRuleRoomRef,
  { owner, projectKey }: Pick<ManagedBotRuleRecord, 'owner' | 'projectKey'>,
  rooms: ManagedBotDeliveryDeps['rooms'] = chatRoomsOf,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly isPassing: boolean }> {
  const no = (code: string, isPassing = false) => ({ ok: false, code, isPassing }) as const;
  const found = await rooms(door)?.find(key) ?? 'later';
  if (found === 'later') return no('room-not-reached', true);
  if (found === 'gone' || found === 'off') return no(`room-${found}`);
  if (owner.kind !== 'operator' && (owner.kind !== 'chat' || owner.id !== found.requester || !found.isRequesterAllowed)) return no('room-not-theirs');
  // Like a chat: what one project is about is not told in the thread of another one.
  return found.projectKey !== null && found.projectKey !== projectKey ? no('room-other-project') : { ok: true };
}

/** What names a run in the text that goes out, and what an unsure one is looked up by. */
export const managedBotRunMark = (runId: string): string => `run ${runId.slice('mbrun_'.length, 'mbrun_'.length + 12)}`;

function textOf(rule: ManagedBotRuleRecord, run: ManagedBotRuleRunRecord, botName: string, answer: string): string {
  const plain = (words: string): string => words.replace(/[*_`~[\]<>|\\\s]+/g, ' ').trim();
  const { ref, head } = run.subject ?? { ref: null, head: null };
  return [
    `**${plain(rule.name)}** (${plain(botName)}, ${managedBotRunMark(run.id)})`,
    ...(ref === null ? [] : [`About ${ref}${head === null ? '' : ` at commit ${head.slice(0, 12)}`}.${run.code === 'older-head' ? ' It has another commit now.' : ''}`]),
    answer,
  ].join('\n\n');
}

export function deliverManagedBotRuns(deps: ManagedBotDeliveryDeps): ManagedBotDelivery {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  let isWoken = false;
  let keptAtMs = 0;

  /** Why the answer may not go there, whatever the chat says. */
  function refusalOf(run: ManagedBotRuleRunRecord): { readonly rule: ManagedBotRuleRecord; readonly botName: string } | { readonly code: string; readonly isPassing: boolean } {
    const rule = getManagedBotRule(run.ruleId);
    const isLive = rule !== null && rule.version === run.ruleVersion && rule.approvedVersion === run.ruleVersion && (rule.state === 'enabled' || rule.state === 'done');
    if (!isLive) return { code: 'rule-stopped', isPassing: false };
    const bot = getManagedBot(rule.botId);
    if (!bot || bot.status === 'archived') return { code: 'bot-gone', isPassing: false };
    if (!mayHave(bot, rule, deps.now())) return { code: 'no-access', isPassing: false };
    return bot.status === 'active' ? { rule, botName: bot.name } : { code: 'bot-unavailable', isPassing: true };
  }

  async function deliver(run: ManagedBotRuleRunRecord): Promise<void> {
    const room = run.room!;
    const from = run.delivery!;
    const isUnsure = from === 'sending' || from === 'unknown';
    const move = (state: NonNullable<ManagedBotRuleRunRecord['delivery']>, to: ManagedBotRuleDeliveryMove): boolean => {
      // Somebody stopped it while the thread was looked at. Only what was found there still counts.
      if (state === 'unknown' && to.state !== 'delivered' && getManagedBotRuleRun(run.id)!.deliveryNextMs === null) return false;
      return moveManagedBotRuleDelivery(run.id, [state], to, deps.now());
    };
    const isOver = deps.now() - run.deliverySinceMs! > GIVE_UP_MS;
    /** An answer that may be there already stays unknown: nobody can say that nothing was sent. */
    const end = (state: NonNullable<ManagedBotRuleRunRecord['delivery']>, to: 'blocked' | 'failed', code: string): void => void move(state, { state: isUnsure ? 'unknown' : to, code });
    const wait = (state: NonNullable<ManagedBotRuleRunRecord['delivery']>, code: string): void => {
      if (isOver) return end(state, 'failed', 'gave-up');
      move(state, { state: isUnsure ? 'unknown' : 'pending', code, nextMs: deps.now() + FIRST_PAUSE_MS });
    };
    const again = (state: NonNullable<ManagedBotRuleRunRecord['delivery']>, to: 'pending' | 'unknown', code: string): void => {
      const tries = run.deliveryTries + 1;
      if (tries < MANAGED_BOT_DELIVERY_TRIES && !isOver) return void move(state, { state: to, code, tries, nextMs: deps.now() + pauseAfter(tries) });
      move(state, { state: to === 'unknown' ? 'unknown' : 'failed', code: to === 'unknown' ? 'room-cannot-tell' : 'gave-up', tries });
    };

    const before = refusalOf(run);
    if ('code' in before) return before.isPassing ? wait(from, before.code) : end(from, 'blocked', before.code);
    const access = await managedBotRuleRoom(room, before.rule, deps.rooms);
    if (!access.ok) return access.isPassing ? wait(from, access.code) : end(from, 'blocked', access.code);
    const port = deps.rooms(room.door)!;
    if (isUnsure && port.holds !== null) {
      try {
        if (await port.holds(room.key, managedBotRunMark(run.id), run.deliverySinceMs! - CLOCK_SLACK_MS)) return void move(from, { state: 'delivered' });
      } catch {
        return again(from, 'unknown', 'room-cannot-tell');
      }
    }
    const answer = run.messageId === null ? null : managedBotChatAnswerTo(run.messageId);
    if (answer === null) return end(from, 'failed', 'no-answer');

    const post = inManagedBotChatTransaction(() => {
      const now = refusalOf(getManagedBotRuleRun(run.id)!);
      if ('code' in now) return null;
      return move(from, { state: 'sending' }) ? { id: `rule:${run.id}`, markdown: textOf(now.rule, run, now.botName, answer.text) } : null;
    });
    // Something changed this moment. The next look says what.
    if (post === null) return;
    const sent = await port.send(room.key, post);
    // An earlier try can have arrived after all where nobody could look.
    const [waiting, lost] = isUnsure && port.holds === null ? ['unknown', 'unknown'] as const : ['pending', 'failed'] as const;
    switch (sent) {
      case 'posted': return void move('sending', { state: 'delivered' });
      case 'unsure': return again('sending', 'unknown', 'room-cannot-tell');
      // Nothing arrived now, and the thread was looked at before, or makes no second post.
      case 'later': return again('sending', waiting, 'room-not-reached');
      case 'offline': return void move('sending', isOver ? { state: lost, code: 'gave-up' } : { state: waiting, code: 'room-not-reached', nextMs: deps.now() + FIRST_PAUSE_MS });
      case 'refused': return void move('sending', { state: lost, code: 'room-refused' });
      case 'gone': case 'off': return void move('sending', { state: 'blocked', code: `room-${sent}` });
    }
  }

  /** Overdeck forgets a thread that nobody used for 30 days, and some rules run less often. */
  async function keepRooms(): Promise<void> {
    if (deps.now() - keptAtMs < KEEP_MS) return;
    const rooms = listManagedBotRoomRules().map(({ destination }) => destination as ManagedBotRuleRoomRef);
    if (rooms.some(({ door }) => deps.rooms(door) === null)) return;
    keptAtMs = deps.now();
    for (const { door, key } of rooms) await deps.rooms(door)!.find(key);
  }

  async function look(): Promise<void> {
    await keepRooms().catch((error: unknown) => console.error(`[managed-bot-delivery] ${describe(error)}`));
    for (const run of listDueManagedBotRuleDeliveries(deps.now())) {
      try {
        await deliver(run);
      } catch (error) {
        console.error(`[managed-bot-delivery] run ${run.id}: ${describe(error)}`);
      }
    }
  }

  function pass(): Promise<void> {
    running ??= look().finally(() => { running = null; });
    return running;
  }
  const lookNow = (): void => void pass().catch((error: unknown) => console.error(`[managed-bot-delivery] ${describe(error)}`));

  return {
    pass,
    wake() {
      // A second dashboard runs no rules. The one that does takes it over within one tick.
      if (timer === null) return;
      if (running === null) return lookNow();
      if (isWoken) return;
      isWoken = true;
      void running.catch(() => undefined).then(() => {
        isWoken = false;
        lookNow();
      });
    },
    start() {
      if (timer) return;
      timer = setInterval(lookNow, MANAGED_BOT_DELIVERY_TICK_MS);
      timer.unref?.();
      lookNow();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export const defaultManagedBotDeliveryDeps = (): ManagedBotDeliveryDeps => ({ now: () => Date.now(), rooms: chatRoomsOf });
