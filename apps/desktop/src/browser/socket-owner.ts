// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/LoopbackTunnel.ts @ 1773b175cbc
/**
 * PAN-6050 WI-18 (P14 D-13): whether a loopback connection to one of the desktop's listeners
 * (the preview tunnel's SOCKS listener, a forwarded port) comes from this OS user.
 *
 * Neither Chromium's SOCKS client nor a plain forwarded port can authenticate, so on Linux and
 * macOS a listener serves only clients of this OS user, and a connection whose owner cannot be
 * read is refused. Linux reads `/proc/net/tcp` and `/proc/net/tcp6`; macOS runs `lsof`
 * asynchronously. Windows and other platforms have no owner check (the docs say so).
 *
 * Adapted from t3code: plain async functions instead of Effect services.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

export interface ConnectionEnd {
  readonly address: string;
  readonly port: number;
}

const TCP_TABLES = ["/proc/net/tcp", "/proc/net/tcp6"];
const OWNER_LOOKUP_TIMEOUT_MS = 5_000;

// Rows read `sl local_address rem_address st queues timer retransmits uid ...`, with addresses
// as HEXIP:HEXPORT and IPv4 bytes in little-endian order; tcp6 holds IPv4 as ::ffff:a.b.c.d.
const procAddresses = (ip: string, port: number) => {
  const octets = ip
    .replace(/^::ffff:/i, "")
    .split(".")
    .map(Number);
  const v4 = octets
    .reverse()
    .map((octet) => octet.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const hexPort = port.toString(16).padStart(4, "0").toUpperCase();
  return [`${v4}:${hexPort}`, `0000000000000000FFFF0000${v4}:${hexPort}`];
};

/** The owner uid of the row whose local end is the client and remote end is the listener. */
export function connectionOwner(tables: ReadonlyArray<string>, client: ConnectionEnd, listener: ConnectionEnd): number | undefined {
  const clientEnds = procAddresses(client.address, client.port);
  const listenerEnds = procAddresses(listener.address, listener.port);
  for (const line of tables.flatMap((table) => table.split("\n").slice(1))) {
    const [, local, remote, , , , , uid] = line.trim().split(/\s+/);
    if (local !== undefined && remote !== undefined && clientEnds.includes(local.toUpperCase()) && listenerEnds.includes(remote.toUpperCase())) {
      return Number(uid);
    }
  }
  return undefined;
}

/**
 * The owner of the client's socket in `lsof -F un`, which prints a process as `p<pid>` and
 * `u<uid>`, then each of its sockets as `n<local>-><remote>`. Without root it lists this user's
 * processes only, so another user's client has no row.
 */
export function lsofConnectionOwner(output: string, client: ConnectionEnd, listener: ConnectionEnd): number | undefined {
  const socket = `n${client.address}:${client.port}->${listener.address}:${listener.port}`;
  let owner: number | undefined;
  for (const line of output.split("\n").map((entry) => entry.trim())) {
    if (line.startsWith("p")) owner = undefined;
    else if (line.startsWith("u")) owner = Number(line.slice(1));
    else if (line === socket) return owner;
  }
  return undefined;
}

export interface SocketOwnerDeps {
  readonly platform: NodeJS.Platform;
  /** This process's uid; undefined where the OS has none (Windows). */
  readonly uid: number | undefined;
  readonly readTable?: (path: string) => Promise<string>;
  readonly lsof?: (args: readonly string[]) => Promise<string>;
}

const defaultLsof = (args: readonly string[]) =>
  new Promise<string>((resolve) => {
    execFile("/usr/sbin/lsof", [...args], { timeout: OWNER_LOOKUP_TIMEOUT_MS }, (error, stdout) => resolve(error ? "" : stdout));
  });

/** The listener's view of one accepted socket. */
export interface AcceptedSocket {
  readonly remoteAddress?: string | undefined;
  readonly remotePort?: number | undefined;
  readonly localAddress?: string | undefined;
  readonly localPort?: number | undefined;
}

/** Whether the accepted socket's client belongs to this OS user (always true off Linux and macOS). */
export async function isOwnConnection(socket: AcceptedSocket, deps: SocketOwnerDeps): Promise<boolean> {
  if (deps.platform !== "linux" && deps.platform !== "darwin") return true;
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  if (!remoteAddress || !remotePort || !localAddress || !localPort || deps.uid === undefined) return false;
  // A dual-stack socket reports an IPv4 peer as ::ffff:a.b.c.d; the lookups print it plain.
  const plain = (address: string) => address.replace(/^::ffff:/i, "");
  const client = { address: plain(remoteAddress), port: remotePort };
  const listener = { address: plain(localAddress), port: localPort };
  if (deps.platform === "linux") {
    const read = deps.readTable ?? ((path: string) => readFile(path, "utf8"));
    const tables = await Promise.all(TCP_TABLES.map((path) => read(path).catch(() => "")));
    return connectionOwner(tables, client, listener) === deps.uid;
  }
  const output = await (deps.lsof ?? defaultLsof)(["-nP", `-iTCP@${client.address}:${client.port}`, "-F", "un"]);
  return lsofConnectionOwner(output, client, listener) === deps.uid;
}
