/** The terminal backend at dashboard start (PAN-3956, PAN-6557, PAN-7052). Every dependency is injected. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  startTerminalBackendBoot,
  type TerminalBackendBootDeps,
} from '../../../src/dashboard/server/services/terminal-backend-boot.js';
import { NO_NETWORK_REASON } from '@overdeck/contracts';
import { eventually } from '../../helpers/eventually.js';
import { beginStartHold, releaseStartHold, resetStartHoldForTests } from '../../../src/lib/network/start-hold.js';
import type { EnsureHerdrReport } from '../../../src/lib/herdr-setup/ensure.js';
import type { HerdrServerState } from '../../../src/lib/herdr-setup/server-probe.js';
import type { HerdrAvailability, TerminalBackendSelection } from '../../../src/lib/terminal-backends/select.js';

const HERDR = { backend: 'herdr', source: 'default', diagnostic: 'default' } as TerminalBackendSelection;
const TMUX = { backend: 'tmux', source: 'config', diagnostic: 'terminal.backend is tmux' } as TerminalBackendSelection;
const MISSING: HerdrAvailability = {
  binary: null,
  session: 'overdeck',
  socket: '/home/op/.config/herdr/sessions/overdeck/herdr.sock',
  socketExists: false,
  available: false,
  reason: "The 'herdr' binary is not on PATH or in ~/.local/bin.",
};

function boot(overrides: Partial<TerminalBackendBootDeps> = {}) {
  const start = vi.fn();
  const startDecided = vi.fn();
  let settleTools!: () => void;
  const settled = vi.fn(() => new Promise<void>((resolve) => { settleTools = resolve; }));
  const provisionHooks = vi.fn(async () => undefined);
  const startServer = vi.fn(async (): Promise<EnsureHerdrReport> => ({ skipped: 'test' }));
  const deps: TerminalBackendBootDeps = {
    select: async () => HERDR,
    probe: async () => MISSING,
    installer: () => ({ start, settled, startDecided }),
    provisionHooks,
    session: () => 'overdeck',
    probeServer: async () => ({ state: 'listening', detail: 'accepts connections' }),
    startServer,
    uid: 501,
    platform: 'linux',
    env: {},
    ...overrides,
  };
  return { start, startServer, startDecided, provisionHooks, settleTools: () => settleTools(), run: () => startTerminalBackendBoot(deps) };
}

const log = vi.spyOn(console, 'log');
const warn = vi.spyOn(console, 'warn');
const error = vi.spyOn(console, 'error');

beforeEach(() => {
  resetStartHoldForTests();
  for (const spy of [log, warn, error]) spy.mockReset().mockImplementation(() => undefined);
});

describe('startTerminalBackendBoot (PAN-6557)', () => {
  it('logs the UNAVAILABLE line and starts the Herdr install once when the binary is missing', async () => {
    const { start, run } = boot();
    await run();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[terminal] backend=herdr source=default UNAVAILABLE'));
    expect(log).toHaveBeenCalledWith('[setup] Herdr is not installed; installing it now.');
    expect(start.mock.calls).toEqual([['tools', 'boot'], ['herdr', 'boot']]);
  });

  it('downloads nothing after a start in low-data mode until the operator says so (PAN-7396)', async () => {
    beginStartHold('iPhone hotspot');
    const { start, run } = boot();
    await run();
    expect(start).not.toHaveBeenCalled();
    expect(releaseStartHold()?.items).toMatchObject([{ kind: 'download', id: 'tools' }, { kind: 'download', id: 'herdr' }]);
    expect(start.mock.calls).toEqual([['tools', 'boot'], ['herdr', 'boot']]);
  });

  it('tries without a network, because the page then says what is missing (PAN-8103)', async () => {
    beginStartHold(NO_NETWORK_REASON);
    const { start, run } = boot();
    await run();
    expect(start.mock.calls).toEqual([['tools', 'boot'], ['herdr', 'boot']]);
  });

  it.each<[string, Partial<TerminalBackendBootDeps>]>([
    ['the home is not the default one', { session: () => 'overdeck-1a2b3c4d' }],
    ['this is a peer dashboard', { env: { OVERDECK_DISABLE_DEACON: '1' } }],
    ['this is CI', { env: { CI: 'true' } }],
    ['the process runs as root', { uid: 0 }],
  ])('starts nothing when %s', async (_case, overrides) => {
    const { start, startDecided, run } = boot(overrides);
    await run();
    expect(start).not.toHaveBeenCalled();
    expect(startDecided).toHaveBeenCalled();
  });

  it.each<[string, Partial<TerminalBackendBootDeps>]>([
    ['the Herdr binary exists', { probe: async () => ({ ...MISSING, binary: '/home/op/.local/bin/herdr' }) }],
    ['the backend is tmux', { select: async () => TMUX }],
  ])('gets the tools but not Herdr when %s', async (_case, overrides) => {
    const { start, run } = boot(overrides);
    await run();
    expect(start.mock.calls).toEqual([['tools', 'boot']]);
  });

  it('warns and resolves when the probe throws', async () => {
    const { start, run } = boot({
      probe: async () => {
        throw new Error('EACCES');
      },
    });
    await expect(run()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[terminal] backend boot check failed:', 'EACCES');
    expect(start).not.toHaveBeenCalledWith('herdr', 'boot');
  });
});

describe('the Claude Code hooks of the desktop app (PAN-8103)', () => {
  const desktop = { OVERDECK_MODE: 'desktop' };

  it('are registered after the tools, because they need Node.js', async () => {
    const { provisionHooks, settleTools, run } = boot({ env: desktop });
    await run();
    expect(provisionHooks).not.toHaveBeenCalled();
    settleTools();
    await eventually(() => expect(provisionHooks).toHaveBeenCalledTimes(1));
  });

  it('are registered at once when nothing may be installed, and again when a held install is done', async () => {
    const root = boot({ env: desktop, uid: 0 });
    await root.run();
    expect(root.provisionHooks).toHaveBeenCalledTimes(1);

    beginStartHold('iPhone hotspot');
    const held = boot({ env: desktop });
    await held.run();
    expect(held.provisionHooks).toHaveBeenCalledTimes(1);
    releaseStartHold();
    held.settleTools();
    await eventually(() => expect(held.provisionHooks).toHaveBeenCalledTimes(2));
  });

  it('are left to `pan install` outside the desktop app', async () => {
    const { provisionHooks, settleTools, run } = boot();
    await run();
    settleTools();
    await Promise.resolve();
    expect(provisionHooks).not.toHaveBeenCalled();
  });
});

describe('a Herdr session server that is not running (PAN-7052)', () => {
  /** After a reboot: the binary and the socket file exist, so the availability probe passes. */
  const INSTALLED: HerdrAvailability = {
    binary: '/home/op/.local/bin/herdr',
    session: 'overdeck',
    socket: MISSING.socket,
    socketExists: true,
    available: true,
  };
  const report = (server: { running: boolean; reason?: string; hint?: string }) => ({ session: 'overdeck', server, warnings: [] }) as unknown as EnsureHerdrReport;
  const withServer = (state: HerdrServerState, overrides: Partial<TerminalBackendBootDeps> = {}) =>
    boot({ probe: async () => INSTALLED, probeServer: async () => ({ state, detail: `probe says ${state}` }), ...overrides });

  it('starts a dead server once and says so', async () => {
    const startServer = vi.fn(async () => report({ running: true }));
    const { start, run } = withServer('dead', { startServer });
    await run();
    expect(startServer).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalledWith('herdr', 'boot');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('is running again'));
    expect(error).not.toHaveBeenCalled();
  });

  it('waits for the tools on Windows, because the server needs Git Bash (PAN-8131)', async () => {
    const startServer = vi.fn(async () => report({ running: true }));
    const { startDecided, settleTools, run } = withServer('dead', { startServer, platform: 'win32' });
    const done = run();
    await eventually(() => expect(startDecided).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    expect(startServer).not.toHaveBeenCalled();
    settleTools();
    await done;
    expect(startServer).toHaveBeenCalledTimes(1);
  });

  it.each<HerdrServerState>(['listening', 'process-only', 'unknown'])('starts nothing while the server is %s', async (state) => {
    const { startServer, run } = withServer(state);
    await run();
    expect(startServer).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<TerminalBackendBootDeps>]>([
    ['a non-default home', { session: () => 'overdeck-1a2b3c4d' }],
    ['a peer dashboard', { env: { OVERDECK_DISABLE_DEACON: '1' } }],
    ['CI', { env: { CI: 'true' } }],
    ['root', { uid: 0 }],
    ['the tmux backend', { select: async () => TMUX }],
  ])('never probes or starts a server for %s', async (_case, overrides) => {
    const probeServer = vi.fn(async () => ({ state: 'dead' as const, detail: '' }));
    const { startServer, run } = withServer('dead', { probeServer, ...overrides });
    await run();
    expect(probeServer).not.toHaveBeenCalled();
    expect(startServer).not.toHaveBeenCalled();
  });

  it.each<[string, TerminalBackendBootDeps['startServer']]>([
    ['reports a failure', async () => report({ running: false, reason: 'session socket did not appear within 10s' })],
    ['throws', async () => { throw new Error('session socket did not appear within 10s'); }],
  ])('names the reason and the next step when the start %s', async (_case, startServer) => {
    await withServer('dead', { startServer }).run();
    const line = String(error.mock.calls.at(-1)?.[0]);
    expect(line).toContain('could not be started: session socket did not appear within 10s');
    expect(line).toContain('pan sync');
  });
});
