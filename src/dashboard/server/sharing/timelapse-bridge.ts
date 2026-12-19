/**
 * The host's timelapse source for one Shared Sessions timelapse share (PRD PAN-6708 WI-10, D16).
 *
 * `attach(sink)` asks the timelapse build service for the share's target and sends the sink what
 * a viewer needs on the `timelapse` channel:
 * - `building { phase }` while the service builds, only when the phase changes for that sink; the
 *   service is asked again every `pollMs` (1 s). Each sink waits at most `maxWaitMs` (5 min) from
 *   its own attach, counting time spent inside a slow build-service call, then gets
 *   `unavailable build_failed`;
 * - `data` once the build is ready, carrying exactly what the HTML export embeds (`exportData`,
 *   the one sanitizer in `lib/timelapse/export-data.ts`, D15);
 * - `unavailable` for a failed build, a missing target or a target that is not a git repository.
 *
 * Sinks attached while a wait runs share it: one `get` per poll, whatever the number of viewers.
 * The ready payload is memoized per build result (the data object the service returned), so viewers
 * served by one result cost one sanitize, and a fresher result at the same head (new spend or
 * attribution) is sanitized again. Detaching stops the
 * wait for that sink; `close()` stops every wait. Nothing here logs the data.
 */
import type { TimelapseSharePayload } from '@overdeck/contracts';
import { parseTimelapseTargetId } from '@overdeck/contracts';

import { getProjectSync } from '../../../lib/projects.js';
import { exportableData } from '../../../lib/timelapse/export-data.js';
import { getWorkspaceById } from '../../../lib/workspaces/resolver.js';
import { getTimelapseBuildService, type TimelapseBuildResult, type TimelapseTarget } from '../services/timelapse-builds.js';
import type { TimelapseSink } from './peer-hub.js';

export const TIMELAPSE_POLL_MS = 1_000;
export const TIMELAPSE_MAX_WAIT_MS = 300_000;

export type TimelapseReadyResult = Extract<TimelapseBuildResult, { status: 'ready' }>;

export interface TimelapseBridgeDeps {
  /** `getTimelapseBuildService().get`. */
  get(target: TimelapseTarget): Promise<TimelapseBuildResult>;
  /** The export sanitizer (D15). */
  exportData(ready: TimelapseReadyResult): unknown;
  /** The share's label, `Timelapse · <name>` (D22). */
  title(target: TimelapseTarget): Promise<string>;
  pollMs?: number;
  maxWaitMs?: number;
  /** Wall clock in ms; default Date.now. */
  now?(): number;
}

interface Waiter {
  readonly sink: TimelapseSink;
  lastPhase: string | null;
  /** When this sink stops waiting for the build (ms). */
  readonly deadline: number;
}

/** The longest title a viewer accepts (`readTimelapsePayload`). */
const MAX_TITLE_CHARS = 200;

const noop = (): void => undefined;

function unavailable(reason: Extract<TimelapseSharePayload, { kind: 'unavailable' }>['reason']): TimelapseSharePayload {
  return { kind: 'unavailable', reason };
}

export class TimelapseBridge {
  private readonly target: TimelapseTarget | null;
  private readonly waiters = new Set<Waiter>();
  private running = false;
  private closed = false;
  private ready: { data: unknown; payload: TimelapseSharePayload } | null = null;
  private title: Promise<string> | null = null;

  constructor(
    private readonly targetId: string,
    private readonly deps: TimelapseBridgeDeps,
  ) {
    this.target = parseTimelapseTargetId(targetId);
  }

  async attach(sink: TimelapseSink): Promise<() => void> {
    if (this.closed) return noop;
    if (!this.target) {
      sink.send(unavailable('target_not_found'));
      return noop;
    }
    const waiter: Waiter = { sink, lastPhase: null, deadline: this.now() + (this.deps.maxWaitMs ?? TIMELAPSE_MAX_WAIT_MS) };
    this.waiters.add(waiter);
    this.start(this.target);
    return () => {
      this.waiters.delete(waiter);
    };
  }

  close(): void {
    this.closed = true;
    this.waiters.clear();
  }

  private start(target: TimelapseTarget): void {
    if (this.running) return;
    this.running = true;
    void this.run(target)
      // A throw while building the payload (for example in the sanitizer) must not leave viewers waiting.
      .catch(() => this.finish(unavailable('build_failed')))
      .finally(() => {
        this.running = false;
        // A sink that attached after the last answer went out starts a new wait.
        if (!this.closed && this.waiters.size > 0) this.start(target);
      });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Sends `build_failed` to every sink past its deadline and stops waiting for it. */
  private expire(): void {
    const now = this.now();
    for (const waiter of [...this.waiters]) {
      if (waiter.deadline > now) continue;
      this.waiters.delete(waiter);
      waiter.sink.send(unavailable('build_failed'));
    }
  }

  /** The build service's answer, or `timeout` when the earliest deadline passes first. */
  private async getBefore(target: TimelapseTarget, deadline: number): Promise<TimelapseBuildResult | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - this.now()));
    });
    const answer = this.deps.get(target).catch((): TimelapseBuildResult => ({ status: 'failed', error: 'build service error' }));
    try {
      // A late answer after the timeout is dropped: the next poll asks again.
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(target: TimelapseTarget): Promise<void> {
    const pollMs = this.deps.pollMs ?? TIMELAPSE_POLL_MS;
    while (!this.closed && this.waiters.size > 0) {
      const earliest = Math.min(...[...this.waiters].map((w) => w.deadline));
      const result = await this.getBefore(target, earliest);
      if (this.closed) return;
      this.expire();
      if (this.waiters.size === 0) return;
      if (result === 'timeout') continue;
      if (result.status !== 'building') {
        this.finish(await this.payloadFor(target, result));
        return;
      }
      for (const waiter of this.waiters) {
        if (waiter.lastPhase === result.phase) continue;
        waiter.lastPhase = result.phase;
        waiter.sink.send({ kind: 'building', phase: result.phase });
      }
      const next = Math.min(...[...this.waiters].map((w) => w.deadline));
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(pollMs, next - this.now()))));
      if (this.closed) return;
      this.expire();
    }
  }

  /** Sends the final payload to every waiting sink; each sink gets one. */
  private finish(payload: TimelapseSharePayload): void {
    if (this.closed) return;
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const waiter of waiters) waiter.sink.send(payload);
  }

  private async payloadFor(target: TimelapseTarget, result: Exclude<TimelapseBuildResult, { status: 'building' }>): Promise<TimelapseSharePayload> {
    switch (result.status) {
      case 'ready': {
        if (this.ready?.data === result.data) return this.ready.payload;
        this.title ??= this.deps.title(target).catch(() => this.targetId);
        const payload: TimelapseSharePayload = {
          kind: 'data',
          title: (await this.title).slice(0, MAX_TITLE_CHARS),
          headSha: result.headSha,
          forkT: result.forkT ?? null,
          data: this.deps.exportData(result),
        };
        this.ready = { data: result.data, payload };
        return payload;
      }
      case 'failed':
        return unavailable('build_failed');
      case 'not-found':
        return unavailable('target_not_found');
      case 'not-git':
        return unavailable('not_a_git_repo');
    }
  }
}

/** `Timelapse · <name>`: the registered project's name, or the workspace row's name; the key or id when missing (D22). */
export async function timelapseShareTitle(target: TimelapseTarget): Promise<string> {
  if (target.kind === 'project') return `Timelapse · ${getProjectSync(target.projectKey)?.name || target.projectKey}`;
  return `Timelapse · ${getWorkspaceById(target.workspaceId)?.name || target.workspaceId}`;
}

export function productionTimelapseBridgeDeps(): TimelapseBridgeDeps {
  return {
    get: (target) => getTimelapseBuildService().get(target),
    exportData: (ready) => exportableData(ready.data),
    title: timelapseShareTitle,
  };
}
