/**
 * PAN-5754 D-10 (FR-9, NFR-1): isolated process trees are not trusted local callers.
 *
 * Claude Code's sandbox proxy forwards to host loopback and CIDR denies do not work, so the
 * network layer cannot keep an isolated agent off the dashboard port. Instead, for a loopback
 * request that carries no credential, the dashboard asks which process owns the client end of
 * the TCP connection: it finds the connection's inode in /proc/net/tcp{,6}, walks the process
 * trees of the live registered isolation roots (`readLiveRoots`), and looks for an fd linked
 * to `socket:[<inode>]`. A connection owned by an isolated tree is marked on its socket, and
 * `localPeerKind` then answers null: no trusted local caller, no session mint.
 *
 * The answer is computed once per connection and cached on the socket. It comes from one scan
 * (`scanIsolatedSockets`, PAN-6136) that collects the socket inodes every live tree holds; the
 * scan is shared by every connection that asks while it is scheduled, with at most one scan
 * running and one queued, and no connection reuses a scan that started before it asked, so a
 * negative verdict always comes from a scan newer than the connection. The scan's fd reads are
 * bounded (`PROC_SCAN_CONCURRENCY` in `roots.ts`). With no live roots the rule does nothing
 * beyond listing the roots directory; without /proc/net/tcp (macOS) it is off.
 * The peer-rule-free surfaces (`PEER_RULE_FREE_SURFACES`, PAN-6136: the health probe, the
 * environment probe and the GitHub webhook) make no peer-trust decision, so the gate does not
 * resolve the rule for them and records no verdict on their socket.
 * Async file I/O only.
 */
import { isIP, SocketAddress } from 'node:net';
import { join } from 'node:path';

import { descendantPids, readLiveRoots, realProcFs, socketInodesHeldBy, type ProcFs } from '../../lib/agent-isolation/roots.js';
import { gatePathnameCased } from './route-scopes.js';

export interface PeerSocket {
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
}

/**
 * Routes whose handler checks a non-dashboard secret (D-10): the peer rule is skipped for them,
 * so the PTY supervisor inside an isolated tree keeps recording lifecycle with its own token.
 */
export const ISOLATED_PEER_SELF_AUTH_ROUTES: ReadonlyArray<{ method: string; path: RegExp; header: string }> = [
  { method: 'POST', path: /^\/api\/agents\/[^/]+\/lifecycle$/, header: 'x-overdeck-pty-token' },
];

export function isIsolatedPeerSelfAuthRoute(method: string, pathname: string, headers: Record<string, string | string[] | undefined>): boolean {
  return ISOLATED_PEER_SELF_AUTH_ROUTES.some((route) => route.method === method && route.path.test(pathname) && headers[route.header] !== undefined);
}

/**
 * PAN-6136 D-3: the `REMOTE_GATE_ALLOWLIST` entries whose handlers make no peer-trust decision, so the peer
 * rule is not resolved for them. The session mint and the pairing exchange read the mark and stay out.
 */
export const PEER_RULE_FREE_SURFACES: ReadonlySet<string> = new Set([
  'GET /api/health',
  'GET /api/environment',
  'POST /api/webhooks/github',
]);

/** True when `METHOD url` is a peer-rule-free surface, matched on the gate's cased path (D-4). */
export function isPeerRuleFreeSurface(method: string, url: string): boolean {
  const path = gatePathnameCased(url);
  return path !== null && PEER_RULE_FREE_SURFACES.has(`${method} ${path}`);
}

/**
 * One spelling per address (PAN-7048): IPv6 as Node prints a peer (zero runs as `::`), without its
 * zone (`%eth0`), and an IPv4-mapped address as IPv4. A string that is no address comes back unchanged.
 */
export function canonicalIp(address: string): string {
  // SocketAddress throws for anything but IPv6 here.
  const ip = isIP(address) === 6 ? new SocketAddress({ address, family: 'ipv6' }).address : address;
  return ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice('::ffff:'.length) : ip;
}

/** A /proc/net/tcp address (`0100007F:1F90`, or 32 hex digits for tcp6) as `ip`/`port`. */
export function parseProcAddress(hex: string): { ip: string; port: number } | null {
  const [ipHex, portHex] = hex.split(':');
  if (!ipHex || !portHex) return null;
  const port = Number.parseInt(portHex, 16);
  const words = ipHex.match(/.{8}/g);
  if (!words || (words.length !== 1 && words.length !== 4)) return null;
  // Each 32-bit word is in host (little-endian) byte order.
  const bytes = words.flatMap((word) => (word.match(/../g) ?? []).reverse().map((byte) => Number.parseInt(byte, 16)));
  if (bytes.length === 4) return { ip: bytes.join('.'), port };
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) return { ip: bytes.slice(12).join('.'), port };
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return { ip: '::1', port };
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) groups.push(((bytes[index]! << 8) | bytes[index + 1]!).toString(16));
  return { ip: canonicalIp(groups.join(':')), port };
}

/**
 * The inode of the TCP connection whose local end is the client and remote end the server, or null.
 *
 * Docker's address translation can rewrite the source of a connection from this machine to one of its
 * bridge addresses, so the server sees another own address than the client's table entry has (PAN-7023).
 * The port stays, so without an exact match the entry with both ports and the server's address counts.
 */
export async function findConnectionInode(socket: PeerSocket, fs: ProcFs = realProcFs): Promise<string | null> {
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  if (!remoteAddress || !remotePort || !localAddress || !localPort) return null;
  const client = canonicalIp(remoteAddress);
  const server = canonicalIp(localAddress);
  let readAny = false;
  let translated: string | null = null;
  for (const table of ['tcp', 'tcp6']) {
    let text: string;
    try {
      text = await fs.readFile(join(fs.procRoot, 'net', table));
      readAny = true;
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 10) continue;
      const local = parseProcAddress(columns[1]!);
      const remote = parseProcAddress(columns[2]!);
      if (local?.port !== remotePort || remote?.ip !== server || remote.port !== localPort) continue;
      if (local.ip === client) return columns[9]!;
      translated ??= columns[9]!;
    }
  }
  // No table could be read: the connection's owner is unknown, which must not read as "not isolated".
  if (!readAny) throw new Error('cannot read /proc/net/tcp or /proc/net/tcp6');
  return translated;
}

export interface IsolatedSocketScan {
  /** Live isolation roots at scan time; 0 means the rule has nothing to check. */
  rootCount: number;
  /** Socket inodes held by any process in a live root's tree. */
  inodes: ReadonlySet<string>;
}

/** One scan of every live isolated tree (PAN-6136 D-9). With no live roots, no /proc path is read. */
export async function scanIsolatedSockets(fs: ProcFs = realProcFs): Promise<IsolatedSocketScan> {
  const roots = await readLiveRoots(fs);
  if (roots.length === 0) return { rootCount: 0, inodes: new Set() };
  const pids = await descendantPids(roots.map((root) => root.pid), fs);
  return { rootCount: roots.length, inodes: await socketInodesHeldBy(pids, fs) };
}

export interface IsolatedSocketScanner {
  /** A scan whose first read happens after this call (D-6), shared with every caller that may use it. */
  fresh(): Promise<IsolatedSocketScan>;
}

/**
 * PAN-6136 D-6: at most one scan running and one queued; a caller never gets a scan that started before
 * it asked. A failed scan rejects only its own callers; the next call schedules a new one (D-10).
 */
export function createIsolatedSocketScanner(scan: () => Promise<IsolatedSocketScan>): IsolatedSocketScanner {
  interface Run { started: boolean; promise: Promise<IsolatedSocketScan> }
  let running: Run | null = null; // scheduled or started
  let queued: Run | null = null; // waits for `running` to settle; never started
  const schedule = (after: Promise<unknown>): Run => {
    const run: Run = { started: false, promise: Promise.resolve({ rootCount: 0, inodes: new Set<string>() }) };
    run.promise = after.then(() => {
      if (queued === run) queued = null;
      running = run;
      // Set in the same callback that calls scan(): a caller that saw `started === false` precedes its first read.
      run.started = true;
      return scan();
    }).finally(() => {
      // The queued run replaces `running` only after this settles, so this never clears a newer run.
      if (running === run) running = null;
    });
    return run;
  };
  return {
    fresh() {
      if (queued) return queued.promise;
      if (running && !running.started) return running.promise;
      if (running) {
        queued = schedule(running.promise.then(() => undefined, () => undefined));
        return queued.promise;
      }
      running = schedule(Promise.resolve());
      return running.promise;
    },
  };
}

const scanners = new WeakMap<ProcFs, IsolatedSocketScanner>();

/** The scanner for one ProcFs (D-11): `realProcFs` shares one; each fake gets its own. */
export function isolatedSocketScannerFor(fs: ProcFs): IsolatedSocketScanner {
  let scanner = scanners.get(fs);
  if (!scanner) {
    scanner = createIsolatedSocketScanner(() => scanIsolatedSockets(fs));
    scanners.set(fs, scanner);
  }
  return scanner;
}

/** True when the connection's client end belongs to a live isolated process tree, judged by a fresh scan (D-6). */
export async function resolveIsolatedPeer(socket: PeerSocket, fs: ProcFs = realProcFs): Promise<boolean> {
  // fresh() runs before the first await, so the scan it returns starts after this call.
  const scan = await isolatedSocketScannerFor(fs).fresh();
  if (scan.rootCount === 0) return false;
  const inode = await findConnectionInode(socket, fs);
  if (inode === null || inode === '0') return false;
  return scan.inodes.has(inode);
}

const pending = new WeakMap<object, Promise<boolean>>();
const settled = new WeakMap<object, boolean>();

/** Resolve (once per socket) and record whether `socket` belongs to an isolated tree. */
export function markIsolatedPeer(socket: object & PeerSocket, fs: ProcFs = realProcFs): Promise<boolean> {
  let verdict = pending.get(socket);
  if (verdict === undefined) {
    // A lookup that fails counts as isolated: the connection then needs a credential.
    verdict = resolveIsolatedPeer(socket, fs).catch((error: unknown) => {
      console.warn(`[isolated-peer] peer lookup failed; treating the connection as isolated: ${(error as Error).message}`);
      return true;
    }).then((isolated) => {
      settled.set(socket, isolated);
      return isolated;
    });
    pending.set(socket, verdict);
  }
  return verdict;
}

/** PAN-7023: record that `socket` is an isolated agent's, for a connection on the agent socket. */
export function markSocketIsolated(socket: object): void {
  settled.set(socket, true);
}

/** True when `socket` was resolved as owned by an isolated process tree. */
export function isSocketMarkedIsolated(socket: unknown): boolean {
  return typeof socket === 'object' && socket !== null && settled.get(socket) === true;
}
