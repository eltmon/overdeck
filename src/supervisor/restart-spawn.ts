import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { stableDeploymentPath } from '../lib/deploy/current-deployment.js';
import { acquireRestartLock, readRestartLockHolder, type RestartLockHandle } from '../lib/restart-lock.js';
import type { SpawnRestartResult } from './watchdog.js';

const WATCHDOG_RESTART_HEALTH_TIMEOUT_MS = 120_000;
const CHILD_OUTPUT_LIMIT = 16_384;

type LogFn = (msg: string) => void | Promise<void>;

interface SupervisorRestartSpawnerOptions {
  panBinary: string;
  panArgsPrefix?: string[];
  cwd?: string;
  log: LogFn;
  env?: NodeJS.ProcessEnv;
  acquireRestartLockFn?: typeof acquireRestartLock;
  readRestartLockHolderFn?: typeof readRestartLockHolder;
  spawnFn?: typeof spawn;
}

export interface SpawnSupervisorRestartOptions {
  restartLockHeld?: boolean;
}

export function buildSupervisorRestartArgs(): string[] {
  return [
    'restart',
    '--dashboard',
    // A watchdog restart is autonomous recovery — it must preserve autonomous
    // operation. Without --resume the boot lands on the conservative PAN-1963
    // resume-off default and silently gates the whole fleet ("Boot --no-resume")
    // until an operator notices (2026-07-16: three fleet freezes in one day).
    // Operator-invoked `pan restart` keeps the conservative default.
    '--resume',
    '--health-timeout',
    String(WATCHDOG_RESTART_HEALTH_TIMEOUT_MS),
  ];
}

export function resolveBundledPanInvocation(moduleUrl = import.meta.url): { panBinary: string; panArgsPrefix: string[] } {
  const bundled = resolve(dirname(fileURLToPath(moduleUrl)), '../cli/index.js');
  // PAN-5729: a supervisor in a reload generation spawns `pan` through the
  // stable `current` link. The generation it loaded at start may stop being
  // the active one, and a later reload rebuilds it in place; `current` always
  // names an intact, active generation.
  return {
    panBinary: process.execPath,
    panArgsPrefix: [stableDeploymentPath(['dist', 'cli', 'index.js'], bundled) ?? bundled],
  };
}

function appendCapped(current: string, chunk: Buffer | string): string {
  const next = current + chunk.toString();
  if (next.length <= CHILD_OUTPUT_LIMIT) return next;
  return next.slice(next.length - CHILD_OUTPUT_LIMIT);
}

async function logChildOutput(log: LogFn, stdout: string, stderr: string): Promise<void> {
  const trimmedStdout = stdout.trim();
  const trimmedStderr = stderr.trim();
  if (trimmedStdout) {
    await log(`pan restart --dashboard stdout:\n${trimmedStdout}`);
  }
  if (trimmedStderr) {
    await log(`pan restart --dashboard stderr:\n${trimmedStderr}`);
  }
}

export function createSupervisorRestartSpawner(options: SupervisorRestartSpawnerOptions) {
  const acquireRestartLockImpl = options.acquireRestartLockFn ?? acquireRestartLock;
  const readRestartLockHolderImpl = options.readRestartLockHolderFn ?? readRestartLockHolder;
  const spawnImpl = options.spawnFn ?? spawn;

  const heldRestartMessage = async (): Promise<string> => {
    const holder = await readRestartLockHolderImpl();
    const heldBy = holder ? `held by PID ${holder.pid} (${holder.caller})` : 'held by another process';
    return `restart in progress (${heldBy})`;
  };

  return async function spawnRestart(spawnOptions: SpawnSupervisorRestartOptions = {}): Promise<SpawnRestartResult> {
    let lock: RestartLockHandle | null = null;
    if (!spawnOptions.restartLockHeld) {
      lock = await acquireRestartLockImpl('supervisor restart');
      if (!lock) return { pid: null, error: await heldRestartMessage() };
    }

    const release = async () => {
      const current = lock;
      if (!current) return;
      lock = null;
      await current.release();
    };

    try {
      let stdout = '';
      let stderr = '';
      const child = spawnImpl(options.panBinary, [...(options.panArgsPrefix ?? []), ...buildSupervisorRestartArgs()], {
        cwd: options.cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...(options.env ?? process.env),
          OVERDECK_RESTART_LOCK_HELD: '1',
          OVERDECK_RESTART_INITIATOR: 'supervisor-watchdog',
          OVERDECK_SKIP_SUPERVISOR_CYCLE: '1',
        },
      });

      const childWithOutput = child as ChildProcess;
      childWithOutput.stdout?.on('data', (chunk: Buffer | string) => {
        stdout = appendCapped(stdout, chunk);
      });
      childWithOutput.stderr?.on('data', (chunk: Buffer | string) => {
        stderr = appendCapped(stderr, chunk);
      });

      let settled = false;
      let spawnErrorMessage: string | null = null;
      const done = new Promise<void>((resolve, reject) => {
        childWithOutput.once('error', (err) => {
          void (async () => {
            if (settled) return;
            settled = true;
            spawnErrorMessage = err.message;
            await options.log(`spawn error: ${err.message}`);
            await release();
            reject(err);
          })();
        });
        childWithOutput.once('close', (code, signal) => {
          void (async () => {
            if (settled) return;
            settled = true;
            await release();
            if (code === 0) {
              resolve();
              return;
            }
            await logChildOutput(options.log, stdout, stderr);
            reject(new Error(`pan restart --dashboard exited ${code ?? `via signal ${signal ?? 'unknown'}`}`));
          })();
        });
      });
      done.catch(() => {});

      await new Promise((resolve) => setImmediate(resolve));
      if (spawnErrorMessage) return { pid: null, error: spawnErrorMessage };
      childWithOutput.unref();
      return { pid: childWithOutput.pid ?? null, error: null, done };
    } catch (err) {
      await release();
      const msg = err instanceof Error ? err.message : String(err);
      return { pid: null, error: msg };
    }
  };
}
