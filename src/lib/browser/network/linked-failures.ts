/**
 * Why a linked tab could not reach a destination (PAN-6047 §5.6, §5.8). Home's SOCKS servers
 * record each tunnel failure per `host:port` for 30 s; a linked tab whose load fails through the
 * proxy shows the recorded failure's message, which names the machine.
 */
import type { TunnelFailureCode } from './tunnel-protocol.js';

export type LinkedFailureCode = TunnelFailureCode | 'machine-offline' | 'machine-unreachable' | 'peer-unsupported';

export interface LinkedFailure {
  readonly code: LinkedFailureCode;
  readonly message: string;
  readonly at: number;
}

export const peerUnsupportedMessage = (label: string) =>
  `${label} runs an Overdeck version without browser tunnels. Update it with \`pan machines update\`.`;

/** The user-facing message for a failure; `ownerMessage` is the owner's own text (destination_blocked). */
export function linkedFailureMessage(
  code: LinkedFailureCode,
  context: { readonly label: string; readonly host: string; readonly port: number; readonly ownerMessage?: string },
): string {
  const { label, host, port } = context;
  switch (code) {
    case 'machine-offline':
      return `${label} is offline.`;
    case 'machine-unreachable':
      return `${label} could not be reached.`;
    case 'peer-unsupported':
      return peerUnsupportedMessage(label);
    case 'connect_refused':
      return `Nothing is listening on ${host}:${port} on ${label}.`;
    case 'dns_failed':
      return `${host} does not resolve on ${label}.`;
    case 'destination_blocked':
      return context.ownerMessage ?? `${label} does not open ${host}:${port} for the browser.`;
    default:
      return context.ownerMessage ?? `${label} could not open ${host}:${port}.`;
  }
}
