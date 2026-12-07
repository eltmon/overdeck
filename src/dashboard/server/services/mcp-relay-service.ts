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
 * `applyMcpRelayConfig` after a config write (never a bare start, which would drop the
 * certificate factory) and reads `getMcpRelayTunnelStatus` and `getMcpRelayCertificateStatus`.
 * S-D (PAN-5493) fills `relayCertificateSlot` through the certificate manager that
 * `startAnywhere` passes as `deps.certificates`; without it no certificate is ordered.
 * S-F (PAN-5495) hands that factory a `fetchEab` that re-reads the account and asks it for a
 * Google Trust Services EAB key, exactly as tickets are fetched.
 * S-G (PAN-5496) runs the Certificate Transparency watch from `deps.ctWatch`, which only
 * `startAnywhere` passes; without it nothing queries crt.sh.
 *
 * PAN-6240: while `mcp.public.relay.shared` is on, each `hello` declares the shared address
 * with the machine's display label (`directoryLabel` of the environment identity), and the
 * status reports `gatewayAvailable` from the relay's `ready`.
 *
 * Logs carry the state and an error code only: never a ticket, a token or key material.
 */
import type { Duplex } from 'node:stream';
import type tls from 'node:tls';

import { getMcpRelayEab, getMcpRelayTicket, type McpRelayEabResult, type McpRelayTicketResult } from '../../../lib/account/client.js';
import { readAccount, type AccountRecord } from '../../../lib/account/store.js';
import { ensureEnvironmentIdentity, type EnvironmentIdentity } from '../../../lib/environment-identity.js';
import { isPublicIngressOpen, isPublicMcpSharedEnabled, publicMcpRelayHostname } from '../../../lib/mcp/public-mcp.js';
import type {
  RelayCertificates,
  RelayCertificatesFactory,
  RelayCertificateStatus,
} from '../../../lib/mcp/relay/cert-manager.js';
import type { RelayCtWatchFactory, RelayCtWatchHandle } from '../../../lib/mcp/relay/ct-watch.js';
import { acceptRelayStream, createRelayCertificateSlot } from '../../../lib/mcp/relay/tls-ingress.js';
import {
  defaultRelaySocketFactories,
  RelayTunnelClient,
  resolveRelayControlUrl,
  type RelayTunnelDeps,
  type RelayTunnelState,
} from '../../../lib/mcp/relay/tunnel-client.js';
import { deliverHttpSocket } from '../channel-listener.js';
import { directoryLabel } from './directory-client.js';
import { markRelaySocket, type RelaySocketTag } from '../public-ingress.js';

/** The process-wide certificate slot. S-D sets the serving and challenge contexts. */
export const relayCertificateSlot = createRelayCertificateSlot();

export interface McpRelayTunnelStatus {
  state: RelayTunnelState;
  error: { code: string; message: string } | null;
  hostname: string | null;
  hasCertificate: boolean;
  /** PAN-6240 D-23: the relay offers the shared address; false while the tunnel is not online. */
  gatewayAvailable: boolean;
}

/** Test seams, plus `certificates`, which only `startAnywhere` passes in production. */
export interface McpRelayServiceDeps {
  readAccount: () => Promise<AccountRecord | null>;
  fetchTicket: (baseUrl: string, deviceToken: string) => Promise<McpRelayTicketResult>;
  /** PAN-5495: one GTS EAB key for the fallback CA; default getMcpRelayEab. */
  fetchEab: (baseUrl: string, deviceToken: string) => Promise<McpRelayEabResult>;
  connect: RelayTunnelDeps['connect'];
  openStream: RelayTunnelDeps['openStream'];
  deliverHttpSocket: (socket: Duplex) => boolean;
  env: NodeJS.ProcessEnv;
  random: () => number;
  /** Creates the certificate manager; omitted, no certificate is ordered (D-12). */
  certificates: RelayCertificatesFactory;
  /** PAN-5496: creates the Certificate Transparency watch; omitted, nothing queries crt.sh. */
  ctWatch: RelayCtWatchFactory;
  /** PAN-6240: the machine identity for the shared label; default ensureEnvironmentIdentity. */
  environmentIdentity: () => Promise<EnvironmentIdentity>;
}

const MESSAGES = {
  signed_out: 'Sign in to overdeck.ai to publish Public MCP through the relay.',
  account_unreadable: 'The overdeck.ai account file could not be read. Sign in again.',
  bad_relay_url: 'OVERDECK_MCP_RELAY_URL must be a wss:// URL with no path (ws:// only for a loopback host).',
} as const;

let client: RelayTunnelClient | null = null;
let certificates: RelayCertificates | null = null;
let ctWatch: RelayCtWatchHandle | null = null;
/** The state when no client runs: off, or an error found before one could start. */
let idle: Pick<McpRelayTunnelStatus, 'state' | 'error'> = { state: 'off', error: null };
let lastDeps: Partial<McpRelayServiceDeps> = {};
/** Bumped by every start and stop, so a start whose account read was overtaken changes nothing. */
let generation = 0;
let lastLogged = '';
let sharedLabelWarned = false;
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
    gatewayAvailable: client ? client.status().gatewayAvailable : false,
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
  const deliver = (socket: tls.TLSSocket, clientIp: string, via: RelaySocketTag['via']): void => {
    markRelaySocket(socket, { clientIp, via });
    delivered.add(socket);
    socket.once('close', () => delivered.delete(socket));
    if (!send(socket)) socket.destroy();
  };
  const factories = deps.connect && deps.openStream
    ? { connect: deps.connect, openStream: deps.openStream }
    : defaultRelaySocketFactories();

  const fetchEab = deps.fetchEab ?? ((baseUrl: string, token: string) => getMcpRelayEab(baseUrl, token));
  certificates = deps.certificates
    ? deps.certificates({
        hostname,
        slot: relayCertificateSlot,
        isTunnelOnline: () => client?.status().state === 'online',
        // Like tickets, the account is re-read for every EAB key.
        fetchEab: async () => {
          const current = await read();
          if (current === null) return { ok: false, kind: 'unauthorized', error: 'signed_out' };
          return fetchEab(current.baseUrl, current.accessToken);
        },
      })
    : null;
  ctWatch = deps.ctWatch ? deps.ctWatch({ hostname }) : null;
  const identity = deps.environmentIdentity ?? ensureEnvironmentIdentity;
  // Read for every connect, so turning the switch on or off takes effect at the next hello.
  const shared = async (): Promise<{ label: string } | null> => {
    if (!isPublicMcpSharedEnabled()) return null;
    try {
      const { label, environmentId } = await identity();
      return { label: directoryLabel(label, environmentId) };
    } catch {
      if (!sharedLabelWarned) {
        sharedLabelWarned = true;
        console.warn('[mcp-relay] shared label unavailable');
      }
      return null;
    }
  };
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
    shared,
    onStream: (stream, open) => {
      // PAN-6240: a gateway stream while the shared switch is off is refused before a byte is read.
      if (open.via === 'gateway' && !isPublicIngressOpen('gateway')) {
        stream.destroy();
        console.warn('[mcp-relay] gateway stream refused: shared off');
        return;
      }
      const via = open.via ?? 'passthrough';
      acceptRelayStream(stream, open, {
        hostname,
        certs: relayCertificateSlot,
        deliver: (socket, clientIp) => deliver(socket, clientIp, via),
      });
    },
    onStatus: (status) => {
      logState(status.state, status.error?.code ?? null);
      // TLS-ALPN-01 reaches this machine only through the tunnel, so orders wait for online.
      if (status.state === 'online') void certificates?.check();
    },
    random: deps.random,
  });
  client.start();
  void certificates?.start();
  ctWatch?.start();
}

export function stopMcpRelayTunnel(): void {
  generation += 1;
  client?.stop();
  client = null;
  certificates?.stop();
  certificates = null;
  ctWatch?.stop();
  ctWatch = null;
  for (const socket of delivered) socket.destroy();
  delivered.clear();
  setIdle('off', null);
}

const NO_CERTIFICATE: RelayCertificateStatus = { state: 'none', expiresAt: null, nextAttemptAt: null, error: null };

/** The certificate manager's status for S-E, or `none` when no manager runs. */
export function getMcpRelayCertificateStatus(): RelayCertificateStatus {
  return certificates?.status() ?? { ...NO_CERTIFICATE };
}

/** Stop, then start with the current config. S-E calls it after writing `mcp.public.relay`. */
export function restartMcpRelayTunnel(): Promise<void> {
  stopMcpRelayTunnel();
  return startMcpRelayTunnel(lastDeps);
}

/**
 * PAN-5494: apply a changed `mcp.public` block. Restarts the service with the deps
 * `startAnywhere` gave it, and does nothing (false) when no start with a certificate
 * factory has run yet: on a peer dashboard, or before boot reached `startAnywhere`,
 * which then starts the tunnel from the saved config itself.
 */
export async function applyMcpRelayConfig(): Promise<boolean> {
  if (lastDeps.certificates === undefined) return false;
  await restartMcpRelayTunnel();
  return true;
}
