/** PAN-7249: which errors the last net lets the process survive, and what it writes about them. */
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeDroppedConnection, isDroppedConnectionError, noteRoute, trackSockets } from '../dropped-connection.js';
import { AnalyticsService, MAX_SURVIVED_ERRORS } from '../telemetry/service.js';

const socketError = (code: string, syscall = 'read'): NodeJS.ErrnoException => Object.assign(new Error(`${syscall} ${code}`), { code, syscall, errno: -104 });

afterEach(() => vi.restoreAllMocks());

describe('isDroppedConnectionError', () => {
  it.each(['ECONNRESET', 'EPIPE', 'ECONNABORTED'])('accepts %s from a socket', (code) => {
    expect(isDroppedConnectionError(socketError(code))).toBe(true);
    expect(isDroppedConnectionError(socketError(code, 'write'))).toBe(true);
  });

  it('accepts a request whose connection was dropped', () => {
    expect(isDroppedConnectionError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(true);
  });

  it.each([
    ['another socket code', socketError('ECONNREFUSED', 'connect')],
    ['a file or FIFO write', Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE', syscall: 'write', errno: -32 })],
    ['an application error that borrows the code', Object.assign(new Error('merge failed'), { code: 'ECONNRESET' })],
    ['an error that only mentions the code', new Error('read ECONNRESET')],
    ['an ordinary bug', new TypeError('x is not a function')],
    ['a value that is not an error', { code: 'ECONNRESET', syscall: 'read', message: 'read ECONNRESET' }],
  ])('refuses %s', (_name, error) => {
    expect(isDroppedConnectionError(error)).toBe(false);
  });
});

describe('describeDroppedConnection', () => {
  it('names the socket, its opener and the last routes, without queries or trigger secrets', async () => {
    trackSockets();
    const server = createServer();
    const accepted = new Promise<Socket>((resolve) => { server.once('connection', resolve); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const client = connect(port, '127.0.0.1');
    const failed = new Promise<NodeJS.ErrnoException>((resolve) => client.once('error', resolve));
    const peer = await accepted;
    if (client.connecting) await new Promise<void>((resolve) => client.once('connect', () => resolve()));
    peer.resetAndDestroy();
    const error = await failed;
    server.close();
    noteRoute('GET', '/api/projects?access=private-value');
    noteRoute('POST', '/hooks/7/private-value');
    noteRoute('GET', '/api/joins/private-value/events');

    const text = describeDroppedConnection(error);
    expect(text).toContain('read ECONNRESET');
    expect(text).toContain(`:${port}`);
    expect(text).toContain('dropped-connection.test');
    expect(text).not.toContain('dropped-connection.ts');
    expect(text).toContain('GET /api/projects');
    expect(text).toContain('POST /hooks/…');
    expect(text).toContain('GET /api/joins/…/events');
    expect(text).not.toContain('private-value');
  });
});

describe('the process handlers (telemetry off, as in every test process)', () => {
  function install(onDropped?: (error: NodeJS.ErrnoException) => void) {
    const handlers = new Map<string, (error: unknown) => void>();
    vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (error: unknown) => void) => { handlers.set(event, handler); return process; }) as never);
    const off = vi.spyOn(process, 'off');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.fn() as unknown as (code: number) => never;
    const service = new AnalyticsService('server', { captureProcessExceptions: true, fatalProcessExit: exit });
    service.installProcessExceptionHandlers({ onDroppedConnection: onDropped });
    return { handlers, off, log, exit, service };
  }

  it.each(['uncaughtException', 'unhandledRejection'])('logs a dropped connection from %s and goes on', async (event) => {
    const before = process.exitCode;
    const onDropped = vi.fn();
    const { handlers, log, exit } = install(onDropped);
    const error = socketError('ECONNRESET');
    handlers.get(event)!(error);
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(before);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[connection-net]'));
    expect(onDropped).toHaveBeenCalledWith(error);
  });

  it('goes on when the report itself fails', () => {
    const { handlers, exit } = install(() => { throw new Error('no event store'); });
    expect(() => handlers.get('uncaughtException')!(socketError('EPIPE', 'write'))).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });

  it('gives up when the errors come in a loop, but not when they are spread out', async () => {
    const before = process.exitCode;
    vi.useFakeTimers({ toFake: ['Date'] });
    const { handlers, log, exit } = install();
    const drop = () => handlers.get('uncaughtException')!(socketError('ECONNRESET'));
    for (let hit = 0; hit < MAX_SURVIVED_ERRORS * 3; hit += 1) {
      vi.advanceTimersByTime(100);
      drop();
    }
    expect(log).toHaveBeenCalledTimes(MAX_SURVIVED_ERRORS * 3);
    vi.advanceTimersByTime(5_000);
    for (let hit = 0; hit < MAX_SURVIVED_ERRORS; hit += 1) drop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).not.toHaveBeenCalled();
    drop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).toHaveBeenCalledWith(1);
    process.exitCode = before;
    vi.useRealTimers();
  });

  it('still ends the process for every other error', async () => {
    const before = process.exitCode;
    const { handlers, exit } = install();
    handlers.get('uncaughtException')!(new TypeError('x is not a function'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).toHaveBeenCalledWith(1);
    process.exitCode = before;
  });

  it('stays attached when telemetry is shut down', async () => {
    const { off, service } = install();
    await service.shutdown();
    expect(off).not.toHaveBeenCalledWith('uncaughtException', expect.anything());
  });
});
