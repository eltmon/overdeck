import { describe, expect, it, vi } from 'vitest';

import {
  collectListeners,
  parseLsofOutput,
  parseNetstatListeners,
  parseProcNetTcp,
  parseTasklist,
  PROC_FD_WALK_LIMIT,
  type ExecFileRunner,
  type ListenerDeps,
} from '../listeners.js';

const TCP_HEADER =
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const tcpRow = (sl: number, local: string, remote: string, state: string, inode: number): string =>
  `   ${sl}: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;

// 127.0.0.1:5173 (listen), 0.0.0.0:3000 (listen), 10.0.0.5:8080 (listen, external),
// 127.0.0.1:41234 -> 127.0.0.1:5173 (established, not listening).
const PROC_TCP = [
  TCP_HEADER,
  tcpRow(0, '0100007F:1435', '00000000:0000', '0A', 1001),
  tcpRow(1, '00000000:0BB8', '00000000:0000', '0A', 1002),
  tcpRow(2, '0500000A:1F90', '00000000:0000', '0A', 1003),
  tcpRow(3, '0100007F:A052', '0100007F:1435', '01', 1004),
].join('\n');

const V6_ZERO = '0'.repeat(32);
const V6_LOOPBACK = `${'0'.repeat(24)}01000000`;
const V6_MAPPED_LOOPBACK = `${'0'.repeat(16)}FFFF00000100007F`;
const V6_EXTERNAL = '20010DB8000000000000000000000001';
// [::]:4000 (listen), [::1]:6006 (listen), ::ffff:127.0.0.1:8000 (listen), 2001:db8::1:9000 (listen, external),
// [::1]:6006 established (not listening).
const PROC_TCP6 = [
  TCP_HEADER,
  tcpRow(0, `${V6_ZERO}:0FA0`, `${V6_ZERO}:0000`, '0A', 2001),
  tcpRow(1, `${V6_LOOPBACK}:1776`, `${V6_ZERO}:0000`, '0A', 2002),
  tcpRow(2, `${V6_MAPPED_LOOPBACK}:1F40`, `${V6_ZERO}:0000`, '0A', 2003),
  tcpRow(3, `${V6_EXTERNAL}:2328`, `${V6_ZERO}:0000`, '0A', 2004),
  tcpRow(4, `${V6_LOOPBACK}:1776`, `${V6_LOOPBACK}:C350`, '01', 2005),
].join('\n');

// t3code-derived `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output.
const LSOF_OUTPUT = [
  'p1234',
  'cnode',
  'n*:3000',
  'n[::1]:3000',
  'p5678',
  'cvite',
  'n127.0.0.1:5173',
  'n10.0.0.5:8080',
  'p9012',
  'cpython3',
  'nlocalhost:8000',
  '',
].join('\n');

// t3code-derived `netstat -ano -p TCP` output.
const NETSTAT_TCP = [
  '',
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1024',
  '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4321',
  '  TCP    192.168.1.10:139       0.0.0.0:0              LISTENING       4',
  '  TCP    127.0.0.1:5173         127.0.0.1:50123        ESTABLISHED     4321',
].join('\r\n');
const NETSTAT_TCP6 = [
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    [::]:3000              [::]:0                 LISTENING       8765',
  '  TCP    [::1]:6006             [::]:0                 ABHÖREN         2468',
].join('\r\n');
const TASKLIST = [
  '"svchost.exe","1024","Services","0","12,345 K"',
  '"node.exe","4321","Console","1","80,000 K"',
  '"python.exe","8765","Console","1","40,000 K"',
].join('\r\n');

const enoent = (): Error => Object.assign(new Error('not found'), { code: 'ENOENT' });

interface FakeProc {
  readonly files: Record<string, string>;
  readonly fds: Record<string, ReadonlyArray<string>>;
  readonly links: Record<string, string>;
}

const procDeps = (proc: FakeProc, execFile?: ExecFileRunner): ListenerDeps => ({
  platform: 'linux',
  readFile: async (path) => {
    const content = proc.files[path];
    if (content === undefined) throw enoent();
    return content;
  },
  readdir: async (path) => {
    if (path === '/proc') return ['self', ...Object.keys(proc.fds)];
    const pid = /^\/proc\/(\d+)\/fd$/.exec(path)?.[1];
    const fds = pid === undefined ? undefined : proc.fds[pid];
    if (fds === undefined) throw enoent();
    return fds;
  },
  readlink: async (path) => {
    const link = proc.links[path];
    if (link === undefined) throw enoent();
    return link;
  },
  execFile: execFile ?? (async () => Promise.reject(enoent())),
});

describe('parseProcNetTcp', () => {
  it('keeps only loopback and wildcard listening rows of /proc/net/tcp', () => {
    expect(parseProcNetTcp(PROC_TCP, 'ipv4')).toEqual([
      { host: '127.0.0.1', port: 5173, inode: 1001 },
      { host: '0.0.0.0', port: 3000, inode: 1002 },
    ]);
  });

  it('keeps only loopback and wildcard listening rows of /proc/net/tcp6, IPv4-mapped included', () => {
    expect(parseProcNetTcp(PROC_TCP6, 'ipv6')).toEqual([
      { host: '::', port: 4000, inode: 2001 },
      { host: '::1', port: 6006, inode: 2002 },
      { host: '127.0.0.1', port: 8000, inode: 2003 },
    ]);
  });

  it('ignores rows whose address width does not match the family', () => {
    expect(parseProcNetTcp(PROC_TCP6, 'ipv4')).toEqual([]);
    expect(parseProcNetTcp(PROC_TCP, 'ipv6')).toEqual([]);
  });
});

describe('parseLsofOutput', () => {
  it('returns host, port, pid and process name for loopback and wildcard listeners', () => {
    expect(parseLsofOutput(LSOF_OUTPUT)).toEqual([
      { host: '0.0.0.0', port: 3000, pid: 1234, processName: 'node' },
      { host: '::1', port: 3000, pid: 1234, processName: 'node' },
      { host: '127.0.0.1', port: 5173, pid: 5678, processName: 'vite' },
      { host: 'localhost', port: 8000, pid: 9012, processName: 'python3' },
    ]);
  });

  it('returns nothing for empty output', () => {
    expect(parseLsofOutput('')).toEqual([]);
  });
});

describe('parseNetstatListeners', () => {
  it('returns host, port and pid for loopback and wildcard listeners in any locale', () => {
    expect(parseNetstatListeners(`${NETSTAT_TCP}\r\n${NETSTAT_TCP6}`)).toEqual([
      { host: '0.0.0.0', port: 135, pid: 1024, processName: null },
      { host: '::', port: 3000, pid: 8765, processName: null },
      { host: '127.0.0.1', port: 5173, pid: 4321, processName: null },
      { host: '::1', port: 6006, pid: 2468, processName: null },
    ]);
  });

  it('parses tasklist CSV into names without .exe', () => {
    expect(parseTasklist(TASKLIST)).toEqual(
      new Map([
        [1024, 'svchost'],
        [4321, 'node'],
        [8765, 'python'],
      ]),
    );
  });
});

describe('collectListeners', () => {
  it('maps /proc listeners to their owning processes on Linux', async () => {
    const scan = await collectListeners(
      procDeps({
        files: {
          '/proc/net/tcp': PROC_TCP,
          '/proc/net/tcp6': PROC_TCP6,
          '/proc/200/comm': 'vite\n',
          '/proc/300/comm': 'node\n',
        },
        fds: { '100': ['0'], '200': ['0', '1', '2'], '300': ['5'] },
        links: {
          '/proc/100/fd/0': '/dev/null',
          '/proc/200/fd/0': '/dev/pts/1',
          '/proc/200/fd/1': 'socket:[1001]',
          '/proc/200/fd/2': 'socket:[2002]',
          '/proc/300/fd/5': 'socket:[1002]',
        },
      }),
    );
    expect(scan).toEqual({
      supported: true,
      sockets: [
        { host: '0.0.0.0', port: 3000, pid: 300, processName: 'node' },
        { host: '::', port: 4000, pid: null, processName: null },
        { host: '127.0.0.1', port: 5173, pid: 200, processName: 'vite' },
        { host: '::1', port: 6006, pid: 200, processName: 'vite' },
        { host: '127.0.0.1', port: 8000, pid: null, processName: null },
      ],
    });
  });

  it('reads /proc/net/tcp alone on a kernel without tcp6', async () => {
    const scan = await collectListeners(
      procDeps({
        files: { '/proc/net/tcp': PROC_TCP },
        fds: { '300': ['5'] },
        links: { '/proc/300/fd/5': 'socket:[1002]' },
      }),
    );
    expect(scan.supported && scan.sockets.map((socket) => socket.port)).toEqual([3000, 5173]);
  });

  it('falls back to the injected lsof runner when the /proc fd walk passes the link limit', async () => {
    const half = Math.ceil(PROC_FD_WALK_LIMIT / 2);
    const manyFds = Array.from({ length: half }, (_, index) => String(index));
    const execFile = vi.fn<ExecFileRunner>(async () => ({ stdout: LSOF_OUTPUT }));
    const scan = await collectListeners(
      procDeps(
        {
          files: { '/proc/net/tcp': PROC_TCP, '/proc/net/tcp6': `${TCP_HEADER}\n` },
          fds: { '10': manyFds, '11': manyFds, '12': manyFds },
          links: {},
        },
        execFile,
      ),
    );
    expect(execFile).toHaveBeenCalledWith('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'], {
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
    });
    expect(scan).toEqual({ supported: true, sockets: parseLsofOutput(LSOF_OUTPUT) });
  });

  it('keeps the partial /proc walk when the link limit is passed and lsof is missing', async () => {
    const manyFds = Array.from({ length: PROC_FD_WALK_LIMIT + 1 }, (_, index) => String(index));
    const scan = await collectListeners(
      procDeps({
        files: { '/proc/net/tcp': PROC_TCP, '/proc/net/tcp6': `${TCP_HEADER}\n` },
        fds: { '10': manyFds },
        links: {},
      }),
    );
    expect(scan).toEqual({
      supported: true,
      sockets: [
        { host: '0.0.0.0', port: 3000, pid: null, processName: null },
        { host: '127.0.0.1', port: 5173, pid: null, processName: null },
      ],
    });
  });

  it('uses lsof on macOS and accepts its exit code 1 when nothing listens', async () => {
    const execFile = vi.fn<ExecFileRunner>(async () => ({ stdout: LSOF_OUTPUT }));
    expect(await collectListeners({ platform: 'darwin', execFile })).toEqual({
      supported: true,
      sockets: parseLsofOutput(LSOF_OUTPUT),
    });
    const empty = await collectListeners({
      platform: 'darwin',
      execFile: async () => Promise.reject(Object.assign(new Error('exit 1'), { code: 1, stdout: '' })),
    });
    expect(empty).toEqual({ supported: true, sockets: [] });
  });

  it('asks for lsof on macOS when it is missing', async () => {
    const scan = await collectListeners({ platform: 'darwin', execFile: async () => Promise.reject(enoent()) });
    expect(scan).toEqual({ supported: false, message: 'Install lsof to list dev servers.' });
  });

  it('uses netstat and tasklist on Windows', async () => {
    const execFile = vi.fn<ExecFileRunner>(async (command, args) => {
      if (command.endsWith('tasklist.exe')) return { stdout: TASKLIST };
      return { stdout: args.includes('TCPv6') ? NETSTAT_TCP6 : NETSTAT_TCP };
    });
    const scan = await collectListeners({ platform: 'win32', execFile, env: { SystemRoot: 'C:\\Windows' } });
    expect(execFile).toHaveBeenCalledWith('C:\\Windows\\System32\\netstat.exe', ['-ano', '-p', 'TCP'], {
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
    });
    expect(scan).toEqual({
      supported: true,
      sockets: [
        { host: '0.0.0.0', port: 135, pid: 1024, processName: 'svchost' },
        { host: '::', port: 3000, pid: 8765, processName: 'python' },
        { host: '127.0.0.1', port: 5173, pid: 4321, processName: 'node' },
        { host: '::1', port: 6006, pid: 2468, processName: null },
      ],
    });
  });

  it('answers supported: false on Windows without netstat', async () => {
    const scan = await collectListeners({ platform: 'win32', execFile: async () => Promise.reject(enoent()), env: {} });
    expect(scan.supported).toBe(false);
  });

  it('answers the unsupported message on any other platform', async () => {
    expect(await collectListeners({ platform: 'aix' })).toEqual({
      supported: false,
      message: 'Dev-server discovery is not available on aix.',
    });
  });
});
