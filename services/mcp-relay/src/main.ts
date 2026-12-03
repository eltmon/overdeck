// PAN-5491 (PAN-5058 S-B, D-1, NFR-7): process entry for the MCP relay.
// Runs under plain Node 22 type stripping: `node src/main.ts`, no build step.
// Configuration comes from the environment only; a bad configuration prints
// one line per problem to stderr and exits 1.

import { join } from 'node:path';
import { RELAY_CONTROL_HOST } from '../../../packages/contracts/src/mcp-relay.ts';
import { createAcmeIssuer } from './acme-issuer.ts';
import { loadRelayConfig } from './config.ts';
import { ControlTls } from './control-tls.ts';
import { jsonLineLog } from './log.ts';
import { startRelay } from './relay.ts';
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
const relay = await startRelay({
  host: config.listenHost,
  port: config.listenPort,
  proxyProtocol: config.proxyProtocol,
  ticketKey: config.ticketKey,
  certs,
  log,
});

let stopping = false;
async function shutdown(): Promise<void> {
  // A second signal while close() is pending forces an exit.
  if (stopping) process.exit(1);
  stopping = true;
  log('shutdown', { tunnels: relay.tunnelCount() });
  let code = 0;
  try {
    await relay.close();
  } catch {
    code = 1;
  }
  process.exit(code);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
