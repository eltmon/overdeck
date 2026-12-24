/**
 * Overdeck Supervisor — small external watchdog that survives dashboard crashes.
 *
 * The dashboard's own POST /api/system/restart-dashboard endpoint cannot help
 * if the dashboard process is fully dead, because the request can't reach it.
 * The supervisor runs as a sidecar process on a separate port so the browser
 * still has somewhere to send the "Force Restart" request when the dashboard
 * has crashed.
 *
 * Endpoints:
 *   GET  /health             → 200 OK; liveness probe that also names this build's commit (PAN-5729)
 *   GET  /status             → current dashboard watchdog state
 *   POST /restart-dashboard  → 202 Accepted; spawns `pan restart --dashboard`
 *
 * Every request passes `supervisorGate` (`request-gate.ts`, PAN-5714) first:
 * cross-site and DNS-rebinding requests are refused, and a restart needs the
 * internal token or the dashboard CSRF token.
 *
 * Started by `pan up` via `startSupervisorProcessSync()` in `src/lib/supervisor.ts`.
 * Stopped by `pan down`, and by `pan machines ssh-helper stop` when a linked machine
 * removes a server it started (PAN-4861). Independent of the dashboard's own lifecycle.
 */

import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { appendFile } from 'node:fs/promises';
import { guardConnections } from '../lib/connection-guard.js';
import { getBuildInfo } from '../lib/deploy/build-info.js';
import { dashboardCsrfTokenFor, getInternalTokenRetryingMissing } from '../lib/internal-token.js';
import { readPlatformConfig } from '../lib/platform-lifecycle.js';
import { getTrustedOrigins, invalidateTrustedOriginsCache } from '../dashboard/server/routes/origin-validation.js';
import { resolveSupervisorPrimaryRepoRoot } from '../lib/supervisor.js';
import { readWatchdogConfig, SupervisorWatchdog } from './watchdog.js';
import { supervisorCorsHeaders, supervisorGate, supervisorTrustedOrigins } from './request-gate.js';
import { createSupervisorRestartSpawner, resolveBundledPanInvocation } from './restart-spawn.js';
import { readTtsWatchdogConfig, TtsWatchdog } from './tts-watchdog.js';

const SUPERVISOR_PORT = Number(process.env.OVERDECK_SUPERVISOR_PORT || 3012);
const PAN_INVOCATION = process.env.OVERDECK_PAN_BINARY
  ? { panBinary: process.env.OVERDECK_PAN_BINARY, panArgsPrefix: [] }
  : resolveBundledPanInvocation();
const LOG_FILE = path.join(os.homedir(), '.overdeck', 'logs', 'supervisor.log');
const platformConfig = readPlatformConfig();
const primaryRepoRoot = resolveSupervisorPrimaryRepoRoot();
const watchdogConfig = readWatchdogConfig(process.env, platformConfig.dashboardApiPort, primaryRepoRoot);
const ttsWatchdogConfig = readTtsWatchdogConfig(process.env);

async function log(msg: string): Promise<void> {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try {
    await appendFile(LOG_FILE, line);
  } catch {
    // best-effort logging
  }
}

/**
 * The dashboard's own origins (frontend and API port) plus every origin the
 * dashboard trusts (PAN-5714). Re-read on each request: supervisor requests
 * are rare, and an origin saved in Settings must not need a supervisor restart.
 */
function trustedOrigins(): string[] {
  invalidateTrustedOriginsCache();
  return supervisorTrustedOrigins(platformConfig, getTrustedOrigins());
}

function applyCors(req: http.IncomingMessage, res: http.ServerResponse, trusted: readonly string[]): void {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  for (const [name, value] of Object.entries(supervisorCorsHeaders(origin, trusted))) res.setHeader(name, value);
}

function sendJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown, trusted: readonly string[]): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  applyCors(req, res, trusted);
  res.end(JSON.stringify(body));
}

const spawnRestart = createSupervisorRestartSpawner({ ...PAN_INVOCATION, cwd: primaryRepoRoot, log });

const watchdog = new SupervisorWatchdog({
  config: watchdogConfig,
  spawnRestart,
  log,
});
const ttsWatchdog = new TtsWatchdog({
  config: ttsWatchdogConfig,
  log,
});

const server = http.createServer((req, res) => {
  const internalToken = getInternalTokenRetryingMissing();
  const trusted = trustedOrigins();
  const decision = supervisorGate(
    { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers },
    { trustedOrigins: trusted, internalToken, csrfToken: internalToken ? dashboardCsrfTokenFor(internalToken) : null },
  );
  if (decision.kind === 'reject') {
    sendJson(req, res, decision.status, decision.body, trusted);
    return;
  }
  if (decision.kind === 'preflight') {
    res.statusCode = 204;
    applyCors(req, res, trusted);
    res.end();
    return;
  }

  switch (decision.route.id) {
    case 'health':
      // PAN-5729: `pan reload` and `pan doctor` compare this with the dashboard's build; the pid tells a restarted supervisor from the old one.
      sendJson(req, res, 200, { ok: true, port: SUPERVISOR_PORT, pid: process.pid, buildCommit: getBuildInfo().buildCommit }, trusted);
      return;
    case 'status':
      sendJson(req, res, 200, watchdog.status(), trusted);
      return;
    case 'tts-status':
      sendJson(req, res, 200, ttsWatchdog.status(), trusted);
      return;
    case 'restart-dashboard':
      void (async () => {
        await log('received restart-dashboard request');
        const result = await spawnRestart();
        if (result.error) {
          sendJson(req, res, 500, { error: result.error }, trusted);
          return;
        }
        sendJson(req, res, 202, { ok: true, pid: result.pid }, trusted);
      })();
      return;
  }
});

guardConnections(server); // PAN-7249

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    void log(`port ${SUPERVISOR_PORT} already in use — supervisor exiting`).finally(() => process.exit(2));
    return;
  }
  void log(`server error: ${err.message}`).finally(() => process.exit(1));
});

server.listen(SUPERVISOR_PORT, '127.0.0.1', () => {
  void (async () => {
    await log(`supervisor listening on http://127.0.0.1:${SUPERVISOR_PORT}`);
    if (watchdogConfig.enabled) {
      watchdog.start();
      await log(`watchdog polling http://127.0.0.1:${watchdogConfig.dashboardApiPort}/api/health every ${watchdogConfig.pollMs}ms`);
    } else {
      await log('watchdog disabled by OVERDECK_SUPERVISOR_WATCHDOG=0');
    }
    if (ttsWatchdogConfig.enabled) {
      ttsWatchdog.start();
      await log(`tts watchdog polling every ${ttsWatchdogConfig.pollMs}ms`);
    } else {
      await log('tts watchdog disabled by OVERDECK_TTS_WATCHDOG=0');
    }
  })();
});

const shutdown = (): void => {
  watchdog.stop();
  ttsWatchdog.stop();
  void (async () => {
    await log('shutting down');
    server.close(() => process.exit(0));
  })();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
