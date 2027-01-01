/**
 * Starts the jobs that stand in line when their turn comes (PAN-8212, FR-2). `queue-admit.ts` owns the rows, and this decides when.
 * The dashboard runs one `drainQueue` for each home (`services/queue-drain-service.ts`), and every look does the same four things:
 *
 * 1. It frees the places of work that is over. A report does that at once; this finds the work that could not say so: a worker in a
 *    sandbox, one that died, a start whose process ended.
 * 2. It ends whoever waited too long. The reason names the target and its limit, and the target never hears of the job.
 * 3. It gives each free place to the first in the line and starts that job through the door of everybody else, `startWorker` or
 *    `sendClient`, with the policy, the target and the budget of now. First it asks again whether the one who wanted the work may
 *    still have it, and once more just before the launch.
 * 4. It writes a failed report for every job that will never start, so nobody waits for it in vain.
 *
 * A person who asked and is not there at one look may be there at the next: an agent that is started again has no token for a moment.
 * So the first look only blocks the start, and the job keeps its position. After `CONFIRM_MS` it is refused.
 *
 * After a restart no job is started twice. A start whose process ended goes back to its position only when the log proves that nothing
 * was admitted. When its files are there it has its place, and when nobody can say, it ends with exactly these words.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { emitActivityEntry } from '../activity-logger.js';
import { readWorkerFacts, type WorkerWork } from '../agents/worker/facts.js';
import { workerDir } from '../agents/worker/ids.js';
import { defaultParentGone } from '../agents/worker/parent-gone.js';
import { readRemoteStandIn } from '../agents/worker/remote-standin.js';
import { latestWorkerReport, writeWorkerReport } from '../agents/worker/report.js';
import { type QueuedWorkerRequest, startWorker, type StartWorkerDeps, type StartWorkerOptions } from '../agents/worker/start.js';
import { endWithoutReport, WAIT_STARTUP_GRACE_MS } from '../agents/worker/wait.js';
import { releaseUnlaunched } from '../cloister/factory-limits-gate.js';
import { type QueuedClientRequest, sendClient, type SendClientDeps } from './client-send.js';
import { ledgerLog } from './log-ledger.js';
import { MatchRefusedError } from './match-guard.js';
import {
  cancelQueue, claimNext, expireQueue, onQueueChange, openQueue, QUEUE_PROCESS, type QueueCancel, type QueueEntry, type QueueKind, type QueueRecheck, refuseQueue, releaseQueue, returnQueue, startedQueue, toldEnd, untoldEnds,
} from './queue-admit.js';

export const QUEUE_LOOK_MS = 2_000;
/** How long something has to be gone before it counts. */
export const CONFIRM_MS = 10_000;
/** How often the processes of running work are looked at while somebody waits, and while nobody does. */
const DEEP_LOOK_MS = 10_000;
const IDLE_DEEP_LOOK_MS = 60_000;
/** A process id can belong to somebody else by now, so an older start of another process is not believed. */
const START_MAX_MS = 3_600_000;

/** A job whose turn has come. */
export interface WaitingJob {
  readonly workerId: string;
  readonly kind: QueueKind;
  readonly issueId: string;
  readonly parentId: string | null;
  readonly work?: WorkerWork;
  readonly recheck?: QueueRecheck;
}

export interface QueueRefusal {
  readonly code: string;
  readonly text: string;
}

export interface QueueDrainDeps {
  /** Why whoever asked may not have this work now, or null. */
  mayStart: (job: WaitingJob) => Promise<QueueRefusal | null>;
  /** What the door of the job would check now: the match by capabilities, and the work of a bot. Asked once for a start. */
  again?: (job: WaitingJob) => Promise<Pick<StartWorkerOptions, 'confirm' | 'policy'>>;
  parentGone?: (parentId: string) => Promise<boolean | null>;
  worker?: StartWorkerDeps;
  client?: SendClientDeps;
  /** How a worker without a report ended; null while it may still run. */
  endOf?: typeof endWithoutReport;
  /** Gives back what a start set aside whose process ended. */
  releaseBudget?: (workerId: string) => Promise<void>;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => number;
}

export interface QueueDrain {
  /** One look at the whole line. The starts go on after it. */
  pass(): Promise<void>;
  /** When every start of an earlier look is over. */
  settled(): Promise<void>;
  start(): void;
  stop(): void;
}

const PARENT_GONE: QueueRefusal = { code: 'parent-ended', text: 'Its parent ended while it waited, so nobody would read its report. Nothing was started or sent.' };

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function jobOf({ workerId, target: { kind }, request }: QueueEntry): WaitingJob {
  const { issueId, parentId, recheck, work } = request as QueuedWorkerRequest & QueuedClientRequest;
  return { workerId, kind, issueId, parentId, recheck, ...(work ? { work } : {}) };
}

let telling: Promise<void> | null = null;

/** Writes the report of every job that was never started. */
export async function tellEnded(): Promise<void> {
  // A second call must see what ended during the first.
  while (telling) await telling;
  telling = (async () => {
    for (const { workerId, reason } of untoldEnds()) {
      // Its folder can be gone, with everybody who knew the id.
      if (existsSync(workerDir(workerId)) && await latestWorkerReport(workerId) === null) await writeWorkerReport(workerId, { status: 'failed', body: reason });
      toldEnd(workerId);
    }
  })().finally(() => { telling = null; });
  await telling;
}

/** Takes a worker out of the line. The caller has checked whose it is. */
export async function cancelWaiting(workerId: string): Promise<QueueCancel> {
  const result = cancelQueue(workerId);
  if (result === 'canceled') await tellEnded();
  return result;
}

export function drainQueue(deps: QueueDrainDeps): QueueDrain {
  const now = deps.now ?? Date.now;
  const endOf = deps.endOf ?? endWithoutReport;
  const starts = new Set<Promise<void>>();
  /** Since when something is gone. */
  const missing = new Map<string, number>();
  let deepAt = 0;
  let running: Promise<void> | null = null;

  /** Whether `key` has been gone for long enough. */
  function isGone(key: string, gone: boolean): boolean {
    if (!gone) {
      missing.delete(key);
      return false;
    }
    const since = missing.get(key) ?? now();
    missing.set(key, since);
    if (now() - since < CONFIRM_MS) return false;
    missing.delete(key);
    return true;
  }

  /** The start of a process that ended, or of one before this dashboard. */
  async function recover(entry: QueueEntry): Promise<void> {
    const { workerId, delegationId, request, target } = entry;
    if (await readRemoteStandIn(workerId) !== null || existsSync(join(workerDir(workerId), 'state.json')) || await readWorkerFacts(workerId) !== null) return startedQueue(workerId);
    await (deps.releaseBudget ?? releaseUnlaunched)(workerId);
    // The log admits a job just before anything is made for it.
    const logged = delegationId === null ? null : ledgerLog.get(delegationId);
    if (logged?.state === 'queued' && request !== null) return returnQueue(workerId);
    if (logged?.outcome === 'canceled') refuseQueue(entry, 'canceled', `Canceled while it waited for ${target.label}. Nothing was started or sent.`, now());
    else refuseQueue(entry, 'start-lost', `Overdeck stopped while it started this work at ${target.label}. It is not known how far that got, so it is not started again. Look for what it did before you ask for it again.`, now());
  }

  const isForeignEnd = ({ leasedBy, leasedAt }: QueueEntry): boolean => {
    if (leasedBy === QUEUE_PROCESS) return false;
    const pid = Number(leasedBy?.split(':')[0]);
    return pid === process.pid || now() - (leasedAt ?? 0) > START_MAX_MS || !(deps.isProcessAlive ?? processAlive)(pid);
  };

  /** Frees the place of work that is over. `deep` also looks whether its process is there. */
  async function reconcile(entry: QueueEntry, deep: boolean): Promise<void> {
    const { workerId, state, target, leasedAt } = entry;
    if (state === 'leased') return isForeignEnd(entry) ? recover(entry) : undefined;
    const standIn = await readRemoteStandIn(workerId);
    if (await latestWorkerReport(workerId) !== null || (standIn !== null && standIn.state !== 'running')) return void releaseQueue(workerId);
    if (!deep || standIn !== null) return;
    const startedAt = Date.parse((await readWorkerFacts(workerId))?.startedAt ?? '') || (leasedAt ?? 0);
    const isOver = now() - startedAt > WAIT_STARTUP_GRACE_MS && (target.kind === 'a2a' || await endOf(workerId) !== null);
    if (isGone(`worker ${workerId}`, isOver)) releaseQueue(workerId, 'gone');
  }

  async function refusalOf(job: WaitingJob): Promise<QueueRefusal | null> {
    // The agent of an issue need not run while a bot has work done beside it.
    if (job.parentId !== null && !job.work && await (deps.parentGone ?? defaultParentGone)(job.parentId) === true) return PARENT_GONE;
    return deps.mayStart(job);
  }

  async function promote(entry: QueueEntry): Promise<void> {
    const { workerId, delegationId, target, request } = entry;
    const job = jobOf(entry);
    try {
      const refusal = await refusalOf(job).catch((error: unknown) => {
        console.warn(`[delegation-queue] could not check who asked for ${workerId}: ${messageOf(error)}`);
        return 'unknown' as const;
      });
      // Nobody can say, so it waits, at the longest until its time is over.
      if (refusal === 'unknown') return returnQueue(workerId);
      if (isGone(`asker ${workerId}`, refusal !== null)) return void refuseQueue(entry, refusal!.code, refusal!.text, now());
      if (refusal !== null) return returnQueue(workerId);

      const { policy, confirm } = await deps.again?.(job) ?? {};
      const again = {
        delegationId, policy,
        async confirm() {
          const late = await refusalOf(job);
          if (late) throw new MatchRefusedError(late.code, late.text);
          await confirm?.();
        },
      };
      if (target.kind === 'a2a') await sendClient({ ...request as QueuedClientRequest, ...again }, { ...deps.client, turnOf: workerId });
      else await startWorker({ ...request as QueuedWorkerRequest, ...again }, { ...deps.worker, turnOf: workerId });
      emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'timeline', message: `Worker ${workerId} got its place at ${target.label} and was started`, issueId: job.issueId, details: JSON.stringify({ workerId }) });
    } catch (error) {
      const { code } = error as { code?: unknown };
      // Does nothing to a worker that was launched and failed after that: it has its place until it is gone.
      const isOver = refuseQueue(entry, typeof code === 'string' ? code : 'refused', messageOf(error), now());
      ledgerLog.refuse(delegationId, typeof code === 'string' ? code : null, messageOf(error));
      if (!isOver) console.warn(`[delegation-queue] the start of ${workerId} failed: ${messageOf(error)}`);
    } finally {
      await tellEnded();
    }
  }

  function track(start: Promise<void>): void {
    const tracked = start.catch((error: unknown) => console.warn(`[delegation-queue] ${messageOf(error)}`)).finally(() => { starts.delete(tracked); });
    starts.add(tracked);
  }

  async function look(): Promise<void> {
    const open = openQueue();
    const wanted = new Set(open.filter(({ state }) => state === 'waiting').map(({ target }) => target.key));
    const deep = now() - deepAt >= (wanted.size > 0 ? DEEP_LOOK_MS : IDLE_DEEP_LOOK_MS);
    if (deep) deepAt = now();
    for (const entry of open) {
      if (entry.state === 'waiting' || !(deep || entry.state === 'leased' || wanted.has(entry.target.key))) continue;
      await reconcile(entry, deep).catch((error: unknown) => console.warn(`[delegation-queue] could not look at ${entry.workerId}: ${messageOf(error)}`));
    }
    expireQueue(now());
    for (const key of new Set(openQueue().filter(({ state }) => state === 'waiting').map(({ target }) => target.key))) {
      for (let next = claimNext(key, now()); next !== null; next = claimNext(key, now())) track(promote(next));
    }
    await tellEnded();
  }

  function pass(): Promise<void> {
    running ??= look().finally(() => { running = null; });
    return running;
  }

  let timer: NodeJS.Timeout | null = null;
  let soon: NodeJS.Timeout | null = null;
  let unlisten = (): void => {};
  const tick = (): void => void pass().catch((error: unknown) => console.warn(`[delegation-queue] ${messageOf(error)}`));

  return {
    pass,
    async settled() {
      while (starts.size > 0) await Promise.all(starts);
    },
    start() {
      if (timer) return;
      timer = setInterval(tick, QUEUE_LOOK_MS);
      timer.unref?.();
      // A place that became free goes to the next one at once. The change can come from within a transaction, so not in the same step.
      unlisten = onQueueChange(() => {
        soon ??= setTimeout(() => {
          soon = null;
          void (running ?? Promise.resolve()).finally(tick);
        }, 0);
      });
      tick();
    },
    stop() {
      if (timer) clearInterval(timer);
      if (soon) clearTimeout(soon);
      timer = soon = null;
      unlisten();
    },
  };
}
