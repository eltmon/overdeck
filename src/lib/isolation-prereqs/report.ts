/**
 * PAN-6073: the agent-isolation prerequisites as the dashboard reports them (GET /api/prerequisites
 * → the Get set up card). The dashboard cannot ask for a sudo password, so for whatever is missing
 * it shows the exact command: the same bubblewrap command `pan sync` prints, and `pan sync` for
 * the managed socat. Reads files and probes package managers; installs nothing.
 */
import { findExecutableOnPath } from '../pan-cli-shim.js';
import { bubblewrapInstallCommand, BUBBLEWRAP_GENERIC_STEP, type BubblewrapDeps } from './bubblewrap.js';
import type { SocatDeps } from './socat.js';
import { agentIsolationWillBeUsed, isolationPrerequisitesReady } from './step.js';

export interface IsolationPrerequisitesReport {
  /** Agent isolation will be used, so a missing prerequisite blocks isolated agents. */
  readonly inUse: boolean;
  readonly ready: boolean;
  readonly bubblewrap: { readonly found: boolean; readonly command: string | null };
  readonly socat: { readonly ready: boolean; readonly command: string | null };
}

export interface IsolationReportDeps {
  readonly platform?: NodeJS.Platform;
  readonly which?: BubblewrapDeps['which'];
  readonly detectPackageManager?: BubblewrapDeps['detectPackageManager'];
  readonly socat?: SocatDeps;
  readonly isolationInUse?: () => Promise<boolean>;
}

/** Null off Linux, where neither binary is needed. Never throws. */
export async function checkIsolationPrerequisites(deps: IsolationReportDeps = {}): Promise<IsolationPrerequisitesReport | null> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return null;
  const which = deps.which ?? ((binary: string) => findExecutableOnPath(binary, process.env.PATH));
  const bwrapFound = which('bwrap') !== null;
  const [inUse, socatReady, bwrapCommand] = await Promise.all([
    (deps.isolationInUse ?? (() => agentIsolationWillBeUsed()))().catch(() => false),
    isolationPrerequisitesReady({ platform, ...deps.socat }),
    bwrapFound
      ? Promise.resolve(null)
      : bubblewrapInstallCommand({ ...(deps.detectPackageManager ? { detectPackageManager: deps.detectPackageManager } : {}) })
        .catch(() => BUBBLEWRAP_GENERIC_STEP),
  ]);
  return {
    inUse,
    ready: bwrapFound && socatReady,
    bubblewrap: { found: bwrapFound, command: bwrapCommand },
    socat: { ready: socatReady, command: socatReady ? null : 'pan sync' },
  };
}
