/** PAN-4834 WI-2: one request on a channel, and the phone's keep-alive channel pool. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type Duplex, duplexPair } from 'node:stream';
import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ChannelPool, ChannelHttpError, createChannelPool } from '../http-client.js';

const decoder = new TextDecoder();
const text = (bytes: Uint8Array): string => decoder.decode(bytes);

const open: Duplex[] = [];
const pools: ChannelPool[] = [];

/** One `duplexPair()` whose ends destroy each other, as a real channel would. */
function linkedPair(): [client: Duplex, peer: Duplex] {
  const [a, b] = duplexPair();
  a.once('close', () => b.destroy());
  b.once('close', () => a.destroy());
  open.push(a, b);
  return [a, b];
}

function track(pool: ChannelPool): ChannelPool {
  pools.push(pool);
  return pool;
}

afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
  for (const stream of open.splice(0)) stream.destroy();
});

/** Lets stream callbacks (nextTick and setImmediate, which stay real) run. */
async function settle(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('channel pool against a real Node HTTP server', () => {
  let server: Server;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  const clients: Duplex[] = [];

  beforeEach(() => {
    handler = (_req, res) => res.end('ok');
    server = createServer((req, res) => handler(req, res));
    clients.length = 0;
  });

  afterEach(() => {
    server.close();
  });

  const dial = vi.fn(async () => {
    const [client, serverEnd] = linkedPair();
    server.emit('connection', serverEnd);
    clients.push(client);
    return client;
  });

  beforeEach(() => dial.mockClear());

  it('runs three sequential GETs on one channel', async () => {
    const pool = track(createChannelPool({ dial }));
    for (let i = 0; i < 3; i++) {
      const response = await pool.request({ method: 'GET', path: `/api/n/${i}` });
      expect(response.status).toBe(200);
      expect(text(response.body)).toBe('ok');
    }
    expect(dial).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(1);
    expect(pool.idleCount).toBe(1);
  });

  it('serves five concurrent GETs on four channels', async () => {
    handler = (req, res) => res.end(req.url);
    const pool = track(createChannelPool({ dial }));
    const responses = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => pool.request({ method: 'GET', path: `/api/c/${i}` })),
    );
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
    expect(responses.map((response) => text(response.body))).toEqual([0, 1, 2, 3, 4].map((i) => `/api/c/${i}`));
    expect(dial).toHaveBeenCalledTimes(4);
    expect(pool.size).toBe(4);
  });

  it('delivers a POST body intact with the channel headers', async () => {
    let seen: { body: string; headers: IncomingMessage['headers'] } | null = null;
    handler = (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen = { body: Buffer.concat(chunks).toString('utf8'), headers: req.headers };
        res.statusCode = 201;
        res.end();
      });
    };
    const pool = track(createChannelPool({ dial }));
    const body = new TextEncoder().encode('{"hello":"wörld"}');
    const response = await pool.request({
      method: 'POST',
      path: '/api/up',
      headers: { 'content-type': 'application/json', origin: 'capacitor://localhost' },
      body,
    });
    expect(response.status).toBe(201);
    expect(seen).not.toBeNull();
    expect(seen!.body).toBe('{"hello":"wörld"}');
    expect(seen!.headers.host).toBe('link.invalid');
    expect(seen!.headers.origin).toBeUndefined();
    expect(seen!.headers['content-length']).toBe(String(body.byteLength));
  });

  it('reports upload progress and delivers a 1 MiB body intact (PAN-7160)', async () => {
    const body = new Uint8Array(1024 * 1024).map((_, i) => (i * 31) % 251);
    let received = Buffer.alloc(0);
    handler = (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received = Buffer.concat(chunks);
        res.end('ok');
      });
    };
    const pool = track(createChannelPool({ dial }));
    const progress: Array<[number, number]> = [];
    const response = await pool.request(
      { method: 'POST', path: '/api/up', body },
      { onUploadProgress: (sent, total) => progress.push([sent, total]) },
    );
    expect(response.status).toBe(200);
    expect(received.equals(Buffer.from(body))).toBe(true);
    const sent = progress.map(([bytes]) => bytes);
    const total = progress[0]![1];
    expect(total).toBeGreaterThan(body.byteLength);
    expect(sent.length).toBeGreaterThan(10);
    expect(sent).toEqual([...new Set(sent)].sort((a, b) => a - b));
    expect(sent.at(-1)).toBe(total);
    expect(pool.idleCount).toBe(1);
  });

  it('writes a request without onUploadProgress once, as before', async () => {
    handler = (req, res) => {
      req.resume();
      req.on('end', () => res.end('ok'));
    };
    const pool = track(createChannelPool({ dial }));
    await pool.request({ method: 'GET', path: '/api/first' });
    const write = vi.spyOn(clients[0]!, 'write');
    await pool.request({ method: 'POST', path: '/api/up', body: new Uint8Array(300 * 1024) });
    expect(dial).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('answers HEAD with an empty body and reuses the channel', async () => {
    handler = (_req, res) => {
      res.setHeader('content-length', '10');
      res.end();
    };
    const pool = track(createChannelPool({ dial }));
    const head = await pool.request({ method: 'HEAD', path: '/api/h' });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    handler = (_req, res) => res.end('after');
    const next = await pool.request({ method: 'GET', path: '/api/after' });
    expect(text(next.body)).toBe('after');
    expect(dial).toHaveBeenCalledTimes(1);
  });
});

describe('gzip answers (PAN-7186)', () => {
  const plain = Buffer.from(JSON.stringify(Array.from({ length: 5_000 }, (_, index) => `Größe ${index}`)));

  /** A pool whose machine answers every request with these bytes. */
  function answering(headers: string[], body: Buffer) {
    const clients: Duplex[] = [];
    const dial = vi.fn(async () => {
      const [client, peer] = linkedPair();
      peer.on('data', () => {
        peer.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n${headers.map((line) => `${line}\r\n`).join('')}\r\n`);
        peer.write(body);
      });
      clients.push(client);
      return client;
    });
    return { dial, clients, pool: track(createChannelPool({ dial })) };
  }

  async function rejection(body: Buffer) {
    const { dial, clients, pool } = answering(['Content-Encoding: gzip'], body);
    const failure = await pool.request({ method: 'GET', path: '/api/a' }).catch((error: unknown) => error) as ChannelHttpError;
    expect(failure).toBeInstanceOf(ChannelHttpError);
    expect(failure.code).toBe('parse');
    expect(clients[0]!.destroyed).toBe(true);
    expect(dial).toHaveBeenCalledTimes(1);
    return failure.cause;
  }

  it('gives the plain body without the headers of the packed one, and uses the channel again', async () => {
    const { dial, pool } = answering(['Content-Encoding: gzip', 'Content-Type: application/json', 'X-Mark: m1'], gzipSync(plain));
    for (let read = 0; read < 2; read++) {
      const response = await pool.request({ method: 'GET', path: '/api/a' });
      expect(Buffer.from(response.body).equals(plain)).toBe(true);
      expect(response.headers).toEqual([['content-type', 'application/json'], ['x-mark', 'm1']]);
    }
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it('unpacks an answer whose end is the end of the channel', async () => {
    const [client, peer] = linkedPair();
    peer.once('data', () => {
      peer.write('HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n\r\n');
      peer.end(gzipSync(plain));
    });
    const response = await track(createChannelPool({ dial: async () => client })).request({ method: 'GET', path: '/api/a' });
    expect(Buffer.from(response.body).equals(plain)).toBe(true);
  });

  it('leaves the plain answer of an older machine as it is', async () => {
    const { pool } = answering(['Content-Type: application/json'], plain);
    const response = await pool.request({ method: 'GET', path: '/api/a' });
    expect(Buffer.from(response.body).equals(plain)).toBe(true);
    expect(response.headers).toEqual([['content-length', String(plain.length)], ['content-type', 'application/json']]);
  });

  it('never unpacks an empty body', async () => {
    const { pool } = answering(['Content-Encoding: gzip'], Buffer.alloc(0));
    expect((await pool.request({ method: 'GET', path: '/api/a' })).body).toHaveLength(0);
  });

  it('refuses a body that names more than 32 MiB, before it reserves the memory', async () => {
    const body = gzipSync(plain);
    body.writeUInt32LE(32 * 1024 * 1024 + 1, body.length - 4);
    expect(await rejection(body)).toMatchObject({ name: 'HttpParseError', code: 'body-too-large' });
  });

  it.each([
    ['is not gzip', Buffer.from('plain text in a gzip answer\0\0\0\0')],
    ['is cut off', Buffer.concat([gzipSync(plain).subarray(0, 200), Buffer.alloc(8)])],
    ['is too short', Buffer.from('gz')],
  ])('refuses a body that %s', async (_what, body) => {
    expect(await rejection(body)).toMatchObject({ name: 'HttpParseError', code: 'bad-encoding' });
  });
});

describe('channel pool against scripted channels', () => {
  type Reply = (peer: Duplex, request: string) => void;

  /** Each dial gets the next script; a script answers every request on its channel. */
  function scriptedDial(...scripts: Reply[]) {
    const peers: Duplex[] = [];
    const clientEnds: Duplex[] = [];
    const dial = vi.fn(async () => {
      const script = scripts[clientEnds.length];
      if (!script) throw new Error('no more scripted channels');
      const [client, peer] = linkedPair();
      peer.on('data', (chunk: Buffer) => script(peer, chunk.toString('latin1')));
      peers.push(peer);
      clientEnds.push(client);
      return client;
    });
    return { dial, peers, clientEnds };
  }

  const ok = (extra = ''): string => `HTTP/1.1 200 OK\r\nContent-Length: 2\r\n${extra}\r\nok`;
  const replyOk: Reply = (peer) => peer.write(ok());
  const silent: Reply = () => {};

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes an idle channel at 4000 ms and not at 3999 ms', async () => {
    const { dial, clientEnds } = scriptedDial(replyOk);
    const pool = track(createChannelPool({ dial }));
    await pool.request({ method: 'GET', path: '/api/a' });
    await vi.advanceTimersByTimeAsync(3999);
    expect(clientEnds[0].destroyed).toBe(false);
    expect(pool.idleCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(clientEnds[0].destroyed).toBe(true);
    expect(pool.size).toBe(0);
  });

  it('idles out after 1000 ms when the response says Keep-Alive: timeout=2', async () => {
    const { dial, clientEnds } = scriptedDial((peer) => peer.write(ok('Keep-Alive: timeout=2\r\n')));
    const pool = track(createChannelPool({ dial }));
    await pool.request({ method: 'GET', path: '/api/a' });
    await vi.advanceTimersByTimeAsync(999);
    expect(clientEnds[0].destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(clientEnds[0].destroyed).toBe(true);
  });

  /** Answers the first request, then closes the channel when the second arrives (the server's idle close). */
  function staleAfterFirst(): Reply {
    let served = 0;
    return (peer) => {
      served += 1;
      if (served === 1) peer.write(ok());
      else peer.destroy();
    };
  }

  it('resends a GET once on a fresh channel when a reused channel was stale', async () => {
    const { dial, peers } = scriptedDial(staleAfterFirst(), replyOk);
    const pool = track(createChannelPool({ dial }));
    await pool.request({ method: 'GET', path: '/api/a' });
    const response = await pool.request({ method: 'GET', path: '/api/b' });
    expect(response.status).toBe(200);
    expect(dial).toHaveBeenCalledTimes(2);
    expect(peers[0].destroyed).toBe(true);
    expect(pool.size).toBe(1);
  });

  it('does not resend a POST on a stale channel', async () => {
    const { dial } = scriptedDial(staleAfterFirst(), replyOk);
    const pool = track(createChannelPool({ dial }));
    await pool.request({ method: 'GET', path: '/api/a' });
    const failure = await pool.request({ method: 'POST', path: '/api/b' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChannelHttpError);
    expect((failure as ChannelHttpError).code).toBe('channel-closed');
    expect((failure as ChannelHttpError).responded).toBe(false);
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it('does not resend a GET that failed on a freshly dialled channel', async () => {
    const { dial } = scriptedDial((peer) => peer.destroy(), replyOk);
    const pool = track(createChannelPool({ dial }));
    const failure = await pool.request({ method: 'GET', path: '/api/a' }).catch((error: unknown) => error);
    expect((failure as ChannelHttpError).code).toBe('channel-closed');
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it('destroys a channel whose response says Connection: close', async () => {
    const { dial, clientEnds } = scriptedDial((peer) => peer.write(ok('Connection: close\r\n')));
    const pool = track(createChannelPool({ dial }));
    const response = await pool.request({ method: 'GET', path: '/api/a' });
    expect(text(response.body)).toBe('ok');
    expect(clientEnds[0].destroyed).toBe(true);
    expect(pool.size).toBe(0);
  });

  it('destroys the channel and rejects AbortError when an in-flight request is aborted', async () => {
    const { dial, clientEnds } = scriptedDial(silent);
    const pool = track(createChannelPool({ dial }));
    const controller = new AbortController();
    const pending = pool.request({ method: 'GET', path: '/api/slow' }, { signal: controller.signal });
    await settle();
    controller.abort();
    const failure = await pending.catch((error: unknown) => error);
    expect((failure as DOMException).name).toBe('AbortError');
    expect(clientEnds[0].destroyed).toBe(true);
    expect(pool.size).toBe(0);
  });

  it('resolves an early 429 and does not reuse the channel (PAN-7160)', async () => {
    const [client, peer] = linkedPair();
    const dial = vi.fn(async () => client);
    // Read only the first piece, then answer: the rest of the body stays unread.
    peer.once('data', () => {
      peer.pause();
      peer.write('HTTP/1.1 429 Too Many Requests\r\nContent-Length: 4\r\n\r\nslow');
    });
    const pool = track(createChannelPool({ dial }));
    const onUploadProgress = vi.fn();
    const response = await pool.request(
      { method: 'POST', path: '/api/up', body: new Uint8Array(1024 * 1024) },
      { onUploadProgress },
    );
    expect(response.status).toBe(429);
    expect(pool.idleCount).toBe(0);
    expect(client.destroyed).toBe(true);
    expect(onUploadProgress.mock.calls.every(([sent, total]) => sent < total)).toBe(true);
  });

  it('stops progress and destroys the channel when aborted mid-body (PAN-7160)', async () => {
    const [client, peer] = linkedPair();
    const pool = track(createChannelPool({ dial: vi.fn(async () => client) }));
    const controller = new AbortController();
    const onUploadProgress = vi.fn((sent: number) => {
      if (sent >= 128 * 1024) controller.abort();
    });
    peer.resume();
    await expect(pool.request(
      { method: 'POST', path: '/api/up', body: new Uint8Array(1024 * 1024) },
      { signal: controller.signal, onUploadProgress },
    )).rejects.toMatchObject({ name: 'AbortError' });
    const calls = onUploadProgress.mock.calls.length;
    await settle();
    expect(client.destroyed).toBe(true);
    expect(onUploadProgress).toHaveBeenCalledTimes(calls);
    expect(onUploadProgress.mock.lastCall![0]).toBe(128 * 1024);
  });

  it('hands the slot an aborted in-flight request frees to the queued request', async () => {
    const { dial, clientEnds } = scriptedDial(silent, replyOk);
    const pool = track(createChannelPool({ dial, max: 1 }));
    const controller = new AbortController();
    const first = pool.request({ method: 'GET', path: '/api/slow' }, { signal: controller.signal });
    const queued = pool.request({ method: 'GET', path: '/api/next' });
    await settle();
    expect(dial).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(((await first.catch((error: unknown) => error)) as DOMException).name).toBe('AbortError');
    expect(clientEnds[0].destroyed).toBe(true);
    const response = await queued;
    expect(response.status).toBe(200);
    expect(dial).toHaveBeenCalledTimes(2);
  });

  it('removes an aborted request from the queue', async () => {
    const requests: string[] = [];
    const { dial } = scriptedDial((peer, request) => {
      requests.push(request.split(' ')[1]);
      if (requests.length === 1) setImmediate(() => peer.write(ok()));
      else peer.write(ok());
    });
    const pool = track(createChannelPool({ dial, max: 1 }));
    const first = pool.request({ method: 'GET', path: '/api/first' });
    const controller = new AbortController();
    const queued = pool.request({ method: 'GET', path: '/api/queued' }, { signal: controller.signal });
    const third = pool.request({ method: 'GET', path: '/api/third' });
    controller.abort();
    const failure = await queued.catch((error: unknown) => error);
    expect((failure as DOMException).name).toBe('AbortError');
    await first;
    await third;
    expect(requests).toEqual(['/api/first', '/api/third']);
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it('rejects queued and later requests with pool-closed after close()', async () => {
    const { dial } = scriptedDial(silent);
    const pool = track(createChannelPool({ dial, max: 1 }));
    const inFlight = pool.request({ method: 'GET', path: '/api/a' }).catch((error: unknown) => error);
    const queued = pool.request({ method: 'GET', path: '/api/b' }).catch((error: unknown) => error);
    await settle();
    pool.close();
    expect(((await queued) as ChannelHttpError).code).toBe('pool-closed');
    expect(((await inFlight) as ChannelHttpError).code).toBe('pool-closed');
    const later = await pool.request({ method: 'GET', path: '/api/c' }).catch((error: unknown) => error);
    expect((later as ChannelHttpError).code).toBe('pool-closed');
    expect(pool.size).toBe(0);
  });

  it('rejects only the request whose dial failed with dial-failed', async () => {
    let attempts = 0;
    const [client, peer] = linkedPair();
    peer.on('data', () => peer.write(ok()));
    const dial = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('relay unreachable');
      return client;
    });
    const pool = track(createChannelPool({ dial }));
    const failure = await pool.request({ method: 'GET', path: '/api/a' }).catch((error: unknown) => error);
    expect((failure as ChannelHttpError).code).toBe('dial-failed');
    expect((failure as ChannelHttpError).cause).toBeInstanceOf(Error);
    const response = await pool.request({ method: 'GET', path: '/api/b' });
    expect(response.status).toBe(200);
    expect(pool.size).toBe(1);
  });
});
