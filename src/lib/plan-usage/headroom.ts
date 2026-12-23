/**
 * Pre-flight headroom (PAN-6057 WI-21, D-11): before a run starts, one line
 * per plan-usage provider the run routes to whose active account is near its
 * limit. Warn-only (NFR-1): callers print or return the lines and always start
 * the run; an unreachable dashboard or no snapshot means no lines.
 *
 * `pan swarm`, `pan flywheel start` and `pan orders start` read the snapshot
 * from the dashboard (`fetchSnapshotForCli`); the dashboard routes pass
 * `getPlanUsageSnapshot()`.
 */
import {
  activePlanUsageAccount,
  planUsageProviderForModel,
  type PlanUsageProviderId,
  type PlanUsageSnapshot,
  type PlanUsageWindow,
} from '@overdeck/contracts';

const PROVIDER_NAMES: Record<PlanUsageProviderId, string> = { claude: 'Claude', codex: 'Codex' };
const SNAPSHOT_TIMEOUT_MS = 3_000;

/** "Sat 4:00 PM" in this machine's local time. */
function resetClock(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function windowWords(window: PlanUsageWindow): string {
  return window.kind === 'scoped' || window.kind === 'pool' ? window.label : window.label.toLowerCase();
}

/** A scoped window ("Weekly · Fable") counts only for a model it names. */
function appliesToAny(window: PlanUsageWindow, models: readonly string[]): boolean {
  if (window.kind !== 'scoped') return true;
  const scope = window.modelScope?.toLowerCase();
  return !!scope && models.some((model) => model.toLowerCase().includes(scope));
}

/**
 * "Headroom: Claude weekly limit at 84% (resets Sat 4:00 PM). The run starts
 * anyway." — one per provider of `models` whose tightest window on the active
 * account is at or above `warnPercent`. Models without plan-usage data are ignored.
 */
export function headroomWarnings(snapshot: PlanUsageSnapshot | null, models: readonly string[], warnPercent: number): string[] {
  if (!snapshot) return [];
  const byProvider = new Map<PlanUsageProviderId, string[]>();
  for (const model of models) {
    const provider = planUsageProviderForModel(model, null);
    if (provider) byProvider.set(provider, [...(byProvider.get(provider) ?? []), model]);
  }
  const lines: string[] = [];
  for (const [provider, providerModels] of byProvider) {
    const { account } = activePlanUsageAccount(snapshot, provider);
    const tightest = (account?.windows ?? [])
      .filter((window) => appliesToAny(window, providerModels))
      .reduce<PlanUsageWindow | null>((best, window) => (!best || window.usedPercent > best.usedPercent ? window : best), null);
    if (!tightest || tightest.usedPercent < warnPercent) continue;
    const reset = tightest.resetsAt ? ` (resets ${resetClock(tightest.resetsAt)})` : '';
    lines.push(
      `Headroom: ${PROVIDER_NAMES[provider]} ${windowWords(tightest)} limit at ${Math.round(tightest.usedPercent)}%${reset}. The run starts anyway.`,
    );
  }
  return lines;
}

/** A model resolver that may throw (no default configured): its model is skipped, never guessed. */
function attempt(resolve: () => string): string[] {
  try {
    return [resolve()];
  } catch {
    return [];
  }
}

/**
 * The models a run routes to. `swarm`: the issue's work model. `flywheel`
 * (also `pan orders start`, which launches the Flywheel): the Flywheel's own
 * model and the work model it spawns agents with.
 */
export async function routedModels(
  kind: 'swarm' | 'flywheel',
  input: { issueId?: string; workspace?: string } = {},
): Promise<string[]> {
  if (kind === 'swarm') {
    if (!input.issueId) return [];
    const { resolveRoutedSpawnModel } = await import('../agents/recovery.js');
    return attempt(() => resolveRoutedSpawnModel({ role: 'work', issueId: input.issueId!, workspace: input.workspace }));
  }
  const [{ resolveFlywheelLaunch }, { loadConfigSync }, { resolveModel }] = await Promise.all([
    import('../flywheel/actions.js'),
    import('../config-yaml/load.js'),
    import('../config-yaml/roles.js'),
  ]);
  const cfg = loadConfigSync().config;
  const flywheel = await resolveFlywheelLaunch({}, cfg).then((launch) => [launch.model], () => []);
  return [...flywheel, ...attempt(() => resolveModel('work', undefined, cfg))];
}

/**
 * The dashboard's plan-usage snapshot for a CLI verb; null on any error (unreachable, timeout, bad body).
 * Under Vitest it is null unless the test passes `fetchImpl`, so no test reads the machine's real usage (PAN-7099).
 */
export async function fetchSnapshotForCli(fetchImpl?: typeof fetch): Promise<PlanUsageSnapshot | null> {
  if (!fetchImpl && process.env.VITEST) return null;
  try {
    const [{ getDashboardApiUrl }, { ensureInternalToken, INTERNAL_TOKEN_HEADER }] = await Promise.all([
      import('../config.js'),
      import('../internal-token.js'),
    ]);
    const response = await (fetchImpl ?? fetch)(`${getDashboardApiUrl()}/api/plan-usage`, {
      headers: { [INTERNAL_TOKEN_HEADER]: ensureInternalToken() },
      signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as PlanUsageSnapshot | null;
    return body && Array.isArray(body.providers) ? body : null;
  } catch {
    return null;
  }
}

/** The CLI's whole pre-flight: snapshot, routed models, warn threshold. Never throws. */
export async function cliHeadroomWarnings(kind: 'swarm' | 'flywheel', input: { issueId?: string; workspace?: string } = {}): Promise<string[]> {
  try {
    const snapshot = await fetchSnapshotForCli();
    if (!snapshot) return [];
    const [models, { readPlanUsageConfig }] = await Promise.all([
      routedModels(kind, input),
      import('./config.js'),
    ]);
    return headroomWarnings(snapshot, models, readPlanUsageConfig().warnPercent);
  } catch {
    return [];
  }
}
