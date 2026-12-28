/** PAN-7768: the tmux server of a dashboard that a test starts ends with the test, and a killed run leaves it only until the next. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { managedInstanceName } from '../../../../src/lib/instance-name.js';
import { endLeftTmuxServers, endTmuxServer, homesOfTmuxServers, ownTestHome, removeTestHome } from '../../../helpers/test-tmux-servers.js';

let root: string;
let home: string;

/** As the dashboard founds it: it stays without a session. */
function startServer(of: string): void {
  mkdirSync(join(of, 'tmux'), { recursive: true });
  const config = join(of, 'tmux', 'overdeck.tmux.conf');
  writeFileSync(config, 'set -g exit-empty off\n');
  execFileSync('tmux', ['-L', managedInstanceName(of), '-f', config, 'start-server'], { stdio: 'ignore' });
}
const isRunning = (of: string): boolean =>
  spawnSync('tmux', ['-L', managedInstanceName(of), 'show-options', '-g', 'exit-empty'], { stdio: 'ignore' }).status === 0;
/** The processes of this test only: another run on this machine may have left something. */
const listing = (): string => execFileSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
  .split('\n').filter((line) => line.includes(root)).join('\n');
const deadPid = (): string => String(spawnSync(process.execPath, ['-e', '']).pid);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'test-tmux-'));
  home = join(root, 'home');
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of ['home', 'other']) removeTestHome(join(root, name));
  rmSync(root, { recursive: true, force: true });
});

describe('the home of a test', () => {
  it('ends its server when it is removed', () => {
    ownTestHome(home);
    startServer(home);
    expect(isRunning(home)).toBe(true);
    removeTestHome(home);
    expect(isRunning(home)).toBe(false);
    expect(existsSync(home)).toBe(false);
  });

  it('ends its server when the process of the test exits without removing it', () => {
    mkdirSync(home);
    startServer(home);
    const helper = resolve(import.meta.dirname, '../../../helpers/test-tmux-servers.ts');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `const { ownTestHome } = await import(${JSON.stringify(helper)}); ownTestHome(${JSON.stringify(home)}); process.exit(3);`], { encoding: 'utf-8' });
    expect(child.status, child.stderr).toBe(3);
    expect(readFileSync(join(home, 'test-owner.pid'), 'utf-8')).toBe(String(child.pid));
    expect(isRunning(home)).toBe(false);
  });

  it('stays with its mark when its server cannot be ended, so that the next run finds it', () => {
    ownTestHome(home);
    startServer(home);
    writeFileSync(join(root, 'tmux'), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
    removeTestHome(home);
    vi.unstubAllEnvs();
    expect(existsSync(join(home, 'test-owner.pid'))).toBe(true);
    removeTestHome(home);
    expect([isRunning(home), existsSync(home)]).toEqual([false, false]);
  });

  it('is never the home of the machine\'s own dashboard', () => {
    // The home directory of this test, so that the real one is not even named.
    vi.stubEnv('HOME', root);
    const own = join(root, '.overdeck');
    mkdirSync(own);
    expect(managedInstanceName(own)).toBe('overdeck');
    for (const refuse of [ownTestHome, endTmuxServer, removeTestHome]) expect(() => refuse(own)).toThrow(/own dashboard/);
    expect(existsSync(own)).toBe(true);
  });
});

describe('what a killed run left', () => {
  it('is ended and named, and its home is removed', () => {
    ownTestHome(home);
    startServer(home);
    writeFileSync(join(home, 'test-owner.pid'), deadPid());
    expect(endLeftTmuxServers(listing())).toEqual([managedInstanceName(home)]);
    expect(isRunning(home)).toBe(false);
    expect(existsSync(home)).toBe(false);
  });

  it('is not a server of a living test, nor one without a mark or with a broken one', () => {
    const other = join(root, 'other');
    ownTestHome(home);
    startServer(home);
    startServer(other);
    expect(homesOfTmuxServers(listing()).sort()).toEqual([home, other]);
    expect(endLeftTmuxServers(listing())).toEqual([]);
    for (const broken of ['', 'x', '0', '-1']) {
      writeFileSync(join(other, 'test-owner.pid'), broken);
      expect(endLeftTmuxServers(listing())).toEqual([]);
    }
    expect([isRunning(home), isRunning(other)]).toEqual([true, true]);
  });

  it('is found by the config file of its home, never on the socket of the machine\'s own dashboard', () => {
    expect(homesOfTmuxServers([
      'tmux -L overdeck -f /home/me/.overdeck/tmux/overdeck.tmux.conf start-server',
      'tmux -L overdeck-0123abcd -f /tmp/a home/tmux/overdeck.tmux.conf start-server',
      'tmux -L overdeck-0123abcd -f /tmp/b.conf c/tmux/overdeck.tmux.conf start-server',
      'tmux -L overdeck-0123abcd -f /tmp/elsewhere.conf start-server',
      'tmux -L dedup-test-1 new-session -d',
    ].join('\n'))).toEqual(['/tmp/a home', '/tmp/b.conf c']);
  });
});
