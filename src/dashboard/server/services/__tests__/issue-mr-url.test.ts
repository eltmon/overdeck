/** PAN-7396: an open issue page asks for the pull request's address every few seconds; GitHub hears of it only when nothing local can say. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ located: undefined as unknown }));
vi.mock('../../../../lib/cloister/pr-facts-preview.js', () => ({ locateIssuePr: () => mocks.located }));

import { setDeferred } from '../../../../lib/github-state/deferred.js';
import { setGitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { localStateFrom } from '../../../../lib/github-state/local-view.js';
import { FIRST_ANSWER_WAIT_MS, firstAnswerAsked, firstAnswerCame, holdForFirstAnswer, resetFirstAnswerForTests } from '../../../../lib/network/first-answer.js';
import { keepIssueMrUrls, readIssueMrUrl, resetIssueMrUrlForTests } from '../issue-mr-url.js';

const URL = 'https://github.com/o/r/pull/7';
const derivedUrl = vi.fn(async (): Promise<string | null> => null);
const askGitHub = vi.fn(async (): Promise<string | null> => URL);
let changedAt: string | null;
const read = () => readIssueMrUrl('PAN-7', '/w/pan-7', { derivedUrl, askGitHub, changedAt: () => changedAt });
let withdraw = () => undefined as void;

beforeEach(() => {
  vi.useFakeTimers();
  resetIssueMrUrlForTests();
  changedAt = '2026-12-27T06:00:00Z';
  derivedUrl.mockReset().mockResolvedValue(null);
  askGitHub.mockReset().mockResolvedValue(URL);
  mocks.located = undefined;
  withdraw = setGitHubLocalState(localStateFrom(() => null, { refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined }));
});
afterEach(() => { withdraw(); resetFirstAnswerForTests(); vi.useRealTimers(); });

describe('readIssueMrUrl', () => {
  it('answers from the derived state, then the local GitHub state, without a request', async () => {
    derivedUrl.mockResolvedValueOnce('https://gitlab.com/g/p/-/merge_requests/3');
    expect(await read()).toBe('https://gitlab.com/g/p/-/merge_requests/3');
    mocks.located = { kind: 'found', repository: 'o/r', pr: { key: { number: 7 } } };
    expect(await read()).toBe(URL);
    expect(askGitHub).not.toHaveBeenCalled();
  });

  it('asks GitHub once while the ticket stays the same, whatever the local state knows of it', async () => {
    for (const kind of ['unknown', 'not-listed', 'unknown'] as const) {
      mocks.located = { kind, repository: 'o/r' };
      for (let i = 0; i < 20; i += 1) {
        expect(await read()).toBe(URL);
        await vi.advanceTimersByTimeAsync(30_000);
      }
    }
    expect(askGitHub).toHaveBeenCalledTimes(1);
  });

  it('does not ask while the repository waits for its first turn, and uses up no look (PAN-7683)', async () => {
    mocks.located = { kind: 'unknown', repository: 'o/r' };
    try {
      setDeferred(['O/R'], 24 * 60 * 60_000);
      expect(await read()).toBeNull();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(await read()).toBeNull();
      expect(askGitHub).not.toHaveBeenCalled();
      setDeferred([], 0);
      expect(await read()).toBe(URL);
      // The ticket changed since: that says nothing about the address.
      setDeferred(['o/r'], 60_000);
      changedAt = '2026-12-27T07:00:00Z';
      expect(await read()).toBe(URL);
      expect(askGitHub).toHaveBeenCalledTimes(1);
    } finally {
      setDeferred([], 0);
    }
  });

  describe('a pull request that does not exist (PAN-7747)', () => {
    const store = new Map<string, { mark: string; value: unknown; at: number }>();
    const kept = {
      get: (key: string, mark: string) => { const entry = store.get(key); return entry?.mark === mark ? { value: entry.value, at: entry.at } : null; },
      set: vi.fn((key: string, mark: string, value: unknown) => { store.set(key, { mark, value: JSON.parse(JSON.stringify(value)), at: Date.now() }); }),
    };
    const restart = () => { resetIssueMrUrlForTests(); keepIssueMrUrls(kept as never); };
    beforeEach(() => {
      store.clear();
      kept.set.mockClear();
      restart();
      mocks.located = { kind: 'not-listed', repository: 'o/r' };
      askGitHub.mockResolvedValue(null);
    });

    it('is asked for once, also over hours and restarts, until the ticket changes', async () => {
      for (let hour = 0; hour < 48; hour += 1) {
        expect(await read()).toBeNull();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        if (hour % 5 === 4) restart();
      }
      expect(askGitHub).toHaveBeenCalledTimes(1);
      changedAt = '2026-12-28T06:00:00Z';
      askGitHub.mockResolvedValue(URL);
      expect(await read()).toBe(URL);
      restart();
      expect(await read()).toBe(URL);
      expect(askGitHub).toHaveBeenCalledTimes(2);
    });

    it('stands longer than the week after which a kept entry ends, while its page is used', async () => {
      await read();
      for (let day = 0; day < 10; day += 1) {
        await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
        restart();
        await read();
      }
      expect(Date.now() - [...store.values()][0]!.at).toBeLessThan(2 * 24 * 60 * 60_000); // wall-clock-ok: the faked clock
      expect(askGitHub).toHaveBeenCalledTimes(1);
    });

    it('is not asked for while no list holds the ticket, and is shown from the local state when it is opened', async () => {
      await read();
      restart();
      changedAt = null;
      expect(await read()).toBeNull();
      mocks.located = { kind: 'found', repository: 'o/r', pr: { key: { number: 7 } } };
      expect(await read()).toBe(URL);
      expect(askGitHub).toHaveBeenCalledTimes(1);
    });

    it('the date of a ticket that was loaded only after the question is no change, and the next one is', async () => {
      changedAt = null;
      await read();
      changedAt = '2026-12-27T06:00:00Z';
      expect(await read()).toBeNull();
      restart();
      await read();
      expect(askGitHub).toHaveBeenCalledTimes(1);
      changedAt = '2026-12-28T06:00:00Z';
      await read();
      expect(askGitHub).toHaveBeenCalledTimes(2);
    });

    it('a request without an answer says nothing: it is kept nowhere and asked again after a restart', async () => {
      askGitHub.mockRejectedValue(new Error('offline'));
      for (let i = 0; i < 20; i += 1) expect(await read()).toBeNull();
      expect(askGitHub).toHaveBeenCalledTimes(1);
      expect(kept.set).not.toHaveBeenCalled();
      restart();
      await read();
      expect(askGitHub).toHaveBeenCalledTimes(2);
    });
  });

  describe('before the first answer of a start (PAN-7637)', () => {
    beforeEach(() => {
      mocks.located = { kind: 'unknown', repository: 'o/r' };
      holdForFirstAnswer('api.github.com');
      firstAnswerAsked('api.github.com');
    });

    it('waits, and takes the address from what has just arrived', async () => {
      const page = read();
      await vi.advanceTimersByTimeAsync(3_000);
      mocks.located = { kind: 'found', repository: 'o/r', pr: { key: { number: 7 } } };
      firstAnswerCame('api.github.com');
      expect(await page).toBe(URL);
      expect(askGitHub).not.toHaveBeenCalled();
    });

    it('asks GitHub once when the answer names no pull request', async () => {
      const page = read();
      await vi.advanceTimersByTimeAsync(3_000);
      mocks.located = { kind: 'not-listed', repository: 'o/r' };
      firstAnswerCame('api.github.com');
      await page;
      await read();
      expect(askGitHub).toHaveBeenCalledTimes(1);
    });

    it('is not held longer than the wait, and does not ask, when no answer comes', async () => {
      const page = vi.fn();
      void read().then(page);
      await vi.advanceTimersByTimeAsync(FIRST_ANSWER_WAIT_MS + 1);
      expect(page).toHaveBeenCalledWith(null);
      expect(askGitHub).not.toHaveBeenCalled();
    });
  });

  it('a request without an answer is not repeated while the page stays open', async () => {
    askGitHub.mockRejectedValue(new Error('offline'));
    for (let i = 0; i < 20; i += 1) expect(await read()).toBeNull();
    expect(askGitHub).toHaveBeenCalledTimes(1);
  });
});
