/**
 * Dashboard copy upkeep in the running dashboard (PAN-7119 D-9, WI-5).
 *
 * Only the host's primary dashboard that runs from a dashboard copy does
 * anything. It rewrites the `pan` and `overdeck` shims once, so a shell `pan`
 * runs this version and not an older copy, then removes unused copies 60 s
 * after boot and every 24 h. Its timers are unref'd, and a failure is logged,
 * never thrown: the dashboard must outlive its cleanup.
 */

import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { removeUnusedDashboardCopies } from '../../../lib/deploy/dashboard-copy-cleanup.js';
import { readDashboardCopy } from '../../../lib/deploy/dashboard-copy.js';
import { writePanCliShims } from '../../../lib/pan-cli-shim.js';
import { readHostDashboardApiPort } from '../identity.js';

const FIRST_CLEANUP_MS = 60_000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface DashboardCopyServiceDeps {
  readonly runsFromCopy: () => boolean;
  readonly isPeer: () => boolean;
  readonly hostApiPort: () => number;
  readonly writeShims: () => Promise<unknown>;
  readonly cleanup: () => Promise<{ removed: string[]; kept: string[] }>;
  readonly log: (message: string) => void;
  readonly error: (message: string) => void;
}

const defaultDeps: DashboardCopyServiceDeps = {
  runsFromCopy: () => readDashboardCopy() !== null,
  isPeer: () => isPeerDashboardProcess(),
  hostApiPort: () => readHostDashboardApiPort(),
  writeShims: () => writePanCliShims(),
  cleanup: () => removeUnusedDashboardCopies(),
  log: (message) => console.log(message),
  error: (message) => console.error(message),
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Start the copy upkeep for a dashboard listening on `port`; returns whether it started. */
export function startDashboardCopyService(port: number, overrides: Partial<DashboardCopyServiceDeps> = {}): boolean {
  const d = { ...defaultDeps, ...overrides };
  try {
    if (!d.runsFromCopy() || d.isPeer() || port !== d.hostApiPort()) return false;
  } catch (error) {
    d.error(`[dashboard-copies] could not check whether this dashboard runs from a copy: ${errorMessage(error)}`);
    return false;
  }

  void d.writeShims().catch((error: unknown) => {
    d.error(`[dashboard-copies] could not rewrite the pan shims: ${errorMessage(error)}`);
  });

  const runCleanup = async (): Promise<void> => {
    try {
      const { removed } = await d.cleanup();
      if (removed.length > 0) d.log(`[dashboard-copies] removed ${removed.length} unused: ${removed.join(', ')}`);
    } catch (error) {
      d.error(`[dashboard-copies] cleanup failed: ${errorMessage(error)}`);
    }
  };
  setTimeout(() => {
    void runCleanup();
    setInterval(() => void runCleanup(), CLEANUP_INTERVAL_MS).unref();
  }, FIRST_CLEANUP_MS).unref();
  return true;
}
