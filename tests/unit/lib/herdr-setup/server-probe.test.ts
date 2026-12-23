/** PAN-7052: a Herdr server is dead only when nothing listens AND no server process exists. */
import { createServer, type Server } from 'node:net';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  connectHerdrSocket,
  herdrServerPids,
  probeHerdrServer,
  type HerdrSocketAnswer,
} from '../../../../src/lib/herdr-setup/server-probe.js';

const TARGET = { session: 'overdeck', socket: '/s/herdr.sock' };
const SERVER_LINE = ' 2080 /home/op/.local/bin/herdr --session overdeck server';

function probe(answer: HerdrSocketAnswer, listProcesses: () => Promise<string>) {
  return probeHerdrServer(TARGET, { connect: async () => answer, listProcesses });
}

describe('connectHerdrSocket on real sockets', () => {
  let dir: string;
  let server: Server | null = null;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'herdr-probe-')); });
  afterEach(async () => {
    const open = server;
    server = null;
    if (open) await new Promise((resolve) => open.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a socket file whose server is gone as refused', async () => {
    const path = join(dir, 'herdr.sock');
    // A process that binds and then dies without unlinking, as a hard reset leaves it.
    spawnSync(process.execPath, ['-e',
      `require('net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(existsSync(path)).toBe(true);
    expect(await connectHerdrSocket(path)).toBe('refused');
  });

  it('reads a missing socket file as absent and a listener as accepting', async () => {
    const path = join(dir, 'herdr.sock');
    expect(await connectHerdrSocket(path)).toBe('absent');
    const listening = createServer();
    server = listening;
    await new Promise<void>((resolve) => listening.listen(path, resolve));
    expect(await connectHerdrSocket(path)).toBe('accepts');
  });
});

describe('herdrServerPids', () => {
  it('finds the server of this session only', () => {
    const ps = [
      SERVER_LINE,
      ' 2081 /home/op/.local/bin/herdr --session overdeck-1a2b3c4d server',
      ' 2082 herdr --session overdeck terminal session observe t1',
      ' 2083 herdr --session overdeck server stop',
      ' 2084 /Users/an op/.local/bin/herdr --session=overdeck server',
      ' 2085 node server',
    ].join('\n');
    expect(herdrServerPids(ps, 'overdeck')).toEqual([2080, 2084]);
    expect(herdrServerPids(ps, 'overdeck-1a2b3c4d')).toEqual([2081]);
  });
});

describe('probeHerdrServer', () => {
  it('is dead when the socket refuses and no server process exists', async () => {
    const result = await probe('refused', async () => ' 1 launchd');
    expect(result.state).toBe('dead');
    expect(result.detail).toContain('refuses connections');
  });

  it('is not dead while a server process exists, even when the socket refuses or is missing', async () => {
    for (const answer of ['refused', 'absent'] as const) {
      expect(await probe(answer, async () => SERVER_LINE)).toMatchObject({ state: 'process-only', detail: expect.stringContaining('2080') });
    }
  });

  it('never reads the process table when something accepts or the connection is unclear', async () => {
    const listProcesses = vi.fn(async () => '');
    expect((await probe('accepts', listProcesses)).state).toBe('listening');
    expect((await probe('unknown', listProcesses)).state).toBe('unknown');
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it('a failing process check decides nothing', async () => {
    const fail = async () => { throw new Error('ps timed out'); };
    for (const answer of ['refused', 'absent'] as const) expect((await probe(answer, fail)).state).toBe('unknown');
  });

  it('on a host without ps, only a missing socket file reads as dead', async () => {
    const fail = async () => { throw Object.assign(new Error('spawn ps ENOENT'), { code: 'ENOENT' }); };
    expect(await probe('refused', fail)).toMatchObject({ state: 'unknown', detail: expect.stringContaining('spawn ps ENOENT') });
    expect((await probe('absent', fail)).state).toBe('dead');
  });
});
