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

/** Chromium's proxy and SOCKS failures: a linked tab's tunnel could not carry the load (§5.8). */
export const LINKED_PROXY_ERROR_CODES: ReadonlySet<number> = new Set([-130, -120, -121, -111]);

const portOf = (url: URL) => (url.port ? Number(url.port) : url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80);

/**
 * What a linked tab's failed load says: the failure recorded for the URL's host and port through
 * that machine, else "<label> could not be reached.".
 */
export function linkedFailureDescription(
  host: { readonly environmentId: string; readonly label: string },
  url: string,
  failureFor: ((environmentId: string, host: string, port: number) => LinkedFailure | null) | undefined,
): string {
  const parsed = URL.parse(url);
  const hostname = parsed?.hostname.replace(/^\[|\]$/g, '') ?? '';
  const recorded = parsed && failureFor ? failureFor(host.environmentId, hostname, portOf(parsed)) : null;
  return recorded?.message ?? `${host.label} could not be reached.`;
}
