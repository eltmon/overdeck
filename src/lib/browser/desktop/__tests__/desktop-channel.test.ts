import type { Socket } from 'node:net';
import { PassThrough } from 'node:stream';

import { encodeDesktopBrowserLine, type DesktopBrowserCommand, type DesktopBrowserEvent } from '@overdeck/contracts';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import {
  desktopChannelFd,
  makeDesktopBrowserChannel,
  unavailableDesktopBrowserChannel,
  type DesktopBrowserChannelShape,
} from '../desktop-channel.js';

// PAN-6050 WI-3 (D-3): the server end of the desktop channel.

interface Harness {
  readonly channel: DesktopBrowserChannelShape;
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly commands: DesktopBrowserCommand[];
  readonly warnings: string[];
  readonly emit: (event: DesktopBrowserEvent) => void;
  readonly scope: Scope.Closeable;
}

const harnesses: Harness[] = [];

async function harness(): Promise<Harness> {
  const input = new PassThrough();
  const output = new PassThrough();
  const commands: DesktopBrowserCommand[] = [];
  let pending = '';
  output.on('data', (chunk: Buffer) => {
    pending += chunk.toString();
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      commands.push(JSON.parse(pending.slice(0, newline)) as DesktopBrowserCommand);
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
  });
  const warnings: string[] = [];
  const scope = await Effect.runPromise(Scope.make());
  const channel = await Effect.runPromise(
    makeDesktopBrowserChannel({ input, output, warn: (message) => warnings.push(message) }).pipe(Scope.provide(scope)),
  );
  const made: Harness = {
    channel,
    input,
    output,
    commands,
    warnings,
    scope,
    emit: (event) => input.write(encodeDesktopBrowserLine(event)),
  };
  harnesses.push(made);
  return made;
}

/** Lets readline and the forked handlers run (real timers). */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(async () => {
  vi.useRealTimers();
  for (const made of harnesses.splice(0)) await Effect.runPromise(Scope.close(made.scope, Exit.void));
});

describe('desktop channel lines', () => {
  it('survives an error on either pipe, and ends when the events pipe fails (PAN-7249)', async () => {
    const { channel, input, output, emit } = await harness();
    emit({ type: 'hello', version: 1 });
    await turn();
    const gone = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' });
    expect(() => output.emit('error', gone)).not.toThrow();
    expect(channel.isConnected()).toBe(true);
    expect(() => input.emit('error', gone)).not.toThrow();
    await turn();
    expect(channel.isConnected()).toBe(false);
  });

  it('skips an invalid line, counts it, and keeps reading', async () => {
    const { channel, input, emit, warnings } = await harness();
    input.write('not json\n');
    input.write('{"type":"explode"}\n');
    emit({ type: 'hello', version: 1 });
    emit({ type: 'attached', tabId: 't1' });
    await turn();
    expect(warnings).toEqual([
      'desktop browser channel dropped an invalid line (1 so far)',
      'desktop browser channel dropped an invalid line (2 so far)',
    ]);
    expect(channel.isConnected()).toBe(true);
    expect(channel.isAttached('t1')).toBe(true);
  });

  it('tracks host readiness and shown reports', async () => {
    const { channel, emit } = await harness();
    expect(channel.isHostReady()).toBe(false);
    emit({ type: 'hostReady', ready: true });
    emit({ type: 'shown', tabId: 't1', shown: false });
    await turn();
    expect(channel.isHostReady()).toBe(true);
    expect(channel.isShown('t1')).toBe(false);
    expect(channel.isShown('t2')).toBe(true);
  });

  it('writes commands one line each', async () => {
    const { channel, commands } = await harness();
    await Effect.runPromise(
      Effect.all([channel.send({ type: 'closeTab', tabId: 't1' }), channel.send({ type: 'audio', tabId: 't1', muted: true })]),
    );
    await turn();
    expect(commands).toEqual([
      { type: 'closeTab', tabId: 't1' },
      { type: 'audio', tabId: 't1', muted: true },
    ]);
  });

  it('detaches every tab when the desktop closes the channel', async () => {
    const { channel, input, emit } = await harness();
    emit({ type: 'hello', version: 1 });
    emit({ type: 'attached', tabId: 't1' });
    await turn();
    const detached = Effect.runPromise(Stream.runHead(channel.detached));
    await turn();
    input.end();
    await turn();
    expect(await detached).toEqual(expect.objectContaining({ value: { tabId: 't1', reason: 'renderer-gone' } }));
    expect(channel.isConnected()).toBe(false);
    expect(channel.isAttached('t1')).toBe(false);
  });

  it('publishes other events on the events stream', async () => {
    const { channel, emit } = await harness();
    const first = Effect.runPromise(Stream.runHead(channel.events));
    await turn();
    emit({ type: 'audible', tabId: 't1', audible: true });
    expect(await first).toEqual(expect.objectContaining({ value: { type: 'audible', tabId: 't1', audible: true } }));
  });
});

describe('desktop channel waits (fake timers)', () => {
  it('awaitAttached sees an attach that lands after it subscribed', async () => {
    const { channel, emit } = await harness();
    vi.useFakeTimers();
    const waiting = Effect.runPromise(channel.awaitAttached('t1', 10_000));
    await vi.advanceTimersByTimeAsync(0);
    emit({ type: 'attached', tabId: 't1' });
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe(true);
  });

  it('awaitAttached times out at 10 s', async () => {
    const { channel } = await harness();
    vi.useFakeTimers();
    let settled: boolean | undefined;
    void Effect.runPromise(channel.awaitAttached('t1', 10_000)).then((value) => {
      settled = value;
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
  });

  it('request answers listCookies and fails after 5 s without an answer', async () => {
    const { channel, emit, commands } = await harness();
    vi.useFakeTimers();
    const partition = { profileId: 'default', environmentId: null, incognito: false } as const;
    const answered = Effect.runPromise(channel.request({ type: 'listCookies', partition }));
    await vi.advanceTimersByTimeAsync(0);
    const asked = commands.find((command) => command.type === 'listCookies');
    expect(asked).toMatchObject({ type: 'listCookies', partition });
    const cookie = { name: 'a', value: 'b', domain: 'x.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' } as const;
    emit({ type: 'cookieList', requestId: (asked as { requestId: string }).requestId, cookies: [cookie] });
    await vi.advanceTimersByTimeAsync(1);
    expect(await answered).toEqual([cookie]);

    const unanswered = Effect.runPromise(Effect.exit(channel.request({ type: 'listCookies', partition })));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(Exit.isFailure(await unanswered)).toBe(true);

    // A read the desktop could not make fails the request instead of answering "no cookies".
    const refused = Effect.runPromise(Effect.exit(channel.request({ type: 'listCookies', partition })));
    await vi.advanceTimersByTimeAsync(0);
    const third = commands.filter((command) => command.type === 'listCookies').at(-1) as { requestId: string };
    emit({ type: 'cookieList', requestId: third.requestId, cookies: [], error: 'store gone' });
    await vi.advanceTimersByTimeAsync(1);
    expect(Exit.isFailure(await refused)).toBe(true);
  });
});

describe('desktop channel relay endpoint', () => {
  const connect = (url: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once('open', () => resolve(socket));
      socket.once('error', reject);
    });
  const closed = (socket: WebSocket) =>
    new Promise<number>((resolve) => {
      if (socket.readyState === WebSocket.CLOSED) resolve(socket.readyState);
      socket.once('close', (code) => resolve(code));
    });

  it('refuses a tab that is not attached', async () => {
    const { channel } = await harness();
    const exit = await Effect.runPromise(Effect.exit(Effect.scoped(channel.endpoint('t1'))));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it('accepts only the first WebSocket and relays frames both ways', async () => {
    const { channel, emit, commands } = await harness();
    emit({ type: 'attached', tabId: 't1' });
    await turn();
    const scope = await Effect.runPromise(Scope.make());
    const url = await Effect.runPromise(channel.endpoint('t1').pipe(Scope.provide(scope)));
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[\w-]{32}$/);
    const first = await connect(url);
    const second = await connect(url);
    expect(await closed(second)).toBe(1008);

    first.send('{"id":1,"method":"Page.navigate"}');
    const received = new Promise<string>((resolve) => first.once('message', (data) => resolve(data.toString())));
    emit({ type: 'cdp', tabId: 't1', message: '{"id":1,"result":{}}' });
    expect(await received).toBe('{"id":1,"result":{}}');
    await turn();
    expect(commands).toContainEqual({ type: 'cdp', tabId: 't1', message: '{"id":1,"method":"Page.navigate"}' });

    await Effect.runPromise(Scope.close(scope, Exit.void));
    await turn();
    expect(commands.at(-1)).toEqual({ type: 'release', tabId: 't1' });
  });

  it('survives a malformed frame (PAN-7249)', async () => {
    const { channel, emit } = await harness();
    emit({ type: 'attached', tabId: 't1' });
    await turn();
    const scope = await Effect.runPromise(Scope.make());
    const url = await Effect.runPromise(channel.endpoint('t1').pipe(Scope.provide(scope)));
    const socket = await connect(url);
    const uncaught: Error[] = [];
    const vitestListeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (error) => uncaught.push(error));
    (socket as unknown as { _socket: Socket })._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    await closed(socket);
    await turn();
    process.removeAllListeners('uncaughtException');
    for (const listener of vitestListeners) process.on('uncaughtException', listener);
    expect(uncaught).toEqual([]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it('closes the endpoint socket when the tab detaches', async () => {
    const { channel, emit } = await harness();
    emit({ type: 'attached', tabId: 't1' });
    await turn();
    const scope = await Effect.runPromise(Scope.make());
    const url = await Effect.runPromise(channel.endpoint('t1').pipe(Scope.provide(scope)));
    const socket = await connect(url);
    emit({ type: 'detached', tabId: 't1', reason: 'crashed' });
    expect(await closed(socket)).toBe(1001);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});

describe('without the desktop app', () => {
  it('is unavailable: waits answer false and endpoint fails', async () => {
    const channel = unavailableDesktopBrowserChannel;
    expect(channel.available).toBe(false);
    expect(await Effect.runPromise(channel.awaitAttached('t1', 10))).toBe(false);
    expect(Exit.isFailure(await Effect.runPromise(Effect.exit(Effect.scoped(channel.endpoint('t1')))))).toBe(true);
  });

  it('reads only plain fd numbers from the environment', () => {
    expect(desktopChannelFd('3')).toBe(3);
    expect(desktopChannelFd(undefined)).toBeUndefined();
    expect(desktopChannelFd('3; rm')).toBeUndefined();
  });
});
