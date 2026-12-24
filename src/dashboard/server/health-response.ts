import { stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';

import { resolveBootGates, type BootGateState } from '../../lib/boot-gates.js';
import { getDashboardIdentity, type DashboardIdentity } from './identity.js';
import { getOverdeckVersion } from './routes/misc/shared.js';
import { localHttpsOrigin } from './routes/origin-validation.js';

export interface DashboardHealthBody extends DashboardIdentity {
  readonly status: 'ok' | 'incoherent';
  /** This server's `@overdeck/core` version; `up` and `serve` compare it with their own (PAN-7119). */
  readonly version: string;
  readonly deploymentCoherent: boolean;
  readonly serverPath: string;
  readonly processStartedAtMs: number;
  readonly serverMtimeMs: number | null;
  /** The Deacon/resume gates this process booted with; `pan reload` carries them over (PAN-3899). */
  readonly bootGates: BootGateState;
  /** The HTTPS address in front of this server, for a page opened over plain HTTP; null when there is none (PAN-7164). */
  readonly secureUrl: string | null;
  readonly reason?: string;
}

export interface DashboardHealthResponse {
  readonly httpStatus: 200 | 503;
  readonly body: DashboardHealthBody;
}

interface DashboardHealthDependencies {
  readonly serverPath?: string;
  readonly processStartedAtMs?: number;
  readonly statEntrypoint?: (path: string) => Promise<{ readonly mtimeMs: number }>;
  readonly bootGates?: BootGateState;
  readonly readVersion?: () => Promise<string>;
}

/**
 * A process is coherent only while its on-disk entrypoint is the file that
 * existed when it started. Replacing that file can also remove content-hashed
 * chunks needed by later dynamic imports, even though the HTTP listener stays
 * alive and previously loaded modules continue to work (PAN-3329).
 */
export async function buildDashboardHealthResponse(
  dependencies: DashboardHealthDependencies = {},
): Promise<DashboardHealthResponse> {
  const processStartedAtMs = dependencies.processStartedAtMs ?? performance.timeOrigin;
  const serverPath = resolve(dependencies.serverPath ?? process.argv[1] ?? '');
  const statEntrypoint = dependencies.statEntrypoint ?? stat;
  const bootGates = dependencies.bootGates ?? resolveBootGates();
  const version = await (dependencies.readVersion ?? getOverdeckVersion)();
  // Traefik fronts only the primary dashboard, so another one must not send its pages there.
  const secureUrl = getDashboardIdentity().mode === 'primary' ? localHttpsOrigin() : null;
  let serverMtimeMs: number | null = null;

  try {
    serverMtimeMs = (await statEntrypoint(serverPath)).mtimeMs;
  } catch (error) {
    const reason = `Dashboard entrypoint cannot be read from disk: ${error instanceof Error ? error.message : String(error)}`;
    return {
      httpStatus: 503,
      body: {
        status: 'incoherent',
        version,
        ...getDashboardIdentity(),
        deploymentCoherent: false,
        serverPath,
        processStartedAtMs,
        serverMtimeMs,
        bootGates,
        secureUrl,
        reason,
      },
    };
  }

  if (serverMtimeMs > processStartedAtMs) {
    return {
      httpStatus: 503,
      body: {
        status: 'incoherent',
        version,
        ...getDashboardIdentity(),
        deploymentCoherent: false,
        serverPath,
        processStartedAtMs,
        serverMtimeMs,
        bootGates,
        secureUrl,
        reason: 'Dashboard entrypoint changed after this process started; delayed imports may no longer resolve.',
      },
    };
  }

  return {
    httpStatus: 200,
    body: {
      status: 'ok',
      version,
      ...getDashboardIdentity(),
      deploymentCoherent: true,
      serverPath,
      processStartedAtMs,
      serverMtimeMs,
      bootGates,
      secureUrl,
    },
  };
}
