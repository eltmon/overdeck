/** The terminal backend at dashboard start (PAN-3956, PAN-6557). Every dependency is injected. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  startTerminalBackendBoot,
  type TerminalBackendBootDeps,
} from '../../../src/dashboard/server/services/terminal-backend-boot.js';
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
  const deps: TerminalBackendBootDeps = {
    select: async () => HERDR,
    probe: async () => MISSING,
    installer: () => ({ start }),
    uid: 501,
    env: {},
    ...overrides,
  };
  return { start, run: () => startTerminalBackendBoot(deps) };
}

const log = vi.spyOn(console, 'log');
const warn = vi.spyOn(console, 'warn');
const error = vi.spyOn(console, 'error');

beforeEach(() => {
  for (const spy of [log, warn, error]) spy.mockReset().mockImplementation(() => undefined);
});

describe('startTerminalBackendBoot (PAN-6557)', () => {
  it('logs the UNAVAILABLE line and starts the Herdr install once when the binary is missing', async () => {
    const { start, run } = boot();
    await run();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[terminal] backend=herdr source=default UNAVAILABLE'));
    expect(log).toHaveBeenCalledWith('[setup] Herdr is not installed; installing it now.');
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith('herdr', 'boot');
  });

  it.each<[string, Partial<TerminalBackendBootDeps>]>([
    ['the binary exists', { probe: async () => ({ ...MISSING, binary: '/home/op/.local/bin/herdr' }) }],
    ['the backend is tmux', { select: async () => TMUX }],
    ['the home is not the default one', { probe: async () => ({ ...MISSING, session: 'overdeck-1a2b3c4d' }) }],
    ['this is a peer dashboard', { env: { OVERDECK_DISABLE_DEACON: '1' } }],
    ['the process runs as root', { uid: 0 }],
  ])('starts nothing when %s', async (_case, overrides) => {
    const { start, run } = boot(overrides);
    await run();
    expect(start).not.toHaveBeenCalled();
  });

  it('warns and resolves when the probe throws', async () => {
    const { start, run } = boot({
      probe: async () => {
        throw new Error('EACCES');
      },
    });
    await expect(run()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[terminal] backend selection could not be logged:', 'EACCES');
    expect(start).not.toHaveBeenCalled();
  });
});
