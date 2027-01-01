/**
 * `pan worker list` source (PAN-3920 W14): every `agent-*-worker-*` directory
 * with its write-once facts and newest report. State is read live from the
 * liveness oracle by the caller; nothing here stores it.
 */
import { readdir } from 'node:fs/promises';

import { agentsRoot, isWorkerId } from './ids.js';
import { latestWorkerReport, type WorkerReport } from './report.js';
import { readWorkerFacts, type WorkerFacts } from './facts.js';
import { type QueuedFacts, readQueuedFacts } from './queued.js';
import { readRemoteStandIn, type RemoteStandIn } from './remote-standin.js';

export interface WorkerListing {
  readonly id: string;
  readonly facts: WorkerFacts | null;
  readonly latestReport: WorkerReport | null;
  /** For a worker that runs elsewhere, which has no facts here. */
  readonly standIn?: RemoteStandIn;
  /** For one that stood in the line of its target and was never started, or not yet (PAN-8212). */
  readonly queued?: QueuedFacts;
}

export async function listWorkers(filter: { issueId?: string; parentId?: string; workId?: string } = {}): Promise<WorkerListing[]> {
  const names = await readdir(agentsRoot()).catch(() => [] as string[]);
  const issue = filter.issueId?.toLowerCase();
  const listings: WorkerListing[] = [];
  for (const id of names.filter(isWorkerId).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
    if (issue && !id.startsWith(`agent-${issue}-worker-`)) continue;
    const facts = await readWorkerFacts(id);
    const standIn = facts ? null : await readRemoteStandIn(id);
    const queued = facts ?? standIn ? null : await readQueuedFacts(id);
    if (filter.parentId && (facts ?? standIn ?? queued)?.parentId?.toLowerCase() !== filter.parentId.toLowerCase()) continue;
    if (filter.workId && (facts ?? queued)?.work?.id !== filter.workId) continue;
    listings.push({ id, facts, latestReport: await latestWorkerReport(id), ...(standIn ? { standIn } : {}), ...(queued ? { queued } : {}) });
  }
  return listings;
}
