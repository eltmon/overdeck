/**
 * PAN-5754 D-6: the agent socket, `<OVERDECK_HOME>/agent-api/dashboard.sock`.
 *
 * The dashboard serves its normal HTTP app here (each connection goes to the HTTP
 * listeners through `deliverHttpSocket`). A Unix-socket request has no peer address, so
 * `localPeerKind` returns null and only a credential passes the remote request gate: an
 * isolated agent's CLI reaches the dashboard with its own token and never as a trusted
 * local caller. The directory is 0700 and the socket 0600; `agent-api/` is outside every
 * isolated agent's writable paths, so no agent can unlink and rebind it.
 */
import { connect, createServer, type Server } from 'node:net';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

import { agentApiSocketPath } from '../../lib/agent-isolation/paths.js';
import { deliverHttpSocket } from './channel-listener.js';
import { markSocketIsolated } from './isolated-peer.js';

/** True when something already accepts connections on `path` (another live dashboard). */
function socketIsLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}

async function unlinkIfPresent(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

/**
 * Bind the agent socket and return a closer that closes it and removes the socket file.
 * Refuses (returns a no-op closer, with a warning) when another process already serves it.
 */
export async function installAgentApiSocket(path: string = agentApiSocketPath()): Promise<() => Promise<void>> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  if (await socketIsLive(path)) {
    console.warn(`[agent-api] ${path} is served by another process; not binding it`);
    return async () => undefined;
  }
  await unlinkIfPresent(path);

  const server: Server = createServer((socket) => {
    // Only isolated agents are given this socket, so the shared events token does not work on it (PAN-7023).
    markSocketIsolated(socket);
    if (!deliverHttpSocket(socket)) socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  await chmod(path, 0o600);
  server.on('error', (error) => console.warn(`[agent-api] socket error: ${error.message}`));

  let closed = false;
  return async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlinkIfPresent(path).catch(() => undefined);
  };
}
