/** PAN-7885: a teammate's terminal shows what the pane shows, and nothing of the teammate reaches the pane. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient, WebSocketServer, type WebSocket } from 'ws';

import { eventually } from '../../../../tests/helpers/eventually.js';
import type { TerminalFrame } from '../../../lib/terminal-backends/types.js';
import type { PtyHub } from '../pty-hub.js';
import { addClientToHub, PTY_WS_HIGH_WATER_BYTES } from '../pty-hub.js';
import { attachHubPty, subscribeToTmuxHub, type TmuxHubDeps } from '../pty-hub-attach.js';
import type { TerminalBridgeDeps } from '../sharing/terminal-bridge.js';

const live = vi.hoisted(() => ({ observe: vi.fn(), processes: 0 }));
/** Sessions that are restarting or that Herdr says nothing about, each with its lookups and the end of its wait. */
const restart = vi.hoisted(() => ({
  pending: new Set<string>(), terminals: new Map<string, string>(), unanswered: 'agent-mute-8439',
  settle: new Map<string, (came: boolean) => void>(),
}));
vi.mock('../services/pending-respawn.js', async (original) => ({
  ...(await original<object>()),
  isRespawnPending: (name: string) => restart.pending.has(name),
  waitForSessionRespawn: (name: string) => new Promise<boolean>((resolve) => restart.settle.set(name, resolve)),
}));
vi.mock('../../../lib/terminal-backends/herdr-stream.js', async (original) => ({ ...(await original<object>()), observeTerminal: live.observe }));
vi.mock('../services/terminal-service.js', async (original) => ({
  ...(await original<object>()),
  resolveHerdrTerminalId: async (name: string) => (name === 'agent-alp-1' ? 'term-1' : restart.terminals.get(name) ?? null),
  herdrGaveNoAnswer: async (name: string) => name === restart.unanswered,
  HerdrTerminalProcess: class { constructor() { live.processes += 1; } },
}));
vi.mock('../ws-auth.js', async (original) => ({
  ...(await original<object>()),
  authorizeMemberTerminalUpgrade: () => ({ ok: true, projectKey: 'alpha', credential: { kind: 'member' }, principal: { userId: 'u1', login: 'octo', tokenId: 't1' } }),
  trackDeviceSocket: () => undefined,
}));
vi.mock('../routes/dashboard-auth.js', async (original) => ({ ...(await original<object>()), resolveDashboardCredential: () => ({ kind: 'member' }) }));
vi.mock('../../../lib/teams/team-audit.js', async (original) => ({ ...(await original<object>()), appendTeamAudit: async () => undefined }));

const { serveMemberTerminal } = await import('../ws-terminal-member.js');
const { broadcastServerRestarting, setupTerminalWebSocket } = await import('../ws-terminal.js');

/** A Herdr stream that the test feeds. */
function stream() {
  const queue: TerminalFrame[] = [];
  let wake = (): void => undefined;
  let closed = false;
  return {
    closed: () => closed,
    push(frame: TerminalFrame) { queue.push(frame); wake(); },
    observation: {
      frames: (async function* () {
        while (!closed) {
          const frame = queue.shift();
          if (frame) yield frame;
          else await new Promise<void>((resolve) => { wake = resolve; });
        }
      })(),
      close() { closed = true; wake(); },
    },
  };
}

/** Everything that a client at the keyboard may send. */
const KEYS = ['ls -la\r', '\u001b[200~rm -rf x\u001b[201~', JSON.stringify({ type: 'attach', cols: 200, rows: 60 }), JSON.stringify({ type: 'ready' }), JSON.stringify({ type: 'resize', cols: 10, rows: 5 }), '{"a":1}', '\u0003'];
const snapshot: TerminalFrame = { kind: 'snapshot', cols: 80, rows: 24, data: 'hello' };
const control = (payload: object): string => `\u0000${JSON.stringify(payload)}`;
const SNAPSHOT = control({ type: 'snapshot', cols: 80, rows: 24, data: 'hello' });

let server: http.Server;
let clients: WsClient[];

beforeEach(() => {
  clients = [];
  live.processes = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  server = http.createServer();
});

afterEach(async () => {
  for (const client of clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.restoreAllMocks();
});

async function connect(path: string) {
  if (!server.listening) await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const client = new WsClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
  clients.push(client);
  const got: string[] = [];
  client.on('message', (data) => got.push(data.toString()));
  const closed = new Promise<[number, string]>((resolve) => client.once('close', (code, reason) => resolve([code, reason.toString()])));
  await new Promise<void>((resolve, reject) => { client.once('open', () => resolve()); client.once('error', reject); });
  return { client, got, closed };
}

/** A member terminal on these sources. */
async function open(deps: Partial<TerminalBridgeDeps>, query = '') {
  let served: WebSocket | null = null;
  new WebSocketServer({ server }).on('connection', (ws, request) => {
    served = ws;
    serveMemberTerminal(ws, 'agent-alp-1', new URL(request.url ?? '', 'http://localhost'), {
      resolveTarget: async () => ({ kind: 'missing' }), observeHerdr: () => { throw new Error('not herdr'); }, subscribeTmux: async () => null, ...deps,
    });
  });
  const side = await connect(`/ws/terminal?session=agent-alp-1${query}`);
  return { ...side, served: () => served as unknown as WebSocket };
}

/** All that was sent before it has reached the server when the pong is back. */
const roundTrip = (client: WsClient) => new Promise<void>((resolve) => { client.once('pong', () => resolve()); client.ping(); });
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

it('shows the snapshot, the output and the size of a Herdr terminal, and closes with its end', async () => {
  const source = stream();
  const { got, closed } = await open({ resolveTarget: async () => ({ kind: 'herdr', terminalId: 't' }), observeHerdr: () => source.observation as never });
  source.push(snapshot);
  source.push({ kind: 'output', data: 'more' });
  source.push({ kind: 'size', cols: 100, rows: 30 });
  await eventually(() => expect(got).toEqual([SNAPSHOT, 'more', control({ type: 'size', cols: 100, rows: 30 })]));
  source.push({ kind: 'exit', code: 0 });
  expect(await closed).toEqual([1000, 'Session ended']);
});

it('closes with 4404 for an unknown session', async () => {
  expect(await (await open({})).closed).toEqual([4404, 'session-not-found']);
});

it('closes with 4404 on the real route when neither Herdr nor tmux has the session', async () => {
  setupTerminalWebSocket(server);
  expect(await (await connect('/ws/terminal?session=agent-gone-7885')).closed).toEqual([4404, 'session-not-found']);
});

it('closes when the terminal cannot be opened, without the cause', async () => {
  expect(await (await open({ resolveTarget: async () => ({ kind: 'tmux', sessionName: 's' }), subscribeTmux: async () => { throw new Error('/home/me broke'); } })).closed).toEqual([1011, 'terminal-failed']);
});

it('stops the stream when the member leaves', async () => {
  const source = stream();
  const { client, got } = await open({ resolveTarget: async () => ({ kind: 'herdr', terminalId: 't' }), observeHerdr: () => source.observation as never });
  source.push(snapshot);
  await eventually(() => expect(got).toHaveLength(1));
  client.close();
  await eventually(() => expect(source.closed()).toBe(true));
});

it('closes a client that falls too far behind, and sends it nothing more', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const source = stream();
  const { got, closed, served } = await open({ resolveTarget: async () => ({ kind: 'herdr', terminalId: 't' }), observeHerdr: () => source.observation as never });
  source.push(snapshot);
  await eventually(() => expect(got).toHaveLength(1));
  Object.defineProperty(served(), 'bufferedAmount', { value: PTY_WS_HIGH_WATER_BYTES });
  source.push({ kind: 'output', data: 'x' });
  expect((await closed)[0]).toBe(1006);
  expect(source.closed()).toBe(true);
  expect(got).toHaveLength(1);
});

describe('what a member types', () => {
  it('reaches no tmux pane, changes no size and leaves the keyboard with the operator', async () => {
    const pty = { write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: () => undefined, onExit: () => undefined };
    const operator = { readyState: 1, bufferedAmount: 0, send: vi.fn() } as unknown as WebSocket;
    const hub: PtyHub = { pty: null, clients: new Set(), cols: 80, rows: 24, pendingInput: [], inputClient: operator, clientStates: new Map() };
    const hubs = new Map([['agent-alp-1', hub]]);
    attachHubPty(hubs, 'agent-alp-1', hub, pty as never);
    addClientToHub(hub, operator, true);
    const spawn = vi.fn();
    const deps: TmuxHubDeps = { hubs, sessionExists: async () => true, clientSize: async () => ({ cols: 80, rows: 24 }), captureViewport: async () => 'hello', spawn };
    const { client, got } = await open({ resolveTarget: async () => ({ kind: 'tmux', sessionName: 'agent-alp-1' }), subscribeTmux: (name, onFrame) => subscribeToTmuxHub(name, onFrame, deps) });
    await eventually(() => expect(got).toEqual([SNAPSHOT]));
    for (const key of KEYS) client.send(key);
    client.send(Buffer.from([3]), { binary: true });
    await roundTrip(client);
    await settle();
    expect(pty.write).not.toHaveBeenCalled();
    expect(pty.resize).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(hub).toMatchObject({ cols: 80, rows: 24, pendingInput: [], inputClient: operator });
    expect([...hub.clients]).toEqual([operator]);
    client.close();
    await settle();
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it('opens no Herdr process on the real route, which would take the keyboard, and a restart tells the client', async () => {
    const source = stream();
    live.observe.mockReturnValue(source.observation);
    setupTerminalWebSocket(server);
    const { client, got, closed } = await connect('/ws/terminal?session=agent-alp-1');
    source.push(snapshot);
    await eventually(() => expect(got).toEqual([SNAPSHOT]));
    for (const key of KEYS) client.send(key);
    await roundTrip(client);
    await settle();
    expect(live.observe).toHaveBeenCalledExactlyOnceWith('term-1');
    expect(live.processes).toBe(0);
    expect(got).toHaveLength(1);
    expect(broadcastServerRestarting()).toBe(1);
    expect((await closed)[0]).toBe(4503);
  });
});

describe('a session that restarts (PAN-8439)', () => {
  const SESSION = 'agent-restart-8439';

  beforeEach(() => {
    restart.pending = new Set([SESSION]);
    restart.terminals.clear();
    restart.settle.clear();
    live.observe.mockReset();
    setupTerminalWebSocket(server);
  });

  /** A member who opens the terminal while it restarts, once the server waits for the restart. */
  async function waiting() {
    const side = await connect(`/ws/terminal?session=${SESSION}`);
    await eventually(() => expect(restart.settle.has(SESSION)).toBe(true));
    return { ...side, ended: (came: boolean) => restart.settle.get(SESSION)?.(came) };
  }

  it('waits, and shows the new terminal', async () => {
    const source = stream();
    live.observe.mockReturnValue(source.observation);
    const { client, got, ended } = await waiting();
    const type = async () => {
      for (const key of KEYS) client.send(key);
      await roundTrip(client);
    };
    await type();
    expect(live.observe).not.toHaveBeenCalled();
    restart.terminals.set(SESSION, 'term-2');
    ended(true);
    source.push(snapshot);
    await eventually(() => expect(got).toEqual([SNAPSHOT]));
    await type();
    await settle();
    expect(live.observe).toHaveBeenCalledExactlyOnceWith('term-2');
    expect(live.processes).toBe(0);
    expect(got).toHaveLength(1);
  });

  it('closes with 4404 when the restart ends without a terminal', async () => {
    const { closed, ended } = await waiting();
    ended(false);
    expect(await closed).toEqual([4404, 'session-not-found']);
  });

  it('opens nothing for a member who left during the wait', async () => {
    const { client, closed, ended } = await waiting();
    client.close();
    await closed;
    await settle();
    restart.terminals.set(SESSION, 'term-2');
    ended(true);
    await settle();
    expect(live.observe).not.toHaveBeenCalled();
  });

  it('closes with 4504 when Herdr gives no answer', async () => {
    const { closed } = await connect(`/ws/terminal?session=${restart.unanswered}`);
    expect(await closed).toEqual([4504, 'terminal-backend-down']);
  });
});
