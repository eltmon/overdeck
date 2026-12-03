// PAN-5491 (PAN-5058 S-B, D-1): the programmatic relay. main.ts builds the
// real ports and calls startRelay; S-E's loopback test (#5494) calls it with a
// fixed control certificate and port 0. One TCP listener serves both the
// control host and every relay hostname.

import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { RELAY_CONTROL_HOST } from '../../../packages/contracts/src/mcp-relay.ts';
import { createControlServer } from './control-server.ts';
import type { ControlCertSource } from './control-tls.ts';
import { handleConnection } from './dispatch.ts';
import { jsonLineLog, type RelayLog } from './log.ts';
import { DEFAULT_LIMITS, type RelayLimits, type Scheduler, systemScheduler, TunnelRegistry } from './tunnels.ts';

export interface StartRelayOptions {
  host: string;
  port: number;
  proxyProtocol: 'v2' | 'off';
  ticketKey: Uint8Array;
  /** Default RELAY_CONTROL_HOST. */
  controlHost?: string;
  certs: ControlCertSource;
  limits?: Partial<RelayLimits>;
  scheduler?: Scheduler;
  log?: RelayLog;
  /** Default 16 random bytes as 32 lowercase hex characters. */
  randomId?: () => string;
}

export interface RunningRelay {
  readonly port: number;
  tunnelCount(): number;
  close(): Promise<void>;
}

function defaultRandomId(): string {
  return randomBytes(16).toString('hex');
}

export async function startRelay(options: StartRelayOptions): Promise<RunningRelay> {
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const scheduler = options.scheduler ?? systemScheduler;
  const log = options.log ?? jsonLineLog();
  const registry = new TunnelRegistry({ limits, scheduler, log, randomId: options.randomId ?? defaultRandomId });
  const control = createControlServer({ registry, ticketKey: options.ticketKey, limits, scheduler, log });
  const ctx = {
    proxyProtocol: options.proxyProtocol,
    controlHost: (options.controlHost ?? RELAY_CONTROL_HOST).toLowerCase(),
    registry,
    control,
    certs: options.certs,
    limits,
    scheduler,
    log,
  };

  const accepted = new Set<net.Socket>();
  // allowHalfOpen: a public client's FIN must not close its socket before the
  // bytes it sent have reached the machine (D-6); splice closes both sides.
  const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: false }, (socket) => {
    accepted.add(socket);
    socket.once('close', () => accepted.delete(socket));
    handleConnection(socket, ctx);
  });

  await options.certs.start();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {});
  const port = (server.address() as net.AddressInfo).port;
  log('listening', { port });

  let closing: Promise<void> | null = null;
  return {
    port,
    tunnelCount: () => registry.tunnelCount(),
    close(): Promise<void> {
      closing ??= (async () => {
        const listenerClosed = new Promise<void>((resolve) => server.close(() => resolve()));
        registry.closeAll();
        options.certs.stop();
        await control.close();
        for (const socket of [...accepted]) socket.destroy();
        await listenerClosed;
      })();
      return closing;
    },
  };
}
