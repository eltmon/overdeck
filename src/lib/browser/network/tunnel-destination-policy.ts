// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/network/tunnels/browser-network-tunnel-destination-policy.ts @ e11a9dfb860
/**
 * The owner's destination policy for browser tunnels (PAN-6047 §5.4, D-8, D-9).
 *
 * Home names a host and port; this machine (the owner) resolves the name itself (D-8), checks
 * every address, and answers the first allowed one, which the tunnel dials by address so a second
 * lookup cannot change the destination. Refused:
 *  - cloud metadata and link-local addresses, also in their IPv4-mapped, NAT64 and 6to4 forms and
 *    as inet_aton literals (`2852039166`), and the metadata host names;
 *  - Overdeck's own listeners (D-9: `refusedForwardPorts()` plus CLIProxy and the OpenAI-compatible
 *    proxy) on loopback, unspecified addresses and every address of this machine's interfaces;
 *  - for the agents class (`privateNetwork` `loopback` or `none`), private addresses through the
 *    navigation policy's private rules (`blockReason`).
 *
 * Adaptations from Orca: the "Orca listener" set is D-9's set, read per check; the
 * `ORCA_BROWSER_TUNNEL_ALLOW_ALL_DESTINATIONS` escape hatch is dropped; the private rule is added;
 * the result is a value with the user-facing message instead of a thrown error.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

import { blockReason } from '../navigation-policy.js';
import type { TunnelPrivateNetwork } from './tunnel-protocol.js';

export const LINK_LOCAL_MESSAGE = 'This machine does not open cloud metadata or link-local addresses for the browser.';
export const PRIVATE_NETWORK_MESSAGE = 'Agents may not open private network addresses (browser.agent_access.private_network).';
export const ownListenerMessage = (port: number) => `Port ${port} is one of Overdeck's own ports on this machine.`;
export const dnsFailedMessage = (host: string) => `${host} does not resolve on this machine.`;

export type TunnelDestinationResult =
  | {
      readonly ok: true;
      readonly address: string;
      readonly family: 4 | 6;
      /**
       * The other allowed addresses of the same lookup, in its order. The tunnel tries the next one
       * when a connection fails (`localhost` → `::1` first, a server bound to 127.0.0.1), as
       * Chromium falls back. Every one passed the same checks.
       */
      readonly fallbacks?: ReadonlyArray<{ readonly address: string; readonly family: 4 | 6 }>;
    }
  | { readonly ok: false; readonly code: 'destination_blocked' | 'dns_failed'; readonly message: string };

type BlockReason = 'link_local' | 'own_listener' | 'private_network';

const MESSAGES = (port: number): Record<BlockReason, string> => ({
  link_local: LINK_LOCAL_MESSAGE,
  own_listener: ownListenerMessage(port),
  private_network: PRIVATE_NETWORK_MESSAGE,
});

// Link-local holds cloud metadata and is rarely browsed; mapped/NAT64/6to4 forms embed the same IPv4.
type BlockRule = [address: string, prefix: number, type: 'ipv4' | 'ipv6'];
const LINK_LOCAL_RULES: readonly BlockRule[] = [
  ['169.254.0.0', 16, 'ipv4'],
  ['::ffff:169.254.0.0', 112, 'ipv6'],
  ['64:ff9b::a9fe:0', 112, 'ipv6'],
  ['2002:a9fe::', 32, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['fd00:ec2::254', 128, 'ipv6'],
  ['100.100.100.200', 32, 'ipv4'],
  ['::ffff:100.100.100.200', 128, 'ipv6'],
];

const METADATA_HOSTNAMES = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal']);

// Unspecified addresses (and 0.0.0.0/8 on Linux) dial the host itself, so they count as self.
const SELF_RULES: readonly BlockRule[] = [
  ['127.0.0.0', 8, 'ipv4'],
  ['::ffff:127.0.0.0', 104, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['0.0.0.0', 8, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::ffff:0.0.0.0', 104, 'ipv6'],
];

/** inet_aton forms (`2852039166`, `0xa9.0xfe.0xa9fe`, `169.254.43518`) that isIP rejects but resolvers accept. */
export function inetAtonIPv4(host: string): string | null {
  const parts = host.split('.');
  if (parts.length > 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    const value = /^0x[0-9a-f]*$/i.test(part)
      ? Number.parseInt(part.slice(2) || '0', 16)
      : /^0[0-7]*$/.test(part)
        ? Number.parseInt(part, 8)
        : /^[1-9]\d*$/.test(part)
          ? Number(part)
          : Number.NaN;
    if (!Number.isSafeInteger(value)) return null;
    values.push(value);
  }
  const last = values.pop()!;
  if (values.some((value) => value > 255) || last >= 256 ** (4 - values.length)) return null;
  const packed = values.reduce((sum, value, index) => sum + value * 256 ** (3 - index), 0) + last;
  return [24, 16, 8, 0].map((shift) => Math.floor(packed / 2 ** shift) % 256).join('.');
}

function stripIpv6Zone(address: string): string {
  const zoneIndex = address.indexOf('%');
  return zoneIndex > 0 && address.includes(':') ? address.slice(0, zoneIndex) : address;
}

// A CONNECT authority accepts `[literal]`, so brackets must not hide a literal from the checks.
function bareAddressLiteral(host: string): string {
  const unbracketed = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return stripIpv6Zone(unbracketed);
}

function buildBlockList(rules: readonly BlockRule[]): BlockList {
  const list = new BlockList();
  for (const [address, prefix, type] of rules) list.addSubnet(address, prefix, type);
  return list;
}

let linkLocalAddresses: BlockList | null = null;
let selfAddresses: BlockList | null = null;
const OWN_ADDRESS_REFRESH_MS = 5_000;
let ownAddresses: { list: BlockList; readAt: number } | null = null;

function ownAddressList(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): BlockList {
  const list = new BlockList();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const bare = entry.address.split('%')[0]!;
      const family = isIP(bare);
      if (family !== 0) list.addAddress(bare, family === 4 ? 'ipv4' : 'ipv6');
    }
  }
  return list;
}

function readOwnAddresses(now: number, interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>): BlockList {
  if (!ownAddresses || now - ownAddresses.readAt >= OWN_ADDRESS_REFRESH_MS) {
    let list: BlockList;
    try {
      list = ownAddressList(interfaces());
    } catch {
      list = new BlockList();
    }
    ownAddresses = { list, readAt: now };
  }
  return ownAddresses.list;
}

export interface TunnelDestinationPolicyDeps {
  /** D-9's set: Overdeck's own listeners on this machine. */
  readonly refusedPorts: () => Promise<ReadonlySet<number>>;
  /** Every address a name resolves to, in resolver order. */
  readonly lookup?: (host: string) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;
  readonly interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  readonly now?: () => number;
}

const defaultLookup = async (host: string) => dnsLookup(host, { all: true, verbatim: true });

function addressBlockReason(
  address: string,
  port: number,
  refused: ReadonlySet<number>,
  privateNetwork: TunnelPrivateNetwork,
  deps: TunnelDestinationPolicyDeps,
): BlockReason | null {
  const bare = stripIpv6Zone(address);
  const family = isIP(bare);
  if (family === 0) return null;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if ((linkLocalAddresses ??= buildBlockList(LINK_LOCAL_RULES)).check(bare, type)) return 'link_local';
  if (refused.has(port)) {
    const self = (selfAddresses ??= buildBlockList(SELF_RULES)).check(bare, type);
    if (self || readOwnAddresses((deps.now ?? Date.now)(), deps.interfaces ?? networkInterfaces).check(bare, type)) return 'own_listener';
  }
  return privateBlock(bare, port, privateNetwork);
}

function privateBlock(host: string, port: number, privateNetwork: TunnelPrivateNetwork): BlockReason | null {
  if (privateNetwork === 'all') return null;
  const reason = blockReason(host, port, { trustedOrigins: [], ports: [], blockedHosts: [], privateNetwork }, { privateRules: true });
  return reason === 'private_network' ? 'private_network' : null;
}

const blocked = (reason: BlockReason, port: number): TunnelDestinationResult => ({
  ok: false,
  code: 'destination_blocked',
  message: MESSAGES(port)[reason],
});

/** Resolves and checks a tunnel destination; the answer names the address to dial. */
export async function resolveTunnelDestination(
  destination: { readonly host: string; readonly port: number; readonly privateNetwork: TunnelPrivateNetwork },
  deps: TunnelDestinationPolicyDeps,
): Promise<TunnelDestinationResult> {
  const { port, privateNetwork } = destination;
  const normalized = destination.host.toLowerCase().replace(/\.$/, '');
  if (METADATA_HOSTNAMES.has(normalized)) return blocked('link_local', port);
  const refused = await deps.refusedPorts();
  const bare = bareAddressLiteral(normalized);
  const literal = isIP(bare) !== 0 ? bare : inetAtonIPv4(normalized);
  if (literal !== null) {
    const reason = addressBlockReason(literal, port, refused, privateNetwork, deps);
    return reason ? blocked(reason, port) : { ok: true, address: literal, family: isIP(literal) === 6 ? 6 : 4 };
  }
  if (refused.has(port) && (normalized === 'localhost' || normalized.endsWith('.localhost'))) return blocked('own_listener', port);
  const nameReason = privateBlock(normalized, port, privateNetwork);
  if (nameReason) return blocked(nameReason, port);
  let addresses: ReadonlyArray<{ readonly address: string; readonly family: number }>;
  try {
    addresses = await (deps.lookup ?? defaultLookup)(normalized);
  } catch {
    return { ok: false, code: 'dns_failed', message: dnsFailedMessage(destination.host) };
  }
  let firstReason: BlockReason | null = null;
  const allowed: Array<{ readonly address: string; readonly family: 4 | 6 }> = [];
  for (const entry of addresses) {
    const reason = addressBlockReason(entry.address, port, refused, privateNetwork, deps);
    if (reason === null) {
      const address = stripIpv6Zone(entry.address);
      if (!allowed.some((candidate) => candidate.address === address)) allowed.push({ address, family: isIP(address) === 6 ? 6 : 4 });
    } else firstReason ??= reason;
  }
  const [first, ...fallbacks] = allowed;
  if (first) return { ok: true, address: first.address, family: first.family, ...(fallbacks.length > 0 ? { fallbacks } : {}) };
  return firstReason ? blocked(firstReason, port) : { ok: false, code: 'dns_failed', message: dnsFailedMessage(destination.host) };
}

/**
 * The checks for a destination dialed through an upstream proxy (WI-11): the proxy resolves the
 * name, so only what home asked for is checked (Orca re-checks resolved addresses on direct dials
 * only). Metadata names, literal addresses, `localhost` on Overdeck's ports and the private rule
 * on the name still apply.
 */
export async function checkTunnelTarget(
  destination: { readonly host: string; readonly port: number; readonly privateNetwork: TunnelPrivateNetwork },
  deps: TunnelDestinationPolicyDeps,
): Promise<{ readonly ok: true } | Extract<TunnelDestinationResult, { ok: false }>> {
  const { port, privateNetwork } = destination;
  const normalized = destination.host.toLowerCase().replace(/\.$/, '');
  if (METADATA_HOSTNAMES.has(normalized)) return blocked('link_local', port) as Extract<TunnelDestinationResult, { ok: false }>;
  const refused = await deps.refusedPorts();
  const bare = bareAddressLiteral(normalized);
  const literal = isIP(bare) !== 0 ? bare : inetAtonIPv4(normalized);
  const reason = literal !== null
    ? addressBlockReason(literal, port, refused, privateNetwork, deps)
    : refused.has(port) && (normalized === 'localhost' || normalized.endsWith('.localhost'))
      ? 'own_listener'
      : privateBlock(normalized, port, privateNetwork);
  return reason ? (blocked(reason, port) as Extract<TunnelDestinationResult, { ok: false }>) : { ok: true };
}

/** Test seam: forget the cached interface addresses. */
export function _resetOwnAddressesForTests(): void {
  ownAddresses = null;
}
