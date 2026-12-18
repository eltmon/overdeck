/**
 * PAN-6440: the async managed tmux server PID lookup asks systemd without blocking and falls
 * back to the process table the caller passes, matching what `pgrep -f` returned first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const child = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: child.execFile,
  execFileSync: child.execFileSync,
}));

const { findManagedServerPidAsync, findManagedServerPidFromRows } = await import('../tmux-server-pid.js');

const rows = [
  { pid: 500, args: 'tmux -L overdeck new-session -d -s a' },
  { pid: 300, args: 'tmux -L overdeck attach' },
  { pid: 200, args: 'tmux -L other new-session' },
  { pid: process.pid, args: 'node server.js tmux -L overdeck' },
];

/** Make the promisified execFile resolve with `stdout`, or reject. */
function systemctlAnswers(stdout: string | Error): void {
  child.execFile.mockImplementation((...args: unknown[]) => {
    const callback = args[args.length - 1] as (error: Error | null, result?: { stdout: string; stderr: string }) => void;
    if (stdout instanceof Error) callback(stdout);
    else callback(null, { stdout, stderr: '' });
  });
}

describe('findManagedServerPidFromRows (PAN-6440)', () => {
  it('returns the lowest matching PID and ignores this process and other sockets', () => {
    expect(findManagedServerPidFromRows(rows, 'overdeck')).toBe(300);
  });

  it('picks 120 from the AC rows', () => {
    expect(findManagedServerPidFromRows([
      { pid: 900, args: 'tmux -L overdeck attach' },
      { pid: 120, args: 'tmux -L overdeck start-server' },
    ], 'overdeck')).toBe(120);
  });

  it('returns undefined when nothing matches', () => {
    expect(findManagedServerPidFromRows([{ pid: 9, args: 'bash' }], 'overdeck')).toBeUndefined();
  });
});

describe('findManagedServerPidAsync (PAN-6440)', () => {
  const platform = process.platform;

  beforeEach(() => {
    child.execFile.mockReset();
    child.execFileSync.mockReset();
    Object.defineProperty(process, 'platform', { value: 'linux' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  it('returns a positive systemd MainPID', async () => {
    systemctlAnswers('4321\n');
    expect(await findManagedServerPidAsync(rows)).toBe(4321);
    expect(child.execFileSync).not.toHaveBeenCalled();
  });

  it('falls back to the rows when MainPID is 0', async () => {
    systemctlAnswers('0\n');
    const expected = findManagedServerPidFromRows(rows);
    expect(await findManagedServerPidAsync(rows)).toBe(expected);
    expect(child.execFileSync).not.toHaveBeenCalled();
  });

  it('falls back to the rows when systemctl fails', async () => {
    systemctlAnswers(new Error('Unit not loaded'));
    const expected = findManagedServerPidFromRows(rows);
    expect(await findManagedServerPidAsync(rows)).toBe(expected);
    expect(child.execFileSync).not.toHaveBeenCalled();
  });

  it('skips systemctl off Linux', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    await findManagedServerPidAsync(rows);
    expect(child.execFile).not.toHaveBeenCalled();
  });
});
