/**
 * Smee-client process management (PAN-905)
 *
 * Runs the smee-client relay that forwards GitHub webhooks from smee.io to
 * the local dashboard webhook endpoint, as a detached subprocess:
 *   startSmeeProcessSync();
 *   stopSmeeProcessSync();
 *   isSmeeProcessRunningSync();
 *
 * (The in-process library mode — startSmeeClient/stopSmeeClient — had no
 * production caller and was deleted in PAN-3958 CH-8.)
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, openSync, closeSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { loadConfigSync } from './config.js';
import { packageRoot } from './paths.js';

const SMEE_URL_PATH = join(homedir(), '.overdeck', 'github-app', 'smee-url');
const SMEE_PID_PATH = join(homedir(), '.overdeck', 'github-app', 'smee.pid');
const SMEE_LOG_PATH = join(homedir(), '.overdeck', 'logs', 'smee.log');
const require = createRequire(import.meta.url);

function getSmeeUrl(): string | null {
  try {
    if (!existsSync(SMEE_URL_PATH)) return null;
    return readFileSync(SMEE_URL_PATH, 'utf-8').trim();
  } catch {
    return null;
  }
}

export function isSmeeConfigured(): boolean {
  return getSmeeUrl() !== null;
}

function getWebhookTarget(): string {
  const config = loadConfigSync();
  const port = config.dashboard?.api_port ?? 3011;
  return `http://localhost:${port}/api/webhooks/github`;
}

// ─── CLI process mode (detached subprocess) ──────────────────────────────────

function getSmeeBinaryPath(): string {
  return require.resolve('smee-client/bin/smee.js');
}

/** Our runner of the same client, which backs off while smee.io cannot be reached (PAN-7396). */
const SMEE_RELAY_PATH = join(packageRoot, 'dist', 'smee-relay.js');

function isRelayRunner(argv: string[]): boolean {
  return argv.some((arg) => arg.endsWith('/smee-relay.js'));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readSmeePid(): number | null {
  try {
    if (!existsSync(SMEE_PID_PATH)) return null;
    const pid = parseInt(readFileSync(SMEE_PID_PATH, 'utf-8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function readProcessArgv(pid: number): string[] | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const argv = text.split('\0').filter(Boolean);
    return argv.length > 0 ? argv : null;
  } catch {
    return null;
  }
}

function isSmeeCommand(argv: string[]): boolean {
  return argv.some((arg) => arg.includes('node_modules/smee-client/bin/smee.js'));
}

function hasArgValue(argv: string[], flag: string, value: string): boolean {
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] === value;
}

function isMatchingSmeeProcess(pid: number, smeeUrl: string, target: string): boolean | null {
  const argv = readProcessArgv(pid);
  if (!argv) return null;
  return isSmeeCommand(argv) && hasArgValue(argv, '--url', smeeUrl) && hasArgValue(argv, '--target', target);
}

function findMatchingSmeeProcesses(smeeUrl: string, target: string): number[] {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }

  return entries
    .map((entry) => Number(entry))
    .filter((pid) => Number.isInteger(pid) && pid > 0)
    .filter((pid) => isMatchingSmeeProcess(pid, smeeUrl, target) === true)
    .sort((a, b) => a - b);
}

function clearSmeePidfile(): void {
  try { unlinkSync(SMEE_PID_PATH); } catch { /* ignore */ }
}

function terminateProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already dead
  }
}

export function isSmeeProcessRunning(): boolean {
  const pid = readSmeePid();
  if (!pid) return false;
  if (!isProcessAlive(pid)) {
    clearSmeePidfile();
    return false;
  }

  const smeeUrl = getSmeeUrl();
  if (!smeeUrl) return true;

  const match = isMatchingSmeeProcess(pid, smeeUrl, getWebhookTarget());
  if (match === true || match === null) return true;

  // The pidfile points at a live process, but not this relay. Treat it as stale
  // so PID reuse cannot block a needed webhook relay.
  clearSmeePidfile();
  return false;
}

function reconcileExistingSmeeProcesses(smeeUrl: string, target: string, replaced: ReadonlySet<number>): number | null {
  const matchingPids = findMatchingSmeeProcesses(smeeUrl, target).filter((pid) => !replaced.has(pid));
  if (matchingPids.length === 0) return null;

  const pidfilePid = readSmeePid();
  const ownerPid = pidfilePid !== null && matchingPids.includes(pidfilePid)
    ? pidfilePid
    : matchingPids[0];

  for (const pid of matchingPids) {
    if (pid !== ownerPid) terminateProcess(pid);
  }

  writeFileSync(SMEE_PID_PATH, String(ownerPid));
  if (matchingPids.length > 1) {
    const duplicatePids = matchingPids.filter((pid) => pid !== ownerPid).join(', ');
    console.warn(`[smee] Removed duplicate process(es): ${duplicatePids}`);
  }

  return ownerPid;
}

function removeStaleOrWrongPidfile(smeeUrl: string, target: string): void {
  const pid = readSmeePid();
  if (!pid) return;
  if (!isProcessAlive(pid)) {
    clearSmeePidfile();
    return;
  }

  const match = isMatchingSmeeProcess(pid, smeeUrl, target);
  if (match === false) clearSmeePidfile();
}

export function startSmeeProcess(): void {
  const smeeUrl = getSmeeUrl();
  if (!smeeUrl) {
    console.warn('[smee] No smee-url configured — skipping webhook relay');
    return;
  }

  const target = getWebhookTarget();
  const replaced = new Set<number>();
  const runner = existsSync(SMEE_RELAY_PATH) ? [SMEE_RELAY_PATH] : [];
  if (runner.length > 0) {
    // A relay an earlier version started asks every 3 s while offline, or ended its retries: replace it.
    for (const pid of findMatchingSmeeProcesses(smeeUrl, target)) {
      if (!isRelayRunner(readProcessArgv(pid) ?? [])) {
        terminateProcess(pid);
        replaced.add(pid);
      }
    }
  }
  const existingPid = reconcileExistingSmeeProcesses(smeeUrl, target, replaced);
  if (existingPid !== null) {
    console.log('[smee] Process already running');
    return;
  }
  removeStaleOrWrongPidfile(smeeUrl, target);

  const smeeBin = getSmeeBinaryPath();

  let logFd: number;
  try {
    logFd = openSync(SMEE_LOG_PATH, 'a');
  } catch {
    console.warn('[smee] Could not open log file — using ignore stdio');
    logFd = openSync('/dev/null', 'w');
  }

  const child = spawn(process.execPath, [...runner, smeeBin, '--url', smeeUrl, '--target', target], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });

  if (!child.pid) {
    console.error('[smee] Failed to spawn smee process');
    try { closeSync(logFd); } catch { /* ignore */ }
    return;
  }

  writeFileSync(SMEE_PID_PATH, String(child.pid));
  child.unref();
  try { closeSync(logFd); } catch { /* ignore */ }
  console.log(`[smee] Started process (PID ${child.pid}) relaying to ${target}`);
}

export function stopSmeeProcess(): void {
  const smeeUrl = getSmeeUrl();
  const target = smeeUrl ? getWebhookTarget() : null;
  const matchingPids = smeeUrl && target ? findMatchingSmeeProcesses(smeeUrl, target) : [];
  const pid = readSmeePid();
  const pidsToStop = new Set<number>(matchingPids);
  if (pid) pidsToStop.add(pid);

  for (const pidToStop of pidsToStop) {
    if (isProcessAlive(pidToStop)) terminateProcess(pidToStop);
  }

  try {
    if (existsSync(SMEE_PID_PATH)) {
      unlinkSync(SMEE_PID_PATH);
    }
  } catch { /* ignore */ }

  console.log('[smee] Process stopped');
}
