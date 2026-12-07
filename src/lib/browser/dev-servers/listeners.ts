// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/PortScanner.ts @ aca353f2bb4
// upstream: apps/server/src/process/windowsTcpListeners.ts @ aca353f2bb4
/**
 * Listener scan for dev-server discovery (PAN-6047 WI-1, PRD §5.1, T3-4).
 *
 * Lists the TCP sockets that listen on a loopback or wildcard address, with the process that
 * holds each one. Linux reads `/proc/net/tcp` and `/proc/net/tcp6` and maps socket inodes to
 * pids by walking `/proc/<pid>/fd`; the walk stops after {@link PROC_FD_WALK_LIMIT} links and then
 * falls back to `lsof`. macOS runs `lsof`; Windows runs `netstat -ano` and `tasklist`. Any other
 * platform answers `supported: false`.
 *
 * Every command runs through promisified `execFile` (never `execSync`: this module is reachable
 * from the dashboard server). All I/O is injectable through {@link ListenerDeps} for tests.
 */
import { execFile as execFileCallback } from 'node:child_process';
import { readdir as fsReaddir, readFile as fsReadFile, readlink as fsReadlink } from 'node:fs/promises';
import { promisify } from 'node:util';

export interface ListeningSocket {
  readonly host: string;
  readonly port: number;
  readonly pid: number | null;
  readonly processName: string | null;
}

export type ListenerScan =
  | { readonly supported: true; readonly sockets: ReadonlyArray<ListeningSocket> }
  | { readonly supported: false; readonly message: string };

export interface ExecFileOptions {
  readonly timeout: number;
  readonly maxBuffer: number;
}

export type ExecFileRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options: ExecFileOptions,
) => Promise<{ readonly stdout: string }>;

export interface ListenerDeps {
  readonly platform?: NodeJS.Platform;
  readonly readFile?: (path: string) => Promise<string>;
  readonly readdir?: (path: string) => Promise<ReadonlyArray<string>>;
  readonly readlink?: (path: string) => Promise<string>;
  /** Rejects like `child_process.execFile`: `code: 'ENOENT'` when missing, a numeric `code` on a nonzero exit. */
  readonly execFile?: ExecFileRunner;
  readonly env?: NodeJS.ProcessEnv;
}

export const PROC_TCP_LISTEN = '0A';
export const PROC_FD_WALK_LIMIT = 50_000;
const COMMAND_TIMEOUT_MS = 5_000;
const COMMAND_MAX_BUFFER = 8 * 1024 * 1024;
const FD_READLINK_CONCURRENCY = 16;
const LSOF_ARGS = ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'] as const;

export const LSOF_LOCAL_HOST_TOKENS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '*',
  '[::]',
  '[::1]',
]);

const INSTALL_LSOF_MESSAGE = 'Install lsof to list dev servers.';
const NETSTAT_MISSING_MESSAGE = 'Dev-server discovery needs netstat, which was not found.';

export function unsupportedPlatformMessage(platform: string): string {
  return `Dev-server discovery is not available on ${platform}.`;
}

// ─── /proc/net/tcp ──────────────────────────────────────────────────────────

/** Each 32-bit word of the hex address is little-endian. */
const procIpv4Host = (hex: string): string | null => {
  if (hex === '00000000') return '0.0.0.0';
  if (hex === '0100007F') return '127.0.0.1';
  return null;
};

const procIpv6Host = (hex: string): string | null => {
  if (hex === '0'.repeat(32)) return '::';
  if (hex === `${'0'.repeat(24)}01000000`) return '::1';
  // IPv4-mapped IPv6 (::ffff:a.b.c.d): the last word is the IPv4 address.
  if (hex.startsWith(`${'0'.repeat(16)}FFFF0000`)) return procIpv4Host(hex.slice(24));
  return null;
};

/** Loopback and wildcard listeners in one `/proc/net/tcp` or `/proc/net/tcp6` table. */
export function parseProcNetTcp(
  raw: string,
  family: 'ipv4' | 'ipv6',
): ReadonlyArray<{ host: string; port: number; inode: number }> {
  const listeners: Array<{ host: string; port: number; inode: number }> = [];
  for (const line of raw.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    const [address, portHex] = fields[1]?.split(':') ?? [];
    if (fields[3] !== PROC_TCP_LISTEN || !address || !portHex) continue;
    const upper = address.toUpperCase();
    const host =
      family === 'ipv4'
        ? upper.length === 8
          ? procIpv4Host(upper)
          : null
        : upper.length === 32
          ? procIpv6Host(upper)
          : null;
    if (host === null) continue;
    const port = Number.parseInt(portHex, 16);
    const inode = Number(fields[9]);
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) continue;
    if (!Number.isInteger(inode) || inode < 0) continue;
    listeners.push({ host, port, inode });
  }
  return listeners;
}

// ─── lsof ───────────────────────────────────────────────────────────────────

const normalizeHost = (host: string): string => {
  if (host === '*') return '0.0.0.0';
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
};

const parseLsofName = (name: string): { host: string; port: number } | null => {
  const trimmed = name.split(' ', 1)[0]?.trim() ?? '';
  if (trimmed.length === 0) return null;
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon < 0) return null;
  const hostPart = trimmed.slice(0, lastColon);
  const portPart = trimmed.slice(lastColon + 1);
  if (!LSOF_LOCAL_HOST_TOKENS.has(hostPart)) return null;
  const port = Number.parseInt(portPart, 10);
  if (!Number.isFinite(port) || port <= 0 || port >= 65536) return null;
  return { host: normalizeHost(hostPart), port };
};

/** Loopback and wildcard listeners in `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output. */
export function parseLsofOutput(raw: string): ReadonlyArray<ListeningSocket> {
  const sockets: ListeningSocket[] = [];
  let pid: number | null = null;
  let processName: string | null = null;
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    const tag = line.charAt(0);
    const value = line.slice(1);
    if (tag === 'p') {
      const parsed = Number.parseInt(value, 10);
      pid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      processName = null;
      continue;
    }
    if (tag === 'c') {
      processName = value.trim() || null;
      continue;
    }
    if (tag === 'n') {
      const parsed = parseLsofName(value);
      if (parsed !== null) sockets.push({ ...parsed, pid, processName });
    }
  }
  return dedupeSockets(sockets);
}

// ─── netstat / tasklist (Windows) ───────────────────────────────────────────

const parseNetstatListenerLine = (line: string): { host: string; port: number; pid: number | null } | null => {
  // Foreign port `:0` identifies a listening TCP socket regardless of Windows locale.
  const fields = line.trim().split(/\s+/);
  if (fields.length < 4 || fields[0]?.toUpperCase() !== 'TCP') return null;
  const localEndpoint = fields[1] ?? '';
  const foreignEndpoint = fields[2] ?? '';
  if (!foreignEndpoint.endsWith(':0')) return null;
  const lastColon = localEndpoint.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const host = localEndpoint.slice(0, lastColon);
  if (!LSOF_LOCAL_HOST_TOKENS.has(host) && host !== '::') return null;
  const port = Number(localEndpoint.slice(lastColon + 1));
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  const pid = Number(fields.at(-1));
  return { host: normalizeHost(host), port, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
};

/** Loopback and wildcard listeners in `netstat -ano -p TCP` (or `-p TCPv6`) output. */
export function parseNetstatListeners(raw: string): ReadonlyArray<ListeningSocket> {
  const sockets = raw.split(/\r?\n/g).flatMap((line) => {
    const listener = parseNetstatListenerLine(line);
    return listener === null ? [] : [{ ...listener, processName: null }];
  });
  return dedupeSockets(sockets);
}

/** Process names by pid in `tasklist /FO CSV /NH` output, without the `.exe` suffix. */
export function parseTasklist(raw: string): ReadonlyMap<number, string> {
  const names = new Map<number, string>();
  for (const line of raw.split(/\r?\n/g)) {
    const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (!match) continue;
    const name = match[1]!.replace(/\.exe$/i, '');
    if (name) names.set(Number(match[2]), name);
  }
  return names;
}

// ─── collector ──────────────────────────────────────────────────────────────

const dedupeSockets = (sockets: ReadonlyArray<ListeningSocket>): ReadonlyArray<ListeningSocket> => {
  const seen = new Map<string, ListeningSocket>();
  for (const socket of sockets) {
    const key = `${socket.host}|${socket.port}|${socket.pid ?? ''}`;
    if (!seen.has(key)) seen.set(key, socket);
  }
  return [...seen.values()].toSorted(
    (left, right) => left.port - right.port || (left.host < right.host ? -1 : left.host > right.host ? 1 : 0),
  );
};

const defaultExecFile: ExecFileRunner = async (command, args, options) => {
  const { stdout } = await promisify(execFileCallback)(command, [...args], {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    encoding: 'utf8',
    windowsHide: true,
  });
  return { stdout };
};

interface ResolvedDeps {
  readonly platform: NodeJS.Platform;
  readonly readFile: (path: string) => Promise<string>;
  readonly readdir: (path: string) => Promise<ReadonlyArray<string>>;
  readonly readlink: (path: string) => Promise<string>;
  readonly execFile: ExecFileRunner;
  readonly env: NodeJS.ProcessEnv;
}

const resolveDeps = (deps: ListenerDeps): ResolvedDeps => ({
  platform: deps.platform ?? process.platform,
  readFile: deps.readFile ?? ((path) => fsReadFile(path, 'utf8')),
  readdir: deps.readdir ?? ((path) => fsReaddir(path)),
  readlink: deps.readlink ?? ((path) => fsReadlink(path)),
  execFile: deps.execFile ?? defaultExecFile,
  env: deps.env ?? process.env,
});

const errorCode = (cause: unknown): unknown =>
  typeof cause === 'object' && cause !== null && 'code' in cause ? (cause as { code: unknown }).code : undefined;

type CommandResult = { readonly kind: 'ok'; readonly stdout: string } | { readonly kind: 'missing' } | { readonly kind: 'failed' };

/**
 * Runs one command. A nonzero exit still yields its stdout: `lsof` exits 1 when nothing listens.
 * A missing command, a timeout or an overfull buffer are not output.
 */
const runCommand = async (
  deps: ResolvedDeps,
  command: string,
  args: ReadonlyArray<string>,
): Promise<CommandResult> => {
  try {
    const { stdout } = await deps.execFile(command, args, {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_MAX_BUFFER,
    });
    return { kind: 'ok', stdout };
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ENOENT') return { kind: 'missing' };
    const killed = typeof cause === 'object' && cause !== null && (cause as { killed?: unknown }).killed === true;
    const stdout = typeof cause === 'object' && cause !== null ? (cause as { stdout?: unknown }).stdout : undefined;
    if (typeof code === 'number' && !killed && typeof stdout === 'string') return { kind: 'ok', stdout };
    return { kind: 'failed' };
  }
};

const runLsof = async (deps: ResolvedDeps): Promise<CommandResult> => runCommand(deps, 'lsof', LSOF_ARGS);

const readProcTable = async (deps: ResolvedDeps, path: string): Promise<string | null | undefined> => {
  try {
    return await deps.readFile(path);
  } catch (cause) {
    // Kernels without IPv6 omit tcp6; any other error makes the table unusable.
    return errorCode(cause) === 'ENOENT' ? null : undefined;
  }
};

const PROC_TABLE_HEADER = /^\s*sl\s+local_address\s+(?:rem|remote)_address\s+st\s/;

interface SocketOwnerWalk {
  readonly owners: ReadonlyMap<number, { pid: number; processName: string | null }>;
  /** The walk stopped at {@link PROC_FD_WALK_LIMIT} before it found every inode. */
  readonly truncated: boolean;
}

const findSocketOwners = async (deps: ResolvedDeps, inodes: ReadonlySet<number>): Promise<SocketOwnerWalk | null> => {
  const owners = new Map<number, { pid: number; processName: string | null }>();
  let entries: ReadonlyArray<string>;
  try {
    entries = await deps.readdir('/proc');
  } catch {
    return null;
  }
  let budget = PROC_FD_WALK_LIMIT;
  for (const pidText of entries.filter((entry) => /^\d+$/.test(entry))) {
    if (owners.size === inodes.size || budget <= 0) break;
    const fds = await deps.readdir(`/proc/${pidText}/fd`).catch((): ReadonlyArray<string> => []);
    const walked = fds.slice(0, budget);
    budget -= walked.length;
    const links: string[] = [];
    for (let start = 0; start < walked.length; start += FD_READLINK_CONCURRENCY) {
      const chunk = walked.slice(start, start + FD_READLINK_CONCURRENCY);
      links.push(
        ...(await Promise.all(
          chunk.map((fd) => deps.readlink(`/proc/${pidText}/fd/${fd}`).catch(() => '')),
        )),
      );
    }
    const matched = links
      .flatMap((link) => {
        const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
        return inode === undefined ? [] : [Number(inode)];
      })
      .filter((inode) => inodes.has(inode) && !owners.has(inode));
    if (matched.length === 0) continue;
    const processName = await deps
      .readFile(`/proc/${pidText}/comm`)
      .then((name) => name.trim() || null)
      .catch(() => null);
    for (const inode of matched) owners.set(inode, { pid: Number(pidText), processName });
  }
  return { owners, truncated: budget <= 0 && owners.size < inodes.size };
};

const collectLinux = async (deps: ResolvedDeps): Promise<ListenerScan> => {
  const [tcp4, tcp6] = await Promise.all([
    readProcTable(deps, '/proc/net/tcp'),
    readProcTable(deps, '/proc/net/tcp6'),
  ]);
  const tablesUsable =
    tcp4 !== undefined &&
    tcp6 !== undefined &&
    (tcp4 !== null || tcp6 !== null) &&
    [tcp4, tcp6].every((table) => table === null || PROC_TABLE_HEADER.test(table));
  if (tablesUsable) {
    const listeners = [
      ...(tcp4 === null ? [] : parseProcNetTcp(tcp4, 'ipv4')),
      ...(tcp6 === null ? [] : parseProcNetTcp(tcp6, 'ipv6')),
    ];
    const walk =
      listeners.length === 0
        ? { owners: new Map(), truncated: false }
        : await findSocketOwners(deps, new Set(listeners.map((listener) => listener.inode)));
    if (walk !== null) {
      const fromProc: ListenerScan = {
        supported: true,
        sockets: dedupeSockets(
          listeners.map(({ host, port, inode }) => {
            const owner = walk.owners.get(inode);
            return { host, port, pid: owner?.pid ?? null, processName: owner?.processName ?? null };
          }),
        ),
      };
      if (!walk.truncated) return fromProc;
      // A cut-short walk misses owners; lsof sees them all. Without lsof the partial walk stands.
      const lsof = await runLsof(deps);
      return lsof.kind === 'ok' ? { supported: true, sockets: parseLsofOutput(lsof.stdout) } : fromProc;
    }
  }
  const lsof = await runLsof(deps);
  if (lsof.kind === 'ok') return { supported: true, sockets: parseLsofOutput(lsof.stdout) };
  if (lsof.kind === 'missing') return { supported: false, message: INSTALL_LSOF_MESSAGE };
  return { supported: true, sockets: [] };
};

const collectDarwin = async (deps: ResolvedDeps): Promise<ListenerScan> => {
  const lsof = await runLsof(deps);
  if (lsof.kind === 'ok') return { supported: true, sockets: parseLsofOutput(lsof.stdout) };
  if (lsof.kind === 'missing') return { supported: false, message: INSTALL_LSOF_MESSAGE };
  return { supported: true, sockets: [] };
};

const windowsSystem32Path = (env: NodeJS.ProcessEnv, executable: string): string =>
  `${env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows'}\\System32\\${executable}`;

const collectWindows = async (deps: ResolvedDeps): Promise<ListenerScan> => {
  const netstat = windowsSystem32Path(deps.env, 'netstat.exe');
  const [tcp4, tcp6] = await Promise.all([
    runCommand(deps, netstat, ['-ano', '-p', 'TCP']),
    runCommand(deps, netstat, ['-ano', '-p', 'TCPv6']),
  ]);
  if (tcp4.kind === 'missing' || tcp6.kind === 'missing') return { supported: false, message: NETSTAT_MISSING_MESSAGE };
  // One failed query leaves a partial snapshot that could hide another process sharing a port.
  if (tcp4.kind !== 'ok' || tcp6.kind !== 'ok') return { supported: true, sockets: [] };
  const sockets = parseNetstatListeners(`${tcp4.stdout}\n${tcp6.stdout}`);
  if (sockets.every((socket) => socket.pid === null)) return { supported: true, sockets };
  const tasklist = await runCommand(deps, windowsSystem32Path(deps.env, 'tasklist.exe'), ['/FO', 'CSV', '/NH']);
  const names = tasklist.kind === 'ok' ? parseTasklist(tasklist.stdout) : new Map<number, string>();
  return {
    supported: true,
    sockets: sockets.map((socket) =>
      socket.pid === null ? socket : { ...socket, processName: names.get(socket.pid) ?? null },
    ),
  };
};

/** Lists this machine's loopback and wildcard TCP listeners. */
export async function collectListeners(deps: ListenerDeps = {}): Promise<ListenerScan> {
  const resolved = resolveDeps(deps);
  switch (resolved.platform) {
    case 'linux':
      return collectLinux(resolved);
    case 'darwin':
      return collectDarwin(resolved);
    case 'win32':
      return collectWindows(resolved);
    default:
      return { supported: false, message: unsupportedPlatformMessage(resolved.platform) };
  }
}
