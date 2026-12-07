import { EventEmitter } from 'node:events';

import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import {
  BLOCKED_METHODS,
  DEVTOOLS_MAX_CLIENT_MESSAGE_BYTES,
  type DevToolsRelay,
  openDevToolsRelay,
  resolveRawSession,
  type RawCrSession,
} from '../devtools-relay.js';

// PAN-6049 WI-2: the relay against a fake Playwright in-process session; no Chromium.

class FakeRawSession implements RawCrSession {
  readonly send = vi.fn(async (method: string, _params?: object): Promise<unknown> => ({ answered: method, by: this._sessionId }));
  readonly dispose = vi.fn();
  readonly children = new Map<string, { session: FakeRawSession; listener: (method: string, params: unknown) => void }>();
  constructor(readonly _sessionId: string) {}
  createChildSession(sessionId: string, listener: (method: string, params: unknown) => void): RawCrSession {
    const session = new FakeRawSession(sessionId);
    this.children.set(sessionId, { session, listener });
    return session;
  }
}

function setup() {
  const raw = new FakeRawSession('page-sid');
  const impl = Object.assign(new EventEmitter(), { _session: raw });
  const client = { detach: vi.fn(async () => undefined) };
  const context = {
    _connection: { toImpl: (value: unknown) => (value === client ? impl : undefined) },
    newCDPSession: vi.fn(async () => client),
  };
  const page = Object.assign(new EventEmitter(), { context: () => context });
  const sent: Array<Record<string, unknown>> = [];
  const onClosed = vi.fn();
  return { raw, impl, client, context, page, sent, onClosed };
}

async function open(env: ReturnType<typeof setup>): Promise<DevToolsRelay> {
  const relay = await openDevToolsRelay({
    page: env.page as unknown as Page,
    send: (text) => env.sent.push(JSON.parse(text) as Record<string, unknown>),
    onClosed: env.onClosed,
  });
  if ('unsupported' in relay) throw new Error('unexpected unsupported relay');
  return relay;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('openDevToolsRelay', () => {
  it('refuses the extension methods (PAN-6048 D-24)', () => {
    for (const method of [
      'Extensions.loadUnpacked',
      'Extensions.uninstall',
      'Extensions.triggerAction',
      'Extensions.getStorageItems',
      'Extensions.setStorageItems',
      'Extensions.removeStorageItems',
      'Extensions.clearStorageItems',
    ]) {
      expect(BLOCKED_METHODS.has(method), method).toBe(true);
    }
  });

  it('routes a page command and a child command after Target.attachedToTarget, echoing ids and sessionId', async () => {
    const env = setup();
    const relay = await open(env);

    relay.handleClientText(JSON.stringify({ id: 1, method: 'Runtime.enable', params: {} }));
    await flush();
    expect(env.raw.send).toHaveBeenCalledWith('Runtime.enable', {});
    expect(env.sent).toEqual([{ id: 1, result: { answered: 'Runtime.enable', by: 'page-sid' } }]);

    env.impl.emit('event', { method: 'Target.attachedToTarget', params: { sessionId: 'child-1', targetInfo: { type: 'iframe' } } });
    expect(env.sent.at(-1)).toEqual({ method: 'Target.attachedToTarget', params: { sessionId: 'child-1', targetInfo: { type: 'iframe' } } });
    const child = env.raw.children.get('child-1');
    expect(child).toBeDefined();

    relay.handleClientText(JSON.stringify({ id: 2, method: 'DOM.enable', sessionId: 'child-1' }));
    await flush();
    expect(child?.session.send).toHaveBeenCalledWith('DOM.enable', undefined);
    expect(env.sent.at(-1)).toEqual({ id: 2, sessionId: 'child-1', result: { answered: 'DOM.enable', by: 'child-1' } });

    child?.listener('Runtime.consoleAPICalled', { type: 'log' });
    expect(env.sent.at(-1)).toEqual({ method: 'Runtime.consoleAPICalled', params: { type: 'log' }, sessionId: 'child-1' });

    env.impl.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 'child-1' } });
    expect(child?.session.dispose).toHaveBeenCalledTimes(1);
    relay.handleClientText(JSON.stringify({ id: 3, method: 'DOM.enable', sessionId: 'child-1' }));
    await flush();
    expect(env.sent.at(-1)).toEqual({ id: 3, sessionId: 'child-1', error: { code: -32001, message: 'Session not found' } });
    expect(child?.session.send).toHaveBeenCalledTimes(1);
  });

  it('answers an unknown sessionId with -32001', async () => {
    const env = setup();
    const relay = await open(env);
    relay.handleClientText(JSON.stringify({ id: 9, method: 'Runtime.enable', sessionId: 'nope' }));
    await flush();
    expect(env.sent).toEqual([{ id: 9, sessionId: 'nope', error: { code: -32001, message: 'Session not found' } }]);
  });

  it('refuses every blocked method without reaching the session', async () => {
    const env = setup();
    const relay = await open(env);
    let id = 0;
    for (const method of BLOCKED_METHODS) {
      id += 1;
      relay.handleClientText(JSON.stringify({ id, method }));
    }
    await flush();
    expect(env.raw.send).not.toHaveBeenCalled();
    expect(env.sent).toHaveLength(BLOCKED_METHODS.size);
    for (const reply of env.sent) {
      expect(reply.error).toEqual({ code: -32000, message: expect.stringMatching(/^Overdeck's docked DevTools does not allow /) as unknown });
    }
  });

  it('answers Page.startScreencast with {} without reaching the session', async () => {
    const env = setup();
    const relay = await open(env);
    relay.handleClientText(JSON.stringify({ id: 4, method: 'Page.startScreencast', params: { format: 'jpeg' } }));
    await flush();
    expect(env.raw.send).not.toHaveBeenCalled();
    expect(env.sent).toEqual([{ id: 4, result: {} }]);
  });

  it('turns a session failure into an error reply', async () => {
    const env = setup();
    env.raw.send.mockRejectedValueOnce(new Error('Protocol error: boom'));
    const relay = await open(env);
    relay.handleClientText(JSON.stringify({ id: 5, method: 'Debugger.enable' }));
    await flush();
    expect(env.sent).toEqual([{ id: 5, error: { code: -32000, message: 'Protocol error: boom' } }]);
  });

  it('drops malformed messages', async () => {
    const env = setup();
    const relay = await open(env);
    expect(relay.handleClientText('not json')).toBe('ok');
    relay.handleClientText(JSON.stringify({ id: 'x', method: 'A.b' }));
    relay.handleClientText(JSON.stringify({ id: 1, method: 'A.b', params: 3 }));
    await flush();
    expect(env.sent).toEqual([]);
    expect(env.raw.send).not.toHaveBeenCalled();
  });

  it('delivers an Inspect requested before readiness right after the first page DOM.getDocument result', async () => {
    const env = setup();
    const relay = await open(env);
    relay.inspect(7);
    expect(env.sent).toEqual([]);

    relay.handleClientText(JSON.stringify({ id: 1, method: 'DOM.getDocument', sessionId: undefined }));
    await flush();
    expect(env.sent).toEqual([
      { id: 1, result: { answered: 'DOM.getDocument', by: 'page-sid' } },
      { method: 'Overlay.inspectNodeRequested', params: { backendNodeId: 7 } },
    ]);

    relay.inspect(8);
    expect(env.sent.at(-1)).toEqual({ method: 'Overlay.inspectNodeRequested', params: { backendNodeId: 8 } });
  });

  it('does not treat a child DOM.getDocument as the readiness signal', async () => {
    const env = setup();
    const relay = await open(env);
    env.impl.emit('event', { method: 'Target.attachedToTarget', params: { sessionId: 'c' } });
    relay.inspect(3);
    relay.handleClientText(JSON.stringify({ id: 1, method: 'DOM.getDocument', sessionId: 'c' }));
    await flush();
    expect(env.sent.some((message) => message.method === 'Overlay.inspectNodeRequested')).toBe(false);
  });

  it("returns 'too_big' for a message over 16 MiB", async () => {
    const env = setup();
    const relay = await open(env);
    expect(relay.handleClientText('x'.repeat(DEVTOOLS_MAX_CLIENT_MESSAGE_BYTES + 1))).toBe('too_big');
    expect(relay.handleClientText('x'.repeat(16))).toBe('ok');
  });

  it('detaches once when closed twice and disposes child sessions', async () => {
    const env = setup();
    const relay = await open(env);
    env.impl.emit('event', { method: 'Target.attachedToTarget', params: { sessionId: 'c' } });
    await Promise.all([relay.close(), relay.close()]);
    await relay.close();
    expect(env.client.detach).toHaveBeenCalledTimes(1);
    expect(env.raw.children.get('c')?.session.dispose).toHaveBeenCalledTimes(1);
    env.impl.emit('close');
    expect(env.onClosed).not.toHaveBeenCalled();
  });

  it('reports page_replaced once when the page closes or Chromium detaches the session', async () => {
    const env = setup();
    await open(env);
    env.impl.emit('close');
    env.page.emit('close');
    expect(env.onClosed).toHaveBeenCalledTimes(1);
    expect(env.onClosed).toHaveBeenCalledWith('page_replaced');
  });

  it('returns unsupported and detaches when the internals are missing', async () => {
    const env = setup();
    (env.context as { _connection?: unknown })._connection = undefined;
    const result = await openDevToolsRelay({ page: env.page as unknown as Page, send: () => undefined, onClosed: () => undefined });
    expect(result).toEqual({ unsupported: true });
    expect(env.client.detach).toHaveBeenCalledTimes(1);
  });
});

describe('resolveRawSession', () => {
  it('returns null for a context without _connection.toImpl', () => {
    expect(resolveRawSession({} as BrowserContext, {} as CDPSession)).toBeNull();
    expect(resolveRawSession({ _connection: {} } as unknown as BrowserContext, {} as CDPSession)).toBeNull();
  });

  it('returns null when the session lacks createChildSession', () => {
    const impl = Object.assign(new EventEmitter(), { _session: { _sessionId: 's', send: () => undefined, dispose: () => undefined } });
    const context = { _connection: { toImpl: () => impl } } as unknown as BrowserContext;
    expect(resolveRawSession(context, {} as CDPSession)).toBeNull();
  });

  it('returns null instead of throwing when toImpl throws', () => {
    const context = { _connection: { toImpl: () => { throw new Error('no'); } } } as unknown as BrowserContext;
    expect(resolveRawSession(context, {} as CDPSession)).toBeNull();
  });
});
