/** PAN-7396: an open issue page asks for the pull request's address every few seconds; GitHub hears of it only when nothing local can say. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ located: undefined as unknown }));
vi.mock('../../../../lib/cloister/pr-facts-preview.js', () => ({ locateIssuePr: () => mocks.located }));

import { setGitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { localStateFrom } from '../../../../lib/github-state/local-view.js';
import { FIRST_ANSWER_WAIT_MS, firstAnswerAsked, firstAnswerCame, holdForFirstAnswer, resetFirstAnswerForTests } from '../../../../lib/network/first-answer.js';
import { MR_URL_LOOK_MS, readIssueMrUrl, resetIssueMrUrlForTests } from '../issue-mr-url.js';

const URL = 'https://github.com/o/r/pull/7';
const derivedUrl = vi.fn(async (): Promise<string | null> => null);
const askGitHub = vi.fn(async (): Promise<string | null> => URL);
const read = () => readIssueMrUrl('PAN-7', '/w/pan-7', { derivedUrl, askGitHub });
let withdraw = () => undefined as void;

beforeEach(() => {
  vi.useFakeTimers();
  resetIssueMrUrlForTests();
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

  it('asks GitHub once while what is known stays the same, and again when it changed', async () => {
    mocks.located = { kind: 'unknown', repository: 'o/r' };
    for (let i = 0; i < 20; i += 1) {
      expect(await read()).toBe(URL);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(askGitHub).toHaveBeenCalledTimes(1);
    mocks.located = { kind: 'not-listed', repository: 'o/r' };
    askGitHub.mockResolvedValue(null);
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();
    expect(askGitHub).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(MR_URL_LOOK_MS);
    await read();
    expect(askGitHub).toHaveBeenCalledTimes(3);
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
