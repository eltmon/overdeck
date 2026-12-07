// PAN-5491 (PAN-5058 S-B, D-1, NFR-7): process entry for the MCP relay.
// Runs under plain Node 22 type stripping: `node src/main.ts`, no build step.
// Configuration comes from the environment only; a bad configuration prints
// one line per problem to stderr and exits 1. With MCP_GATEWAY_HOSTNAME set the
// relay also runs the shared-address gateway (PAN-6243), with its own
// certificate from the same ACME account.

import { join } from 'node:path';
import { RELAY_CONTROL_HOST } from '../../../packages/contracts/src/mcp-relay.ts';
import { createAcmeIssuer } from './acme-issuer.ts';
import { loadRelayConfig } from './config.ts';
import { ControlTls } from './control-tls.ts';
import { jsonLineLog } from './log.ts';
import { type RunningRelay, startRelay } from './relay.ts';
import { systemScheduler } from './tunnels.ts';

const result = loadRelayConfig(process.env);
if (!result.ok) {
  for (const problem of result.problems) process.stderr.write(`mcp-relay: ${problem}\n`);
  process.exit(1);
}

const { config } = result;
const log = jsonLineLog();
const issuer = createAcmeIssuer({
  acme: await import('acme-client'),
  directoryUrl: config.acmeDirectoryUrl,
  email: config.acmeEmail,
  accountKeyPath: join(config.dataDir, 'control', 'account-key.pem'),
});
const certs = new ControlTls({
  dataDir: config.dataDir,
  hostname: RELAY_CONTROL_HOST,
  issuer,
  scheduler: systemScheduler,
  log,
});
const gatewayConfig = config.gateway;
const gateway =
  gatewayConfig === null
    ? undefined
    : {
        ...gatewayConfig,
        certs: new ControlTls({
          dataDir: config.dataDir,
          hostname: gatewayConfig.hostname,
          subdir: 'gateway-host',
          issuer,
          scheduler: systemScheduler,
          log,
        }),
        idTokenKeyPath: join(config.dataDir, 'gateway', 'id-token-key.pem'),
      };
// Handlers go in before the relay starts: `listening` is logged inside startRelay,
// and a SIGTERM that arrives before a handler exists kills the process with no
// `shutdown` line and no close.
let relay: RunningRelay | null = null;
let stopping = false;
async function shutdown(): Promise<void> {
  // A second signal while close() is pending forces an exit.
  if (stopping) process.exit(1);
  stopping = true;
  log('shutdown', { tunnels: relay?.tunnelCount() ?? 0 });
  let code = 0;
  try {
    await relay?.close();
  } catch {
    code = 1;
  }
  process.exit(code);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

relay = await startRelay({
  host: config.listenHost,
  port: config.listenPort,
  proxyProtocol: config.proxyProtocol,
  ticketKey: config.ticketKey,
  certs,
  log,
  ...(gateway !== undefined ? { gateway } : {}),
});
