/** PAN-7991: which leftover tmux servers are ended. The process list and tmux are fakes; no server is started. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const deacon = vi.hoisted(() => ({ paused: false, log: vi.fn() }));
vi.mock('../../overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: () => deacon.paused }));
vi.mock('../../persistent-logger.js', () => ({ logDeaconEvent: deacon.log }));

import { managedInstanceName } from '../../instance-name.js';
import { getCanonicalOverdeckHome } from '../../paths.js';
import { homeId } from '../../projects/responsible.js';
import { canonicalPath } from '../../projects/path-containment.js';
import { endLeftoverTmuxServers, isEmptyOverdeckServer, type LeftoverServerDeps } from '../leftover-tmux-servers.js';

let home: string;
let sessions: string;
let tmux: ReturnType<typeof vi.fn<(args: string[]) => Promise<string>>>;

const line = (of: string, { age = 3600, socket = managedInstanceName(of) } = {}) => `  77 ${age} tmux -L ${socket} -f ${of}/tmux/overdeck.tmux.conf start-server\n`;
const run = (listing: string, deps: LeftoverServerDeps = {}) => endLeftoverTmuxServers({
  listProcesses: async () => listing, tmux, readEnv: async () => ({ OVERDECK_HOME: '/srv/own' }), isAlive: () => false, ...deps,
});
const ended = () => tmux.mock.calls.filter(([args]) => args.includes('kill-server')).map(([args]) => args);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7991-home-'));
  sessions = '';
  tmux = vi.fn(async (args) => (args.includes('list-sessions') ? sessions : ''));
  deacon.paused = false;
  deacon.log.mockClear();
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

it('ends an old empty server of a temporary home, and says so', async () => {
  writeFileSync(join(home, 'test-owner.pid'), '4242');
  expect(await run(line(home))).toEqual([`Ended the empty tmux server ${managedInstanceName(home)} of ${home}`]);
  expect(ended()).toEqual([['-L', managedInstanceName(home), 'kill-server']]);
  expect(deacon.log).toHaveBeenCalledOnce();
});

it.each(['/gone/for/good', '/srv/app/workspaces/feature-pan-1/.tmp/home'])('ends the one of %s', async (path) => {
  await run(line(path));
  expect(ended()).toHaveLength(1);
});

it('leaves the server of the machine\'s own dashboard', async () => {
  await run(line(getCanonicalOverdeckHome()) + line(home, { socket: 'overdeck' }));
  expect(tmux).not.toHaveBeenCalled();
});

it('leaves one with a session', async () => {
  sessions = 'agent-pan-1\n';
  await run(line(home));
  expect(ended()).toEqual([]);
});

it('leaves one that is younger than an hour, and one with a socket name given by hand', async () => {
  await run(line(home, { age: 3599 }) + line(home, { socket: 'overdeck-mine' }));
  expect(tmux).not.toHaveBeenCalled();
});

it('leaves one of a home that is no temporary one', async () => {
  await run(line('/usr'));
  expect(ended()).toEqual([]);
});

it('leaves one of a registered home', async () => {
  const homes = join(getCanonicalOverdeckHome(), 'homes');
  const file = join(homes, `${homeId(canonicalPath(home))}.json`);
  mkdirSync(homes, { recursive: true });
  writeFileSync(file, '{}');
  await run(line(home));
  rmSync(file);
  expect(ended()).toEqual([]);
});

it.each(['4242', 'unreadable'])('leaves one whose test process may run (%s)', async (mark) => {
  writeFileSync(join(home, 'test-owner.pid'), mark);
  await run(line(home), { isAlive: (pid) => pid === 4242 });
  expect(ended()).toEqual([]);
});

it('leaves one whose dashboard runs', async () => {
  await run(`${line(home)} 78 9000 node /app/dist/dashboard/server.js\n`, { readEnv: async () => ({ OVERDECK_HOME: home }) });
  expect(ended()).toEqual([]);
});

it('ends nothing when something cannot be read, or the Deacon is paused', async () => {
  const fail = async () => { throw new Error('no answer'); };
  expect(await run('', { listProcesses: fail })).toEqual([]);
  expect(await run(`${line(home)} 78 9000 node /app/dist/dashboard/server.js\n`, { readEnv: async () => null })).toEqual([]);
  tmux.mockImplementation(fail);
  expect(await run(line(home))).toEqual([]);
  tmux.mockClear();
  deacon.paused = true;
  expect(await run(line(home))).toEqual([]);
  expect(tmux).not.toHaveBeenCalled();
});

it('isEmptyOverdeckServer names only such a server without a session', async () => {
  const args = line(home).replace(/^\s*\d+ \d+ /, '');
  expect(await isEmptyOverdeckServer(args, tmux)).toBe(true);
  expect(await isEmptyOverdeckServer('tmux -L overdeck -f /h/tmux/overdeck.tmux.conf start-server', tmux)).toBe(false);
  expect(await isEmptyOverdeckServer(`${args.trim()} ; new-session`, tmux)).toBe(false);
  expect(await isEmptyOverdeckServer('vim notes.txt', tmux)).toBe(false);
  sessions = 'one\n';
  expect(await isEmptyOverdeckServer(args, tmux)).toBe(false);
});
