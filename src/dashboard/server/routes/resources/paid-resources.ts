/**
 * PAN-5840: paid remote resources for the Resources page.
 *
 * A background collector reads the Fly Machines this host started and shapes
 * them for the "What you're paying for" band. It runs every 60 s, never on the
 * 3 s snapshot path; the snapshot only reads the cached value.
 *
 * Only machines a local store names are listed (D4): a linked Fly Machine
 * (`~/.overdeck/fly-machines.json`), an active remote work agent's machine
 * (`RemoteAgentState`), or a legacy remote VM (`~/.overdeck/workspaces/*.yaml`).
 * Other machines on the same Fly app are not this host's to report.
 *
 * Prices are estimates through one seam, `priceFlyMachine()`: the Fly price
 * table (with the operator's own rows from config.toml) for the hour, and the
 * compute event log for this month. A figure it cannot know is null, and the
 * band reads "not measured".
 */
import { listFlyMachines, type FlyMachineRecord } from '../../../../lib/anywhere/fly/machine-store.js';
import { loadConfig, type OverdeckConfig } from '../../../../lib/config.js';
import { deriveComputeCosts } from '../../../../lib/costs/compute-cost.js';
import { readComputeEventsAsync, type ComputeEvent } from '../../../../lib/costs/compute-events.js';
import { priceFlyGuest, resolveFlyPricing, type FlyPriceTable } from '../../../../lib/costs/compute-pricing.js';
import { createFlyApiClient, type FlyMachine } from '../../../../lib/remote/fly-api.js';
import { DEFAULT_FLY_APP } from '../../../../lib/remote/fly-provider.js';
import type { RemoteWorkspaceMetadata } from '../../../../lib/remote/interface.js';
import { listActiveRemoteAgentStates, type RemoteAgentState } from '../../../../lib/remote/remote-agents.js';
import { listWorkspaceMetadata } from '../../../../lib/remote/workspace-metadata.js';

export type PaidOwner =
  | { kind: 'issue'; id: string }
  | { kind: 'linked-machine'; id: string };

export interface PaidMachine {
  provider: 'fly-machine';
  id: string;
  name: string;
  appName: string;
  /** Fly's own state: 'started', 'stopped', 'suspended', 'created', … */
  state: string;
  /** `${cpu_kind}-cpu-${cpus}x`, e.g. 'shared-cpu-2x'; null when Fly sent no guest. */
  size: string | null;
  memoryMb: number | null;
  region: string;
  createdAt: string | null;
  owner: PaidOwner;
  /** An active RemoteAgentState names this machine (D5 rule 1). */
  remoteAgentLive: boolean;
  /** Set by the snapshot: owner issue has a live local agent or remoteAgentLive. */
  ownerHasLiveAgent: boolean;
  usdPerHour: number | null;
  usdMonthToDate: number | null;
}

export interface PaidRemoteAgent {
  agentId: string;
  issueId: string;
  model: string;
  status: 'starting' | 'running';
  flyMachineId: string | null;
}

export interface PaidResourcesSnapshot {
  machines: PaidMachine[];
  /** Where prices came from; null before the first good read. */
  priceSource: string | null;
  /** Last Fly read error, or null after a good read. */
  error: string | null;
  refreshedAt: string | null;
  /** Every active RemoteAgentState (running or starting), whatever machine it runs on (D17). */
  remoteAgents: PaidRemoteAgent[];
}

/** A machine in one of these states pays for its disk only; every other state counts as running. */
const DISK_ONLY_STATES = new Set(['stopped', 'suspended']);

/**
 * The estimated price of one machine. The hour comes from its size and state
 * (a stopped machine's disk has a price also when the size has no row), the
 * month from what the event log says it did.
 */
export function priceFlyMachine(
  machine: FlyMachine,
  table: FlyPriceTable,
  monthByMachineId: ReadonlyMap<string, number | null>,
): { usdPerHour: number | null; usdMonthToDate: number | null } {
  const guest = machine.config?.guest;
  const price = priceFlyGuest(
    guest ? { cpuKind: guest.cpu_kind, cpus: guest.cpus, memoryMb: guest.memory_mb } : null,
    machine.region,
    table,
  );
  const perSecond = DISK_ONLY_STATES.has(machine.state)
    ? price.stoppedUsdPerSecond
    : price.ok ? price.runningUsdPerSecond : null;
  return {
    usdPerHour: perSecond === null ? null : perSecond * 3600,
    usdMonthToDate: monthByMachineId.get(machine.id) ?? null,
  };
}

export interface PaidResourcesDeps {
  loadConfig: () => Promise<OverdeckConfig>;
  listFlyMachineRecords: () => Promise<FlyMachineRecord[]>;
  listRemoteAgentStates: () => RemoteAgentState[];
  listRemoteWorkspaces: () => RemoteWorkspaceMetadata[];
  /** What the machines did, for this month's estimate. */
  readComputeEvents: () => Promise<ComputeEvent[]>;
  /** Throws when no Fly token exists (D7). */
  createClient: (token: string | undefined) => { listMachines(appName: string): Promise<FlyMachine[]> };
  now: () => Date;
}

export const defaultPaidResourcesDeps: PaidResourcesDeps = {
  loadConfig,
  listFlyMachineRecords: listFlyMachines,
  listRemoteAgentStates: listActiveRemoteAgentStates,
  listRemoteWorkspaces: listWorkspaceMetadata,
  readComputeEvents: readComputeEventsAsync,
  createClient: (token) => createFlyApiClient(token),
  now: () => new Date(),
};

const GONE_STATES = new Set(['destroyed', 'destroying']);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toRemoteAgent(state: RemoteAgentState): PaidRemoteAgent {
  return {
    agentId: state.id,
    issueId: state.issueId.toUpperCase(),
    model: state.model,
    status: state.status === 'starting' ? 'starting' : 'running',
    flyMachineId: state.flyMachineId ?? null,
  };
}

/** D5: first match wins; null means no local store names the machine (D4). */
function resolveOwner(
  machine: FlyMachine,
  states: readonly RemoteAgentState[],
  workspaces: readonly RemoteWorkspaceMetadata[],
  records: readonly FlyMachineRecord[],
): { owner: PaidOwner; remoteAgentLive: boolean } | null {
  const state = states.find((s) => s.flyMachineId === machine.id || (Boolean(s.vmName) && s.vmName === machine.name));
  if (state) return { owner: { kind: 'issue', id: state.issueId.toUpperCase() }, remoteAgentLive: true };
  const workspace = workspaces.find((w) => w.machineId === machine.id || (Boolean(w.vmName) && w.vmName === machine.name));
  if (workspace) return { owner: { kind: 'issue', id: workspace.issue.toUpperCase() }, remoteAgentLive: false };
  const record = records.find((r) => r.machineId === machine.id);
  if (record) return { owner: { kind: 'linked-machine', id: record.label }, remoteAgentLive: false };
  return null;
}

/**
 * D6: every linked record's app, every legacy workspace's app, and the
 * configured default app when a remote agent or workspace has no app of its
 * own. A remote agent on a linked machine takes that record's app.
 */
function appsToList(
  config: OverdeckConfig,
  states: readonly RemoteAgentState[],
  workspaces: readonly RemoteWorkspaceMetadata[],
  records: readonly FlyMachineRecord[],
): string[] {
  const apps = new Set<string>();
  for (const record of records) apps.add(record.appName);
  for (const workspace of workspaces) if (workspace.appName) apps.add(workspace.appName);
  const needsDefault =
    workspaces.some((w) => !w.appName) ||
    states.some((s) => !records.some((r) => Boolean(s.flyMachineId) && r.machineId === s.flyMachineId));
  if (needsDefault) apps.add(config.remote?.fly?.app ?? DEFAULT_FLY_APP);
  return [...apps];
}

function toPaidMachine(
  machine: FlyMachine,
  appName: string,
  owner: PaidOwner,
  remoteAgentLive: boolean,
  price: ReturnType<typeof priceFlyMachine>,
): PaidMachine {
  const guest = machine.config?.guest;
  return {
    provider: 'fly-machine',
    id: machine.id,
    name: machine.name,
    appName,
    state: machine.state,
    size: guest ? `${guest.cpu_kind}-cpu-${guest.cpus}x` : null,
    memoryMb: guest?.memory_mb ?? null,
    region: machine.region,
    createdAt: machine.created_at ?? null,
    owner,
    remoteAgentLive,
    ownerHasLiveAgent: false,
    usdPerHour: price.usdPerHour,
    usdMonthToDate: price.usdMonthToDate,
  };
}

function compareMachines(a: PaidMachine, b: PaidMachine): number {
  const aStarted = a.state === 'started' ? 0 : 1;
  const bStarted = b.state === 'started' ? 0 : 1;
  return aStarted - bStarted || a.name.localeCompare(b.name);
}

/**
 * One Fly read. Returns null when no local store names a Fly machine (no API
 * call), and null when there is no Fly token and only legacy workspace YAML
 * names a machine (D7). Any other failure keeps `previous.machines` and
 * records the error.
 */
export async function collectPaidResources(
  deps: PaidResourcesDeps,
  previous: PaidResourcesSnapshot | null,
): Promise<PaidResourcesSnapshot | null> {
  let remoteAgents: PaidRemoteAgent[] = [];
  const failed = (error: unknown): PaidResourcesSnapshot => ({
    machines: previous?.machines ?? [],
    priceSource: previous?.priceSource ?? null,
    error: errorMessage(error),
    refreshedAt: previous?.refreshedAt ?? null,
    remoteAgents,
  });

  try {
    const records = await deps.listFlyMachineRecords();
    const activeStates = deps.listRemoteAgentStates();
    remoteAgents = activeStates.map(toRemoteAgent);
    const states = activeStates.filter((s) => Boolean(s.flyMachineId || s.vmName));
    const workspaces = deps.listRemoteWorkspaces().filter((w) => w.location === 'remote');
    if (records.length === 0 && states.length === 0 && workspaces.length === 0) return null;

    const config = await deps.loadConfig();
    let client: ReturnType<PaidResourcesDeps['createClient']>;
    try {
      client = deps.createClient(process.env[config.remote?.fly?.api_token_env ?? 'FLY_API_TOKEN']);
    } catch (error) {
      // D7: legacy workspace YAML alone may be stale; without a token it is not worth a band.
      if (records.length === 0 && activeStates.length === 0) return null;
      return failed(error);
    }

    const apps = appsToList(config, states, workspaces, records);
    const perApp = await Promise.all(apps.map(async (app) => ({ app, machines: await client.listMachines(app) })));
    const now = deps.now();
    const pricing = resolveFlyPricing(config.remote?.fly?.pricing);
    const events = await deps.readComputeEvents().catch((error) => {
      console.warn('[paid-resources] compute event log not read; this month is not measured:', errorMessage(error));
      return [];
    });
    const monthByMachineId = new Map(
      deriveComputeCosts(events, pricing.table, now.getTime()).map((cost) => [cost.machineId, cost.monthToDateUsd]),
    );
    const priceSource = `estimates from Fly's price list of ${pricing.table.checkedOn}`
      + (pricing.overridden ? ' and your own prices in config.toml' : '');
    const machines: PaidMachine[] = [];
    const seen = new Set<string>();
    for (const { app, machines: appMachines } of perApp) {
      for (const machine of appMachines) {
        if (GONE_STATES.has(machine.state) || seen.has(machine.id)) continue;
        const resolved = resolveOwner(machine, states, workspaces, records);
        if (!resolved) continue;
        seen.add(machine.id);
        const price = priceFlyMachine(machine, pricing.table, monthByMachineId);
        machines.push(toPaidMachine(machine, app, resolved.owner, resolved.remoteAgentLive, price));
      }
    }
    machines.sort(compareMachines);
    return { machines, priceSource, error: null, refreshedAt: now.toISOString(), remoteAgents };
  } catch (error) {
    return failed(error);
  }
}

export const PAID_RESOURCES_INTERVAL_MS = 60_000;

let paidSnapshot: PaidResourcesSnapshot | null = null;
let paidTimer: ReturnType<typeof setInterval> | null = null;
let paidRefresh: Promise<void> | null = null;

export function getPaidResourcesSnapshot(): PaidResourcesSnapshot | null {
  return paidSnapshot;
}

/** One refresh in flight at a time; a second call joins the first. */
export function refreshPaidResources(deps: PaidResourcesDeps = defaultPaidResourcesDeps): Promise<void> {
  if (paidRefresh) return paidRefresh;
  paidRefresh = collectPaidResources(deps, paidSnapshot)
    .then((next) => {
      paidSnapshot = next;
    })
    .catch((error) => {
      console.warn('[paid-resources] refresh failed; keeping last snapshot:', errorMessage(error));
    })
    .finally(() => {
      paidRefresh = null;
    });
  return paidRefresh;
}

/** Refresh now, then every 60 s. Returns the stop function. */
export function startPaidResourcesCollector(deps: PaidResourcesDeps = defaultPaidResourcesDeps): () => void {
  if (paidTimer) return stopPaidResourcesCollector;
  void refreshPaidResources(deps);
  paidTimer = setInterval(() => {
    void refreshPaidResources(deps);
  }, PAID_RESOURCES_INTERVAL_MS);
  paidTimer.unref?.();
  return stopPaidResourcesCollector;
}

export function stopPaidResourcesCollector(): void {
  if (paidTimer) clearInterval(paidTimer);
  paidTimer = null;
}

export function resetPaidResourcesForTests(): void {
  stopPaidResourcesCollector();
  paidSnapshot = null;
  paidRefresh = null;
}
