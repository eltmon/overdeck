/**
 * PAN-5838 WI-4: the Sprites API client — HTTP calls with one auth retry,
 * lifecycle hooks, Service NDJSON events, and WebSocket exec framing
 * ([1 stdout|2 stderr|3 exit][payload]) with a per-call deadline.
 */
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { SpritesApiClient, SpritesApiError, isSpritesAuthError, type SpriteLifecycleAction } from '../sprites-api.js';
import type { SpriteTokenSource } from '../sprites-token.js';

function tokens(initial = 'token-1', refreshed: string | null = 'token-2') {
  const refresh = vi.fn(async () => refreshed);
  const source: SpriteTokenSource = { origin: 'stored', current: async () => initial, refresh };
  return { source, refresh };
}

interface Call { method: string; url: string; authorization: string; body: unknown }

function fakeFetch(responses: Array<{ status: number; body?: unknown; text?: string }>) {
  const calls: Call[] = [];
  const queue = [...responses];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({ method: String(init?.method), url: String(url), authorization: headers.authorization, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const next = queue.shift() ?? { status: 500, body: { message: 'unexpected call' } };
    const payload = next.text ?? (next.body === undefined ? null : JSON.stringify(next.body));
    return new Response(next.status === 204 ? null : payload, { status: next.status });
  });
  return { fetch: fn as unknown as typeof fetch, calls, fn };
}

const SPRITE = { id: 'sprite-abc', name: 'overdeck-sprite-1', organization: 'acme', url: 'https://overdeck-sprite-1-x.sprites.app', status: 'cold' };

describe('HTTP calls', () => {
  it('creates a Sprite with a public URL and reports one created action', async () => {
    const f = fakeFetch([{ status: 201, body: SPRITE }]);
    const actions: SpriteLifecycleAction[] = [];
    const client = new SpritesApiClient(tokens().source, { baseUrl: 'https://sprites.test', fetch: f.fetch, onLifecycle: (a) => actions.push(a) });

    expect(await client.createSprite('overdeck-sprite-1', { publicUrl: true })).toEqual(SPRITE);
    expect(f.calls).toEqual([
      {
        method: 'POST',
        url: 'https://sprites.test/v1/sprites',
        authorization: 'Bearer token-1',
        body: { name: 'overdeck-sprite-1', url_settings: { auth: 'public' } },
      },
    ]);
    expect(actions).toEqual([{ kind: 'created', org: 'acme', spriteId: 'sprite-abc', name: 'overdeck-sprite-1', at: expect.any(Number) }]);
  });

  it('sends no url_settings for a private URL', async () => {
    const f = fakeFetch([{ status: 201, body: SPRITE }]);
    await new SpritesApiClient(tokens().source, { fetch: f.fetch }).createSprite('overdeck-sprite-1', { publicUrl: false });
    expect(f.calls[0]!.body).toEqual({ name: 'overdeck-sprite-1' });
    expect(f.calls[0]!.url).toBe('https://api.sprites.dev/v1/sprites');
  });

  it('throws SpritesApiError 404 for a missing Sprite', async () => {
    const f = fakeFetch([{ status: 404, body: { error: 'sprite not found' } }]);
    const error = await new SpritesApiClient(tokens().source, { fetch: f.fetch }).getSprite('gone').catch((e) => e);
    expect(error).toBeInstanceOf(SpritesApiError);
    expect(error.statusCode).toBe(404);
    expect(error.message).toContain('sprite not found');
  });

  it('treats 404 on delete as success and reports destroyed only for a real delete', async () => {
    const f = fakeFetch([{ status: 404 }, { status: 204 }]);
    const actions: SpriteLifecycleAction[] = [];
    const client = new SpritesApiClient(tokens().source, { fetch: f.fetch, onLifecycle: (a) => actions.push(a) });

    await expect(client.deleteSprite('gone')).resolves.toBeUndefined();
    await client.deleteSprite('overdeck-sprite-1', { org: 'acme', spriteId: 'sprite-abc' });
    expect(f.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'DELETE https://api.sprites.dev/v1/sprites/gone',
      'DELETE https://api.sprites.dev/v1/sprites/overdeck-sprite-1',
    ]);
    expect(actions).toEqual([{ kind: 'destroyed', org: 'acme', spriteId: 'sprite-abc', name: 'overdeck-sprite-1', at: expect.any(Number) }]);
  });

  it('swallows an error thrown by onLifecycle', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fakeFetch([{ status: 201, body: SPRITE }]);
    const client = new SpritesApiClient(tokens().source, { fetch: f.fetch, onLifecycle: () => { throw new Error('hook broke'); } });
    await expect(client.createSprite('overdeck-sprite-1', { publicUrl: true })).resolves.toEqual(SPRITE);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('hook broke'));
    warn.mockRestore();
  });

  it('refreshes the token once on a 401 and retries with the new token', async () => {
    const f = fakeFetch([{ status: 401, body: { error: 'unauthorized' } }, { status: 200, body: SPRITE }]);
    const t = tokens('token-1', 'token-2');
    expect(await new SpritesApiClient(t.source, { fetch: f.fetch }).getSprite('overdeck-sprite-1')).toEqual(SPRITE);
    expect(t.refresh).toHaveBeenCalledTimes(1);
    expect(t.refresh).toHaveBeenCalledWith('token-1');
    expect(f.calls.map((c) => c.authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
  });

  it('throws SpritesApiError 401 when the retry is rejected too', async () => {
    const f = fakeFetch([{ status: 401, body: { error: 'unauthorized' } }, { status: 401, body: { error: 'unauthorized' } }]);
    const t = tokens('token-1', 'token-2');
    const error = await new SpritesApiClient(t.source, { fetch: f.fetch }).getSprite('x').catch((e) => e);
    expect(isSpritesAuthError(error)).toBe(true);
    expect(error.statusCode).toBe(401);
    expect(error.message).not.toContain('token-');
    expect(t.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not retry when refresh has no new token', async () => {
    const f = fakeFetch([{ status: 403, body: { error: 'forbidden' } }]);
    const error = await new SpritesApiClient(tokens('token-1', null).source, { fetch: f.fetch }).getSprite('x').catch((e) => e);
    expect(error.statusCode).toBe(403);
    expect(f.fn).toHaveBeenCalledTimes(1);
  });
});

describe('putService', () => {
  const body = { cmd: 'pan', args: ['serve'], needs: [], http_port: 3011 };

  it('sends the Service body and resolves on started', async () => {
    const f = fakeFetch([{ status: 200, text: '{"type":"started","timestamp":1}\n{"type":"stdout","data":"listening"}\n' }]);
    await new SpritesApiClient(tokens().source, { fetch: f.fetch }).putService('s1', 'pan-serve', body);
    expect(f.calls[0]).toMatchObject({ method: 'PUT', url: 'https://api.sprites.dev/v1/sprites/s1/services/pan-serve', body });
  });

  it('rejects with the data of an error event', async () => {
    const f = fakeFetch([{ status: 200, text: '{"type":"stderr","data":"x"}\n{"type":"error","data":"cmd not found"}\n' }]);
    const error = await new SpritesApiClient(tokens().source, { fetch: f.fetch }).putService('s1', 'pan-serve', body).catch((e) => e);
    expect(error).toBeInstanceOf(SpritesApiError);
    expect(error.message).toContain('cmd not found');
  });

  it('resolves when the stream ends without a started event', async () => {
    const f = fakeFetch([{ status: 200, text: '{"type":"stdout","data":"x"}\n' }]);
    await expect(new SpritesApiClient(tokens().source, { fetch: f.fetch }).putService('s1', 'pan-serve', body)).resolves.toBeUndefined();
  });
});

describe('exec over WebSocket', () => {
  let server: WebSocketServer | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  });

  async function startServer(
    onConnection: (socket: WebSocket, url: URL, authorization: string | undefined) => void,
    acceptToken?: string,
  ): Promise<string> {
    server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: (info, done) => {
        if (acceptToken && info.req.headers.authorization !== `Bearer ${acceptToken}`) done(false, 401);
        else done(true);
      },
    });
    server.on('connection', (socket, request) => onConnection(socket, new URL(request.url!, 'http://x'), request.headers.authorization));
    await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const frame = (stream: number, payload: string | number[]) =>
    Buffer.concat([Buffer.from([stream]), typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(payload)]);

  it('decodes stdout and stderr split over several frames and the exit code', async () => {
    let seen: { cmd: string[]; stdin: string | null; authorization?: string } | null = null;
    const baseUrl = await startServer((socket, url, authorization) => {
      seen = { cmd: url.searchParams.getAll('cmd'), stdin: url.searchParams.get('stdin'), authorization };
      socket.send(JSON.stringify({ type: 'debug', msg: 'session_created' }));
      socket.send(frame(1, 'hel'));
      socket.send(frame(2, 'warn'));
      socket.send(frame(1, 'lo\n'));
      socket.send(frame(2, 'ing\n'));
      socket.send(frame(3, [7]));
    });

    const client = new SpritesApiClient(tokens().source, { baseUrl });
    const result = await client.exec('s1', ['/bin/sh', '-c', 'echo "a&b" | wc -c'], 10);

    expect(result).toEqual({ stdout: 'hello\n', stderr: 'warning\n', exit_code: 7 });
    expect(seen).toEqual({ cmd: ['/bin/sh', '-c', 'echo "a&b" | wc -c'], stdin: 'false', authorization: 'Bearer token-1' });
  });

  it('rejects with 502 when the socket closes without an exit frame', async () => {
    const baseUrl = await startServer((socket) => {
      socket.send(frame(1, 'partial'));
      socket.close();
    });
    const error = await new SpritesApiClient(tokens().source, { baseUrl }).exec('s1', ['true'], 10).catch((e) => e);
    expect(error).toBeInstanceOf(SpritesApiError);
    expect(error.statusCode).toBe(502);
  });

  it('refreshes the token once when the upgrade is refused with 401', async () => {
    const baseUrl = await startServer((socket) => socket.send(frame(3, [0])), 'token-2');
    const t = tokens('token-1', 'token-2');
    const result = await new SpritesApiClient(t.source, { baseUrl }).exec('s1', ['true'], 10);
    expect(result.exit_code).toBe(0);
    expect(t.refresh).toHaveBeenCalledTimes(1);
  });

  it('rejects with 504 at the deadline and terminates the socket', async () => {
    vi.useFakeTimers();
    const sockets: Array<EventEmitter & { terminate: ReturnType<typeof vi.fn> }> = [];
    class SilentSocket extends EventEmitter {
      terminate = vi.fn();
      constructor() {
        super();
        sockets.push(this);
      }
    }
    const client = new SpritesApiClient(tokens().source, { webSocket: SilentSocket as unknown as typeof WebSocket });

    const pending = client.exec('s1', ['sleep', '999'], 5).catch((e) => e);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sockets[0]!.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    const error = await pending;
    expect(error).toBeInstanceOf(SpritesApiError);
    expect(error.statusCode).toBe(504);
    expect(error.message).toBe('exec timed out after 5s');
    expect(sockets[0]!.terminate).toHaveBeenCalledTimes(1);
  });

  it('refuses a command too long for the exec URL before opening a socket', async () => {
    const sockets: unknown[] = [];
    class NeverSocket extends EventEmitter {
      constructor() {
        super();
        sockets.push(this);
      }
    }
    const client = new SpritesApiClient(tokens().source, { webSocket: NeverSocket as unknown as typeof WebSocket });
    const error = await client.exec('s1', ['/bin/sh', '-c', `printf %s '${'A'.repeat(40_000)}'`], 10).catch((e) => e);
    expect(error).toBeInstanceOf(SpritesApiError);
    expect(error.statusCode).toBe(413);
    expect(error.message).toContain('at most 32768');
    expect(sockets).toHaveLength(0);
  });

  it('exposes an exec adapter in the FlyApiClient.execCommand shape', async () => {
    const baseUrl = await startServer((socket, url) => {
      socket.send(frame(1, url.pathname));
      socket.send(frame(3, [0]));
    });
    const adapter = new SpritesApiClient(tokens().source, { baseUrl }).execAdapter();
    expect(await adapter.execCommand('ignored-app', 'overdeck-sprite-1', ['true'], 10)).toEqual({
      stdout: '/v1/sprites/overdeck-sprite-1/exec',
      stderr: '',
      exit_code: 0,
    });
  });
});
