import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitEtags, githubRest, resetEtagsForTests, type GitHubRestRequest } from '../github-rest.js';
import { flushLedgerWrites, readLedgerWindow } from '../ledger.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError, readActivePause, recordGitHubRefusal } from '../pause-gate.js';
import { forgetGhUserToken, getGhUserToken } from '../user-token.js';

let home: string;
const previousHome = process.env.OVERDECK_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-rest-'));
  process.env.OVERDECK_HOME = home;
  resetEtagsForTests();
  forgetGhUserToken();
});
afterEach(async () => {
  await flushLedgerWrites();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const LIST: GitHubRestRequest = { caller: 'github-state', repo: 'o/r', path: 'repos/o/r/pulls?state=open&page=1', etagKey: 'list:o/r:1' };

type Call = { url: string; headers: Record<string, string> };
/** Answers each request with the next response and records what was sent. */
function fakeGitHub(...responses: Response[]) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return responses.shift()!;
  }) as unknown as typeof fetch;
  return { calls, deps: { fetchImpl, installationToken: async () => null, userToken: async () => 'user-token' } };
}
const ok = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers });
const notModified = () => new Response(null, { status: 304 });

async function callLines() {
  await flushLedgerWrites();
  return readLedgerWindow(Date.now()).filter((entry) => entry.kind === 'call');
}

describe('githubRest (PAN-6698 WI-12)', () => {
  it('stores the ETag of the first answer, sends it with the second, and records the 304 at cost 0', async () => {
    const { calls, deps } = fakeGitHub(ok([1], { etag: 'W/"a"' }), notModified());
    expect(await githubRest(LIST, deps)).toMatchObject({ status: 200, body: [1], etag: 'W/"a"', nextPath: null });
    expect(await githubRest(LIST, deps)).toEqual({ status: 304 });
    expect(calls[0]!.headers['If-None-Match']).toBeUndefined();
    expect(calls[1]!.headers['If-None-Match']).toBe('W/"a"');
    const lines = await callLines();
    expect(lines[0]).toMatchObject({ caller: 'github-state', cost: 1, outcome: 'ok', family: 'core', op: 'GET repos/:o/:r/pulls', status: 200 });
    expect(lines[1]).toMatchObject({ cost: 0, outcome: 'ok', status: 304, notModified: true });
  });

  it('keeps a deferred ETag back until commitEtags', async () => {
    const { calls, deps } = fakeGitHub(ok([], { etag: '"a"' }), ok([], { etag: '"a"' }), notModified());
    await githubRest({ ...LIST, deferEtag: true }, deps);
    await githubRest({ ...LIST, deferEtag: true }, deps);
    expect(calls[1]!.headers['If-None-Match']).toBeUndefined();
    commitEtags([{ etagKey: LIST.etagKey!, etag: '"a"' }]);
    await githubRest(LIST, deps);
    expect(calls[2]!.headers['If-None-Match']).toBe('"a"');
  });

  it('returns the next page from the Link header, and never one on another host', async () => {
    const link = (url: string) => ({ link: `<${url}>; rel="next", <https://api.github.com/x>; rel="last"` });
    const { deps } = fakeGitHub(ok([], link('https://api.github.com/repositories/7/pulls?page=2')), ok([], link('https://example.com/pulls?page=2')));
    expect(await githubRest(LIST, deps)).toMatchObject({ nextPath: 'repositories/7/pulls?page=2' });
    expect(await githubRest(LIST, deps)).toMatchObject({ nextPath: null });
  });

  it('spends the App pool where the App is installed and the user pool elsewhere', async () => {
    const { calls, deps } = fakeGitHub(ok([]), ok([]));
    await githubRest(LIST, { ...deps, installationToken: async () => 'app-token' });
    await githubRest(LIST, deps);
    expect(calls.map((call) => call.headers.Authorization)).toEqual(['Bearer app-token', 'Bearer user-token']);
    expect((await callLines()).map((line) => line.pool)).toEqual(['app', 'user']);
  });

  it('a 403 with budget left pauses that endpoint family only, and throws', async () => {
    const refused = new Response('API rate limit exceeded', { status: 403, headers: { 'x-ratelimit-remaining': '4000' } });
    const { deps } = fakeGitHub(refused);
    await expect(githubRest(LIST, deps)).rejects.toBeInstanceOf(GitHubRateLimitedError);
    expect(readActivePause()).toMatchObject([{ pool: 'user', bucket: 'rest', family: 'core', kind: 'secondary' }]);
  });

  it('sends nothing while its pool is paused', async () => {
    await recordGitHubRefusal({ pool: 'user', bucket: 'rest', caller: 'cli', refusal: { kind: 'primary' } });
    const { calls, deps } = fakeGitHub(ok([]));
    await expect(githubRest(LIST, deps)).rejects.toBeInstanceOf(GitHubQuotaPausedError);
    expect(calls).toHaveLength(0);
  });

  it('answers 404 as a status and names the operation of any other failure', async () => {
    const { deps } = fakeGitHub(new Response('', { status: 404 }), new Response('', { status: 502 }));
    expect(await githubRest(LIST, deps)).toEqual({ status: 404 });
    await expect(githubRest(LIST, deps)).rejects.toThrow('GitHub REST 502 GET repos/:o/:r/pulls');
  });
});

describe('getGhUserToken', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('reads the token once in ten minutes, and again after a failure', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => 'token\n');
    expect(await getGhUserToken(async () => { throw new Error('not logged in'); })).toBeNull();
    expect(await getGhUserToken(read)).toBe('token');
    expect(await getGhUserToken(read)).toBe('token');
    expect(read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await getGhUserToken(read);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
