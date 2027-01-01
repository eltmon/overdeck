import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { ownVendorForTest } from '../../fleet/__tests__/own-vendor.js';
import { endHar, harCapture, harCaptureOf, isTextLikeMime } from '../agent-har.js';
import { agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-4: browser_capture records a tab's requests as a HAR 1.2 file.

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'pan-6043-har-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const NO_TIMING = {
  startTime: 0,
  domainLookupStart: -1,
  domainLookupEnd: -1,
  connectStart: -1,
  secureConnectionStart: -1,
  connectEnd: -1,
  requestStart: 1,
  responseStart: 5,
  responseEnd: 9,
};

function fakeRequest(
  url: string,
  options: { method?: string; post?: string; failure?: string; status?: number; contentType?: string; body?: string | Buffer; resourceType?: string } = {},
) {
  const response =
    options.failure === undefined
      ? {
          status: () => options.status ?? 200,
          statusText: () => 'OK',
          allHeaders: async () => ({ 'content-type': options.contentType ?? 'text/html' }),
          body: async () => (Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body ?? '')),
        }
      : null;
  return {
    url: () => url,
    method: () => options.method ?? 'GET',
    postData: () => options.post ?? null,
    allHeaders: async () => ({ accept: '*/*', ...(options.post ? { 'content-type': 'application/json' } : {}) }),
    timing: () => NO_TIMING,
    resourceType: () => options.resourceType ?? 'fetch',
    response: async () => response,
    failure: () => (options.failure === undefined ? null : { errorText: options.failure }),
  };
}

const run = (h: ReturnType<typeof observeHarness>, request: ReturnType<typeof fakeRequest>, outcome: 'requestfinished' | 'requestfailed') => {
  h.page.emit('request', request);
  h.page.emit(outcome, request);
};

const readHar = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as { log: { version: string; creator: { name: string }; entries: Array<Record<string, any>> } };

describe('harCapture', () => {
  it('writes a HAR 1.2 file with a finished GET and a failed POST', async () => {
    const h = observeHarness({ overdeckHome: home });
    const agent = agentCaller();
    await expect(harCapture(h.rt, agent, { action: 'start' })).resolves.toMatchObject({ action: 'start' });
    expect(h.tab.control.agentId).toBe('agent-pan-1');
    run(h, fakeRequest('https://x.test/a?q=1'), 'requestfinished');
    run(h, fakeRequest('data:text/plain;base64,c2VjcmV0', { method: 'POST', post: '{"a":1}', failure: 'net::ERR_FAILED' }), 'requestfailed');
    expect(harCaptureOf(h.tab)).toMatchObject({ entries: expect.any(Number) });

    const answer = await harCapture(h.rt, agent, { action: 'stop' });
    expect(answer).toMatchObject({ action: 'stop', entries: 2, truncated: false });
    expect(answer.path).toBe(path.join(home, 'tmp', 'browser-captures', 'agent-pan-1', `tab-1-${Date.UTC(2026, 11, 6, 1)}.har`));
    const har = await readHar(answer.path!);
    expect(har.log.version).toBe('1.2');
    expect(har.log.creator.name).toBe('Overdeck');
    const [get, post] = har.log.entries;
    expect(get).toMatchObject({
      request: { method: 'GET', url: 'https://x.test/a?q=1', queryString: [{ name: 'q', value: '1' }], headers: [{ name: 'accept', value: '*/*' }] },
      response: { status: 200, content: { mimeType: 'text/html' } },
      timings: { wait: 4, receive: 4 },
      _resourceType: 'fetch',
    });
    expect(post).toMatchObject({ request: { method: 'POST', url: 'data:text/plain,…', postData: { text: '{"a":1}' } }, response: { status: 0 }, _error: 'net::ERR_FAILED' });
    expect(JSON.stringify(har)).not.toContain('c2VjcmV0');
    expect(harCaptureOf(h.tab)).toBeNull();
  });

  it('gives an agent no request to a vendor whose write access has one owner (PAN-8213)', async () => {
    const odb = setupOverdeckTestDb();
    try {
      const h = observeHarness({ overdeckHome: home });
      await harCapture(h.rt, agentCaller(), { action: 'start' });
      for (const url of ['https://x.test/a', 'https://github.com/settings', 'https://api.github.com/user']) run(h, fakeRequest(url), 'requestfinished');
      // It counts as it is when the capture ends, also for what came in before.
      ownVendorForTest();
      const answer = await harCapture(h.rt, agentCaller(), { action: 'stop' });
      expect(answer.entries).toBe(1);
      expect((await readHar(answer.path!)).log.entries.map(({ request }) => request.url)).toEqual(['https://x.test/a']);
    } finally {
      teardownOverdeckTestDb(odb);
    }
  });

  it('refuses a second start and a stop with nothing running', async () => {
    const h = observeHarness({ overdeckHome: home });
    await expect(harCapture(h.rt, agentCaller(), { action: 'stop' })).rejects.toMatchObject({ code: 'browser_capture_not_active' });
    await harCapture(h.rt, agentCaller(), { action: 'start' });
    await expect(harCapture(h.rt, agentCaller(), { action: 'start' })).rejects.toMatchObject({ code: 'browser_capture_active' });
  });

  it('keeps 10 000 entries and reports truncated', async () => {
    const h = observeHarness({ overdeckHome: home });
    await harCapture(h.rt, agentCaller(), { action: 'start' });
    for (let i = 0; i < 10_001; i++) run(h, fakeRequest(`https://x.test/${i}`), 'requestfinished');
    const answer = await harCapture(h.rt, agentCaller(), { action: 'stop' });
    expect(answer).toMatchObject({ entries: 10_000, truncated: true });
    expect((await readHar(answer.path!)).log.entries).toHaveLength(10_000);
  });

  it('keeps a JSON body and omits an image body with a comment', async () => {
    const h = observeHarness({ overdeckHome: home });
    await harCapture(h.rt, agentCaller(), { action: 'start', includeBodies: true });
    run(h, fakeRequest('https://x.test/data.json', { contentType: 'application/json; charset=utf-8', body: '{"ok":true}' }), 'requestfinished');
    run(h, fakeRequest('https://x.test/a.png', { contentType: 'image/png', body: Buffer.from([0x89, 0x50]) }), 'requestfinished');
    const har = await readHar((await harCapture(h.rt, agentCaller(), { action: 'stop' })).path!);
    const byUrl = new Map(har.log.entries.map((entry) => [entry.request.url, entry]));
    expect(byUrl.get('https://x.test/data.json')!.response.content).toMatchObject({ text: '{"ok":true}', size: 11 });
    expect(byUrl.get('https://x.test/a.png')!.response.content).toEqual({ size: -1, mimeType: 'image/png', comment: 'body omitted' });
  });

  it('refuses an agent on a tab of another profile', async () => {
    const h = observeHarness({ overdeckHome: home, profileId: 'default', viewers: 1 });
    await expect(harCapture(h.rt, agentCaller(), { action: 'start' })).rejects.toMatchObject({ code: 'browser_profile_data_denied' });
  });

  it('stops while a person controls the tab, and refuses another agent', async () => {
    const h = observeHarness({ overdeckHome: home, viewers: 1 });
    await harCapture(h.rt, agentCaller(), { action: 'start' });
    h.sessions.release(agentCaller(), 'tab-1');
    await h.tab.control.take('viewer-1');
    await expect(harCapture(h.rt, agentCaller('agent-other'), { action: 'stop' })).rejects.toMatchObject({ code: 'browser_agent_mismatch' });
    await expect(harCapture(h.rt, agentCaller(), { action: 'stop' })).resolves.toMatchObject({ action: 'stop', entries: 0 });
  });

  it('endHar discards the capture without a file and stops listening', async () => {
    const h = observeHarness({ overdeckHome: home });
    await harCapture(h.rt, agentCaller(), { action: 'start' });
    await endHar(h.tab);
    expect(harCaptureOf(h.tab)).toBeNull();
    expect(h.page.listenerCount('requestfinished')).toBe(0);
    await expect(readdir(path.join(home, 'tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('isTextLikeMime', () => {
  it.each([
    ['text/html', true],
    ['application/json', true],
    ['application/ld+json', true],
    ['application/xml', true],
    ['application/javascript', true],
    ['application/x-www-form-urlencoded', true],
    ['image/png', false],
    ['application/octet-stream', false],
  ])('%s → %s', (mime, expected) => {
    expect(isTextLikeMime(mime)).toBe(expected);
  });
});
