import { EventEmitter } from 'node:events';

import type { BrowserPermissionRequest } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  installPermissionShim,
  PERMISSION_BINDING,
  PERMISSION_REQUEST_TIMEOUT_MS,
  PERMISSION_RESOLVER,
  PERMISSION_WAITERS_PER_REQUEST,
  shimSource,
  type PermissionShimDeps,
} from '../permission-shim.js';

// PAN-6044 WI-11: the page permission shim (§5.9).

class ShimCdp extends EventEmitter {
  readonly sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, ...(params === undefined ? {} : { params }) });
    return {};
  }
  /** The resolver evaluations: which page waiters were released, in which context. */
  releases() {
    return this.sent
      .filter((call) => call.method === 'Runtime.evaluate')
      .map((call) => ({ expression: call.params!.expression as string, contextId: call.params!.contextId }));
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const setup = async (overrides: Partial<PermissionShimDeps> = {}, mainUrl = 'https://app.test/page') => {
  const cdp = new ShimCdp();
  const page = { url: () => mainUrl };
  const published: Array<BrowserPermissionRequest | null> = [];
  const record = vi.fn(async () => undefined);
  let id = 0;
  const shim = await installPermissionShim({ cdp, page } as never, {
    decision: async () => null,
    record,
    publish: async (request) => void published.push(request),
    platform: 'linux',
    now: () => Date.parse('2026-12-05T00:00:00.000Z'),
    newRequestId: () => `req-${++id}`,
    warn: () => undefined,
    ...overrides,
  });
  const call = async (payload: unknown, contextId = 1) => {
    cdp.emit('Runtime.bindingCalled', { name: PERMISSION_BINDING, payload: JSON.stringify(payload), executionContextId: contextId });
    await flush();
  };
  return { cdp, shim, published, record, call };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('installPermissionShim (PAN-6044, §5.9)', () => {
  it('installs the binding and the page script with runImmediately', async () => {
    const { cdp } = await setup();
    expect(cdp.sent.map((call) => call.method)).toEqual([
      'Runtime.enable',
      'Page.enable',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
    ]);
    expect(cdp.sent[2]!.params).toEqual({ name: PERMISSION_BINDING });
    expect(cdp.sent[3]!.params).toMatchObject({ runImmediately: true, source: shimSource(PERMISSION_BINDING, PERMISSION_RESOLVER) });
    expect(PERMISSION_BINDING).toMatch(/^__overdeck_permission_[0-9a-f]{12}$/);
  });

  it("takes the origin from the main frame, never from the payload", async () => {
    const { call, published } = await setup();
    await call({ id: 'w1', permission: 'camera', origin: 'https://evil.test' });
    expect(published).toEqual([
      { requestId: 'req-1', origin: 'https://app.test', permission: 'camera', requestedAt: '2026-12-05T00:00:00.000Z', platformNote: null },
    ]);
  });

  it('a stored allow resolves at once without publishing a request', async () => {
    const decision = vi.fn(async () => 'allow' as const);
    const { call, published, cdp } = await setup({ decision });
    await call({ id: 'w1', permission: 'notifications' }, 9);
    expect(decision).toHaveBeenCalledWith('https://app.test', 'notifications');
    expect(published).toEqual([]);
    expect(cdp.releases()).toEqual([{ expression: `globalThis[${JSON.stringify(PERMISSION_RESOLVER)}]?.("w1")`, contextId: 9 }]);
  });

  it('ignores unknown permissions, foreign bindings and bad payloads', async () => {
    const { cdp, call, published } = await setup();
    await call({ id: 'w1', permission: 'midi' });
    await call('not json at all');
    cdp.emit('Runtime.bindingCalled', { name: 'other', payload: JSON.stringify({ id: 'x', permission: 'camera' }), executionContextId: 1 });
    await flush();
    expect(published).toEqual([]);
  });

  it('queues FIFO, joins a duplicate, and publishes the next head after an answer', async () => {
    const { call, published, shim, record, cdp } = await setup();
    await call({ id: 'w1', permission: 'camera' }, 1);
    await call({ id: 'w2', permission: 'camera' }, 2);
    await call({ id: 'w3', permission: 'geolocation' }, 3);
    expect(published.map((request) => request?.requestId)).toEqual(['req-1']);

    expect(await shim.answer('req-1', 'allow', true)).toBe(true);
    expect(record).toHaveBeenCalledExactlyOnceWith('https://app.test', 'camera', 'allow', true);
    // Both joined waiters are released, and the geolocation request is next.
    expect(cdp.releases().map((release) => release.contextId)).toEqual([1, 2]);
    expect(published.map((request) => request?.requestId ?? null)).toEqual(['req-1', 'req-2']);

    expect(await shim.answer('req-2', 'dismiss', false)).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(published.at(-1)).toBeNull();
    expect(await shim.answer('req-2', 'allow', false)).toBe(false);
  });

  it('caps the page calls one request holds and releases the rest at once', async () => {
    const { call, cdp, shim } = await setup();
    for (let index = 0; index < PERMISSION_WAITERS_PER_REQUEST + 3; index += 1) await call({ id: `w${index}`, permission: 'camera' }, index);
    // The three over the cap are released immediately, without a decision.
    expect(cdp.releases().map((release) => release.contextId)).toEqual([32, 33, 34]);
    await shim.answer('req-1', 'dismiss', false);
    expect(cdp.releases()).toHaveLength(PERMISSION_WAITERS_PER_REQUEST + 3);
  });

  it('dismisses a request after 60 s', async () => {
    vi.useFakeTimers();
    const { call, published, cdp } = await setup();
    await call({ id: 'w1', permission: 'notifications' });
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_TIMEOUT_MS - 1);
    expect(published).toHaveLength(1);
    expect(cdp.releases()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(published.at(-1)).toBeNull();
    expect(cdp.releases()).toHaveLength(1);
  });

  it('a main-frame navigation dismisses the queue; a subframe one does not', async () => {
    const { call, published, cdp } = await setup();
    await call({ id: 'w1', permission: 'camera' });
    await call({ id: 'w2', permission: 'microphone' });
    cdp.emit('Page.frameNavigated', { frame: { id: 'child', parentId: 'main' } });
    await flush();
    expect(published.at(-1)?.requestId).toBe('req-1');
    cdp.emit('Page.frameNavigated', { frame: { id: 'main' } });
    await flush();
    expect(published.at(-1)).toBeNull();
    expect(cdp.releases()).toHaveLength(2);
  });

  it('adds the macOS note to camera and microphone requests on darwin', async () => {
    const { call, published } = await setup({ platform: 'darwin' });
    await call({ id: 'w1', permission: 'microphone' });
    expect(published[0]?.platformNote).toBe('macOS may also ask you to allow camera and microphone access for the Overdeck server.');
  });

  it('releases at once when the main frame is not an http(s) page', async () => {
    const { call, published, cdp } = await setup({}, 'about:blank');
    await call({ id: 'w1', permission: 'camera' });
    expect(published).toEqual([]);
    expect(cdp.releases()).toHaveLength(1);
  });
});
