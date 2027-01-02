/** PAN-8471: raising the file-watcher limit. No test runs pkexec or writes a system file. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { raiseWatchLimit, watchLimitTerminalCommand, type WatchLimitDeps } from '../watch-limit.js';

const ENV = { DISPLAY: ':1' };
let limit: number | null;
/** What the script of root changes. */
let after: number | null;
let persisted: number | null;
const execFile = vi.fn<WatchLimitDeps['execFile']>();
const deps: WatchLimitDeps = {
  readLimit: async () => limit,
  readPersistedLimit: async () => persisted,
  desktopEnv: async () => ({ ok: true, env: ENV }),
  execFile,
};
const raise = (overrides: Partial<WatchLimitDeps> = {}) => raiseWatchLimit({ local: true, deps: { ...deps, ...overrides } });
const fails = (fields: object) => execFile.mockRejectedValue(Object.assign(new Error('Command failed'), fields));

beforeEach(() => {
  limit = 65_536;
  after = persisted = 2_097_152;
  execFile.mockReset().mockImplementation(async () => { limit = after; });
});

describe('raiseWatchLimit (PAN-8471)', () => {
  it('runs one fixed script behind the password dialog of the desktop', async () => {
    expect(await raise()).toEqual({ status: 'done', limit: 2_097_152, persisted: true });
    expect(execFile.mock.calls).toEqual([['pkexec', ['/bin/sh', '-c',
      "set -e; umask 022; echo 'fs.inotify.max_user_watches = 2097152' > /etc/sysctl.d/99-zz-overdeck-inotify.conf; "
      + 'echo 2097152 > /proc/sys/fs/inotify/max_user_watches'], { env: ENV, timeout: 300_000 }]]);
  });

  it('doubles a limit that is already high', async () => {
    limit = 2_097_152;
    after = persisted = 4_194_304;
    expect(await raise()).toEqual({ status: 'done', limit: 4_194_304, persisted: true });
    expect(execFile.mock.calls[0]![1][2]).toContain('echo 4194304 > /proc');
  });

  it('is done only when the system has the new limit', async () => {
    after = 65_536;
    expect(await raise()).toEqual({ status: 'failed', message: 'The limit did not change. It is 65,536.' });
    after = null;
    expect(await raise()).toEqual({ status: 'failed', message: 'The limit did not change. It is unreadable.' });
  });

  it.each([null, 524_288])('says when another file sets it back at the next start (%s)', async (value) => {
    persisted = value;
    expect(await raise()).toEqual({ status: 'done', limit: 2_097_152, persisted: false });
  });

  it('a cancelled dialog changes nothing', async () => {
    fails({ code: 126, stderr: 'Error executing command as another user: Request dismissed' });
    expect(await raise()).toEqual({ status: 'cancelled', message: 'You cancelled the password dialog. Nothing was changed.' });
    expect(limit).toBe(65_536);
  });

  it.each([
    ['not authorized', { code: 127 }],
    ['no pkexec', { code: 'ENOENT' }],
    ['no agent for the dialog', { code: 1, stderr: 'polkit: No authentication agent found.' }],
    ['no answer in five minutes', { code: null, killed: true }],
  ])('goes to the terminal window: %s', async (_, error) => {
    fails(error);
    expect(await raise()).toEqual({ status: 'terminal' });
  });

  it('fails with the last line of the script', async () => {
    fails({ code: 2, stderr: 'first\n/bin/sh: 1: cannot create /etc/sysctl.d/x: Read-only file system\n\n' });
    expect(await raise()).toEqual({ status: 'failed', message: '/bin/sh: 1: cannot create /etc/sysctl.d/x: Read-only file system' });
    fails({ code: 2, stderr: '' });
    expect(await raise()).toEqual({ status: 'failed', message: 'Command failed' });
  });

  it('opens no dialog for another device or without a desktop', async () => {
    expect(await raiseWatchLimit({ local: false, deps })).toEqual({ status: 'terminal' });
    expect(await raise({ desktopEnv: async () => ({ ok: false, code: 'no_desktop_session', message: 'none' }) })).toEqual({ status: 'terminal' });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('a second call joins the first, and the next one starts again', async () => {
    const [first, second] = await Promise.all([raise(), raise()]);
    expect(second).toBe(first);
    expect(execFile).toHaveBeenCalledTimes(1);
    after = 4_194_304;
    await raise();
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('runs the same script with sudo in the terminal window', async () => {
    expect(await watchLimitTerminalCommand(deps)).toBe(
      "sudo /bin/sh -c 'set -e; umask 022; echo '\\''fs.inotify.max_user_watches = 2097152'\\'' > /etc/sysctl.d/99-zz-overdeck-inotify.conf; "
      + "echo 2097152 > /proc/sys/fs/inotify/max_user_watches'",
    );
  });
});
