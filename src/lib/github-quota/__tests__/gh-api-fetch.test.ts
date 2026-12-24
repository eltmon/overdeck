/** PAN-5972: the dashboard sends plain `gh api` reads itself and answers as `gh` does. No network. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { fetchGhApi, parseGhApiRead } from '../gh-api-fetch.js';

const fetchImpl = vi.fn<typeof fetch>();
const deps = { fetchImpl, userToken: async () => 'token' };
const ask = (args: string[], options = { timeout: 1_000, maxBuffer: 1_000, waits: false }) => fetchGhApi(args, options, deps);
const answer = (body: string, init?: ResponseInit) => new Response(body, init);

beforeEach(() => {
  for (const name of ['GH_HOST', 'GH_REPO', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) vi.stubEnv(name, '');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  fetchImpl.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('parseGhApiRead', () => {
  it.each([
    ['another command', ['pr', 'view', '1']],
    ['a write', ['api', 'repos/o/r/issues', '-X', 'POST']],
    ['a field on a REST path, which makes gh send a POST', ['api', 'repos/o/r/issues', '-f', 'title=x']],
    ['a jq filter', ['api', 'repos/o/r', '--jq', '.id']],
    ['a path gh fills in from the folder', ['api', 'repos/{owner}/{repo}']],
    ['another host', ['api', 'repos/o/r', '--hostname', 'ghe.example']],
    ['pages that are not joined', ['api', 'repos/o/r/pulls', '--paginate']],
    ['a mutation', ['api', 'graphql', '-f', 'query=mutation { x }']],
    ['a query in a file', ['api', 'graphql', '-f', 'query=@q.graphql']],
    ['an integer variable', ['api', 'graphql', '-f', 'query={ x }', '-F', 'n=1']],
  ])('leaves %s to gh', async (_name, args) => {
    expect(parseGhApiRead(args)).toBeNull();
    expect(await ask(args)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('fetchGhApi', () => {
  it('gets a path and gives the text', async () => {
    fetchImpl.mockResolvedValueOnce(answer('{"id":1}'));
    expect(await ask(['api', 'repos/o/r/pulls/1', '--hostname', 'github.com', '-H', 'Accept: application/vnd.github+json'])).toBe('{"id":1}');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/repos/o/r/pulls/1');
    expect(init).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer token', Accept: 'application/vnd.github+json' } });
  });

  it('joins every page as --slurp does, and follows GitHub only', async () => {
    const link = (url: string) => ({ headers: { link: `<${url}>; rel="next"` } });
    fetchImpl
      .mockResolvedValueOnce(answer('[1]', link('https://api.github.com/repositories/1/issues?page=2')))
      .mockResolvedValueOnce(answer('[2]', link('https://elsewhere.example/page3')));
    expect(await ask(['api', '--paginate', '--slurp', 'repos/o/r/issues'])).toBe('[[1],[2]]');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('sends a query with its variables', async () => {
    fetchImpl.mockResolvedValueOnce(answer('{"data":{}}'));
    expect(await ask(['api', 'graphql', '-f', 'query=query($owner: String!) { x }', '-f', 'owner=o'])).toBe('{"data":{}}');
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://api.github.com/graphql');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({ query: 'query($owner: String!) { x }', variables: { owner: 'o' } });
  });

  it('fails as gh does: the status in stderr, and a partial GraphQL answer in stdout', async () => {
    fetchImpl.mockResolvedValueOnce(answer('{"message":"Not Found"}', { status: 404 }));
    await expect(ask(['api', 'repos/o/r'])).rejects.toMatchObject({ code: 1, stderr: 'gh: Not Found (HTTP 404)\n', message: expect.stringContaining('HTTP 404') });
    const partial = '{"data":{"a":null},"errors":[{"message":"Could not resolve"}]}';
    fetchImpl.mockResolvedValueOnce(answer(partial));
    await expect(ask(['api', 'graphql', '-f', 'query={ a }'])).rejects.toMatchObject({ code: 1, stdout: partial, stderr: 'gh: Could not resolve\n' });
  });

  it('leaves the question to gh when the connection fails, without a token, or behind a proxy', async () => {
    fetchImpl.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await ask(['api', 'repos/o/r'])).toBeNull();
    fetchImpl.mockClear();
    expect(await fetchGhApi(['api', 'repos/o/r'], { timeout: 1_000, maxBuffer: 1_000, waits: false }, { fetchImpl, userToken: async () => null })).toBeNull();
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example');
    expect(await ask(['api', 'repos/o/r'])).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stops reading past maxBuffer, over all pages, and fails as execFile does', async () => {
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(400)),
      cancel: () => { cancelled = true; },
    });
    fetchImpl
      .mockResolvedValueOnce(answer('x'.repeat(900), { headers: { link: '<https://api.github.com/p2>; rel="next"' } }))
      .mockResolvedValueOnce(new Response(endless));
    await expect(ask(['api', '--paginate', '--slurp', 'repos/o/r/issues'])).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    expect(cancelled).toBe(true);
  });

  it('stops at the time limit like a killed gh', async () => {
    vi.useFakeTimers();
    fetchImpl.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const outcome = expect(ask(['api', 'repos/o/r'])).rejects.toMatchObject({ killed: true });
    await vi.advanceTimersByTimeAsync(1_000);
    await outcome;
  });

  it('sends at most 8 waiting requests together, and an urgent one at once', async () => {
    const open: Array<() => void> = [];
    fetchImpl.mockImplementation(() => new Promise((resolve) => { open.push(() => resolve(answer('{}'))); }));
    const waiting = Array.from({ length: 10 }, () => ask(['api', 'repos/o/r'], { timeout: 60_000, maxBuffer: 1_000, waits: true }));
    await eventually(() => expect(open).toHaveLength(8));
    const urgent = ask(['api', 'repos/o/r']);
    await eventually(() => expect(open).toHaveLength(9));
    open.splice(0).forEach((finish) => finish());
    await eventually(() => expect(open).toHaveLength(2));
    open.splice(0).forEach((finish) => finish());
    await Promise.all([...waiting, urgent]);
    expect(fetchImpl).toHaveBeenCalledTimes(11);
  });
});
