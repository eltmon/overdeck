/** PAN-6698 WI-2: the metered Octokit door writes one ledger line per request and records refusals. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { NetworkPausedError } from '../../network/network-call.js';
import { withGitHubCaller } from '../caller-context.js';
import { flushLedgerWrites, readLedgerWindow } from '../ledger.js';
import { isNoAnswer } from '../no-answer.js';
import { createMeteredOctokit } from '../octokit-meter.js';
import { GitHubQuotaPausedError, readActivePause, recordGitHubRefusal } from '../pause-gate.js';

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

describe('createMeteredOctokit (PAN-6698)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-octokit-meter-'));
    process.env.OVERDECK_HOME = home;
    resetBreakersForTests();
    resetDataModeForTests();
  });

  afterEach(async () => {
    await flushLedgerWrites();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  async function ledger() {
    await flushLedgerWrites();
    return readLedgerWindow(Date.now());
  }

  it('writes one ledger line with the caller, family, op, status and rate-limit headers', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ number: 5, state: 'open' }, 200, {
      'x-ratelimit-remaining': '4990', 'x-ratelimit-limit': '5000', 'x-ratelimit-resource': 'core',
    }));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, 'tracker-client');

    const { data } = await octokit.issues.get({ owner: 'o', repo: 'r', issue_number: 5 });

    expect(data).toMatchObject({ number: 5 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await ledger()).toEqual([expect.objectContaining({
      kind: 'call', caller: 'tracker-client', pool: 'pat', bucket: 'rest', cost: 1, outcome: 'ok',
      family: 'core', op: 'GET repos/:o/:r/issues/:n', status: 200, remaining: 4990, limit: 5000, resource: 'core',
    })]);
  });

  it('records a 403 with retry-after as a secondary refusal on the family and rethrows the request error', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(
      { message: 'You have exceeded a secondary rate limit.' }, 403, { 'retry-after': '30', 'x-ratelimit-remaining': '4000' },
    ));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch, retries: 0 } }, 'cli');

    const error = await octokit.issues.createComment({ owner: 'o', repo: 'r', issue_number: 5, body: 'hi' })
      .catch((e: unknown) => e);

    expect((error as { status?: number }).status).toBe(403);
    expect((error as { name?: string }).name).toBe('HttpError');
    expect(readActivePause()).toEqual([expect.objectContaining({ pool: 'pat', bucket: 'rest', family: 'core', kind: 'secondary' })]);
    expect(await ledger()).toEqual([expect.objectContaining({
      caller: 'cli', pool: 'pat', outcome: 'secondary_limited', family: 'core',
      op: 'POST repos/:o/:r/issues/:n/comments', status: 403, retryAfterSec: 30, remaining: 4000,
    })]);
  });

  it('records a non-rate-limit failure as an error line and no pause', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ message: 'Not Found' }, 404));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, 'cli');

    await expect(octokit.issues.get({ owner: 'o', repo: 'r', issue_number: 404 })).rejects.toMatchObject({ status: 404 });

    expect(readActivePause()).toEqual([]);
    expect(await ledger()).toEqual([expect.objectContaining({ caller: 'cli', outcome: 'error', status: 404, family: 'core' })]);
  });

  it('records a request GitHub never answered as unreachable', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, 'cli');

    await expect(octokit.issues.get({ owner: 'o', repo: 'r', issue_number: 5 })).rejects.toSatisfy(isNoAnswer);

    expect(await ledger()).toEqual([expect.objectContaining({ caller: 'cli', pool: 'pat', outcome: 'unreachable', cost: 0, op: 'GET repos/:o/:r/issues/:n' })]);
  });

  it('skips the request for a non-essential caller while its family is paused', async () => {
    await recordGitHubRefusal({ pool: 'pat', bucket: 'rest', caller: 'issue-poller', refusal: { kind: 'secondary', family: 'core' } });
    const fetch = vi.fn();
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, 'ui');

    await expect(octokit.issues.get({ owner: 'o', repo: 'r', issue_number: 5 })).rejects.toBeInstanceOf(GitHubQuotaPausedError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('takes the lane of the enclosing caller for a null caller, and hands NetworkPausedError on unchanged', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'test' });
    const fetch = vi.fn(async () => jsonResponse([], 200));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, null);
    const list = () => octokit.issues.listForRepo({ owner: 'o', repo: 'r' });

    await expect(withGitHubCaller('issue-poller', list)).rejects.toBeInstanceOf(NetworkPausedError);
    expect(fetch).not.toHaveBeenCalled();
    await withGitHubCaller('lifecycle', list);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await ledger()).toEqual([]);
  });

  it('never drops a write in low-data mode', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'test' });
    const fetch = vi.fn(async () => jsonResponse({ id: 1 }, 201));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, 'tracker-client');
    await expect(octokit.issues.get({ owner: 'o', repo: 'r', issue_number: 5 })).rejects.toBeInstanceOf(NetworkPausedError);
    await octokit.issues.createComment({ owner: 'o', repo: 'r', issue_number: 5, body: 'hi' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends each page of a null caller through the door, and records only the one without an answer', async () => {
    const next = { link: '<https://api.github.com/repositories/1/issues?page=2>; rel="next"' };
    const fetch = vi.fn().mockResolvedValueOnce(jsonResponse([{ number: 1 }], 200, next)).mockRejectedValue(new TypeError('fetch failed'));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, null);

    await expect(withGitHubCaller('issue-poller', () => octokit.paginate(octokit.issues.listForRepo, { owner: 'o', repo: 'r' }))).rejects.toSatisfy(isNoAnswer);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await ledger()).toEqual([expect.objectContaining({ caller: 'issue-poller', pool: 'pat', outcome: 'unreachable', cost: 0 })]);
  });

  it('registers no metering hooks for a null caller, so a self-metering poller is not counted twice', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse([], 200));
    const octokit = createMeteredOctokit({ auth: 'ghp_test', request: { fetch } }, null);

    await octokit.issues.listForRepo({ owner: 'o', repo: 'r' });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await ledger()).toEqual([]);
  });
});
