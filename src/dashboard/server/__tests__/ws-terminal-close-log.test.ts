/**
 * PAN-7454: every terminal connection the server closes leaves one log line
 * with the session, the close code and the reason, and an error text never
 * reaches the close frame, where more than 123 bytes throws.
 */
import http from 'node:http';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { WebSocket as WsClient } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { broadcastServerRestarting, setupTerminalWebSocket } from '../ws-terminal.js';
import { eventually } from '../../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({
  target: vi.fn<() => Promise<unknown>>(),
  exit: null as null | ((code: number) => void),
}));

vi.mock('../services/terminal-service.js', () => ({
  resolveHerdrTerminalId: vi.fn(async () => null),
  resolveTerminalAttachTarget: mocks.target,
  HerdrTerminalProcess: class {
    onData(): void {}
    onExit(cb: (code: number) => void): void { mocks.exit = cb; }
    write(): void {}
    resize(): void {}
    close(): void {}
  },
}));

const ORIGIN = 'http://localhost:3011';

describe('terminal close log (PAN-7454)', () => {
  let server: http.Server;
  let port: number;
  const clients: WsClient[] = [];
  const log = vi.spyOn(console, 'log');

  beforeEach(async () => {
    delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    mocks.exit = null;
    log.mockReset().mockImplementation(() => {});
    server = http.createServer();
    setupTerminalWebSocket(server);
    port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as { port: number }).port);
    }));
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
  });

  function open(session: string | null): { client: WsClient; closed: Promise<{ code: number; reason: string }> } {
    const query = session === null ? '' : `?session=${session}`;
    const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal${query}`, {
      headers: { origin: ORIGIN, cookie: dashboardSessionCookieHeader().split(';')[0] },
    });
    clients.push(client);
    client.on('open', () => client.send(JSON.stringify({ type: 'attach', cols: 80, rows: 24 })));
    const closed = new Promise<{ code: number; reason: string }>((resolve, reject) => {
      client.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      client.once('error', reject);
    });
    return { client, closed };
  }

  const closeLines = () => log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('Closing terminal for'));

  it.each([
    [{ kind: 'missing' }, 4404, 'session-not-found'],
    [{ kind: 'stale-handle' }, 4404, 'stale-terminal-handle'],
    [{ kind: 'backend-down' }, 4504, 'terminal-backend-down'],
  ])('%o closes with %i %s and one line', async (target, code, reason) => {
    mocks.target.mockResolvedValue(target);
    await expect(open('agent-pan-1-review').closed).resolves.toEqual({ code, reason });
    expect(closeLines()).toEqual([`[ws-terminal] Closing terminal for agent-pan-1-review: ${code} ${reason}`]);
  });

  it('keeps a long error text out of the close frame and in the log', async () => {
    const text = 'x'.repeat(400);
    mocks.target.mockRejectedValue(new Error(text));
    await expect(open('agent-pan-1').closed).resolves.toEqual({ code: 1008, reason: 'session-lookup-failed' });
    expect(closeLines()).toEqual([`[ws-terminal] Closing terminal for agent-pan-1: 1008 session-lookup-failed (Error: ${text})`]);
  });

  it('logs a connection without a session name', async () => {
    await expect(open(null).closed).resolves.toMatchObject({ code: 1008 });
    expect(closeLines()).toHaveLength(1);
  });

  it('logs the end of a Herdr terminal once', async () => {
    mocks.target.mockResolvedValue({ kind: 'herdr', terminalId: 'term_1' });
    const { closed } = open('agent-pan-1');
    await eventually(() => expect(mocks.exit).not.toBeNull());
    mocks.exit!(0);
    mocks.exit!(0);
    await expect(closed).resolves.toEqual({ code: 1000, reason: 'Session ended (0)' });
    expect(closeLines()).toEqual(['[ws-terminal] Closing terminal for agent-pan-1: 1000 Session ended (0)']);
  });

  it('leaves the planned restart out of the close log', async () => {
    let release!: (target: unknown) => void;
    mocks.target.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const { client, closed } = open('agent-pan-1');
    await new Promise((resolve) => client.once('open', resolve));
    await eventually(() => expect(broadcastServerRestarting()).toBe(1));
    await expect(closed).resolves.toMatchObject({ code: 4503 });
    release({ kind: 'missing' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closeLines()).toEqual([]);
  });
});
