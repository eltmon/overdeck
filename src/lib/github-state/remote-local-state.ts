/**
 * PAN-7396: `gitHubLocalState()` for a process beside the dashboard (the
 * deacon). It copies the dashboard's answers over localhost and never asks
 * GitHub. A copy the dashboard has not confirmed lately answers null.
 */
import { INTERNAL_TOKEN_HEADER } from '../internal-token.js';
import { setGitHubLocalState } from './local-state.js';
import { type GitHubLocalStateSnapshot, localStateFrom, type RepositoryView } from './local-view.js';

export const REMOTE_POLL_MS = 30_000;
/** Without an answer from the dashboard for this long, the copy counts as unknown. */
export const REMOTE_MAX_AGE_MS = 90_000;
/** A refresh waits for the dashboard's next pulse, which is at most 30 s away and needs its answer too. */
const REQUEST_TIMEOUT_MS = 60_000;

/** What `GET /api/github/local-state` answers with status 200. */
export type RemoteLocalStateAnswer =
  | { mode: 'off' }
  | { mode: 'serve'; unchanged: true }
  | ({ mode: 'serve'; unchanged?: false } & GitHubLocalStateSnapshot);

export interface RemoteLocalStateOptions {
  dashboardUrl: string;
  token: string;
  fetch?: typeof fetch;
}

/** Returns the stop function. */
export function startRemoteGitHubLocalState(options: RemoteLocalStateOptions): () => void {
  const request = options.fetch ?? fetch;
  const listeners = new Set<(repositories: readonly string[]) => void>();
  const holds = new Map<string, number>();
  let copy: Record<string, RepositoryView> = {};
  let version: string | null = null;
  let answeredAt = 0;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const inFlight = new Set<AbortController>();

  const local = localStateFrom((repository) => (Date.now() - answeredAt <= REMOTE_MAX_AGE_MS ? copy[repository] ?? null : null), {
    refresh: (about) => read(about?.repository ?? true),
    hold: (repository) => {
      const name = repository.toLowerCase();
      holds.set(name, (holds.get(name) ?? 0) + 1);
      // The dashboard hears of the first hold now, not at the next poll.
      if (holds.get(name) === 1) void read();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = holds.get(name)! - 1;
        if (left > 0) holds.set(name, left);
        else holds.delete(name);
      };
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  let withdraw: (() => void) | null = setGitHubLocalState(local);

  const apply = (answer: RemoteLocalStateAnswer): void => {
    if (answer.mode === 'off') {
      // As in the dashboard: with the reader off there is no provider at all.
      withdraw?.();
      withdraw = null;
      copy = {};
      version = null;
      return;
    }
    answeredAt = Date.now();
    withdraw ??= setGitHubLocalState(local);
    if (answer.unchanged) return;
    const before = copy;
    copy = answer.repositories;
    version = answer.version;
    const changed = [...new Set([...Object.keys(before), ...Object.keys(copy)])]
      .filter((repository) => JSON.stringify(before[repository]) !== JSON.stringify(copy[repository]));
    if (changed.length > 0) for (const listener of listeners) listener(changed);
  };

  let sequence = 0;
  let applied = 0;
  /** Never rejects: a dashboard that does not answer leaves the copy to age. */
  async function read(refresh?: string | true): Promise<void> {
    if (stopped) return;
    const mine = ++sequence;
    const query = new URLSearchParams();
    if (version !== null) query.set('since', version);
    if (holds.size > 0) query.set('hold', [...holds.keys()].join(','));
    if (refresh !== undefined) query.set('refresh', refresh === true ? '1' : refresh);
    const abort = new AbortController();
    inFlight.add(abort);
    const timeout = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await request(`${options.dashboardUrl}/api/github/local-state?${query}`, {
        headers: { [INTERNAL_TOKEN_HEADER]: options.token }, signal: abort.signal,
      });
      if (!response.ok) return;
      const answer = await response.json() as RemoteLocalStateAnswer;
      // A slow refresh must not put an older answer over a newer one.
      if (stopped || mine < applied) return;
      applied = mine;
      apply(answer);
    } catch {
      // Not running, restarting, or too slow.
    } finally {
      clearTimeout(timeout);
      inFlight.delete(abort);
    }
  }

  const poll = async (): Promise<void> => {
    await read();
    if (stopped) return;
    timer = setTimeout(() => void poll(), REMOTE_POLL_MS);
    timer.unref();
  };
  void poll();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const abort of inFlight) abort.abort();
    withdraw?.();
  };
}
