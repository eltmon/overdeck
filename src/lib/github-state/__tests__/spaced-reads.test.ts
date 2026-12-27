/** PAN-7396: how patrols and loops space the reads they make themselves. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { networkCall, NetworkPausedError, resetNetworkCallsForTests } from '../../network/network-call.js';
import { DECISION_RETRY_MS, decisionAnswer, decisionRead, resetDecisionReadsForTests } from '../decision-read.js';
import { setGitHubLocalState } from '../local-state.js';
import { localStateFrom } from '../local-view.js';
import { createLookAgain } from '../look-again.js';
import { gitHubRepositoryOfUrl, paceByRepositories, UNPROMPTED_READ_MS } from '../repository-watch.js';

const PR = 'https://github.com/O/Repo/pull/7';
const WORK = { kind: 'merge', subject: 'PAN-7' } as const;
let withdraw: () => void = () => undefined;
let listeners: Set<(repositories: readonly string[]) => void>;
let held: string[];

function serve(): void {
  withdraw = setGitHubLocalState(localStateFrom(() => null, {
    refresh: async () => undefined,
    hold: (repository) => { held.push(repository); return () => { held.splice(held.indexOf(repository), 1); }; },
    onChange: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDecisionReadsForTests();
  listeners = new Set();
  held = [];
});
afterEach(() => {
  withdraw();
  withdraw = () => undefined;
  vi.useRealTimers();
});

describe('decisionRead', () => {
  const lost = () => networkCall({ host: 'api.github.com' }, async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
  });
  const answered = () => networkCall({ host: 'api.github.com' }, async () => 'answer');

  it('after a lost answer asks no more until the retry time, and then again', async () => {
    const read = vi.fn(lost);
    await expect(decisionRead(WORK, read)).rejects.toThrow('fetch failed');
    for (let minute = 0; minute < 9; minute += 1) {
      await expect(decisionRead(WORK, read)).rejects.toBeInstanceOf(NetworkPausedError);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DECISION_RETRY_MS);
    read.mockImplementation(answered as never);
    await expect(decisionRead(WORK, read)).resolves.toBe('answer');
  });

  it('asks at once when somebody else got an answer', async () => {
    await decisionRead(WORK, lost).catch(() => undefined);
    await answered();
    await expect(decisionRead(WORK, answered)).resolves.toBe('answer');
  });
});

describe('decisionAnswer', () => {
  const says = (ready: boolean) => () => networkCall({ host: 'api.github.com' }, async () => ({ ready }));
  const refused = (answer: { ready: boolean }) => !answer.ready;

  it('passes on what GitHub says, also a refusal', async () => {
    await expect(decisionAnswer(WORK, says(true), refused)).resolves.toEqual({ ready: true });
    await expect(decisionAnswer(WORK, says(false), refused)).resolves.toEqual({ ready: false });
  });

  it('is null when a reader made a refusal of a lost answer, and while asking is pointless', async () => {
    const lost = async () => {
      await networkCall({ host: 'api.github.com' }, async () => { throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }); }).catch(() => undefined);
      return { ready: false };
    };
    await expect(decisionAnswer(WORK, lost, refused)).resolves.toBeNull();
    const read = vi.fn(says(true));
    await expect(decisionAnswer(WORK, read, refused)).resolves.toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('throws an error that is not about the network', async () => {
    await expect(decisionAnswer(WORK, async () => { throw new Error('broken record'); }, refused)).rejects.toThrow('broken record');
  });
});

describe('createLookAgain', () => {
  it('is due again after a change or the time, and always where no state is served', () => {
    const looks = createLookAgain(60_000);
    looks.looked('a', 'v1');
    expect(looks.due('a', 'v1')).toBe(true);
    serve();
    expect(looks.due('a', 'v1')).toBe(false);
    expect(looks.due('a', 'v2')).toBe(true);
    expect(looks.due('b', 'v1')).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(looks.due('a', 'v1')).toBe(true);
  });
});

describe('paceByRepositories', () => {
  /** Resolves with how long the wait took. */
  async function waited(pace: ReturnType<typeof paceByRepositories>, urls: Array<string | null>, changeAt?: number): Promise<number> {
    const from = Date.now();
    let took = -1;
    void pace.wait(urls, 10_000).then(() => { took = Date.now() - from; }); // wall-clock-ok: fake timers
    for (let second = 0; second < 90 && took < 0; second += 1) { // turn-count-ok: fake clock, no I/O
      if (second * 1_000 === changeAt) for (const listener of listeners) listener(['o/repo']);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return took;
  }

  it('polls where no state is served', async () => {
    const pace = paceByRepositories();
    expect(await waited(pace, [PR])).toBe(10_000);
    expect(await waited(pace, [PR])).toBe(10_000);
  });

  it('waits for a change of the repository, a minute at most, and lets go of it', async () => {
    serve();
    const pace = paceByRepositories();
    expect(await waited(pace, [PR])).toBe(10_000);
    expect(held).toEqual(['o/repo']);
    expect(await waited(pace, [PR])).toBe(UNPROMPTED_READ_MS);
    expect(await waited(pace, [PR], 20_000)).toBe(20_000);
    pace.stop();
    expect(held).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('never reads faster than asked, however many changes arrive', async () => {
    serve();
    const pace = paceByRepositories();
    const first = pace.wait([PR], 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await first;
    const chatter = setInterval(() => listeners.forEach((listener) => listener(['O/Repo'])), 1_000);
    for (const pollMs of [30_000, 120_000]) {
      let done = false;
      void pace.wait([PR], pollMs).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(pollMs - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    }
    clearInterval(chatter);
    pace.stop();
  });

  it('polls while a pull request on another forge waits too, and slowly when no address is known', async () => {
    serve();
    const pace = paceByRepositories();
    const other = 'https://gitlab.com/g/p/-/merge_requests/3';
    await waited(pace, [PR, other]);
    expect(await waited(pace, [PR, other])).toBe(10_000);
    expect(await waited(pace, [other])).toBe(10_000);
    expect(await waited(pace, [null])).toBe(UNPROMPTED_READ_MS);
    pace.stop();
  });

  it('names a repository only for a github.com pull request', () => {
    expect(gitHubRepositoryOfUrl(PR)).toBe('O/Repo');
    expect(gitHubRepositoryOfUrl('https://github.example.com/O/Repo/pull/7')).toBeNull();
    expect(gitHubRepositoryOfUrl(null)).toBeNull();
  });
});
