/**
 * Composes GET /api/prerequisites (PAN-4282 D4, D5, D6): the host-tool
 * catalog report (PAN-774) plus first-run auth/backend/memory checks and
 * coding-agent readiness (PAN-6202). Deps
 * are injectable so tests never shell out to `gh`, read Claude credentials,
 * or touch the live health sampler.
 */

import type { StartAccount, StartAccountReport } from '@overdeck/contracts';

import {
  checkSystemPrerequisites,
  type PrerequisitesReport,
} from '../../../../lib/system-prerequisites.js';
import {
  checkClaudeLogin,
  checkGhLogin,
  checkHostBackend,
  type ClaudeLoginCheck,
  type GhLoginCheck,
  type HostBackendCheck,
} from '../../../../lib/first-run-checks.js';
import {
  checkIsolationPrerequisites,
  type IsolationPrerequisitesReport,
} from '../../../../lib/isolation-prereqs/report.js';
import {
  checkCodingAgents,
  type CodingAgentsReport,
} from '../../../../lib/coding-agent-readiness.js';
import { loadGlobalConfig } from '../../../../lib/config-yaml.js';
import { readChosenAccount, startAccountReport, type InstallTargets } from '../../../../lib/overdeck/start-account.js';
import type { SystemHealthSnapshot } from '../../services/system-health-service.js';

export interface MemoryReport {
  readonly availableGb: number;
  readonly warnGb: number;
  readonly low: boolean;
}

export interface PrerequisitesReportWithFirstRun extends PrerequisitesReport {
  readonly auth: {
    readonly claude: ClaudeLoginCheck;
    readonly gh: GhLoginCheck;
  };
  readonly backend: HostBackendCheck;
  readonly memory: MemoryReport | null;
  /** PAN-6073: Linux only (null elsewhere): bubblewrap and the managed socat for agent isolation. */
  readonly isolation: IsolationPrerequisitesReport | null;
  /** PAN-6202: coding-agent readiness; null when the check failed (never a false 'none-installed'). */
  readonly codingAgents: CodingAgentsReport | null;
  /** PAN-8316: the account that a first message goes to; null when the check failed. */
  readonly startAccount: StartAccountReport | null;
}

export interface PrerequisitesReportDeps {
  readonly checkPrerequisites: typeof checkSystemPrerequisites;
  readonly checkClaudeLogin: typeof checkClaudeLogin;
  readonly checkGhLogin: typeof checkGhLogin;
  readonly checkHostBackend: typeof checkHostBackend;
  readonly getHealth: () => Promise<SystemHealthSnapshot>;
  readonly checkIsolation: () => Promise<IsolationPrerequisitesReport | null>;
  readonly checkCodingAgents: typeof checkCodingAgents;
  /** What Overdeck can install on this machine. */
  readonly installTargets: () => InstallTargets;
  readonly readChosenAccount: () => StartAccount | null;
  /** config.yaml names a default model. */
  readonly defaultModelSet: () => boolean;
  /** The catalog cache's clock; `Date.now` by default. */
  readonly now?: () => number;
}

async function defaultGetHealth(): Promise<SystemHealthSnapshot> {
  const { getSystemHealthSnapshot } = await import('../../services/system-health-service.js');
  return getSystemHealthSnapshot();
}

const defaultDeps: Omit<PrerequisitesReportDeps, 'installTargets'> = {
  checkPrerequisites: checkSystemPrerequisites,
  checkClaudeLogin,
  checkGhLogin,
  checkHostBackend,
  getHealth: defaultGetHealth,
  checkIsolation: () => checkIsolationPrerequisites(),
  checkCodingAgents,
  readChosenAccount: () => readChosenAccount(),
  defaultModelSet: () => loadGlobalConfig()?.models?.default_conversation_model !== undefined,
};

/** The caller brings the installer's targets: the installer imports this module to clear its catalog cache. */
export function hostPrerequisitesReportDeps(installTargets: PrerequisitesReportDeps['installTargets']): PrerequisitesReportDeps {
  return { ...defaultDeps, installTargets };
}

/**
 * PAN-6151: the host-tool catalog is reused for five minutes. A missing tool
 * costs the most (the resolver spawns `npm prefix -g` and a login shell for
 * it), so the whole report is cached; `?refresh=1` bypasses and replaces it.
 * PAN-6174: a failed check (a forced Re-check included) keeps the last good
 * report instead of dropping it.
 */
export const PREREQUISITE_CATALOG_TTL_MS = 5 * 60_000;

interface CatalogEntry {
  promise: Promise<PrerequisitesReport>;
  /** `null` while the check is in flight. */
  settledAt: number | null;
}

// Keyed by the injected checker, so tests with their own deps never share an entry.
const catalogCache = new WeakMap<PrerequisitesReportDeps['checkPrerequisites'], CatalogEntry>();

function readCatalogReport(deps: PrerequisitesReportDeps, force: boolean): Promise<PrerequisitesReport> {
  const now = deps.now ?? Date.now;
  const hit = catalogCache.get(deps.checkPrerequisites);
  if (!force && hit && (hit.settledAt === null || now() - hit.settledAt < PREREQUISITE_CATALOG_TTL_MS)) return hit.promise;
  const previous = hit && hit.settledAt !== null ? hit : null;
  const entry: CatalogEntry = { promise: deps.checkPrerequisites(), settledAt: null };
  entry.promise.then(
    () => { entry.settledAt = now(); },
    () => {
      if (catalogCache.get(deps.checkPrerequisites) !== entry) return;
      // PAN-6174: a failed check (a forced Re-check included) keeps the last good report.
      if (previous) catalogCache.set(deps.checkPrerequisites, previous);
      else catalogCache.delete(deps.checkPrerequisites);
    },
  );
  catalogCache.set(deps.checkPrerequisites, entry);
  return entry.promise;
}

/** PAN-6557: drop the cached catalog, so the next report sees a tool an install just added. */
export function invalidatePrerequisiteCatalog(
  check: PrerequisitesReportDeps['checkPrerequisites'] = defaultDeps.checkPrerequisites,
): void {
  catalogCache.delete(check);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

async function buildMemoryReport(deps: PrerequisitesReportDeps): Promise<MemoryReport | null> {
  try {
    const health = await deps.getHealth();
    // PAN-7076: the summary turns an unknown reading into 0, which would read as low memory.
    if (health.freshness.status !== 'fresh' || health.admission.availableMemoryBytes === null) return null;
    const availableGb = round1(health.summary.availableMemoryBytes / 2 ** 30);
    const warnGb = round1(health.thresholds.memoryAvailableWarningBytes / 2 ** 30);
    return {
      availableGb,
      warnGb,
      low: health.summary.availableMemoryBytes <= health.thresholds.memoryAvailableWarningBytes,
    };
  } catch {
    return null;
  }
}

function buildStartAccount(codingAgents: CodingAgentsReport | null, deps: PrerequisitesReportDeps): StartAccountReport | null {
  if (!codingAgents) return null;
  try {
    return startAccountReport({ codingAgents, targets: deps.installTargets(), chosen: deps.readChosenAccount(), defaultModelSet: deps.defaultModelSet() });
  } catch {
    return null;
  }
}

export async function buildPrerequisitesReport(
  options: { readonly refresh: boolean },
  deps: PrerequisitesReportDeps,
): Promise<PrerequisitesReportWithFirstRun> {
  const force = options.refresh;
  const catalogReport = await readCatalogReport(deps, force);
  const tmuxFound = catalogReport.checks.find((check) => check.id === 'tmux')?.found ?? false;

  const [claude, gh, backend, memory, isolation, codingAgents] = await Promise.all([
    deps.checkClaudeLogin({ force }),
    deps.checkGhLogin({ force }),
    deps.checkHostBackend({ force, tmuxFound }),
    buildMemoryReport(deps),
    deps.checkIsolation().catch(() => null),
    deps.checkCodingAgents({ force, checks: catalogReport.checks }).catch(() => null),
  ]);

  return {
    ...catalogReport,
    auth: { claude, gh },
    backend,
    memory,
    isolation,
    codingAgents,
    startAccount: buildStartAccount(codingAgents, deps),
  };
}
