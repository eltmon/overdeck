/** PAN-8132: a terminal without an agent is a Herdr pane on Windows and a tmux session elsewhere. */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmux = vi.hoisted(() => ({
  createSession: vi.fn(), killSession: vi.fn(), sessionExists: vi.fn(), listSessionNames: vi.fn(), tmuxExecAsync: vi.fn(),
  pasteSecretAsync: vi.fn(),
}));
vi.mock('../../tmux.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../tmux.js')>()), ...tmux }));

import {
  closeDashboardTerminal, dashboardTerminalExists, findDashboardTerminalId, interruptDashboardTerminal, listDashboardTerminals, openDashboardTerminal,
  readDashboardTerminal, typeIntoDashboardTerminal, typeSecretIntoDashboardTerminal, type DashboardTerminalDeps,
} from '../dashboard-terminal.js';
import type { HerdrApiClient } from '../herdr-api.js';

interface Pane { pane_id: string; terminal_id: string; tokens?: Record<string, string> }

function fakeHerdr(failing: Record<string, () => void> = {}) {
  const panes: Pane[] = [{ pane_id: 'w1:p1', terminal_id: 't-1', tokens: { agentId: 'term-1' } }, { pane_id: 'w1:p2', terminal_id: 't-2' }];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params });
    if (failing[method]) { failing[method](); throw new Error(`${method} failed`); }
    if (method === 'session.snapshot') return { snapshot: { panes: structuredClone(panes) } };
    if (method === 'pane.layout') return { layout: { panes: [{ pane_id: params.pane_id, rect: { width: 80, height: 24 } }] } };
    if (method === 'tab.create') {
      const pane = { pane_id: `w2:p${calls.length}`, terminal_id: `t-w2-${calls.length}`, workspace_id: 'w2' };
      panes.push(pane);
      return { root_pane: pane };
    }
    if (method === 'pane.report_metadata') panes.find((pane) => pane.pane_id === params.pane_id)!.tokens = params.tokens as Record<string, string>;
    if (method === 'pane.read') return { read: { text: 'a whole address' } };
    if (method === 'pane.close') panes.splice(panes.findIndex((pane) => pane.pane_id === params.pane_id), 1);
    return {};
  };
  const deps: DashboardTerminalDeps = {
    platform: 'win32', api: { call } as unknown as HerdrApiClient, ensureWorkspace: async () => 'w2', sizeTerminal: async () => 'sized',
  };
  return { panes, deps, sent: (method: string) => calls.filter((entry) => entry.method === method).map((entry) => entry.params) };
}

beforeEach(() => {
  for (const mock of Object.values(tmux)) mock.mockReset();
  tmux.createSession.mockReturnValue(Effect.void);
  tmux.killSession.mockReturnValue(Effect.void);
  tmux.sessionExists.mockReturnValue(Effect.succeed(true));
  tmux.listSessionNames.mockReturnValue(Effect.succeed(['reauth-1', 'term-1']));
  tmux.tmuxExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
});

describe('on Windows', () => {
  afterEach(() => { for (const mock of Object.values(tmux)) expect(mock).not.toHaveBeenCalled(); });

  it('opens a tab with the name as its only token, and the pane ends with its command', async () => {
    const herdr = fakeHerdr();
    await openDashboardTerminal({ name: 'ws-run-1', cwd: 'C:\\work', command: 'npm run dev', env: { PATH: 'C:\\bin' } }, herdr.deps);
    expect(herdr.sent('tab.create')).toEqual([expect.objectContaining({
      workspace_id: 'w2', cwd: 'C:\\work', label: 'ws-run-1', env: { PATH: 'C:\\bin', TERM: 'xterm-256color' },
    })]);
    expect(herdr.sent('pane.report_metadata')[0]!.tokens).toEqual({ dashboardTerminal: 'ws-run-1' });
    expect(herdr.sent('pane.send_input')).toEqual([expect.objectContaining({ text: '( npm run dev ) ; exit', keys: ['enter'] })]);
    expect(await dashboardTerminalExists('ws-run-1', herdr.deps)).toBe(true);
    expect(await findDashboardTerminalId('ws-run-1', herdr.deps)).toBe(herdr.panes.at(-1)!.terminal_id);
  });

  it('leaves a plain shell open, and types a line into it', async () => {
    const herdr = fakeHerdr();
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, herdr.deps);
    expect(herdr.sent('pane.send_input')).toEqual([]);
    await typeIntoDashboardTerminal('term-2', 'git status', herdr.deps);
    expect(herdr.sent('pane.send_input')).toEqual([expect.objectContaining({ text: 'git status', keys: ['enter'] })]);
    await expect(typeIntoDashboardTerminal('term-3', 'git status', herdr.deps)).rejects.toThrow('Terminal term-3 is not open');
  });

  it('types a secret over the socket of Herdr, and an error does not repeat it', async () => {
    const herdr = fakeHerdr();
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, herdr.deps);
    await typeSecretIntoDashboardTerminal('term-2', 'made-up-code', herdr.deps);
    expect(herdr.sent('pane.send_input')).toEqual([expect.objectContaining({ text: 'made-up-code', keys: ['enter'] })]);
    await expect(typeSecretIntoDashboardTerminal('term-3', 'made-up-code', herdr.deps)).rejects.toThrow('Terminal term-3 is not open');

    const broken = fakeHerdr({ 'pane.send_input': () => { throw new Error('bad text made-up-code'); } });
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, broken.deps);
    await expect(typeSecretIntoDashboardTerminal('term-2', 'made-up-code', broken.deps)).rejects.toThrow(/^The secret could not be typed into term-2$/);
  });

  it('lists only its own panes, by the start of the name', async () => {
    const herdr = fakeHerdr();
    for (const name of ['term-2', 'reauth-2']) await openDashboardTerminal({ name, cwd: 'C:\\work' }, herdr.deps);
    expect(await listDashboardTerminals('term-', herdr.deps)).toEqual(['term-2']);
    expect(await dashboardTerminalExists('term-1', herdr.deps)).toBe(false);
  });

  it('closes the pane, and answers false when it is already gone', async () => {
    const herdr = fakeHerdr();
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, herdr.deps);
    expect(await closeDashboardTerminal('term-2', herdr.deps)).toBe(true);
    expect(await closeDashboardTerminal('term-2', herdr.deps)).toBe(false);
  });

  it('accepts a pane that ended by itself while it was being closed, and no other failure', async () => {
    const ended = fakeHerdr({ 'pane.close': () => { ended.panes.pop(); } });
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, ended.deps);
    expect(await closeDashboardTerminal('term-2', ended.deps)).toBe(true);

    const stuck = fakeHerdr({ 'pane.close': () => undefined });
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, stuck.deps);
    await expect(closeDashboardTerminal('term-2', stuck.deps)).rejects.toThrow('pane.close failed');
  });

  it('reads the joined lines, and presses Ctrl+C', async () => {
    const herdr = fakeHerdr();
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, herdr.deps);
    expect(await readDashboardTerminal('term-2', herdr.deps)).toBe('a whole address');
    expect(herdr.sent('pane.read')).toEqual([expect.objectContaining({ source: 'recent_unwrapped' })]);
    await interruptDashboardTerminal('term-2', herdr.deps);
    expect(herdr.sent('pane.send_keys')).toEqual([expect.objectContaining({ keys: ['ctrl+c'] })]);
  });

  it('reads null only for a pane that is gone', async () => {
    const herdr = fakeHerdr({ 'pane.read': () => undefined });
    expect(await readDashboardTerminal('term-2', herdr.deps)).toBeNull();
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, herdr.deps);
    await expect(readDashboardTerminal('term-2', herdr.deps)).rejects.toThrow('pane.read failed');
    const ended = fakeHerdr({ 'pane.read': () => { ended.panes.pop(); } });
    await openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, ended.deps);
    expect(await readDashboardTerminal('term-2', ended.deps)).toBeNull();
  });

  it('closes a pane that it could not name', async () => {
    const herdr = fakeHerdr({ 'pane.report_metadata': () => undefined });
    await expect(openDashboardTerminal({ name: 'term-2', cwd: 'C:\\work' }, herdr.deps)).rejects.toThrow('pane.report_metadata failed');
    expect(herdr.panes).toHaveLength(2);
  });
});

it.each(['linux', 'darwin'] as const)('makes the tmux calls on %s that the routes made before', async (platform) => {
  const env = { PATH: '/usr/bin' };
  await openDashboardTerminal({ name: 'term-1', cwd: '/work', env }, { platform });
  await openDashboardTerminal({ name: 'ws-run-1', cwd: '/work', command: 'npm run dev', env }, { platform });
  expect(tmux.createSession.mock.calls).toEqual([['term-1', '/work', undefined, { env }], ['ws-run-1', '/work', 'npm run dev', { env }]]);
  await typeIntoDashboardTerminal('term-1', 'ls', { platform });
  expect(tmux.tmuxExecAsync.mock.calls).toEqual([[['send-keys', '-t', '=term-1:', '-l', 'ls']], [['send-keys', '-t', '=term-1:', 'Enter']]]);
  expect(await listDashboardTerminals('reauth-', { platform })).toEqual(['reauth-1']);
  expect(await findDashboardTerminalId('term-1', { platform })).toBeNull();
  expect(await closeDashboardTerminal('term-1', { platform })).toBe(true);
  expect(tmux.killSession).toHaveBeenCalledWith('term-1');
  tmux.sessionExists.mockReturnValue(Effect.succeed(false));
  expect(await closeDashboardTerminal('term-1', { platform })).toBe(false);
});

it('reads a tmux session with its wrapped lines joined, and null only when it is gone', async () => {
  const platform = 'linux';
  tmux.tmuxExecAsync.mockResolvedValueOnce({ stdout: 'a whole address\n', stderr: '' });
  expect(await readDashboardTerminal('reauth-1', { platform })).toBe('a whole address\n');
  expect(tmux.tmuxExecAsync.mock.calls[0]![0]).toEqual(['capture-pane', '-p', '-J', '-S', '-200', '-t', '=reauth-1:']);
  for (const stderr of ["can't find session: reauth-1", 'no current target', 'no server running on /tmp/tmux-1000/overdeck', 'error connecting to /tmp/x (No such file or directory)']) {
    tmux.tmuxExecAsync.mockRejectedValueOnce(Object.assign(new Error('failed'), { stderr }));
    expect(await readDashboardTerminal('reauth-1', { platform })).toBeNull();
  }
  tmux.tmuxExecAsync.mockRejectedValueOnce(Object.assign(new Error('timed out'), { stderr: '' }));
  await expect(readDashboardTerminal('reauth-1', { platform })).rejects.toThrow('timed out');
  await interruptDashboardTerminal('reauth-1', { platform });
  expect(tmux.tmuxExecAsync).toHaveBeenLastCalledWith(['send-keys', '-t', '=reauth-1:', 'C-c']);
});
