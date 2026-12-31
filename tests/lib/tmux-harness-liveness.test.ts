/**
 * Tests for `paneTreeHasHarnessProcess` — the process-tree walk behind
 * `isHarnessProcessAlive`. Origin: PAN-1769 — the previous implementation
 * trusted `#{pane_current_command}`, but launcher scripts run the harness
 * without job control, so the pane's foreground process group stays the
 * launcher shell and tmux reports `bash` for a live
 * bash → node (pty-supervisor) → claude tree. Every supervisor-wrapped
 * conversation was corpse-marked "ended" ~37s after spawn (conv 2701/2707,
 * 2026-06-11), which is also what showed the user a live agent as "stopped".
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execFileRead: vi.fn(), readProcessTable: vi.fn() }));
vi.mock('../../src/lib/spawn-helper/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/spawn-helper/client.js')>()),
  execFileRead: mocks.execFileRead,
}));
vi.mock('../../src/lib/tmux-process-tree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tmux-process-tree.js')>()),
  readProcessTable: mocks.readProcessTable,
}));
// No managed-server preflight: the test starts no tmux at all.
vi.mock('../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/config-yaml.js')>()),
  loadConfigSync: () => ({ config: { tmux: { configMode: 'inherit-user' } } }),
}));

import { isHarnessProcessAlive, paneTreeHasHarnessProcess, parseTmuxPaneRecords } from '../../src/lib/tmux.js';

function table(rows: Array<[pid: number, ppid: number, comm: string]>): string {
  return rows.map(([pid, ppid, comm]) => `${pid}  ${ppid}  ${comm}`).join('\n');
}

describe('parseTmuxPaneRecords', () => {
  it('parses one bulk list-panes result for all sessions', () => {
    expect(parseTmuxPaneRecords([
      'agent-pan-1\t100\t0\t',
      'conv-one\t200\t1\t7',
    ].join('\n'))).toEqual([
      { sessionName: 'agent-pan-1', panePid: 100, paneDead: false, paneDeadStatus: null },
      { sessionName: 'conv-one', panePid: 200, paneDead: true, paneDeadStatus: 7 },
    ]);
  });
});

describe('paneTreeHasHarnessProcess', () => {
  it('reports alive for a supervisor-wrapped claude session (bash → node → claude)', () => {
    const ps = table([
      [100, 1, 'bash'],
      [110, 100, 'node'],
      [120, 110, 'claude'],
    ]);
    expect(paneTreeHasHarnessProcess([100], ps)).toBe(true);
  });

  it('reports dead for a keep-alive corpse (bash → sleep)', () => {
    const ps = table([
      [100, 1, 'bash'],
      [130, 100, 'sleep'],
    ]);
    expect(paneTreeHasHarnessProcess([100], ps)).toBe(false);
  });

  it('reports dead when the pane shell is between keep-alive iterations (bash only)', () => {
    const ps = table([[100, 1, 'bash']]);
    expect(paneTreeHasHarnessProcess([100], ps)).toBe(false);
  });

  it('reports dead when the pane pid is missing from the process table', () => {
    const ps = table([[999, 1, 'node']]);
    expect(paneTreeHasHarnessProcess([100], ps)).toBe(false);
  });

  it('reports alive when the pane process itself is the harness', () => {
    const ps = table([[100, 1, 'claude']]);
    expect(paneTreeHasHarnessProcess([100], ps)).toBe(true);
  });

  it('walks deep trees and tolerates comm values containing spaces', () => {
    const ps = table([
      [100, 1, 'bash'],
      [110, 100, 'sh'],
      [120, 110, 'npm exec @playw'],
    ]);
    expect(paneTreeHasHarnessProcess([100], ps)).toBe(true);
  });

  it('handles multiple pane pids and pid cycles without hanging', () => {
    const ps = table([
      [100, 200, 'bash'],
      [200, 100, 'bash'],
      [210, 200, 'sleep'],
    ]);
    expect(paneTreeHasHarnessProcess([100, 200], ps)).toBe(false);
  });
});

describe('isHarnessProcessAlive', () => {
  /** What `execFile` rejects with when tmux ran and exited 1. */
  function tmuxSaid(stderr: string): Error {
    return Object.assign(new Error(`Command failed: tmux list-panes\n${stderr}`), { code: 1, stderr });
  }

  beforeEach(() => {
    mocks.execFileRead.mockReset();
    mocks.execFileRead.mockResolvedValue({ stdout: '100\n', stderr: '' });
    mocks.readProcessTable.mockReset();
    mocks.readProcessTable.mockResolvedValue(table([[100, 1, 'bash'], [110, 100, 'claude']]));
  });

  it('reads the panes of the session and finds its harness, with a time limit on tmux', async () => {
    await expect(isHarnessProcessAlive('conv-x')).resolves.toBe(true);
    expect(mocks.execFileRead).toHaveBeenCalledWith(
      'tmux',
      ['-u', 'list-panes', '-t', '=conv-x:', '-F', '#{pane_pid}'],
      { encoding: 'utf-8', timeout: 10_000, killSignal: 'SIGKILL' },
    );
  });

  it.each([
    ['a spawn error', Object.assign(new Error('spawn tmux EAGAIN'), { code: 'EAGAIN' })],
    ['a killed child', Object.assign(new Error('Command failed: tmux'), { killed: true, code: null, stderr: '' })],
    ['a server that ended', tmuxSaid('server exited unexpectedly\n')],
  ])('reads %s as alive: tmux gave no answer', async (_name, failure) => {
    mocks.execFileRead.mockRejectedValue(failure);
    await expect(isHarnessProcessAlive('conv-x')).resolves.toBe(true);
  });

  it.each([
    ["can't find session", tmuxSaid("can't find session: conv-x\n")],
    ['no current target', tmuxSaid('no current target\n')],
    ['no server', tmuxSaid('no server running on /tmp/tmux-1000/overdeck\n')],
    ['no socket', tmuxSaid('error connecting to /tmp/tmux-1000/overdeck (No such file or directory)\n')],
    ['no tmux program', Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' })],
  ])('reads "%s" as dead', async (_name, failure) => {
    mocks.execFileRead.mockRejectedValue(failure);
    await expect(isHarnessProcessAlive('conv-x')).resolves.toBe(false);
  });

  it('reads a pane with only the launcher shell and its sleep as dead', async () => {
    mocks.readProcessTable.mockResolvedValue(table([[100, 1, 'bash'], [130, 100, 'sleep']]));
    await expect(isHarnessProcessAlive('conv-x')).resolves.toBe(false);
  });

  it('reads an answer without a pane pid as alive', async () => {
    mocks.execFileRead.mockResolvedValue({ stdout: '\n', stderr: '' });
    await expect(isHarnessProcessAlive('conv-x')).resolves.toBe(true);
  });

  it('reads a failed and a blank process table as alive', async () => {
    mocks.readProcessTable.mockRejectedValueOnce(new Error('spawn ps EAGAIN'));
    await expect(isHarnessProcessAlive('conv-x')).resolves.toBe(true);
    mocks.readProcessTable.mockResolvedValueOnce('\n');
    await expect(isHarnessProcessAlive('conv-x')).resolves.toBe(true);
  });
});
