/**
 * Fly compute observer (PAN-5841 WI-4, D-3, D-4).
 *
 * Lifecycle actions Overdeck takes are recorded at the FlyApiClient door. State changes Overdeck does not make (a
 * watchdog self-stop, a failure, a destroy from outside Overdeck) are recorded here: every 60 s the deacon child's
 * hygiene scheduler runs `observeThenSweepFlyMachines`, which observes before `sweepFlyMachines` runs, because the
 * sweep destroys a stopped linked machine and the stop time would be lost.
 *
 * An observed transition carries Fly's own time: the newest machine event whose status equals the current state,
 * else `updated_at`, else the observation time. A destroy seen as a 404 has no Fly time and uses the observation
 * time. With no target machine the observer builds no Fly client and makes no API call; a rejected token ends the
 * pass with one line and appends nothing. It never touches overdeck.db.
 */

import { listFlyMachines, type FlyMachineRecord } from '../anywhere/fly/machine-store.js';
import { loadFlyApi } from '../anywhere/fly/provision.js';
import { summarizeComputeMachines, type ComputeMachineSummary, type ComputeState } from '../costs/compute-cost.js';
import {
  appendComputeEvent,
  readComputeEvents,
  type ComputeEvent,
  type ComputeGuest,
  type ComputeLifecycleKind,
  type NewComputeEvent,
} from '../costs/compute-events.js';
import { FlyApiError, flyTokenRejectedMessage, isFlyAuthError, type FlyApiClient, type FlyMachine } from './fly-api.js';
import { sweepFlyMachines } from './fly-machine-loops.js';

export interface ComputeObserverDeps {
  readEvents: () => ComputeEvent[];
  append: (event: NewComputeEvent) => Promise<void>;
  listRecords: () => Promise<FlyMachineRecord[]>;
  api: () => Promise<Pick<FlyApiClient, 'getMachine'>>;
  now: () => number;
}

type ObservedMachine = FlyMachine & {
  updated_at?: string;
  events?: Array<{ status?: string; timestamp?: number }>;
};

interface Target {
  appName: string;
  machineId: string;
  machineName: string | null;
  region: string | null;
  /** Null for a first sighting: a fly-machines.json record with no lifecycle events yet. */
  summary: ComputeMachineSummary | null;
}

const OBSERVED_KIND: Record<string, ComputeLifecycleKind> = {
  started: 'started',
  stopped: 'stopped',
  failed: 'stopped',
  suspended: 'suspended',
  destroyed: 'destroyed',
  destroying: 'destroyed',
};

const CATEGORY: Record<ComputeLifecycleKind, ComputeState> = {
  created: 'running',
  started: 'running',
  stopped: 'stopped',
  suspended: 'stopped',
  destroyed: 'destroyed',
};

const defaultDeps: ComputeObserverDeps = {
  readEvents: readComputeEvents,
  append: appendComputeEvent,
  listRecords: listFlyMachines,
  api: loadFlyApi,
  now: Date.now,
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Map a Fly machine state to a lifecycle kind; transitional and unknown states are skipped this pass. */
function observedKind(state: string): ComputeLifecycleKind | null {
  return OBSERVED_KIND[state] ?? null;
}

/** D-4: the first usable of the matching Fly event's time, `updated_at`, then now. */
function transitionTs(machine: ObservedMachine, lastTs: number, now: number): number {
  const usable = (ts: number | undefined): ts is number =>
    typeof ts === 'number' && Number.isFinite(ts) && ts > lastTs && ts <= now;
  const event = machine.events
    ?.filter((e) => e.status === machine.state && typeof e.timestamp === 'number')
    .sort((a, b) => b.timestamp! - a.timestamp!)[0];
  const eventTs = event?.timestamp;
  if (usable(eventTs)) return eventTs;
  const updated = machine.updated_at ? Date.parse(machine.updated_at) : Number.NaN;
  if (usable(updated)) return updated;
  return now;
}

function guestOf(machine: FlyMachine): ComputeGuest | null {
  const guest = machine.config?.guest;
  return guest ? { cpuKind: guest.cpu_kind, cpus: guest.cpus, memoryMb: guest.memory_mb } : null;
}

/** One observer pass. Returns log lines; never throws for a single machine's failure. */
export async function observeComputeMachines(overrides: Partial<ComputeObserverDeps> = {}): Promise<string[]> {
  const deps: ComputeObserverDeps = { ...defaultDeps, ...overrides };
  const now = deps.now();
  const summaries = summarizeComputeMachines(deps.readEvents(), now);
  const tracked = new Set(summaries.map((s) => s.machineId));

  const targets: Target[] = summaries
    .filter((s) => s.state !== 'destroyed')
    .map((s) => ({ appName: s.appName, machineId: s.machineId, machineName: s.machineName, region: s.region, summary: s }));
  for (const record of await deps.listRecords()) {
    if (tracked.has(record.machineId)) continue;
    tracked.add(record.machineId);
    targets.push({
      appName: record.appName,
      machineId: record.machineId,
      machineName: record.machineName,
      region: record.region,
      summary: null,
    });
  }
  if (targets.length === 0) return [];

  let api: Pick<FlyApiClient, 'getMachine'>;
  try {
    api = await deps.api();
  } catch (error) {
    return [`compute observer: no Fly client: ${message(error)}`];
  }

  const lines: string[] = [];
  const append = async (target: Target, event: Omit<NewComputeEvent, 'provider' | 'appName' | 'machineId' | 'issueId' | 'source'>) => {
    try {
      await deps.append({
        provider: 'fly-machine',
        appName: target.appName,
        machineId: target.machineId,
        issueId: null,
        source: 'observed',
        ...event,
      });
      lines.push(`compute observer: ${target.machineId} ${event.kind} (observed)`);
    } catch (error) {
      lines.push(`compute observer: ${target.machineId} append failed: ${message(error)}`);
    }
  };

  for (const target of targets) {
    let machine: ObservedMachine;
    try {
      machine = await api.getMachine(target.appName, target.machineId);
    } catch (error) {
      if (error instanceof FlyApiError && error.statusCode === 404) {
        if (target.summary) {
          await append(target, { kind: 'destroyed', machineName: target.machineName, region: target.region, guest: null, ts: now });
        }
        continue;
      }
      if (isFlyAuthError(error)) {
        lines.push(`compute observer: ${flyTokenRejectedMessage(error)}`);
        return lines;
      }
      lines.push(`compute observer: ${target.machineId} indeterminate: ${message(error)}`);
      continue;
    }

    const kind = observedKind(machine.state);
    if (!kind) continue;
    const guest = guestOf(machine);
    const machineName = machine.name || target.machineName;
    const region = machine.region || target.region;
    const { summary } = target;

    if (!summary) {
      await append(target, { kind, machineName, region, guest, ts: now });
    } else if (CATEGORY[kind] !== summary.state) {
      await append(target, { kind, machineName, region, guest, ts: transitionTs(machine, summary.lastStateEventAt, now) });
    } else if (summary.guest === null && guest !== null) {
      await append(target, { kind, machineName, region, guest, ts: now });
    }
  }
  return lines;
}

/** D-3: observe, then sweep, in one scheduler entry. An observer failure never stops the sweep. */
export async function observeThenSweepFlyMachines(
  deps: { observe: () => Promise<string[]>; sweep: () => Promise<string[]> } = {
    observe: () => observeComputeMachines(),
    sweep: () => sweepFlyMachines(),
  },
): Promise<string[]> {
  let observeLines: string[];
  try {
    observeLines = await deps.observe();
  } catch (error) {
    observeLines = [`compute observer failed: ${message(error)}`];
  }
  return [...observeLines, ...(await deps.sweep())];
}
