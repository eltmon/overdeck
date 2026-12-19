/**
 * PAN-4739: without a UTF-8 locale (Fly's exec shell sets no LANG) tmux 3.4
 * prints every tab in `-F` output as `_`, so the runtime census parsed no pane
 * and the lifecycle patrol ended a live conversation on every tick. The pane
 * readers that parse tab-separated records pass `-u` before the command.
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[][],
  options: [] as unknown[],
  stdout: '',
  error: null as unknown,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = vi.fn((_cmd: string, args: string[], opts: unknown, cb: (err: unknown, out: unknown) => void) => {
    h.calls.push(args);
    h.options.push(opts);
    if (h.error) cb(h.error);
    else cb(null, { stdout: h.stdout, stderr: '' });
  });
  return { ...actual, execFile };
});
vi.mock('../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => ({ config: { tmux: { configMode: 'inherit-user' } } }),
  };
});

import { listAllPaneRecords, listPaneValues, listSessions } from '../tmux.js';
import { TmuxError } from '../errors.js';

/** The tmux global flags of a call: everything before the command name. */
function globalFlagsBefore(command: string): string[] {
  const call = h.calls.find((args) => args.includes(command));
  if (!call) throw new Error(`no tmux ${command} call`);
  return call.slice(0, call.indexOf(command));
}

beforeEach(() => {
  h.calls = [];
  h.options = [];
  h.stdout = '';
  h.error = null;
});

/** The execFile options the given command was called with (first match). */
function optionsFor(command: string): unknown {
  const index = h.calls.findIndex((args) => args.includes(command));
  if (index === -1) throw new Error(`no tmux ${command} call`);
  return h.options[index];
}

describe('tmux pane readers force a UTF-8 client (PAN-4739)', () => {
  it('the runtime census read passes -u, so tab-separated records survive a locale-less shell', async () => {
    h.stdout = 'conv-flap\t565\t0\t\n';

    const records = await Effect.runPromise(listAllPaneRecords());

    expect(globalFlagsBefore('list-panes')).toContain('-u');
    expect(records).toEqual([{ sessionName: 'conv-flap', panePid: 565, paneDead: false, paneDeadStatus: null }]);
  });

  it('the per-target pane reader passes -u', async () => {
    h.stdout = '565\t0\n';

    const values = await listPaneValues('conv-flap', '#{pane_pid}\t#{pane_dead}');

    expect(globalFlagsBefore('list-panes')).toContain('-u');
    expect(values).toEqual(['565\t0']);
  });
});

describe('PAN-6476: listAllPaneRecords is bounded', () => {
  it('the census pane read is bounded at 10 s with SIGKILL', async () => {
    h.stdout = '';

    await Effect.runPromise(listAllPaneRecords());

    expect(optionsFor('list-panes')).toMatchObject({ timeout: 10000, killSignal: 'SIGKILL' });
  });

  it('a timed-out pane read fails with a TmuxError carrying the kill', async () => {
    h.error = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null });

    const error = await Effect.runPromise(Effect.flip(listAllPaneRecords()));

    expect(error).toBeInstanceOf(TmuxError);
    expect(error.command).toBe('list-all-pane-records');
    expect((error.cause as { killed?: unknown })?.killed).toBe(true);
  });
});

describe('PAN-6476: listSessions opt-in bounded read', () => {
  it('listSessions() keeps its unbounded, swallow-all-errors default', async () => {
    h.error = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null });

    const sessions = await Effect.runPromise(listSessions());

    expect(sessions).toEqual([]);
    expect(optionsFor('list-sessions')).not.toHaveProperty('timeout');
  });

  it('listSessions({ bounded: true }) is killed at 10 s and fails on the kill', async () => {
    h.stdout = 's1|1|0|1\n';

    await Effect.runPromise(listSessions({ bounded: true }));
    expect(optionsFor('list-sessions')).toMatchObject({ timeout: 10000, killSignal: 'SIGKILL' });

    h.error = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null });
    const error = await Effect.runPromise(Effect.flip(listSessions({ bounded: true })));
    expect(error).toBeInstanceOf(TmuxError);
    expect(error.command).toBe('list-sessions');
  });

  it('listSessions({ bounded: true }) still reads a non-timeout failure as no sessions', async () => {
    h.error = Object.assign(new Error('no server running'), { code: 1 });

    const sessions = await Effect.runPromise(listSessions({ bounded: true }));

    expect(sessions).toEqual([]);
  });
});
