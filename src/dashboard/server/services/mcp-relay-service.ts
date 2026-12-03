/**
 * PAN-5492 W-15 (D-10, D-13, D-14): the process-wide MCP relay service on a primary dashboard.
 *
 * It wires the tunnel client (`src/lib/mcp/relay/tunnel-client.ts`) to the TLS ingress
 * (`tls-ingress.ts`) and the HTTP delivery door (`deliverHttpSocket`). Each decrypted
 * relay socket is tagged with `markRelaySocket` before HTTP sees it, so the remote request
 * gate admits it only to Public MCP. `net.Server` does not track these sockets, so this
 * service keeps them and destroys them on stop.
 *
 * `startMcpRelayTunnel` starts nothing unless `isPublicIngressOpen('relay')` holds
 * (`mcp.public.enabled`, `mcp.public.relay.enabled` and a valid hostname). It needs a
 * signed-in overdeck.ai account; the account is re-read for every ticket. `startAnywhere`
 * starts it on a primary dashboard and `stopAnywhere` stops it. S-E (PAN-5494) calls
 * `restartMcpRelayTunnel` after a config write and reads `getMcpRelayTunnelStatus`; S-D
 * (PAN-5493) fills `relayCertificateSlot`.
 *
 * Logs carry the state and an error code only: never a ticket, a token or key material.
 */
import type { Duplex } from 'node:stream';
import type tls from 'node:tls';

import { getMcpRelayTicket, type McpRelayTicketResult } from '../../../lib/account/client.js';
import { readAccount, type AccountRecord } from '../../../lib/account/store.js';
import { isPublicIngressOpen, publicMcpRelayHostname } from '../../../lib/mcp/public-mcp.js';
import { acceptRelayStream, createRelayCertificateSlot } from '../../../lib/mcp/relay/tls-ingress.js';
import {
  defaultRelaySocketFactories,
  RelayTunnelClient,
  resolveRelayControlUrl,
  type RelayTunnelDeps,
  type RelayTunnelState,
} from '../../../lib/mcp/relay/tunnel-client.js';
import { deliverHttpSocket } from '../channel-listener.js';
import { markRelaySocket } from '../public-ingress.js';

/** The process-wide certificate slot. S-D sets the serving and challenge contexts. */
export const relayCertificateSlot = createRelayCertificateSlot();

export interface McpRelayTunnelStatus {
  state: RelayTunnelState;
  error: { code: string; message: string } | null;
  hostname: string | null;
  hasCertificate: boolean;
}

/** Test seams only; production passes nothing. */
export interface McpRelayServiceDeps {
  readAccount: () => Promise<AccountRecord | null>;
  fetchTicket: (baseUrl: string, deviceToken: string) => Promise<McpRelayTicketResult>;
  connect: RelayTunnelDeps['connect'];
  openStream: RelayTunnelDeps['openStream'];
  deliverHttpSocket: (socket: Duplex) => boolean;
  env: NodeJS.ProcessEnv;
  random: () => number;
}

const MESSAGES = {
  signed_out: 'Sign in to overdeck.ai to publish Public MCP through the relay.',
  account_unreadable: 'The overdeck.ai account file could not be read. Sign in again.',
  bad_relay_url: 'OVERDECK_MCP_RELAY_URL must be a wss:// URL with no path (ws:// only for a loopback host).',
} as const;

let client: RelayTunnelClient | null = null;
/** The state when no client runs: off, or an error found before one could start. */
let idle: Pick<McpRelayTunnelStatus, 'state' | 'error'> = { state: 'off', error: null };
let lastDeps: Partial<McpRelayServiceDeps> = {};
/** Bumped by every start and stop, so a start whose account read was overtaken changes nothing. */
let generation = 0;
let lastLogged = '';
const delivered = new Set<tls.TLSSocket>();

function logState(state: RelayTunnelState, code: string | null): void {
  const line = code ? `state=${state} code=${code}` : `state=${state}`;
  if (line === lastLogged) return;
  lastLogged = line;
  console.warn(`[mcp-relay] ${line}`);
}

function setIdle(state: RelayTunnelState, code: keyof typeof MESSAGES | null): void {
  idle = { state, error: code ? { code, message: MESSAGES[code] } : null };
  logState(state, code);
}

export function getMcpRelayTunnelStatus(): McpRelayTunnelStatus {
  const base = client ? client.status() : { ...idle, error: idle.error ? { ...idle.error } : null };
  return {
    state: base.state,
    error: base.error,
    hostname: publicMcpRelayHostname(),
    hasCertificate: relayCertificateSlot.serving() !== null,
  };
}

export async function startMcpRelayTunnel(deps: Partial<McpRelayServiceDeps> = {}): Promise<void> {
  if (client) return;
  const started = ++generation;
  lastDeps = deps;
  if (!isPublicIngressOpen('relay')) {
    setIdle('off', null);
    return;
  }
  // isPublicIngressOpen('relay') holds only with a valid hostname.
  const hostname = publicMcpRelayHostname() ?? '';
  const control = resolveRelayControlUrl(deps.env ?? process.env);
  if (!control.ok) {
    setIdle('error', 'bad_relay_url');
    return;
  }
  const read = deps.readAccount ?? readAccount;
  let account: AccountRecord | null;
  try {
    account = await read();
  } catch {
    if (started === generation) setIdle('error', 'account_unreadable');
    return;
  }
  if (started !== generation || client) return;
  if (account === null) {
    setIdle('error', 'signed_out');
    return;
  }

  const fetchTicket = deps.fetchTicket ?? ((baseUrl: string, token: string) => getMcpRelayTicket(baseUrl, token));
  const send = deps.deliverHttpSocket ?? deliverHttpSocket;
  const deliver = (socket: tls.TLSSocket, clientIp: string): void => {
    markRelaySocket(socket, { clientIp });
    delivered.add(socket);
    socket.once('close', () => delivered.delete(socket));
    if (!send(socket)) socket.destroy();
  };
  const factories = deps.connect && deps.openStream
    ? { connect: deps.connect, openStream: deps.openStream }
    : defaultRelaySocketFactories();

  client = new RelayTunnelClient({
    controlUrl: control.url,
    hostname,
    // The account is re-read for every ticket, so a sign-out or a new token takes effect.
    fetchTicket: async () => {
      const current = await read();
      if (current === null) return { ok: false, kind: 'unauthorized', error: 'signed_out' };
      return fetchTicket(current.baseUrl, current.accessToken);
    },
    ...factories,
    onStream: (stream, open) => acceptRelayStream(stream, open, { hostname, certs: relayCertificateSlot, deliver }),
    onStatus: (status) => logState(status.state, status.error?.code ?? null),
    random: deps.random,
  });
  client.start();
}

export function stopMcpRelayTunnel(): void {
  generation += 1;
  client?.stop();
  client = null;
  for (const socket of delivered) socket.destroy();
  delivered.clear();
  setIdle('off', null);
}

/** Stop, then start with the current config. S-E calls it after writing `mcp.public.relay`. */
export function restartMcpRelayTunnel(): Promise<void> {
  stopMcpRelayTunnel();
  return startMcpRelayTunnel(lastDeps);
}
