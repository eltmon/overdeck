/**
 * Where a paired phone's tunnel may go (PAN-6051 D-11, NFR-2): only this machine's own loopback.
 *
 * "Open on this device" loads a dev server that listens on the machine's `localhost` in a native
 * WebView on the phone. The phone's tunnel (`/ws/browser-device-tunnel`) runs the browser tunnel's
 * destination policy with `privateNetwork: 'all'`, whatever the frame says, so link-local and
 * metadata addresses and Overdeck's own listeners are still refused; then it keeps only loopback
 * addresses (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`). A destination with none left is
 * `destination_blocked`: the phone never reaches the machine's LAN, the internet through the
 * machine, or a third machine.
 */
import { BlockList, isIP } from 'node:net';

import {
  resolveTunnelDestination,
  type TunnelDestinationPolicyDeps,
  type TunnelDestinationResult,
} from './tunnel-destination-policy.js';

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
loopback.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

/** True for an IPv4 or IPv6 loopback address (an IPv4-mapped `::ffff:127.x.y.z` included). */
export function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return loopback.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** The message a phone shows when it asks for anything but this machine's loopback. */
export const deviceTunnelBlockedMessage = (machineLabel: string): string =>
  `Open on this device reaches only programs on ${machineLabel}'s own loopback (localhost).`;

/** Resolves and checks a phone's destination; the answer names a loopback address to dial. */
export async function resolveDeviceTunnelDestination(
  destination: { readonly host: string; readonly port: number },
  deps: TunnelDestinationPolicyDeps & { readonly machineLabel: () => Promise<string> },
): Promise<TunnelDestinationResult> {
  const resolved = await resolveTunnelDestination({ host: destination.host, port: destination.port, privateNetwork: 'all' }, deps);
  if (!resolved.ok) return resolved;
  const [first, ...fallbacks] = [{ address: resolved.address, family: resolved.family }, ...(resolved.fallbacks ?? [])].filter((candidate) =>
    isLoopbackAddress(candidate.address),
  );
  if (!first) return { ok: false, code: 'destination_blocked', message: deviceTunnelBlockedMessage(await deps.machineLabel()) };
  return { ok: true, address: first.address, family: first.family, ...(fallbacks.length > 0 ? { fallbacks } : {}) };
}
