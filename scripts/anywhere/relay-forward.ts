/**
 * PAN-7721: a public HTTPS address for the Google Chat recorder, through overdeck.ai's own MCP relay.
 *
 *   gc npx tsx scripts/anywhere/relay-forward.ts <local port>   open it; prints `ready https://<label>.mcp.overdeck.ai`
 *   gc npx tsx scripts/anywhere/relay-forward.ts release        give the machine's relay hostname back
 *
 * Run it as a test machine that is signed in to overdeck.ai and has Public MCP off. It uses that machine's own relay
 * hostname, so it needs no DNS record. It refuses the default home, because it would take the hostname of your own
 * dashboard. It prints states and the address, never a token, a ticket or an IP address.
 */
import net from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';

import { claimMcpHostname, getMcpRelayEab, getMcpRelayTicket, releaseMcpHostname } from '../../src/lib/account/client.js';
import { readAccount } from '../../src/lib/account/store.js';
import { createDefaultRelayCertificates } from '../../src/lib/mcp/relay/cert-manager.js';
import { acceptRelayStream, createRelayCertificateSlot } from '../../src/lib/mcp/relay/tls-ingress.js';
import { defaultRelaySocketFactories, RelayTunnelClient, resolveRelayControlUrl } from '../../src/lib/mcp/relay/tunnel-client.js';

const say = (line: string): void => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
function fail(line: string): never {
  say(`FAILED ${line}`);
  process.exit(1);
}

const home = process.env['OVERDECK_HOME'];
if (!home || resolve(home) === join(homedir(), '.overdeck')) fail('run it as a test machine, with its own OVERDECK_HOME');
const account = await readAccount();
if (!account) fail('this machine is not signed in to overdeck.ai');
const { baseUrl, accessToken } = account;

if (process.argv[2] === 'release') {
  const released = await releaseMcpHostname(baseUrl, accessToken);
  say(released.ok ? 'ok   hostname released' : `FAILED release: ${released.kind}`);
  process.exit(released.ok ? 0 : 1);
}
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1024) fail('usage: relay-forward.ts <local port> | release');

const claimed = await claimMcpHostname(baseUrl, accessToken);
if (!claimed.ok) fail(`hostname: ${claimed.kind}`);
const { hostname } = claimed;
const control = resolveRelayControlUrl(process.env);
if (!control.ok) fail('relay address');

const slot = createRelayCertificateSlot();
let online = false;
const certificates = createDefaultRelayCertificates({
  hostname, slot, isTunnelOnline: () => online, fetchEab: () => getMcpRelayEab(baseUrl, accessToken),
});
const client = new RelayTunnelClient({
  controlUrl: control.url, hostname,
  fetchTicket: () => getMcpRelayTicket(baseUrl, accessToken),
  ...defaultRelaySocketFactories(),
  shared: async () => null,
  onStream: (stream: Duplex, open: { clientIp: string; via?: 'gateway' }) => {
    if (open.via === 'gateway') { stream.destroy(); return; }
    acceptRelayStream(stream, open, {
      hostname, certs: slot,
      deliver: (socket: TLSSocket) => {
        const local = net.connect(port, '127.0.0.1');
        local.on('error', () => socket.destroy());
        socket.on('close', () => local.destroy());
        socket.pipe(local).pipe(socket);
      },
    });
  },
  onStatus: (status: { state: string; error: { code: string } | null }) => {
    online = status.state === 'online';
    say(`tunnel ${status.state}${status.error ? ` ${status.error.code}` : ''}`);
    if (online) void certificates.check();
  },
});
client.start();
void certificates.start();
let last = '';
setInterval(() => {
  const s = certificates.status();
  const line = `certificate ${s.state}${s.error ? ` ${s.error.code}` : ''}`;
  if (line !== last) { last = line; say(line); if (slot.serving()) say(`ready https://${hostname}`); }
}, 1000);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { client.stop(); certificates.stop(); process.exit(0); });
