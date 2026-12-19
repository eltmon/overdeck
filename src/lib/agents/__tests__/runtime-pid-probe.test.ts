/**
 * The pid probe reads the whole process table from one `ps -eo` (PAN-6441
 * FR-1) and walks each pane's subtree in memory. A failed `ps` is
 * indeterminate — never "no harness process" (PAN-3849: an unavailable probe
 * is not evidence of a dead process).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const childProcess = vi.hoisted(() => ({
  execFile: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: childProcess.execFile };
});
vi.mock('../../runtimes/behavior.js', () => ({
  getHarnessBehavior: (harness: string) => ({
    processNames: harness === 'codex' ? ['codex'] : harness === 'muse' ? ['muse'] : ['harness-proc'],
  }),
}));

import {
  findAgentRuntimePidInSnapshot,
  findAgentRuntimePidInSubtree,
  parseProcessTreeSnapshot,
  readProcessTreeSnapshot,
} from '../runtime-pid-probe.js';

/** One `ps -eo pid=,ppid=,comm=,args=` row, padded the way procps pads it. */
function row(pid: number, ppid: number, comm: string, args: string): string {
  return `${String(pid).padStart(7)} ${String(ppid).padStart(7)} ${comm.padEnd(15)} ${args}`;
}

// NOTE: the probe promisifies the mocked `execFile`, and a bare vi.fn() has no
// custom-promisify hook, so the promisified mock resolves with the single
// callback value — pass `{ stdout }` objects to match the probe's destructuring.
type ExecFileCallback = (err: Error | null, out?: unknown) => void;
function mockPs(output: string): void {
  childProcess.execFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
    cb(null, { stdout: output });
  });
}

const TABLE = [
  row(1, 0, 'systemd', '/sbin/init splash'),
  row(100, 1, 'bash', 'bash launcher.sh'),
  row(101, 100, 'node', 'node pty-supervisor.js'),
  row(102, 101, 'harness-proc', 'harness-proc --model x'),
  row(200, 1, 'tmux: server', '/usr/bin/tmux -L overdeck start-server'),
  row(300, 1, 'bash', 'bash'),
  row(301, 300, 'node', "node '/opt/overdeck/dist/codex-app-server-host.js' --effort high"),
  row(400, 1, 'bash', 'bash'),
  row(401, 400, 'node', 'node server.js'),
  row(500, 1, 'muse-bin-x86_64', 'muse-bin-x86_64 run'),
].join('\n');

describe('parseProcessTreeSnapshot', () => {
  it('indexes comm, args and children, keeping spaces inside a padded comm', () => {
    const snapshot = parseProcessTreeSnapshot(`${TABLE}\n`);
    expect(snapshot.commByPid.get(102)).toBe('harness-proc');
    expect(snapshot.commByPid.get(200)).toBe('tmux: server');
    expect(snapshot.argsByPid.get(200)).toBe('/usr/bin/tmux -L overdeck start-server');
    expect(snapshot.argsByPid.get(301)).toContain('codex-app-server-host');
    expect(snapshot.childrenByPpid.get(1)).toEqual([100, 200, 300, 400, 500]);
    expect(snapshot.childrenByPpid.get(100)).toEqual([101]);
  });

  it('reads an unpadded comm as the first word and skips garbage lines', () => {
    const snapshot = parseProcessTreeSnapshot('  7 1 claude claude --resume\nnot a row\n\n');
    expect(snapshot.commByPid.get(7)).toBe('claude');
    expect(snapshot.argsByPid.get(7)).toBe('claude --resume');
    expect(snapshot.commByPid.size).toBe(1);
  });
});

describe('findAgentRuntimePidInSnapshot', () => {
  const snapshot = parseProcessTreeSnapshot(TABLE);

  it('finds the harness below a supervisor wrapper', () => {
    expect(findAgentRuntimePidInSnapshot(snapshot, '100', 'claude-code')).toBe(102);
    expect(findAgentRuntimePidInSnapshot(snapshot, 102, 'claude-code')).toBe(102);
  });

  it('PAN-3879: matches the codex app-server host by its args, never a bare node', () => {
    expect(findAgentRuntimePidInSnapshot(snapshot, '300', 'codex')).toBe(301);
    expect(findAgentRuntimePidInSnapshot(snapshot, '400', 'codex')).toBeNull();
  });

  it('matches a muse-bin- prefixed comm for muse only', () => {
    expect(findAgentRuntimePidInSnapshot(snapshot, '500', 'muse')).toBe(500);
    expect(findAgentRuntimePidInSnapshot(snapshot, '500', 'claude-code')).toBeNull();
  });

  it('returns null for a pid the snapshot does not hold (a gone process is a clean miss)', () => {
    expect(findAgentRuntimePidInSnapshot(snapshot, '999', 'claude-code')).toBeNull();
  });

  it('returns indeterminate for a non-numeric root pid', () => {
    expect(findAgentRuntimePidInSnapshot(snapshot, '???', 'claude-code')).toBe('indeterminate');
  });

  it('terminates on a cyclic parent table', () => {
    const cyclic = parseProcessTreeSnapshot([row(10, 11, 'bash', 'bash'), row(11, 10, 'bash', 'bash')].join('\n'));
    expect(findAgentRuntimePidInSnapshot(cyclic, '10', 'claude-code')).toBeNull();
  });
});

describe('findAgentRuntimePidInSubtree', () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
  });

  it('reads the process table with one ps and no shell', async () => {
    mockPs(TABLE);
    await expect(findAgentRuntimePidInSubtree('100')).resolves.toBe(102);
    expect(childProcess.execFile).toHaveBeenCalledTimes(1);
    expect(childProcess.execFile.mock.calls[0]!.slice(0, 2)).toEqual(['ps', ['-eo', 'pid=,ppid=,comm=,args=']]);
  });

  it('still returns null when the pane root has no harness below it', async () => {
    mockPs(TABLE);
    await expect(findAgentRuntimePidInSubtree('400')).resolves.toBeNull();
  });

  it('returns indeterminate when ps fails', async () => {
    childProcess.execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(new Error('spawn ps EAGAIN'));
    });
    await expect(findAgentRuntimePidInSubtree('100')).resolves.toBe('indeterminate');
    await expect(readProcessTreeSnapshot()).resolves.toBeNull();
  });

  it('returns indeterminate when ps prints no rows', async () => {
    mockPs('');
    await expect(findAgentRuntimePidInSubtree('100')).resolves.toBe('indeterminate');
  });

  it('returns indeterminate for a non-numeric root pid without running ps', async () => {
    await expect(findAgentRuntimePidInSubtree('???')).resolves.toBe('indeterminate');
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it('PAN-6476: bounds the process-table read at 10 s with SIGKILL', async () => {
    mockPs(TABLE);
    await readProcessTreeSnapshot();
    expect(childProcess.execFile.mock.calls[0]![2]).toMatchObject({
      timeout: 10000,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
  });

  it('PAN-6476: a ps killed at its timeout is indeterminate', async () => {
    childProcess.execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null }));
    });
    await expect(readProcessTreeSnapshot()).resolves.toBeNull();
    await expect(findAgentRuntimePidInSubtree('100')).resolves.toBe('indeterminate');
  });
});
