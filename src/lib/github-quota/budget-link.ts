/**
 * PAN-7438: the dashboard server and its Deacon share one GitHub budget.
 *
 * The server owns it, because it lives longer: a new Deacon finds the old count. The Deacon asks and reports
 * over the IPC channel to its parent. While the budget only reports, the Deacon tells and does not wait. When it
 * is enforced, a look of the Deacon waits up to 5 seconds, and is refused without an answer. Everything else goes out
 * without waiting.
 */
import { GITHUB_QUOTA_CALLERS, type GitHubLooks, type GitHubStartReport } from '@overdeck/contracts';

import { startWireCount, type WireTally } from '../network/wire-count.js';
import { GITHUB_BUDGET_ENFORCED, GitHubBudget, setGitHubBudgetDoor, type BudgetCall, type BudgetDoor, type CallClass } from './budget.js';
import { GITHUB_API_HOST } from './github-door.js';
import { recordStart, type StartRecorder } from './start-record.js';

/** How long the Deacon waits for the server's answer. */
export const BUDGET_ANSWER_MS = 5_000;
/** After no answer, asking again is pointless for this long. */
const NO_ANSWER_RETRY_MS = 30_000;

/** `ask` is null when nobody waits for an answer. */
interface AskMessage { type: 'github-budget'; ask: number | null; call: BudgetCall }
/** `call` is null for a request that did not pass the door. */
interface SentMessage { type: 'github-budget-sent'; call: BudgetCall | null; sent: WireTally }
interface AnswerMessage { type: 'github-budget-answer'; ask: number; until: number | null }

/** The Deacon's end of the IPC channel. */
export interface ParentChannel {
  send(message: AskMessage | SentMessage): void;
  onMessage(listener: (message: unknown) => void): void;
}

const CLASSES: ReadonlySet<unknown> = new Set<CallClass>(['deliberate', 'write', 'work', 'pulse', 'background']);
const CALLERS: ReadonlySet<unknown> = new Set(GITHUB_QUOTA_CALLERS);

const fieldsOf = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function readCall(value: unknown): BudgetCall | null {
  const { id, caller, class: kind, from, waitedFor } = fieldsOf(value);
  if (typeof id !== 'string' || !/^\d+-\d+$/.test(id) || !CALLERS.has(caller) || !CLASSES.has(kind) || from !== 'deacon') return null;
  return { id, caller, class: kind, from, ...(waitedFor === true ? { waitedFor } : {}) } as BudgetCall;
}

function readTally(value: unknown): WireTally | null {
  const { requests, connections, estimated } = fieldsOf(value);
  return isCount(requests) && isCount(connections) && typeof estimated === 'boolean' ? { requests, connections, estimated } : null;
}

/** What the Deacon's door asks. The budget itself is in the parent. */
export function deaconBudgetDoor(channel: ParentChannel, options: { enforced?: boolean } = {}): BudgetDoor {
  const enforced = options.enforced ?? GITHUB_BUDGET_ENFORCED;
  const waiting = new Map<number, (until: number | null) => void>();
  let lastAsk = 0;
  channel.onMessage((message) => {
    const { type, ask, until } = fieldsOf(message);
    if (type !== 'github-budget-answer' || (until !== null && !isCount(until))) return;
    waiting.get(ask as number)?.(until);
  });
  return {
    from: 'deacon',
    enforced,
    enter(call) {
      if (!enforced || call.class === 'write' || call.class === 'work' || call.class === 'deliberate') {
        channel.send({ type: 'github-budget', ask: null, call });
        return null;
      }
      lastAsk += 1;
      const ask = lastAsk;
      return new Promise((resolve) => {
        const answer = (until: number | null) => {
          clearTimeout(timer);
          waiting.delete(ask);
          resolve(until);
        };
        const timer = setTimeout(() => {
          answer(Date.now() + NO_ANSWER_RETRY_MS);
          // The server may have given the call a place after all.
          channel.send({ type: 'github-budget-sent', call, sent: { requests: 0, connections: 0, estimated: false } });
        }, BUDGET_ANSWER_MS);
        waiting.set(ask, answer);
        channel.send({ type: 'github-budget', ask, call });
      });
    },
    settle(call, sent) {
      channel.send({ type: 'github-budget-sent', call, sent });
    },
  };
}

/**
 * The server's side: handles one message of the Deacon. True when it was about the budget, also when it was
 * malformed and dropped. A server without a budget lets every call go.
 */
export function answerDeaconBudget(budget: GitHubBudget | null, message: unknown, reply: (answer: AnswerMessage) => void): boolean {
  const { type, ask, call: rawCall, sent: rawSent } = fieldsOf(message);
  if (type === 'github-budget') {
    const call = readCall(rawCall);
    if (call === null || (ask !== null && !isCount(ask))) return true;
    const until = budget?.enter(call) ?? null;
    if (ask !== null) reply({ type: 'github-budget-answer', ask, until });
    return true;
  }
  if (type !== 'github-budget-sent') return false;
  const call = readCall(rawCall);
  const sent = readTally(rawSent);
  if (sent === null) return true;
  if (call !== null) budget?.settle(call, sent);
  else if (rawCall === null) budget?.outside(sent);
  return true;
}

let serverBudget: GitHubBudget | null = null;
let serverStart: StartRecorder | null = null;

/** The budget of this dashboard server; null in a peer dashboard and in every other process. */
export function serverGitHubBudget(): GitHubBudget | null {
  return serverBudget;
}

/** What this start of the server and its Deacon asked GitHub; null without a budget. */
export function serverStartReport(): GitHubStartReport | null {
  return serverStart?.report() ?? null;
}

/** The looks of the last full hour after the start, else of the running one; null in the start and without a budget (PAN-7648). */
export function serverHourReport(): GitHubLooks | null {
  return serverStart?.hour() ?? null;
}

/** For the shutdown, once the Deacon has ended: a start or an hour that is not over gets its line now. */
export async function finishServerStart(): Promise<void> {
  await serverStart?.finish();
}

/** For the dashboard server, before anything can ask GitHub. The start counts from the start of the process. Returns the stop function. */
export function startServerGitHubBudget(options: { isPeerDashboard: boolean; startedAt?: number; enforced?: boolean; places?: number }): () => void {
  if (options.isPeerDashboard) return () => undefined;
  const budget = new GitHubBudget({ ...options, startedAt: options.startedAt ?? Math.round(Date.now() - process.uptime() * 1_000) });
  serverBudget = budget;
  serverStart = recordStart(budget);
  setGitHubBudgetDoor(budget);
  const stopCount = startWireCount(GITHUB_API_HOST, (what) => { budget.outside(one(what)); });
  return () => {
    stopCount();
    setGitHubBudgetDoor(null);
    serverBudget = null;
    serverStart = null;
  };
}

/** For the Deacon, before anything can ask GitHub. */
export function startDeaconGitHubBudget(channel: ParentChannel = parentChannel(), options: { enforced?: boolean } = {}): void {
  setGitHubBudgetDoor(deaconBudgetDoor(channel, options));
  startWireCount(GITHUB_API_HOST, (what) => { channel.send({ type: 'github-budget-sent', call: null, sent: one(what) }); });
}

function one(what: 'request' | 'connection'): WireTally {
  return { requests: what === 'request' ? 1 : 0, connections: what === 'connection' ? 1 : 0, estimated: false };
}

function parentChannel(): ParentChannel {
  return {
    // With a callback, a closed channel is no `error` event of the process.
    send: (message) => { if (process.connected) process.send?.(message, undefined, undefined, () => undefined); },
    onMessage: (listener) => { process.on('message', listener); },
  };
}
