/**
 * DockerStatsCollector — polls `docker stats` and `docker ps` every 10 seconds and
 * maintains a rolling 5-minute history (30 samples) per container.
 */

import { Effect, Schedule, Duration, Stream } from 'effect';
import { ChildProcess } from 'effect/unstable/process';
import { ChildProcessSpawner } from 'effect/unstable/process/ChildProcessSpawner';

import { noteHostToolSpawnFailed, resolveHostTool } from './host-tools.js';
import { execFileRead, spawnHelperPid } from './spawn-helper/client.js';

export interface ContainerStats {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsage: number;    // bytes
  memoryLimit: number;    // bytes
  memoryPercent: number;
  networkIn: number;      // bytes
  networkOut: number;     // bytes
  status: 'running' | 'stopped' | 'unhealthy' | 'restarting';
  /** Container labels from `docker ps` (PAN-5839): stacks group by `com.docker.compose.project`. */
  labels?: Record<string, string>;
}

export interface DockerContainerLifecycle {
  id: string;
  name: string;
  status: string;
  state?: string;
  createdAt?: string;
  /** `com.docker.compose.project` label when the container is compose-managed. */
  composeProject?: string;
}

export interface ContainerHistory {
  timestamps: number[];   // unix ms
  cpuPercent: number[];
  memoryPercent: number[];
}

interface DockerStatsRaw {
  ID: string;
  Name: string;
  CPUPerc: string;   // "1.23%"
  MemUsage: string;  // "100MiB / 2GiB"
  MemPerc: string;   // "4.88%"
  NetIO: string;     // "1.23kB / 456B"
}

interface DockerPsRaw {
  ID?: string;
  Names?: string;
  Name?: string;
  Status?: string;
  State?: string;
  CreatedAt?: string;
  Labels?: string;
}

/**
 * PAN-5972: 10 s, so a listing (recorded about 2 s after it began) stays under the 15 s after which
 * `readDockerContainerNames` starts its own `docker ps`.
 */
export const DOCKER_POLL_INTERVAL_MS = 10_000;
const HISTORY_MAX = 5 * 60_000 / DOCKER_POLL_INTERVAL_MS;
let cachedContainerLifecycleSnapshot: DockerContainerLifecycle[] = [];
let cachedContainerLifecycleObservedAt: string | null = null;

export function getCachedDockerContainerLifecycleSnapshot(): DockerContainerLifecycle[] {
  return cachedContainerLifecycleSnapshot.map(container => ({ ...container }));
}

/** When the cached listing's `docker ps` began (PAN-7059); null before the first one. */
export function getCachedDockerContainerLifecycleObservedAt(): string | null {
  return cachedContainerLifecycleObservedAt;
}

export function resetCachedDockerContainerLifecycleSnapshotForTests(): void {
  cachedContainerLifecycleSnapshot = [];
  cachedContainerLifecycleObservedAt = null;
}

/**
 * PAN-7059: `beganAt` is when the listing's `docker ps` began, never when it
 * is recorded: the collector holds a listing until `docker stats` answers,
 * about 2 s later. A listing that began before the cached one is dropped, so a
 * slow poll cannot replace the listing taken after a stack rebuild. A cached
 * stamp in the future (the clock was set back) is always replaced.
 */
export function recordDockerContainerLifecycleSnapshot(
  containers: DockerContainerLifecycle[],
  beganAt: string,
): void {
  const cachedAt = cachedContainerLifecycleObservedAt === null ? 0 : Date.parse(cachedContainerLifecycleObservedAt);
  if (Date.parse(beganAt) < cachedAt && cachedAt <= Date.now()) return;
  cachedContainerLifecycleSnapshot = containers.map(container => ({ ...container }));
  cachedContainerLifecycleObservedAt = beganAt;
}

/**
 * PAN-5839: `docker ps --format '{{json .}}'` gives labels as one
 * `k=v,k=v` string. A value may itself contain a comma (a compose
 * `config_files` list does), so a fragment without `=` joins the value
 * before it.
 */
export function parseDockerLabels(raw: string | undefined): Record<string, string> {
  const labels: Record<string, string> = {};
  if (!raw) return labels;
  let lastKey: string | null = null;
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      lastKey = part.slice(0, eq);
      labels[lastKey] = part.slice(eq + 1);
    } else if (lastKey !== null) {
      labels[lastKey] += `,${part}`;
    }
  }
  return labels;
}

function parsePercent(s: string): number {
  return parseFloat(s.replace('%', '')) || 0;
}

const BYTE_UNITS: Record<string, number> = {
  B: 1,
  kB: 1e3, KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};

function parseBytes(s: string): number {
  const m = s.trim().match(/^([\d.]+)\s*([a-zA-Z]+)?$/);
  if (!m) return 0;
  return parseFloat(m[1]) * (BYTE_UNITS[m[2] ?? 'B'] ?? 1);
}

export function parseMemUsage(s: string): { usage: number; limit: number } {
  const [a, b] = s.split('/').map(p => p.trim());
  return { usage: parseBytes(a ?? '0'), limit: parseBytes(b ?? '0') };
}

function parseNetIO(s: string): { in: number; out: number } {
  const [a, b] = s.split('/').map(p => p.trim());
  return { in: parseBytes(a ?? '0'), out: parseBytes(b ?? '0') };
}

/**
 * A docker call's outcome. PAN-5839: `failed` (spawn error, timeout, hung
 * daemon, non-zero exit) is kept apart from an empty `ok`, so "Docker did not
 * answer" is never read as "zero containers".
 */
export type DockerCommandResult = { ok: true; stdout: string } | { ok: false };

const DOCKER_MAX_BUFFER = 64 * 1024 * 1024;

// Run a docker subcommand and return its stdout. A missing docker binary
// spawns nothing (PAN-5168) and is an empty success: no Docker, no containers.
export function runDockerCommand(
  args: readonly string[],
  timeoutMs = 10000,
): Effect.Effect<DockerCommandResult, never, ChildProcessSpawner> {
  const docker = resolveHostTool('docker');
  if (docker === null) return Effect.succeed({ ok: true, stdout: '' });
  // PAN-7253: the server's polls start in the spawn helper while one runs.
  if (spawnHelperPid() !== null) {
    return Effect.promise(() => execFileRead(docker, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: DOCKER_MAX_BUFFER }).then(
      ({ stdout }): DockerCommandResult => ({ ok: true, stdout }),
      (error: unknown): DockerCommandResult => {
        noteHostToolSpawnFailed('docker', error);
        return { ok: false };
      },
    ));
  }
  return Effect.gen(function* () {
    const handle = yield* ChildProcess.make(docker, [...args], { stderr: 'ignore' });
    const chunks: Uint8Array[] = [];
    yield* Stream.runForEach(
      handle.stdout,
      (chunk) => Effect.sync(() => { chunks.push(chunk); }),
    );
    const exitCode = yield* handle.exitCode;
    if (Number(exitCode) !== 0) return { ok: false } as const;
    return { ok: true, stdout: Buffer.concat(chunks).toString('utf-8') } as const;
  }).pipe(
    Effect.scoped,
    Effect.timeout(Duration.millis(timeoutMs)),
    Effect.catch((error) => Effect.sync((): DockerCommandResult => {
      noteHostToolSpawnFailed('docker', error);
      return { ok: false };
    })),
  );
}

export class DockerStatsCollector {
  private history = new Map<string, ContainerHistory>();
  private current = new Map<string, ContainerStats>();
  private containerStatuses = new Map<string, string>(); // name → status string
  private containerLabels = new Map<string, Record<string, string>>(); // name → labels
  private stale = false;
  private polled = false;

  /**
   * One poll tick (public for the PAN-5168 spawn-count test).
   *
   * PAN-5839: a successful `docker stats --no-stream` lists exactly the
   * running containers, so it replaces the rows — a stopped or removed
   * container drops out. A successful `docker ps -a` drops rows (and
   * history) for containers that no longer exist. A failed call keeps the
   * last rows and marks the collector stale instead of clearing anything.
   */
  collect(): Effect.Effect<void, never, ChildProcessSpawner> {
    const self = this;
    return Effect.gen(function* () {
      const beganAt = new Date().toISOString();
      const [statsResult, psResult] = yield* Effect.all([
        runDockerCommand(['stats', '--no-stream', '--format', '{{json .}}'], 10000),
        runDockerCommand(['ps', '-a', '--format', '{{json .}}'], 5000),
      ], { concurrency: 2 });
      self.stale = !statsResult.ok || !psResult.ok;

      if (psResult.ok) self.recordPs(psResult.stdout, beganAt);
      if (statsResult.ok) {
        self.recordStats(statsResult.stdout);
        self.polled = true;
      }
    });
  }

  private recordPs(psOut: string, beganAt: string): void {
    const lifecycleContainers: DockerContainerLifecycle[] = [];
    this.containerStatuses.clear();
    this.containerLabels.clear();
    const existingIds = new Set<string>();
    for (const line of psOut.trim().split('\n')) {
      if (!line.trim()) continue;
      try {
        const raw = JSON.parse(line) as DockerPsRaw;
        const name = raw.Names ?? raw.Name;
        if (!raw.ID || !name) continue;
        const labels = parseDockerLabels(raw.Labels);
        const composeProject = labels['com.docker.compose.project'];
        const container: DockerContainerLifecycle = {
          id: raw.ID,
          name,
          status: raw.Status ?? '',
          state: raw.State,
          createdAt: raw.CreatedAt,
          ...(composeProject ? { composeProject } : {}),
        };
        lifecycleContainers.push(container);
        existingIds.add(raw.ID);
        this.containerStatuses.set(name, container.status.toLowerCase());
        this.containerLabels.set(name, labels);
      } catch {
        // Skip malformed JSON lines.
      }
    }
    recordDockerContainerLifecycleSnapshot(lifecycleContainers, beganAt);
    for (const id of [...this.current.keys()]) {
      if (!existingIds.has(id)) this.current.delete(id);
    }
    for (const id of [...this.history.keys()]) {
      if (!existingIds.has(id)) this.history.delete(id);
    }
  }

  private recordStats(statsOut: string): void {
    const now = Date.now();
    const next = new Map<string, ContainerStats>();
    for (const line of statsOut.trim().split('\n')) {
      if (!line.trim()) continue;
      try {
        const raw: DockerStatsRaw = JSON.parse(line);
        const mem = parseMemUsage(raw.MemUsage);
        const net = parseNetIO(raw.NetIO);
        const cpu = parsePercent(raw.CPUPerc);
        const memPct = parsePercent(raw.MemPerc);

        // `docker stats --no-stream` lists running containers only, so a row
        // that ps has no status for (a failed or older ps) is running (PAN-5839).
        const psStatus = this.containerStatuses.get(raw.Name);
        let status: ContainerStats['status'] = 'running';
        if (psStatus?.includes('unhealthy')) status = 'unhealthy';
        else if (psStatus?.includes('restarting')) status = 'restarting';
        else if (psStatus !== undefined && !psStatus.startsWith('up')) status = 'stopped';

        next.set(raw.ID, {
          id: raw.ID,
          name: raw.Name,
          cpuPercent: cpu,
          memoryUsage: mem.usage,
          memoryLimit: mem.limit,
          memoryPercent: memPct,
          networkIn: net.in,
          networkOut: net.out,
          status,
          labels: this.containerLabels.get(raw.Name) ?? {},
        });

        let hist = this.history.get(raw.ID);
        if (!hist) {
          hist = { timestamps: [], cpuPercent: [], memoryPercent: [] };
          this.history.set(raw.ID, hist);
        }
        hist.timestamps.push(now);
        hist.cpuPercent.push(cpu);
        hist.memoryPercent.push(memPct);

        if (hist.timestamps.length > HISTORY_MAX) {
          hist.timestamps = hist.timestamps.slice(-HISTORY_MAX);
          hist.cpuPercent = hist.cpuPercent.slice(-HISTORY_MAX);
          hist.memoryPercent = hist.memoryPercent.slice(-HISTORY_MAX);
        }
      } catch {
        // Skip malformed JSON lines
      }
    }
    this.current = next;
  }

  start(intervalMs = DOCKER_POLL_INTERVAL_MS): Effect.Effect<void, never, ChildProcessSpawner> {
    const self = this;
    return Effect.gen(function* () {
      yield* self.collect();
      yield* Effect.forkDetach(
        Effect.repeat(self.collect(), Schedule.fixed(Duration.millis(intervalMs))),
      );
    });
  }

  stop(): void {
    // No-op: polling fiber lifecycle is managed by the caller's Effect runtime.
  }

  getStats(): ContainerStats[] {
    return Array.from(this.current.values());
  }

  /** PAN-5847: true once a `docker stats` call has succeeded, so an empty row list means no running container rather than not read yet. */
  hasPolled(): boolean {
    return this.polled;
  }

  /** PAN-5839: true when the last tick's `docker stats` or `docker ps` call failed; the rows are the last good ones. */
  isStale(): boolean {
    return this.stale;
  }

  getHistory(containerId: string): ContainerHistory {
    return this.history.get(containerId) ?? { timestamps: [], cpuPercent: [], memoryPercent: [] };
  }
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
}
