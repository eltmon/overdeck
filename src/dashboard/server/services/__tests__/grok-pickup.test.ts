import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpRouter } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrokPickup, grokPickup } from '../grok-pickup.js';

const id = 'odc_' + 'a'.repeat(32);
const url = 'https://api.grok.com/webhooks/private';
const input = { url, key: 'Authorization: Bearer routine-key' };
const client = { clientId: id, clientName: 'Cursor', scopes: ['tell', 'read:state'] };
const post = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const queued = vi.fn(() => ['bt_first']);
const signIns = vi.fn(async () => [client]);
let home: string;
let pickup: GrokPickup;
const create = () => new GrokPickup({ home: () => home, signIns, queued, post });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'grok-pickup-'));
  pickup = create();
  post.mockReset().mockImplementation(async () => new Response(null));
  signIns.mockReset().mockResolvedValue([client]);
  queued.mockReset().mockReturnValue(['bt_first']);
});

afterEach(async () => {
  pickup.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe('Grok task pickup', () => {
  it('sends only queued IDs, remembers acceptance across restarts and leaves claims to Grok', async () => {
    expect((await pickup.settings(id, 'PUT', input)).status).toBe(200);
    await Promise.all([pickup.notify(id), pickup.notify(id)]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(url, expect.objectContaining({
      method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer routine-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'overdeck.tasks.available', taskIds: ['bt_first'] }),
    }));
    expect(queued).toHaveBeenCalledWith(id);
    const view = await pickup.settings(id, 'GET');
    expect(view.body).toMatchObject({ result: 'accepted', httpStatus: 200 });
    expect(JSON.stringify(view)).not.toMatch(/private|routine-key/);
    if (process.platform !== 'win32') {
      expect((await stat(join(home, 'secrets', 'grok-pickup', id + '.json'))).mode & 0o777).toBe(0o600);
    }
    pickup.stop();
    pickup = create();
    await pickup.resume();
    expect(post).toHaveBeenCalledTimes(1);
    queued.mockReturnValue(['bt_first', 'bt_second']);
    await pickup.notify(id);
    expect(JSON.parse(String(post.mock.calls[1][1].body)).taskIds).toEqual(['bt_second']);
  });

  it('does nothing until linked and stops on loss of permission or removal', async () => {
    await pickup.notify(id);
    queued.mockReturnValue([]);
    await pickup.settings(id, 'PUT', input);
    await pickup.notify(id);
    queued.mockReturnValue(['bt_second']);
    signIns.mockResolvedValue([]);
    await pickup.notify(id);
    expect((await pickup.settings(id, 'DELETE')).body).toEqual({ connected: false });
    signIns.mockResolvedValue([client]);
    await pickup.notify(id);
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects invalid clients, unsafe destinations and header injection', async () => {
    for (const bad of ['https://grok.com.evil.test/x', 'https://grok.com@localhost/x', 'http://grok.com/x',
      'https://grok.com:4000/x', 'https://grok.com/x?key=secret', 'https://grok.com/']) {
      expect((await pickup.settings(id, 'PUT', { ...input, url: bad })).status).toBe(400);
    }
    expect((await pickup.settings(id, 'PUT', { url, key: 'a\nb' })).status).toBe(400);
    expect((await pickup.settings('../escape', 'PUT', input)).status).toBe(400);
    signIns.mockResolvedValue([{ ...client, clientName: 'ChatGPT' }]);
    expect((await pickup.settings(id, 'PUT', input)).status).toBe(403);
    signIns.mockResolvedValue([{ ...client, scopes: ['read:state'] }]);
    expect((await pickup.settings(id, 'PUT', input)).status).toBe(403);
    expect(post).not.toHaveBeenCalled();
  });

  it('rechecks the inbox before retrying and cancels retries on unlink', async () => {
    vi.useFakeTimers();
    post.mockResolvedValue(new Response(null, { status: 503 }));
    await pickup.settings(id, 'PUT', input);
    await pickup.notify(id);
    expect((await pickup.settings(id, 'GET')).body).toMatchObject({ result: 'retrying' });
    queued.mockReturnValue([]);
    await vi.advanceTimersByTimeAsync(15000);
    await pickup.notify(id);
    expect(post).toHaveBeenCalledTimes(1);
    queued.mockReturnValue(['bt_third']);
    await pickup.notify(id);
    await pickup.settings(id, 'DELETE');
    await vi.advanceTimersByTimeAsync(75000);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('bounds retries across restarts and lets the operator wake a stalled task', async () => {
    vi.useFakeTimers();
    post.mockRejectedValueOnce(new Error(url)).mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    await pickup.settings(id, 'PUT', input);
    await pickup.notify(id);
    pickup.stop();
    pickup = create();
    await pickup.resume();
    expect(post).toHaveBeenCalledTimes(1);
    for (const delay of [15000, 60000, 60000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await pickup.notify(id);
    }
    expect(post).toHaveBeenCalledTimes(3);
    expect((await pickup.settings(id, 'GET')).body).toMatchObject({ result: 'failed', failedCount: 1 });
    await pickup.settings(id, 'POST');
    await pickup.notify(id);
    expect(post).toHaveBeenCalledTimes(4);
    expect((await pickup.settings(id, 'GET')).body).toMatchObject({ result: 'accepted', failedCount: 0 });
  });

  it('does not automatically repeat a refused request', async () => {
    post.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await pickup.settings(id, 'PUT', input);
    await pickup.notify(id);
    await pickup.notify(id);
    expect(post).toHaveBeenCalledTimes(1);
    expect((await pickup.settings(id, 'GET')).body).toMatchObject({ result: 'failed', httpStatus: 401 });
  });

  it('denies even a signed-in bot with tell access on every operator route', async () => {
    const auth = await import('../../routes/dashboard-auth.js');
    vi.spyOn(auth, 'rejectUnauthorizedDashboardRequest').mockReturnValue(null);
    vi.spyOn(auth, 'rejectUnsafeDashboardMutationRequest').mockReturnValue(null);
    vi.spyOn(auth, 'resolveRequestCredential').mockReturnValue({ kind: 'token', tokenId: 'bot', oauthClientId: id, scopes: ['tell'] });
    vi.spyOn(grokPickup, 'resume').mockResolvedValue();
    const settings = vi.spyOn(grokPickup, 'settings');
    const { grokPickupRouteLayer } = await import('../../routes/grok-pickup.js');
    const web = HttpRouter.toWebHandler(grokPickupRouteLayer, { disableLogger: true });
    try {
      for (const method of ['GET', 'PUT', 'POST', 'DELETE']) {
        const res = await web.handler(new Request('http://localhost/api/bot-tasks/grok-pickup/' + id, { method }));
        expect(res.status).toBe(403);
      }
      expect(settings).not.toHaveBeenCalled();
    } finally {
      await web.dispose();
    }
  });
});
