/**
 * PAN-7396: what every GitHub door shares on its way to `networkCall`: the
 * lane, the bound on the wait for a slot, and the `unreachable` ledger line.
 *
 * The time limit of the request itself belongs inside `run`. It then counts
 * from the moment the request is sent, and one that ends there tells the
 * breaker that GitHub did not answer.
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { noteAnswered } from '../network/breaker.js';
import { isCertificateFailure, isConnectionFailure } from '../network/failure.js';
import { currentNetworkLane, defaultNetworkLane, networkCall, NetworkPausedError, type NetworkLane } from '../network/network-call.js';
import { currentGitHubCaller } from './caller-context.js';
import { queueLedgerEntry, type LedgerEntryInput } from './ledger.js';
import { laneForGitHubCaller } from './no-answer.js';

export const GITHUB_API_HOST = 'api.github.com';

/** A write always goes ahead; a read follows the enclosing lane, else the process default (a CLI command), else its caller. */
export function gitHubLane(caller: GitHubQuotaCaller | undefined, write: boolean): NetworkLane {
  if (write) return 'foreground';
  return currentNetworkLane()
    ?? (defaultNetworkLane() === 'foreground' ? 'foreground' : laneForGitHubCaller(caller ?? 'other'));
}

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
}

/** Run one GitHub request (or `gh` process) through `networkCall`. */
export async function gitHubNetworkCall<T>(options: GitHubNetworkCallOptions, run: () => Promise<T>): Promise<T> {
  const { caller = currentGitHubCaller(), write, waitLimitMs, signal, ledger } = options;
  const wait = new AbortController();
  const timer = waitLimitMs === undefined || waitLimitMs <= 0 ? undefined
    : setTimeout(() => wait.abort(new NetworkPausedError(GITHUB_API_HOST, 'busy', Date.now() + 30_000)), waitLimitMs);
  timer?.unref?.();
  let sent = false;
  try {
    return await networkCall({
      host: GITHUB_API_HOST,
      lane: gitHubLane(caller, write),
      signal: signal ? AbortSignal.any([signal, wait.signal]) : wait.signal,
    }, () => {
      clearTimeout(timer);
      sent = true;
      return run();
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

/** `fetch` that tells the breaker GitHub answered, whatever the status and whatever the caller does with it. */
export async function gitHubFetch(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  const response = await fetchImpl(url, init);
  noteAnswered(GITHUB_API_HOST);
  return response;
}
