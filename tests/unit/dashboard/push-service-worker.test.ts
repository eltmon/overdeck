/**
 * PAN-2354: the one service worker (`/sw.js`) honors the push payload contract
 * shared with PAN-2355: `{ title, body, url, tag }`, same-origin urls only,
 * focus-and-navigate an open window before opening a new one.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const SW_PATH = join(process.cwd(), 'src/dashboard/frontend/public/sw.js');
const ORIGIN = 'https://desk.example';

type Handler = (event: Record<string, unknown>) => void;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

async function loadWorker(windows: Array<{ url: string; focus: () => Promise<void>; navigate: (url: string) => Promise<void> }> = [], fetch: Fetch = async () => { throw new Error('no request expected'); }) {
  const listeners = new Map<string, Handler[]>();
  const showNotification = vi.fn(async () => undefined);
  const openWindow = vi.fn(async () => null);
  const matchAll = vi.fn(async () => windows);
  const self = {
    addEventListener: (type: string, handler: Handler) => {
      listeners.set(type, [...(listeners.get(type) ?? []), handler]);
    },
    skipWaiting: vi.fn(),
    registration: { showNotification },
    clients: { claim: vi.fn(async () => undefined), matchAll, openWindow },
    location: { origin: ORIGIN },
  };
  runInNewContext(await readFile(SW_PATH, 'utf8'), { self, URL, console, fetch });

  async function dispatch(type: string, event: Record<string, unknown>): Promise<void> {
    const pending: Promise<unknown>[] = [];
    for (const handler of listeners.get(type) ?? []) {
      handler({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) });
    }
    await Promise.all(pending);
  }

  return { listeners, showNotification, openWindow, matchAll, dispatch };
}

function pushEvent(payload: unknown) {
  return { data: { json: () => payload } };
}

function clickEvent(url: string) {
  return { notification: { close: vi.fn(), data: { url } } };
}

describe('push service worker (PAN-2354)', () => {
  it('registers exactly one push listener', async () => {
    const { listeners } = await loadWorker();
    expect(listeners.get('push')).toHaveLength(1);
    expect(listeners.get('notificationclick')).toHaveLength(1);
    expect(listeners.has('fetch')).toBe(false);
  });

  it('shows the notification with its tag and data.url', async () => {
    const worker = await loadWorker();
    await worker.dispatch('push', pushEvent({ title: 'Question · x', body: 'Tap to answer.', url: '/m?subject=x', tag: 'auq:1' }));
    expect(worker.showNotification).toHaveBeenCalledWith('Question · x', expect.objectContaining({
      body: 'Tap to answer.',
      tag: 'auq:1',
      data: { url: '/m?subject=x' },
    }));
  });

  it('falls back to a generic notification for an unreadable payload', async () => {
    const worker = await loadWorker();
    await worker.dispatch('push', { data: { json: () => { throw new Error('bad'); } } });
    expect(worker.showNotification).toHaveBeenCalledWith('Overdeck', expect.objectContaining({ body: 'Something needs you.', data: { url: '/m' } }));
  });

  it('opens /m instead of a cross-origin url', async () => {
    const worker = await loadWorker();
    await worker.dispatch('notificationclick', clickEvent('https://evil.example/x'));
    expect(worker.openWindow).toHaveBeenCalledWith(`${ORIGIN}/m`);
  });

  it('opens a new window when no dashboard window is open', async () => {
    const worker = await loadWorker();
    await worker.dispatch('notificationclick', clickEvent('/m?subject=x'));
    expect(worker.openWindow).toHaveBeenCalledWith(`${ORIGIN}/m?subject=x`);
  });

  it('focuses and navigates an open same-origin window', async () => {
    const client = { url: `${ORIGIN}/`, focus: vi.fn(async () => undefined), navigate: vi.fn(async () => undefined) };
    const worker = await loadWorker([{ url: 'https://other.example/', focus: vi.fn(), navigate: vi.fn() }, client]);
    await worker.dispatch('notificationclick', clickEvent('/m?subject=x'));
    expect(client.focus).toHaveBeenCalledTimes(1);
    expect(client.navigate).toHaveBeenCalledWith(`${ORIGIN}/m?subject=x`);
    expect(worker.openWindow).not.toHaveBeenCalled();
  });

  describe('a message that waits for approval (PAN-7881)', () => {
    const URL_OF = '/m?tab=to-approve&entry=m-1';
    const push = (approve: unknown) => pushEvent({ title: 'Approval · a message', body: 'Mia, Slack, #dev: fix it', url: URL_OF, tag: 'msg:m-1', approve });
    const click = (action: string, data: unknown) => ({ action, notification: { close: vi.fn(), data } });

    it('approves the revision of the notification without opening a page', async () => {
      const fetch = vi.fn<Fetch>(async (url) => Response.json(url === '/api/dashboard/session' ? { csrfToken: 'csrf-1' } : { status: 'sent' }));
      const worker = await loadWorker([], fetch);
      await worker.dispatch('push', push({ id: 'm-1', revision: 3 }));
      const [, options] = worker.showNotification.mock.calls[0] as unknown as [string, { actions: unknown; data: unknown }];
      expect(options.actions).toEqual([{ action: 'approve', title: 'Approve' }, { action: 'open', title: 'Open' }]);
      await worker.dispatch('notificationclick', click('approve', options.data));
      expect(fetch).toHaveBeenLastCalledWith('/api/to-approve/m-1/approve', expect.objectContaining({
        method: 'POST', credentials: 'include', body: '{"revision":3}', headers: expect.objectContaining({ 'x-overdeck-csrf-token': 'csrf-1' }),
      }));
      expect(worker.openWindow).not.toHaveBeenCalled();
    });

    it.each([
      ['the machine refuses', async (url: string) => (url === '/api/dashboard/session' ? Response.json({ csrfToken: 'c' }) : Response.json({ code: 'changed' }, { status: 409 }))],
      ['the machine is not there', async () => { throw new TypeError('Failed to fetch'); }],
    ])('opens the entry when %s', async (_case, fetch) => {
      const worker = await loadWorker([], fetch);
      await worker.dispatch('notificationclick', click('approve', { url: URL_OF, approve: { id: 'm-1', revision: 3 } }));
      expect(worker.openWindow).toHaveBeenCalledWith(`${ORIGIN}${URL_OF}`);
    });

    it('sends nothing for "Read and approve", nor for a tap on the notification itself', async () => {
      const fetch = vi.fn<Fetch>();
      const worker = await loadWorker([], fetch);
      await worker.dispatch('push', push('read'));
      const [, options] = worker.showNotification.mock.calls[0] as unknown as [string, { actions: { action: string; title: string }[]; data: unknown }];
      expect(options.actions).toEqual([{ action: 'open', title: 'Read and approve' }]);
      await worker.dispatch('notificationclick', click('open', options.data));
      await worker.dispatch('notificationclick', click('', { url: URL_OF, approve: { id: 'm-1', revision: 3 } }));
      expect(fetch).not.toHaveBeenCalled();
      expect(worker.openWindow).toHaveBeenCalledTimes(2);
    });
  });

  describe('a message that goes on by itself (PAN-8246)', () => {
    const URL_OF = '/m?tab=to-approve&entry=m-1';
    const wait = { id: 'm-1', revision: 3 };
    const click = (action: string, data: unknown) => ({ action, notification: { close: vi.fn(), data } });
    async function shown(approve: unknown, fetch?: Fetch) {
      const worker = await loadWorker([], fetch);
      await worker.dispatch('push', pushEvent({ title: 'Approval · a message', body: 'A message goes on in 30 seconds unless you stop it.', url: URL_OF, tag: 'msg:m-1', approve, wait }));
      const [, options] = worker.showNotification.mock.calls[0] as unknown as [string, { tag: string; actions: unknown; data: unknown }];
      return { worker, options };
    }

    it('has two buttons, and Read and approve only opens the entry', async () => {
      const fetch = vi.fn<Fetch>();
      expect((await shown(wait)).options).toMatchObject({ tag: 'msg:m-1', actions: [{ action: 'approve', title: 'Approve now' }, { action: 'wait', title: 'Wait for me' }] });
      const { worker, options } = await shown('read', fetch);
      expect(options.actions).toEqual([{ action: 'open', title: 'Read and approve' }, { action: 'wait', title: 'Wait for me' }]);
      await worker.dispatch('notificationclick', click('open', options.data));
      expect(fetch).not.toHaveBeenCalled();
      expect(worker.openWindow).toHaveBeenCalledWith(`${ORIGIN}${URL_OF}`);
    });

    it('stops the countdown without opening a page', async () => {
      const fetch = vi.fn<Fetch>(async (url) => Response.json(url === '/api/dashboard/session' ? { csrfToken: 'csrf-1' } : { status: 'waiting' }));
      const { worker, options } = await shown('read', fetch);
      await worker.dispatch('notificationclick', click('wait', options.data));
      expect(fetch).toHaveBeenLastCalledWith('/api/to-approve/m-1/hold', expect.objectContaining({ method: 'POST', body: '{"revision":3}' }));
      expect(worker.openWindow).not.toHaveBeenCalled();
    });

    it('opens the entry when the machine does not stop it', async () => {
      const { worker, options } = await shown(wait, async (url) => (url === '/api/dashboard/session' ? Response.json({ csrfToken: 'c' }) : Response.json({ code: 'already-decided' }, { status: 409 })));
      await worker.dispatch('notificationclick', click('wait', options.data));
      expect(worker.openWindow).toHaveBeenCalledWith(`${ORIGIN}${URL_OF}`);
    });
  });
});
