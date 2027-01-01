/**
 * PAN-8322: the five clients of the Codex host connect to `hostEndpoint(path)`, a named pipe on
 * Windows, while the plain path stays the answer to "is there a host?". Here the endpoint is a
 * second socket beside that path, so a client that connects to the path itself fails.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../runtimes/host-transport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtimes/host-transport.js')>()),
  hostEndpoint: (path: string) => `${path}.pipe`,
}));
vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  sendKeys: vi.fn(() => Effect.void),
  sessionExists: vi.fn(() => Effect.succeed(false)),
  isPaneDead: vi.fn(() => Effect.succeed(false)),
}));
vi.mock('../../runtimes/tmux-cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtimes/tmux-cli.js')>()),
  tmuxSessionExists: async () => false,
  tmuxKillSession: async () => undefined,
}));

const AGENT = 'agent-pipe-1';
let userHome: string;
let marker: string;
let server: Server | undefined;
let ops: unknown[];

beforeEach(async () => {
  userHome = mkdtempSync(join(tmpdir(), 'pan-8322-'));
  const home = join(userHome, '.overdeck');
  vi.stubEnv('HOME', userHome);
  vi.stubEnv('OVERDECK_HOME', home);
  vi.resetModules();
  mkdirSync(join(home, 'agents', AGENT), { recursive: true });
  mkdirSync(join(home, 'sockets'), { recursive: true });
  writeFileSync(join(home, 'agents', AGENT, 'appserver-token'), 'token\n');
  writeFileSync(join(home, 'agents', AGENT, 'state.json'), JSON.stringify({
    id: AGENT, issueId: 'PAN-1', workspace: '/w', harness: 'codex', role: 'work', model: 'gpt-6-luna', status: 'running', startedAt: '2027-01-01T00:00:00.000Z',
  }));
  marker = join(home, 'sockets', `appserver-${AGENT}.sock`);
  ops = [];
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      ops.push((JSON.parse(text) as { op: unknown }).op);
      res.end(JSON.stringify({ state: 'ready', pendingRequests: [] }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(`${marker}.pipe`, resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server!.close(resolve));
  vi.unstubAllEnvs();
  rmSync(userHome, { recursive: true, force: true });
});

const withMarker = () => writeFileSync(marker, '');

describe('the clients of the Codex host (PAN-8322)', () => {
  it('delivers a message', async () => {
    withMarker();
    const { deliverAgentMessage } = await import('../../agents/delivery.js');
    await expect(deliverAgentMessage(AGENT, 'hello', 'test')).resolves.toEqual({ ok: true, path: 'app-server' });
    expect(ops).toEqual(['message']);
  });

  it('reads the status, and without the file says that there is no host', async () => {
    const { getCodexAppServerStatus } = await import('../../agents/runtime-command.js');
    await expect(getCodexAppServerStatus(AGENT)).rejects.toThrow('app-server socket missing');
    withMarker();
    await expect(getCodexAppServerStatus(AGENT)).resolves.toMatchObject({ state: 'ready' });
    expect(ops).toEqual(['status']);
  });

  it('sends a host operation', async () => {
    const { postCodexHostOp } = await import('../app-server-client.js');
    await expect(postCodexHostOp(AGENT, { op: 'prepare-terminal' }, { overdeckHome: join(userHome, '.overdeck') }))
      .resolves.toMatchObject({ ok: true, response: { status: 200 } });
    expect(ops).toEqual(['prepare-terminal']);
  });

  it('interrupts, and without the file asks nobody', async () => {
    const { createCodexRuntime } = await import('../../runtimes/codex.js');
    await createCodexRuntime().killAgent(AGENT);
    expect(ops).toEqual([]);
    withMarker();
    await createCodexRuntime().killAgent(AGENT);
    expect(ops).toEqual(['interrupt']);
  });

  it('sends an operation of a conversation, and without the file says that there is no host', async () => {
    const { postCodexAppServerOp } = await import('../../overdeck/conversation-delivery.js');
    await expect(postCodexAppServerOp(AGENT, { op: 'status' })).rejects.toThrow('app-server socket missing');
    withMarker();
    await expect(postCodexAppServerOp(AGENT, { op: 'status' })).resolves.toMatchObject({ state: 'ready' });
    expect(ops).toEqual(['status']);
  });
});
