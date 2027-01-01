/**
 * `queued.json` (PAN-8212): the write-once facts of a worker that had to wait for a place at its target. It is there as soon as the
 * caller has the worker id, and the work begins later: `worker.json` then names a local worker and `remote.json` a run at an external
 * agent. When nothing is ever started, a report says why.
 *
 * So these files alone say whether a worker still waits, also to a command in a sandbox that cannot read `overdeck.db`. The line itself
 * is `src/lib/fleet/queue-admit.ts`.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readWorkerFacts, type WorkerFacts } from './facts.js';
import { workerDir } from './ids.js';
import { readRemoteStandIn } from './remote-standin.js';
import { latestWorkerReport } from './report.js';

export interface QueuedFacts extends Pick<WorkerFacts, 'id' | 'issueId' | 'parentId' | 'name' | 'startedBy' | 'work'> {
  /** The name of the target that it waited for. */
  target: string;
  queuedAt: string;
}

/** A harness needs this long after the launch until it can be seen. */
const STARTING_MS = 60_000;

const queuedFactsPath = (id: string): string => join(workerDir(id), 'queued.json');

export async function writeQueuedFacts(facts: QueuedFacts): Promise<void> {
  await writeFile(queuedFactsPath(facts.id), `${JSON.stringify(facts, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

/** Null for a worker that never waited. */
export async function readQueuedFacts(id: string): Promise<QueuedFacts | null> {
  try {
    return JSON.parse(await readFile(queuedFactsPath(id), 'utf8')) as QueuedFacts;
  } catch {
    return null;
  }
}

/** Its facts while it waits or is being started, so nobody takes it for a dead worker. Null once its own files say how it is. */
export async function stillQueued(id: string, now: number = Date.now()): Promise<QueuedFacts | null> {
  const queued = await readQueuedFacts(id);
  if (queued === null || await readRemoteStandIn(id) !== null || await latestWorkerReport(id) !== null) return null;
  const started = await readWorkerFacts(id);
  return started === null || now - Date.parse(started.startedAt) < STARTING_MS ? queued : null;
}
