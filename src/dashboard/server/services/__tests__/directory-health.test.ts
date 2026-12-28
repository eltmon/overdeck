/** PAN-7720 WI-2: what overdeck.ai's /healthz says, and whether it offers the Google Chat app. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { googleChatOffered, HEALTH_TIMEOUT_MS, readDirectoryHealth, type DirectoryHealthDeps } from '../directory-health.js';

const answer = (body: unknown, status = 200) => async () => Response.json(body, { status });

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let deps: DirectoryHealthDeps;
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn<typeof fetch>();
  deps = { directoryUrl: async () => ({ url: 'https://connect.test' }), fetch: fetchMock };
});
afterEach(() => { vi.useRealTimers(); });

describe('readDirectoryHealth', () => {
  it('answers the body of /healthz', async () => {
    fetchMock.mockImplementation(answer({ ok: true, jira: false }));
    await expect(readDirectoryHealth(deps)).resolves.toEqual({ ok: true, jira: false });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://connect.test/healthz']);
  });

  it.each([
    ['a failed request', async () => { throw new Error('no route'); }],
    ['a refusal', answer({ googleChat: true }, 503)],
    ['a page', async () => new Response('<html>')],
    ['null', answer(null)],
  ])('is null after %s', async (_name, implementation) => {
    fetchMock.mockImplementation(implementation);
    await expect(readDirectoryHealth(deps)).resolves.toBeNull();
  });

  it('is null without a request when the directory URL cannot be read', async () => {
    await expect(readDirectoryHealth({ ...deps, directoryUrl: async () => ({ error: 'bad' }) })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives up on a silent directory after five seconds', async () => {
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    let health: unknown = 'waiting';
    void readDirectoryHealth(deps).then((value) => { health = value; });
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS - 1);
    expect(health).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(health).toBeNull();
  });
});

describe('googleChatOffered (D-1)', () => {
  it.each([
    [{ ok: true, googleChat: true }, true],
    [{ ok: true, googleChat: false }, false],
    [{ ok: true, slack: true }, false],
    [{ googleChat: 'true' }, false],
    [null, null],
  ])('%j → %s', async (body, expected) => {
    fetchMock.mockImplementation(answer(body));
    await expect(googleChatOffered(deps)).resolves.toBe(expected);
  });

  it('asks again on every call', async () => {
    fetchMock.mockImplementationOnce(answer({ googleChat: false })).mockImplementationOnce(answer({ googleChat: true }));
    expect([await googleChatOffered(deps), await googleChatOffered(deps)]).toEqual([false, true]);
  });
});
