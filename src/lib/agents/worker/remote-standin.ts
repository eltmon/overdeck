/**
 * Stand-in workers (PAN-4651 D-4651-5): a worker that runs on another machine
 * keeps a local agent directory `~/.overdeck/agents/<localId>/` holding
 * `remote.json` and the owner's reports mirrored into `reports/<seq>.json`, so
 * `pan worker wait` and the parent read it like a local worker.
 *
 * The owner is the authority (NFR-3): `remote.json` records only where the
 * worker runs and the follower's last observation. It is written 0600 through a
 * temp file + rename. A stand-in never has a `state.json`: it is not an agent
 * state row.
 *
 * PAN-8205: a task sent to an external A2A agent has one too, with `a2a` set.
 * No machine link stands behind it: `src/lib/fleet/client-send.ts` in this
 * dashboard is its only follower, so the machine follower and the fleet stop
 * leave it alone.
 *
 * PAN-8213: a change that the one owner of a vendor makes has one too, with `ownerWrite` set. It runs on this computer, in the
 * chat of that bot, and `services/managed-bots/write-route.ts` is its only follower.
 *
 * Both writes here also tell the delegation log how the work ended (PAN-8211), and the end frees its place at the agent (PAN-8212).
 */
import { access, chmod, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DelegationOutcome } from '@overdeck/contracts';

import { ledgerLog } from '../../fleet/log-ledger.js';
import { releaseQueue } from '../../fleet/queue-admit.js';
import { agentsRoot, isWorkerId, reportsDir, workerDir } from './ids.js';
import type { WorkerReport } from './report.js';

export type A2aOutcome = DelegationOutcome;

export interface A2aRun {
  /** The registered agent (`src/lib/fleet/client-register.ts`), and which registration of it. */
  agentId: string;
  registeredAt: string;
  messageId: string;
  /** The agent's id for the task; null until it answered. */
  taskId: string | null;
  contextKey: string;
  deadlineAt: string;
  outcome: A2aOutcome | null;
  endedAt: string | null;
}

export interface RemoteStandIn {
  v: 1;
  environmentId: string;
  label: string;
  /** The worker id on the owner. */
  remoteId: string;
  parentId: string | null;
  issueId: string;
  createdAt: string;
  state: 'running' | 'exited' | 'stopped';
  /** The highest owner report `seq` mirrored here. */
  lastSeq: number;
  lastSeenAt: string | null;
  lastAssistantMessage: string | null;
  idleAgeMs: number | null;
  /** Set while the owner cannot be reached; the wait keeps waiting. */
  unreachableSince: string | null;
  /** PAN-8205: set for a task of an external agent. `environmentId` is then `a2a`, `label` and `remoteId` the agent's id. */
  a2a?: A2aRun;
  /** PAN-8213: set for a change at a vendor. `environmentId` is then `owner`; `label` and `remoteId` do not say who the owner is. */
  ownerWrite?: { requestId: string; outcome: A2aOutcome | null; endedAt: string | null };
  name?: string;
}

export const A2A_ENVIRONMENT = 'a2a';
export const OWNER_ENVIRONMENT = 'owner';

/** Whether this dashboard follows it itself. No linked machine stands behind it then. */
export const isFollowedHere = ({ a2a, ownerWrite }: RemoteStandIn): boolean => a2a !== undefined || ownerWrite !== undefined;

export function remoteStandInPath(localId: string): string {
  return join(workerDir(localId), 'remote.json');
}

export async function writeRemoteStandIn(localId: string, standIn: RemoteStandIn): Promise<void> {
  const target = remoteStandInPath(localId);
  const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temp, `${JSON.stringify(standIn, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, target);
  const end = standIn.a2a ?? standIn.ownerWrite;
  if (standIn.state === 'running') return;
  ledgerLog.ended(localId, end?.outcome ?? (standIn.state === 'stopped' ? 'stopped' : 'lost'), end?.endedAt);
  releaseQueue(localId);
}

function isStandIn(value: unknown): value is RemoteStandIn {
  const standIn = value as Partial<RemoteStandIn> | null;
  return !!standIn && standIn.v === 1 && typeof standIn.environmentId === 'string' && typeof standIn.remoteId === 'string'
    && typeof standIn.lastSeq === 'number' && (standIn.state === 'running' || standIn.state === 'exited' || standIn.state === 'stopped');
}

/** The stand-in record of a local worker id; null for a local worker or an unreadable file. */
export async function readRemoteStandIn(localId: string): Promise<RemoteStandIn | null> {
  try {
    const parsed = JSON.parse(await readFile(remoteStandInPath(localId), 'utf8')) as unknown;
    return isStandIn(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Every stand-in under `~/.overdeck/agents/`. Only worker folders can hold one; the folder has thousands of others. */
export async function listRemoteStandIns(): Promise<Array<{ localId: string; standIn: RemoteStandIn }>> {
  const names = (await readdir(agentsRoot()).catch(() => [] as string[])).filter(isWorkerId);
  const found = await Promise.all(names.map(async (localId) => ({ localId, standIn: await readRemoteStandIn(localId) })));
  return found.filter((entry): entry is { localId: string; standIn: RemoteStandIn } => entry.standIn !== null);
}

/**
 * Mirror one owner report into the stand-in, keeping the owner's `seq` and the
 * `pan worker report` file format. An existing file is left alone (the report
 * was mirrored already). The follower is the only writer of a stand-in, one
 * poll at a time; the rename makes each file appear whole.
 */
export async function mirrorRemoteReport(localId: string, report: WorkerReport): Promise<void> {
  const dir = reportsDir(localId);
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${String(report.seq).padStart(4, '0')}.json`);
  const record: WorkerReport = {
    seq: report.seq,
    at: report.at,
    status: report.status,
    body: report.body,
    ...(report.git ? { git: report.git } : {}),
    ...(report.verdict ? { verdict: report.verdict } : {}),
  };
  if (await access(target).then(() => true, () => false)) return;
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await rename(temp, target);
  ledgerLog.reported(localId, record);
}
