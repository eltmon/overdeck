/**
 * PAN-7396: what every GitHub door shares on its way to `networkCall`: the
 * lane, the bound on the wait for a slot, and the `unreachable` ledger line.
 *
 * The time limit of the request itself belongs inside `run`. It then counts
 * from the moment the request is sent, and one that ends there tells the
 * breaker that GitHub did not answer.
 *
 * PAN-7438: in the dashboard server and its Deacon the door also asks the
 * budget (`budget.ts`) and tells it what the call really sent.
 *
 * PAN-7439: a process that keeps its connections to GitHub sets a transport. Its requests then take turns for
 * these connections, and a `gh` process takes a turn of another kind, because it opens its own.
 *
 * PAN-7625: a call that names its limit waits here while GitHub has asked for a pause (`burst-pause.ts`): before its turn,
 * and before every time limit. Only the outermost call waits; one inside it would do so in its turn and under its limit.
 * Writes of a process are one second apart (`write-turn.ts`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { callSite } from '../call-site.js';
import { noteAnswered } from '../network/breaker.js';
import { isCertificateFailure, isConnectionFailure } from '../network/failure.js';
import { currentNetworkLane, defaultNetworkLane, isDeliberate, isWaitedFor, networkCall, type NetworkLane, NetworkPausedError } from '../network/network-call.js';
import { countsWire, newWireTally, withWireTally, type WireTally } from '../network/wire-count.js';
import { classOfGitHubCall, gitHubBudgetDoor, nextBudgetCallId, type BudgetCall, type BudgetDoor } from './budget.js';
import { goesOnceMore, passBurstPause, stoppedBy, type CallLimit, type Patience } from './burst-pause.js';
import { currentGitHubCaller } from './caller-context.js';
import { addToGitHubEvent, currentGitHubEvent, type GitHubEvent } from './event.js';
import { queueLedgerEntry, type LedgerEntryInput } from './ledger.js';
import { laneForGitHubCaller } from './no-answer.js';
import { takeWriteTurn } from './write-turn.js';

export const GITHUB_API_HOST = 'api.github.com';

/** A write always goes ahead; a read follows the enclosing lane, else the process default (a CLI command), else its caller. */
export function gitHubLane(caller: GitHubQuotaCaller | undefined, write: boolean): NetworkLane {
  if (write) return 'foreground';
  return currentNetworkLane()
    ?? (defaultNetworkLane() === 'foreground' ? 'foreground' : laneForGitHubCaller(caller ?? 'other'));
}

/** What a call to `fetch` is. Its type also has members of the runtime, which no replacement needs. */
export type SendRequest = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** How a process sends its requests to GitHub. */
export interface GitHubTransport {
  send: SendRequest;
  /** Runs one call with a connection of its own. `onlyFirst`: nobody waits for it, so it never uses the second one. */
  around?: <T>(run: () => Promise<T>, options: { onlyFirst: boolean; lane: NetworkLane }) => Promise<T>;
}

let transport: GitHubTransport | null = null;

/** `null` (the default): plain `fetch`, which opens connections as it likes. */
export function setGitHubTransport(next: GitHubTransport | null): void {
  transport = next;
}

/** With two turns a live read waits longer than with four. It is given up after this, whatever its own limit. */
const LIVE_READ_WAIT_MS = 60_000;

/** Every REST method but GET and HEAD changes something. */
export function isWriteMethod(method: string | undefined): boolean {
  return !/^(?:GET|HEAD)$/i.test(method ?? 'GET');
}

export interface GitHubNetworkCallOptions {
  /** Default: the caller of the enclosing `withGitHubCaller`. */
  caller?: GitHubQuotaCaller;
  write: boolean;
  /** The longest wait for a slot; a longer one is given up unsent. */
  waitLimitMs?: number;
  /** The caller's own signal: a call it gave up is not sent. */
  signal?: AbortSignal | null;
  /** The ledger line to write when the request was sent and got no answer. Its cost becomes 0. */
  ledger?: LedgerEntryInput;
  /** `run` starts a program (`gh`) that opens its own connection. */
  program?: boolean;
  /** Which of GitHub's limits the call counts against. Without it, no burst pause holds it. */
  limit?: CallLimit;
  /** `stop`: a burst pause that holds the call ends it, in place of a wait. For a caller that has to look again after a pause. */
  inPause?: 'stop';
  /** Shared by the tries of one call, when its caller tells a refusal only after the call (`withOnceMore`). */
  patience?: Patience;
}

/** Whether a call waits for the end of a burst pause. All others are looks that nobody waits for. */
export function waitsInPause(caller: GitHubQuotaCaller | undefined, write: boolean): boolean {
  const lane = gitHubLane(caller, write);
  return lane === 'foreground' || isWaitedFor() || !['pulse', 'background'].includes(classOfGitHubCall(caller, write, lane, currentGitHubEvent() !== null));
}

/** Set around a call that is under way. A timer keeps this context after the call, so it says whether it still counts. */
const underWay = new AsyncLocalStorage<{ live: boolean }>();
const isInsideCall = (): boolean => underWay.getStore()?.live === true;

/** A pause began while the call waited for its turn. */
class PauseBegan extends Error {}

/**
 * For a door that learns only after its call that GitHub refused it: `attempt` throws `GitHubRateLimitedError`, and is run
 * once more after the pause. `mayRepeat`: false when a part of it may have arrived.
 */
export async function withOnceMore<T>(
  { caller = currentGitHubCaller(), write, mayRepeat = () => true }: { caller?: GitHubQuotaCaller; write: boolean; mayRepeat?: (refusal: unknown) => boolean },
  attempt: (patience: Patience) => Promise<T>,
): Promise<T> {
  const patience: Patience = {};
  const waits = waitsInPause(caller, write) && !isInsideCall();
  try {
    return await attempt(patience);
  } catch (error) {
    if (!mayRepeat(error) || !goesOnceMore(error, waits, patience)) throw error;
    return attempt(patience);
  }
}

/** Set around a call that has its place. A timer keeps this context after the call is over, so it says whether it still counts. */
const callWithPlace = new AsyncLocalStorage<{ live: boolean }>();

/** Sends one call, and says what it really sent: also when it failed. */
async function sendCounted<T>(event: GitHubEvent | null, send: () => Promise<T>, sent: (tally: WireTally) => void): Promise<T> {
  const place = { live: true };
  const tally = newWireTally();
  try {
    return await withWireTally(tally, () => callWithPlace.run(place, send));
  } finally {
    place.live = false;
    // A process that does not watch its requests knows only that it sent this call.
    if (event) addToGitHubEvent(event, countsWire() ? tally.requests : Math.max(1, tally.requests));
    sent(tally);
  }
}

/** Asks the budget, then sends. An error of the budget never fails the call, and a budget that only reports never delays it. */
async function sendWithinBudget<T>(door: BudgetDoor, call: BudgetCall, event: GitHubEvent | null, send: () => Promise<T>): Promise<T> {
  let verdict: ReturnType<BudgetDoor['enter']> = null;
  try {
    verdict = door.enter(call);
  } catch {
    // Send it.
  }
  const settled = Promise.resolve(verdict).catch(() => null);
  if (door.enforced) {
    const until = await settled;
    if (until !== null) throw new NetworkPausedError(GITHUB_API_HOST, 'budget', until);
  }
  return sendCounted(event, send, (tally) => {
    try {
      door.settle(call, tally);
    } catch {
      // The answer matters more than the count.
    }
  });
}

const namedWithoutEvent = new Set<string>();

/** PAN-7520: a live read that names no work is a look, and an enforced budget can refuse it. Named once for each place in the code. */
function nameWithoutEvent(write: boolean, caller: GitHubQuotaCaller | undefined): void {
  const line = `${write ? 'a write' : 'a live read'} without an event: ${callSite() ?? `(no name, caller ${caller ?? 'unknown'})`}`;
  if (namedWithoutEvent.has(line)) return;
  namedWithoutEvent.add(line);
  console.log(`[github-budget] ${line}`);
}

/** Run one GitHub request (or `gh` process) through `networkCall`, after the end of a burst pause of its limit. */
export async function gitHubNetworkCall<T>(options: GitHubNetworkCallOptions, run: () => Promise<T>): Promise<T> {
  const { caller = currentGitHubCaller(), write, signal, limit, patience = {} } = options;
  if (isInsideCall()) return sendInTurn(options, run);
  const important = waitsInPause(caller, write);
  const waits = important && options.inPause !== 'stop';
  for (;;) {
    if (limit) await passBurstPause(limit, { important, waits }, patience, signal);
    const endWriteTurn = write ? await takeWriteTurn(isDeliberate(), signal) : null;
    const place = { live: true };
    try {
      return await sendInTurn(options, () => {
        if (limit && stoppedBy(limit, important)) throw new PauseBegan();
        endWriteTurn?.(true);
        return underWay.run(place, run);
      });
    } catch (error) {
      // Without a limit nobody knows which pause to wait for, so nothing is repeated.
      if (!(error instanceof PauseBegan) && !(limit && goesOnceMore(error, waits, patience))) throw error;
    } finally {
      place.live = false;
      endWriteTurn?.(false);
    }
  }
}

async function sendInTurn<T>(options: GitHubNetworkCallOptions, run: () => Promise<T>): Promise<T> {
  const { caller = currentGitHubCaller(), write, waitLimitMs, signal, ledger, program = false } = options;
  const lane = gitHubLane(caller, write);
  // Taken here: the wait for a turn can be longer than the event.
  const event = currentGitHubEvent();
  const kind = classOfGitHubCall(caller, write, lane, event !== null);
  const waitedFor = isWaitedFor();
  if (event === null && !waitedFor && kind !== 'deliberate' && (write || lane === 'foreground') && gitHubBudgetDoor() !== null) nameWithoutEvent(write, caller);
  const wait = new AbortController();
  // A write keeps waiting: giving it up would lose a decision that is already taken.
  const maxWaitMs = transport === null || program || lane !== 'foreground' ? undefined : write ? Infinity : LIVE_READ_WAIT_MS;
  const timer = maxWaitMs !== undefined || waitLimitMs === undefined || waitLimitMs <= 0 ? undefined
    : setTimeout(() => wait.abort(new NetworkPausedError(GITHUB_API_HOST, 'busy', Date.now() + 30_000)), waitLimitMs);
  timer?.unref?.();
  const around = program ? undefined : transport?.around;
  let sent = false;
  const send = () => {
    sent = true;
    return around ? around(run, { onlyFirst: lane !== 'foreground', lane }) : run();
  };
  try {
    return await networkCall({
      host: GITHUB_API_HOST,
      lane,
      signal: signal ? AbortSignal.any([signal, wait.signal]) : wait.signal,
      slots: transport === null ? undefined : program ? 'program' : 'connection',
      maxWaitMs,
    }, () => {
      clearTimeout(timer);
      const budget = gitHubBudgetDoor();
      // A call inside another one is part of it.
      if (callWithPlace.getStore()?.live) return send();
      if (budget === null) return event ? sendCounted(event, send, () => undefined) : send();
      return sendWithinBudget(budget, {
        id: nextBudgetCallId(), caller: caller ?? 'other', class: kind, from: budget.from, ...(waitedFor ? { waitedFor } : {}),
      }, event, send);
    });
  } catch (error) {
    if (ledger && sent && (isConnectionFailure(error) || isCertificateFailure(error))) {
      queueLedgerEntry({ ...ledger, cost: 0, estimated: false, outcome: 'unreachable' });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `fetch` that tells the breaker GitHub answered, whatever the status and whatever the caller does with it. It goes over
 * the transport of this process. An injected `fetchImpl` stays as it is.
 */
export async function gitHubFetch(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  const send = transport !== null && fetchImpl === globalThis.fetch ? transport.send : fetchImpl;
  const response = await send(url, init);
  noteAnswered(GITHUB_API_HOST);
  return response;
}
