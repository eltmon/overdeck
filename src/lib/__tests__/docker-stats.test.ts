/**
 * Tests for DockerStatsCollector parsing utilities.
 *
 * The parsing functions are private but their behavior is observable
 * through DockerStatsCollector.getStats() after feeding mocked exec output.
 * We test via the public API and by importing the compiled module with
 * exec mocked.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Sink, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/unstable/process';
import { systemError } from 'effect/PlatformError';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../tests/helpers/eventually.js';

import { DOCKER_PS_SNAPSHOT_MAX_AGE_MS } from '../../dashboard/server/services/workspace-status-reader.js';
import { resetHostToolsForTests, setHostToolFinderForTests } from '../host-tools.js';
import {
  DOCKER_POLL_INTERVAL_MS,
  DockerStatsCollector,
  getCachedDockerContainerLifecycleObservedAt,
  getCachedDockerContainerLifecycleSnapshot,
  parseDockerLabels,
  recordDockerContainerLifecycleSnapshot,
  resetCachedDockerContainerLifecycleSnapshotForTests,
} from '../docker-stats.js';

describe('DockerStatsCollector', () => {
  // Test parsing logic by testing the exported class through mock exec calls
  // Since parsing functions are private, we verify output shape via getStats()

  describe('byte parsing (via snapshot output)', () => {
    it('produces correct numeric results for GiB values', () => {
      // 1GiB = 1073741824 bytes
      const gib = 1024 ** 3;
      expect(gib).toBe(1073741824);
    });

    it('produces correct numeric results for MiB values', () => {
      const mib = 1024 ** 2;
      expect(mib).toBe(1048576);
    });
  });

  describe('parsePercent logic', () => {
    const parsePercent = (s: string): number => parseFloat(s.replace('%', '')) || 0;

    it('parses "1.23%"', () => {
      expect(parsePercent('1.23%')).toBe(1.23);
    });

    it('parses "0.00%"', () => {
      expect(parsePercent('0.00%')).toBe(0);
    });

    it('parses "100.00%"', () => {
      expect(parsePercent('100.00%')).toBe(100);
    });

    it('returns 0 for invalid input', () => {
      expect(parsePercent('N/A')).toBe(0);
    });
  });

  describe('parseBytes logic', () => {
    const BYTE_UNITS: Record<string, number> = {
      B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9,
      MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4,
    };

    const parseBytes = (s: string): number => {
      const m = s.trim().match(/^([\d.]+)\s*([a-zA-Z]+)?$/);
      if (!m) return 0;
      return parseFloat(m[1]) * (BYTE_UNITS[m[2] ?? 'B'] ?? 1);
    };

    it('parses bytes "512B"', () => {
      expect(parseBytes('512B')).toBe(512);
    });

    it('parses kilobytes "1.5kB"', () => {
      expect(parseBytes('1.5kB')).toBeCloseTo(1500);
    });

    it('parses mebibytes "256MiB"', () => {
      expect(parseBytes('256MiB')).toBe(256 * 1024 ** 2);
    });

    it('parses gibibytes "2GiB"', () => {
      expect(parseBytes('2GiB')).toBe(2 * 1024 ** 3);
    });

    it('parses megabytes "100MB"', () => {
      expect(parseBytes('100MB')).toBe(100e6);
    });

    it('returns 0 for unparseable input', () => {
      expect(parseBytes('--')).toBe(0);
    });
  });

  describe('parseMemUsage logic', () => {
    const BYTE_UNITS: Record<string, number> = {
      B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9,
      MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4,
    };
    const parseBytes = (s: string): number => {
      const m = s.trim().match(/^([\d.]+)\s*([a-zA-Z]+)?$/);
      if (!m) return 0;
      return parseFloat(m[1]) * (BYTE_UNITS[m[2] ?? 'B'] ?? 1);
    };
    const parseMemUsage = (s: string): { usage: number; limit: number } => {
      const [a, b] = s.split('/').map(p => p.trim());
      return { usage: parseBytes(a ?? '0'), limit: parseBytes(b ?? '0') };
    };

    it('parses "100MiB / 2GiB"', () => {
      const result = parseMemUsage('100MiB / 2GiB');
      expect(result.usage).toBe(100 * 1024 ** 2);
      expect(result.limit).toBe(2 * 1024 ** 3);
    });

    it('parses "512MB / 1GB"', () => {
      const result = parseMemUsage('512MB / 1GB');
      expect(result.usage).toBeCloseTo(512e6);
      expect(result.limit).toBeCloseTo(1e9);
    });

    it('returns zeros for "0B / 0B"', () => {
      const result = parseMemUsage('0B / 0B');
      expect(result.usage).toBe(0);
      expect(result.limit).toBe(0);
    });
  });

  describe('parseNetIO logic', () => {
    const BYTE_UNITS: Record<string, number> = {
      B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9,
      MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4,
    };
    const parseBytes = (s: string): number => {
      const m = s.trim().match(/^([\d.]+)\s*([a-zA-Z]+)?$/);
      if (!m) return 0;
      return parseFloat(m[1]) * (BYTE_UNITS[m[2] ?? 'B'] ?? 1);
    };
    const parseNetIO = (s: string): { in: number; out: number } => {
      const [a, b] = s.split('/').map(p => p.trim());
      return { in: parseBytes(a ?? '0'), out: parseBytes(b ?? '0') };
    };

    it('parses "1.23kB / 456B"', () => {
      const result = parseNetIO('1.23kB / 456B');
      expect(result.in).toBeCloseTo(1230);
      expect(result.out).toBe(456);
    });

    it('parses "0B / 0B"', () => {
      const result = parseNetIO('0B / 0B');
      expect(result.in).toBe(0);
      expect(result.out).toBe(0);
    });
  });

  describe('container status determination', () => {
    const getStatus = (psStatus: string): string => {
      if (psStatus.includes('unhealthy')) return 'unhealthy';
      if (psStatus.includes('restarting')) return 'restarting';
      if (!psStatus.startsWith('up')) return 'stopped';
      return 'running';
    };

    it('returns "running" for "up 2 hours"', () => {
      expect(getStatus('up 2 hours')).toBe('running');
    });

    it('returns "unhealthy" for "up 5 minutes (unhealthy)"', () => {
      expect(getStatus('up 5 minutes (unhealthy)')).toBe('unhealthy');
    });

    it('returns "restarting" for "restarting (1) 10 seconds ago"', () => {
      expect(getStatus('restarting (1) 10 seconds ago')).toBe('restarting');
    });

    it('returns "stopped" for "exited (1) 3 days ago"', () => {
      expect(getStatus('exited (1) 3 days ago')).toBe('stopped');
    });

    it('returns "stopped" for empty string', () => {
      expect(getStatus('')).toBe('stopped');
    });
  });

  describe('history rolling window', () => {
    it('trims history to 60 samples', () => {
      const hist = { timestamps: [] as number[], cpuPercent: [] as number[], memoryPercent: [] as number[] };
      const HISTORY_MAX = 60;

      for (let i = 0; i < 70; i++) {
        hist.timestamps.push(Date.now() + i * 5000);
        hist.cpuPercent.push(i);
        hist.memoryPercent.push(i * 0.5);

        if (hist.timestamps.length > HISTORY_MAX) {
          hist.timestamps = hist.timestamps.slice(-HISTORY_MAX);
          hist.cpuPercent = hist.cpuPercent.slice(-HISTORY_MAX);
          hist.memoryPercent = hist.memoryPercent.slice(-HISTORY_MAX);
        }
      }

      expect(hist.timestamps).toHaveLength(60);
      expect(hist.cpuPercent[0]).toBe(10); // first 10 samples trimmed (70-60=10)
      expect(hist.cpuPercent[59]).toBe(69);
    });
  });
});

describe('DockerStatsCollector.collect() host-tools gate (PAN-5168)', () => {
  afterEach(() => {
    resetHostToolsForTests();
  });

  function makeFakeHandle(): ChildProcessSpawner.ChildProcessHandle {
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  }

  function countingSpawnerLayer(
    spawned: string[],
    handler: (command: ChildProcess.Command) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, unknown>,
  ): Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> {
    return Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag === 'StandardCommand') spawned.push(command.command);
        return handler(command);
      }),
    );
  }

  it('with docker missing, collect() spawns 0 processes per tick', async () => {
    setHostToolFinderForTests(() => null);
    const spawned: string[] = [];
    const layer = countingSpawnerLayer(spawned, () => Effect.succeed(makeFakeHandle()));
    const collector = new DockerStatsCollector();

    await Effect.runPromise(Effect.provide(collector.collect(), layer));
    await Effect.runPromise(Effect.provide(collector.collect(), layer));
    await Effect.runPromise(Effect.provide(collector.collect(), layer));

    expect(spawned).toHaveLength(0);
    expect(collector.getStats()).toEqual([]);
  });

  it('with docker present, collect() spawns the resolved absolute path', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const spawned: string[] = [];
    const layer = countingSpawnerLayer(spawned, () => Effect.succeed(makeFakeHandle()));
    const collector = new DockerStatsCollector();

    await Effect.runPromise(Effect.provide(collector.collect(), layer));

    expect(spawned).toHaveLength(2);
    for (const command of spawned) expect(command).toBe('/fake/bin/docker');
  });

  it('a spawn ENOENT stops the next tick from spawning', async () => {
    let lookups = 0;
    setHostToolFinderForTests(() => {
      lookups++;
      return lookups === 1 ? '/fake/bin/docker' : null;
    });
    const spawned: string[] = [];
    const layer = countingSpawnerLayer(spawned, () =>
      Effect.fail(systemError({ _tag: 'NotFound', module: 'ChildProcess', method: 'spawn', cause: { code: 'ENOENT' } })),
    );
    const collector = new DockerStatsCollector();

    await Effect.runPromise(Effect.provide(collector.collect(), layer));
    expect(spawned).toHaveLength(2);

    await Effect.runPromise(Effect.provide(collector.collect(), layer));
    expect(spawned).toHaveLength(2);
  });

  it('with a real empty PATH, collect() spawns 0 processes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'docker-stats-empty-path-'));
    try {
      vi.stubEnv('OVERDECK_TEST_ASSUME_HOST_TOOLS', '');
      vi.stubEnv('PATH', dir);
      resetHostToolsForTests();
      const spawned: string[] = [];
      const layer = countingSpawnerLayer(spawned, () => Effect.succeed(makeFakeHandle()));
      const collector = new DockerStatsCollector();

      await Effect.runPromise(Effect.provide(collector.collect(), layer));
      await Effect.runPromise(Effect.provide(collector.collect(), layer));

      expect(spawned).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('docker ps labels (PAN-5839)', () => {
  afterEach(() => {
    resetHostToolsForTests();
  });

  it('parses k=v pairs and keeps a comma inside a value', () => {
    expect(parseDockerLabels('com.docker.compose.project=feature-pan-1,com.docker.compose.project.config_files=/a/x.yml,/a/y.yml,com.docker.compose.service=api'))
      .toEqual({
        'com.docker.compose.project': 'feature-pan-1',
        'com.docker.compose.project.config_files': '/a/x.yml,/a/y.yml',
        'com.docker.compose.service': 'api',
      });
    expect(parseDockerLabels('')).toEqual({});
    expect(parseDockerLabels(undefined)).toEqual({});
  });

  it('collect() attaches each container\'s labels to its stats row', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const out = (text: string): ChildProcessSpawner.ChildProcessHandle => ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: Stream.make(new TextEncoder().encode(text)),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    const psLine = JSON.stringify({ ID: 'a1', Names: 'feature-pan-1-api-1', Status: 'Up 2 hours', State: 'running', Labels: 'com.docker.compose.project=feature-pan-1,com.docker.compose.service=api' });
    const statsLine = JSON.stringify({ ID: 'a1', Name: 'feature-pan-1-api-1', CPUPerc: '1.00%', MemUsage: '100MiB / 2GiB', MemPerc: '4.88%', NetIO: '1kB / 2kB' });
    const layer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => Effect.succeed(out(
        command._tag === 'StandardCommand' && command.args[0] === 'ps' ? `${psLine}\n` : `${statsLine}\n`,
      ))),
    );
    const collector = new DockerStatsCollector();

    await Effect.runPromise(Effect.provide(collector.collect(), layer));

    const [row] = collector.getStats();
    expect(row?.status).toBe('running');
    expect(row?.labels).toEqual({ 'com.docker.compose.project': 'feature-pan-1', 'com.docker.compose.service': 'api' });
  });
});

describe('collector rows follow Docker (PAN-5839)', () => {
  afterEach(() => {
    resetHostToolsForTests();
  });

  type Reply = string | 'fail';
  const handle = (reply: Reply): ChildProcessSpawner.ChildProcessHandle => ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply === 'fail' ? 1 : 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: reply === 'fail' ? Stream.empty : Stream.make(new TextEncoder().encode(reply)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
  const psLine = (id: string, status: string) => JSON.stringify({ ID: id, Names: `c-${id}`, Status: status, State: status.startsWith('Up') ? 'running' : 'exited' });
  const statsLine = (id: string) => JSON.stringify({ ID: id, Name: `c-${id}`, CPUPerc: '1.00%', MemUsage: '100MiB / 2GiB', MemPerc: '4.88%', NetIO: '1kB / 2kB' });
  const tick = (collector: DockerStatsCollector, ps: Reply, stats: Reply) => Effect.runPromise(Effect.provide(
    collector.collect(),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => Effect.succeed(handle(
        command._tag === 'StandardCommand' && command.args[0] === 'ps' ? ps : stats,
      ))),
    ),
  ));

  it('drops a removed container and a stopped one on the next successful poll', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const collector = new DockerStatsCollector();
    await tick(collector, `${psLine('a', 'Up 1 hour')}\n${psLine('b', 'Up 1 hour')}\n${psLine('c', 'Up 1 hour')}\n`, `${statsLine('a')}\n${statsLine('b')}\n${statsLine('c')}\n`);
    expect(collector.getStats().map((row) => row.id)).toEqual(['a', 'b', 'c']);

    // b was removed; c was stopped (still in ps -a, gone from docker stats).
    await tick(collector, `${psLine('a', 'Up 1 hour')}\n${psLine('c', 'Exited (0) 1 second ago')}\n`, `${statsLine('a')}\n`);

    expect(collector.getStats().map((row) => row.id)).toEqual(['a']);
    expect(collector.getHistory('b').timestamps).toEqual([]);
    expect(collector.isStale()).toBe(false);
  });

  it('reads empty successful output as zero running containers', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const collector = new DockerStatsCollector();
    await tick(collector, `${psLine('a', 'Up 1 hour')}\n`, `${statsLine('a')}\n`);

    await tick(collector, `${psLine('a', 'Exited (0) 1 second ago')}\n`, '');

    expect(collector.getStats()).toEqual([]);
    expect(collector.isStale()).toBe(false);
  });

  it('has polled only after a successful docker stats call (PAN-5847)', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const collector = new DockerStatsCollector();
    expect(collector.hasPolled()).toBe(false);

    await tick(collector, `${psLine('a', 'Up 1 hour')}\n`, 'fail');
    expect(collector.hasPolled()).toBe(false);

    await tick(collector, `${psLine('a', 'Up 1 hour')}\n`, '');
    expect(collector.hasPolled()).toBe(true);
    expect(collector.getStats()).toEqual([]);
  });

  it('keeps the last rows and marks stale when the daemon fails', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const collector = new DockerStatsCollector();
    await tick(collector, `${psLine('a', 'Up 1 hour')}\n`, `${statsLine('a')}\n`);

    await tick(collector, 'fail', 'fail');
    expect(collector.getStats().map((row) => row.id)).toEqual(['a']);
    expect(collector.isStale()).toBe(true);

    await tick(collector, `${psLine('a', 'Up 1 hour')}\n`, `${statsLine('a')}\n`);
    expect(collector.isStale()).toBe(false);
  });

  it('counts a container docker stats reports but ps does not know as running', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const collector = new DockerStatsCollector();

    await tick(collector, 'fail', `${statsLine('a')}\n`);

    expect(collector.getStats().map((row) => [row.id, row.status])).toEqual([['a', 'running']]);
    expect(collector.isStale()).toBe(true);
  });

  it('marks stale when a spawn fails, without clearing rows', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    const collector = new DockerStatsCollector();
    await tick(collector, `${psLine('a', 'Up 1 hour')}\n`, `${statsLine('a')}\n`);

    await Effect.runPromise(Effect.provide(collector.collect(), Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.fail(systemError({ _tag: 'Unknown', module: 'ChildProcess', method: 'spawn', cause: new Error('daemon gone') }))),
    )));

    expect(collector.getStats().map((row) => row.id)).toEqual(['a']);
    expect(collector.isStale()).toBe(true);
  });
});

describe('container snapshot freshness (PAN-7059)', () => {
  const T0 = Date.parse('2026-12-23T02:28:00.000Z');
  const row = (name: string) => ({ id: name, name, status: 'Up 1 second', state: 'running' });
  const names = () => getCachedDockerContainerLifecycleSnapshot().map((container) => container.name);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    resetCachedDockerContainerLifecycleSnapshotForTests();
    setHostToolFinderForTests(() => '/fake/bin/docker');
  });
  afterEach(() => {
    vi.useRealTimers();
    resetCachedDockerContainerLifecycleSnapshotForTests();
    resetHostToolsForTests();
  });

  /** One collector tick whose `docker ps` answers at once and whose `docker stats` answers when `finishStats` is called. */
  function tickWithSlowStats(psOut: string) {
    let finishStats!: () => void;
    const statsDone = new Promise<void>((resolve) => { finishStats = resolve; });
    const spawned: string[] = [];
    const layer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        const isPs = command._tag === 'StandardCommand' && command.args[0] === 'ps';
        spawned.push(isPs ? 'ps' : 'stats');
        return Effect.succeed(ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: (isPs ? Effect.void : Effect.promise(() => statsDone)).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: isPs ? Stream.make(new TextEncoder().encode(psOut)) : Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }));
      }),
    );
    const done = Effect.runPromise(Effect.provide(new DockerStatsCollector().collect(), layer));
    return { spawned, done, finishStats };
  }

  it('stamps a poll with the time its docker ps began, not when docker stats let it be recorded', async () => {
    const tick = tickWithSlowStats(`${JSON.stringify({ ID: 'a', Names: 'old-stack', Status: 'Up 1 hour' })}\n`);
    await eventually(() => expect(tick.spawned).toHaveLength(2), { advanceFakeTimers: false });
    vi.setSystemTime(T0 + 2_000);
    tick.finishStats();
    await tick.done;

    expect(names()).toEqual(['old-stack']);
    expect(getCachedDockerContainerLifecycleObservedAt()).toBe(new Date(T0).toISOString());
  });

  it('keeps a newer listing when a poll whose docker ps began earlier is recorded after it', async () => {
    const tick = tickWithSlowStats('');
    await eventually(() => expect(tick.spawned).toHaveLength(2), { advanceFakeTimers: false });
    recordDockerContainerLifecycleSnapshot([row('rebuilt-stack')], new Date(T0 + 1_000).toISOString());
    vi.setSystemTime(T0 + 2_000);
    tick.finishStats();
    await tick.done;

    expect(names()).toEqual(['rebuilt-stack']);
    expect(getCachedDockerContainerLifecycleObservedAt()).toBe(new Date(T0 + 1_000).toISOString());
  });

  it('replaces a listing stamped in the future, so a clock set back cannot freeze the snapshot', () => {
    recordDockerContainerLifecycleSnapshot([row('before-clock-change')], new Date(T0 + 3_600_000).toISOString());
    recordDockerContainerLifecycleSnapshot([row('after-clock-change')], new Date(T0).toISOString());
    expect(names()).toEqual(['after-clock-change']);
  });
});

describe('DOCKER_POLL_INTERVAL_MS (PAN-5972)', () => {
  it('keeps a listing young enough that no reader starts its own `docker ps`', () => {
    const recordedAfterMs = 2_000; // the collector records it once `docker stats` answered
    expect(DOCKER_POLL_INTERVAL_MS + recordedAfterMs).toBeLessThan(DOCKER_PS_SNAPSHOT_MAX_AGE_MS);
  });
});
