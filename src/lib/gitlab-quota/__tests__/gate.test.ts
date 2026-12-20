/** PAN-5824: who may call GitLab during a rate limit, who waits, and who is refused. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withGitHubCaller } from '../../github-quota/caller-context.js';
import { getOverdeckHome } from '../../paths.js';
import { _resetGitLabCallCounterForTests } from '../call-counter.js';
import {
  _resetGitLabGateForTests,
  flushGitLabPauseWrites,
  gitLabCall,
  gitLabPausedUntil,
  GitLabRateLimitedError,
  recordGitLabBudget,
  recordGitLabRefusal,
  waitForGitLab,
} from '../gate.js';

const HOST = 'gitlab.com';
const limited = () => Object.assign(new Error('Command failed: glab mr view 7'), { stderr: 'glab: HTTP 429\n' });
const budget = (remaining: number, resetInSec = 40) => new Headers({
  'ratelimit-limit': '100',
  'ratelimit-remaining': String(remaining),
  'ratelimit-reset': String(Math.floor(Date.now() / 1000) + resetInSec),
});
const call = (run: () => Promise<string>) => gitLabCall({ op: 'mr view' }, run);

beforeEach(async () => {
  await _resetGitLabGateForTests();
  _resetGitLabCallCounterForTests();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('gitLabCall', () => {
  it('turns a 429 into GitLabRateLimitedError and sends nothing more until the pause ends', async () => {
    const run = vi.fn(async () => 'ok');
    run.mockRejectedValueOnce(limited());

    await expect(call(run)).rejects.toBeInstanceOf(GitLabRateLimitedError);
    await expect(call(run)).rejects.toThrow('GitLab rate limit (HTTP 429) on gitlab.com');
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await expect(call(run)).resolves.toBe('ok');
  });

  it('rethrows any other error unchanged and pauses nothing', async () => {
    const error = Object.assign(new Error('Command failed: glab mr note -m "saw HTTP 429"'), { stderr: 'glab: HTTP 404' });

    await expect(call(async () => { throw error; })).rejects.toBe(error);
    expect(gitLabPausedUntil(HOST)).toBe(0);
  });

  it('pauses one host only', async () => {
    recordGitLabRefusal('gitlab.example.com');
    await expect(call(async () => 'ok')).resolves.toBe('ok');
  });

  it('bounds a Retry-After and keeps the later of two pauses', () => {
    recordGitLabRefusal(HOST, new Headers({ 'retry-after': '86400' }));
    expect(gitLabPausedUntil(HOST) - Date.now()).toBe(10 * 60_000);
    recordGitLabRefusal(HOST, new Headers({ 'retry-after': '5' }));
    expect(gitLabPausedUntil(HOST) - Date.now()).toBe(10 * 60_000);
  });
});

describe('the reserve for merges and verdicts', () => {
  it('stops background callers at a low budget while a merge still calls', async () => {
    recordGitLabBudget(HOST, budget(20));
    const run = vi.fn(async () => 'ok');

    await expect(withGitHubCaller('pr-cache', () => call(run))).rejects.toMatchObject({ backgroundOnly: true });
    expect(run).not.toHaveBeenCalled();
    await expect(withGitHubCaller('merge', () => call(run))).resolves.toBe('ok');

    await vi.advanceTimersByTimeAsync(41_000);
    await expect(withGitHubCaller('pr-cache', () => call(run))).resolves.toBe('ok');
  });

  it('lets background callers on again once a response shows budget', async () => {
    recordGitLabBudget(HOST, budget(20));
    recordGitLabBudget(HOST, budget(90));
    await expect(withGitHubCaller('pr-cache', () => call(async () => 'ok'))).resolves.toBe('ok');
  });
});

describe('waitForGitLab', () => {
  it('waits for Retry-After, then goes on', async () => {
    recordGitLabRefusal(HOST, new Headers({ 'retry-after': '30' }));
    const run = vi.fn(async () => 'ok');

    const result = waitForGitLab(() => call(run));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe('ok');
  });

  it('throws at once when the pause ends after the limit', async () => {
    recordGitLabRefusal(HOST, new Headers({ 'retry-after': '300' }));
    const run = vi.fn(async () => 'ok');

    await expect(waitForGitLab(() => call(run), 60_000)).rejects.toBeInstanceOf(GitLabRateLimitedError);
    expect(run).not.toHaveBeenCalled();
  });

  it('gives up at the limit while GitLab keeps refusing', async () => {
    const run = vi.fn(async (): Promise<string> => { throw limited(); });

    const settled = expect(waitForGitLab(() => call(run), 150_000)).rejects.toBeInstanceOf(GitLabRateLimitedError);
    await vi.advanceTimersByTimeAsync(150_000);
    await settled;
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('bounds nested waits by the outer scope, however many calls are refused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const refuseOnce = () => {
      const run = vi.fn(async () => 'ok');
      run.mockRejectedValueOnce(limited());
      return waitForGitLab(() => call(run));
    };
    const settled = expect(waitForGitLab(async () => {
      for (let step = 0; step < 5; step += 1) await refuseOnce();
    }, 180_000)).rejects.toBeInstanceOf(GitLabRateLimitedError);
    await vi.advanceTimersByTimeAsync(180_000);
    await settled;
  });

  it('never makes a background caller wait', async () => {
    recordGitLabRefusal(HOST);
    await expect(waitForGitLab(() => withGitHubCaller('pr-cache', () => call(async () => 'ok'))))
      .rejects.toBeInstanceOf(GitLabRateLimitedError);
  });
});

describe('the pause shared between processes', () => {
  it('obeys a pause another process wrote, and ignores a damaged file', async () => {
    const dir = join(getOverdeckHome(), 'gitlab-quota');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pause.json'), JSON.stringify({ [HOST]: Date.now() + 20_000 }));
    await expect(call(async () => 'ok')).rejects.toBeInstanceOf(GitLabRateLimitedError);

    writeFileSync(join(dir, 'pause.json'), '{');
    await expect(call(async () => 'ok')).resolves.toBe('ok');
  });

  it('writes its own pause for the others', async () => {
    recordGitLabRefusal(HOST);
    await flushGitLabPauseWrites();
    vi.resetModules();
    const other = await import('../gate.js');
    expect(other.gitLabPausedUntil(HOST) - Date.now()).toBe(60_000);
  });
});

describe('the per-minute count', () => {
  it('prints the minute that ended by caller and operation', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const ok = async () => 'ok';
    await withGitHubCaller('pr-cache', () => call(ok));
    await withGitHubCaller('pr-cache', () => call(ok));
    await withGitHubCaller('merge', () => call(ok));
    expect(log).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    await call(ok);
    expect(log).toHaveBeenCalledWith('[gitlab-calls] 3 GitLab requests in 60s: pr-cache mr view=2, merge mr view=1');
  });
});
