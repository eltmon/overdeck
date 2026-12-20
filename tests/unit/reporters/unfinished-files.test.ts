import { describe, expect, it, vi } from 'vitest';
import type { Reporter, Vitest } from 'vitest/node';

import UnfinishedFilesReporter, { type ExitingChild } from '../../reporters/unfinished-files.js';

type FakeTestModule = Parameters<NonNullable<Reporter['onTestRunEnd']>>[0][number];
type FakeSpecification = Parameters<NonNullable<Reporter['onTestRunStart']>>[0][number];

function fakeModule(moduleId: string, state: 'passed' | 'failed' | 'skipped' | 'pending' | 'queued'): FakeTestModule {
  return { moduleId, state: () => state } as unknown as FakeTestModule;
}

function fakeSpecification(moduleId: string): FakeSpecification {
  return { moduleId } as unknown as FakeSpecification;
}

function fakeVitest(config: Partial<Vitest['config']>): Vitest {
  return { config } as unknown as Vitest;
}

// No test here passes a real diagnostics_channel subscriber: every reporter
// instance below takes a no-op (or a recording fake) `subscribe`, so no test
// leaves a listener on the process's real `child_process` channel.
const noSubscribe = (): void => {};

describe('UnfinishedFilesReporter', () => {
  it('prints and writes nothing when every module passed, failed or was skipped', async () => {
    const write = vi.fn();
    const log = vi.fn();
    const reporter = new UnfinishedFilesReporter({ write, log, env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    reporter.onTestRunEnd(
      [fakeModule('/repo/a.test.ts', 'passed'), fakeModule('/repo/b.test.ts', 'failed'), fakeModule('/repo/c.test.ts', 'skipped')],
      [],
      'passed',
    );

    expect(write).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('prints and writes nothing when reason is interrupted even though a module is pending', async () => {
    const write = vi.fn();
    const log = vi.fn();
    const reporter = new UnfinishedFilesReporter({ write, log, env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending')], [], 'interrupted');

    expect(write).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('reports a pending module between the markers, writes it, and emits one annotation, even when reason is passed', async () => {
    const write = vi.fn();
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write, log: (line) => lines.push(line), env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending')], [], 'passed');

    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toContain('a.test.ts');
    expect(lines[0]).toBe('[unfinished-files:begin]');
    expect(lines.some((line) => line.includes('a.test.ts'))).toBe(true);
    expect(lines).toContain('[unfinished-files:end]');
    const annotations = lines.filter((line) => line.startsWith('::error'));
    expect(annotations).toHaveLength(1);
    expect(annotations[0]).toContain('a.test.ts');
  });

  it('prints one diagnostic line instead of blaming files when no module reported and no worker exit was seen (throwing globalSetup)', async () => {
    const write = vi.fn();
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write, log: (line) => lines.push(line), env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts'), fakeSpecification('/repo/b.test.ts')]);

    // A throwing globalSetup means Vitest calls onTestRunEnd with zero
    // modules and no worker ever started, let alone exited.
    reporter.onTestRunEnd([], [], 'failed');

    expect(write).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('a.test.ts');
    expect(lines[0]).not.toContain('b.test.ts');
    expect(lines[0]).toContain('no worker exit was recorded');
  });

  it('reports a scheduled file that is absent from testModules, even when reason is failed', async () => {
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts'), fakeSpecification('/repo/b.test.ts')]);

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'passed')], [], 'failed');

    expect(lines.some((line) => line.includes('b.test.ts'))).toBe(true);
    expect(lines.some((line) => line.includes('a.test.ts'))).toBe(false);
  });

  it('does not throw and still logs the markers when the injected write throws', async () => {
    const write = vi.fn(() => {
      throw new Error('boom');
    });
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write, log: (line) => lines.push(line), env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    expect(() => reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'queued')], [], 'passed')).not.toThrow();

    expect(lines.some((line) => line.includes('summary write failed') && line.includes('boom'))).toBe(true);
    expect(lines).toContain('[unfinished-files:begin]');
    expect(lines).toContain('[unfinished-files:end]');
  });

  it("narrows the raw onTestRunStart list to this shard, using the config's own sequencer", async () => {
    class FakeSequencer {
      constructor(_vitest: Vitest) {}
      shard(specs: FakeSpecification[]): FakeSpecification[] {
        return specs.filter((spec) => spec.moduleId.includes('shard1'));
      }
      sort(specs: FakeSpecification[]): FakeSpecification[] {
        return specs;
      }
    }
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({
      shard: { index: 1, count: 2 },
      root: '/repo',
      sequence: { sequencer: FakeSequencer } as unknown as Vitest['config']['sequence'],
    }));
    await reporter.onTestRunStart([
      fakeSpecification('/repo/shard1.test.ts'),
      fakeSpecification('/repo/shard2.test.ts'),
    ]);

    // Both shard files are absent from testModules; only the shard's own
    // file belongs on this reporter's list. An unrelated passed module
    // keeps testModules non-empty, so this exercises shard narrowing rather
    // than the "nothing ever started" heuristic.
    reporter.onTestRunEnd([fakeModule('/repo/unrelated.test.ts', 'passed')], [], 'passed');

    expect(lines.some((line) => line.includes('shard1.test.ts'))).toBe(true);
    expect(lines.some((line) => line.includes('shard2.test.ts'))).toBe(false);
  });

  it('falls back to pending/queued modules only when the sequencer throws', async () => {
    class ThrowingSequencer {
      constructor(_vitest: Vitest) {}
      shard(): never {
        throw new Error('sequencer exploded');
      }
      sort(specs: FakeSpecification[]): FakeSpecification[] {
        return specs;
      }
    }
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe: noSubscribe });
    reporter.onInit(fakeVitest({
      shard: { index: 1, count: 2 },
      root: '/repo',
      sequence: { sequencer: ThrowingSequencer } as unknown as Vitest['config']['sequence'],
    }));
    await reporter.onTestRunStart([
      fakeSpecification('/repo/shard1.test.ts'),
      fakeSpecification('/repo/shard2.test.ts'),
    ]);

    reporter.onTestRunEnd([fakeModule('/repo/shard1.test.ts', 'pending')], [], 'passed');

    expect(lines.some((line) => line.includes('shard1.test.ts'))).toBe(true);
    // A throwing sequencer must not make every shard list every other
    // shard's files as "absent".
    expect(lines.some((line) => line.includes('shard2.test.ts'))).toBe(false);
  });
});

describe('UnfinishedFilesReporter — worker exit signal (PAN-6932)', () => {
  function fakeChild(overrides: Partial<ExitingChild> & { pid?: number | null } = {}): {
    child: ExitingChild;
    emitExit: (code: number | null, signal: string | null) => void;
  } {
    let listener: ((code: number | null, signal: string | null) => void) | undefined;
    const child: ExitingChild = {
      pid: overrides.pid ?? 4242,
      killed: overrides.killed ?? false,
      spawnargs: overrides.spawnargs ?? ['/usr/bin/node', '/repo/node_modules/vitest/dist/workers/forks.js'],
      once: (_event, cb) => { listener = cb; },
    };
    return { child, emitExit: (code, signal) => listener?.(code, signal) };
  }

  it('records the pid, exit code and signal of a fork worker Vitest did not stop itself', async () => {
    let onMessage: ((message: unknown) => void) | undefined;
    const subscribe = vi.fn((_channel: string, cb: (message: unknown) => void) => { onMessage = cb; });
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    const { child, emitExit } = fakeChild({ pid: 9001 });
    onMessage!({ process: child });
    emitExit(null, 'SIGTERM');

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending')], [], 'passed');

    const begin = lines.indexOf('[unfinished-files:begin]');
    const end = lines.indexOf('[unfinished-files:end]');
    const body = lines.slice(begin, end + 1).join('\n');
    expect(body).toContain('9001');
    expect(body).toContain('SIGTERM');
    expect(body).not.toContain('not recorded');
  });

  it('ignores an exit from a process Vitest itself stopped (killed is true)', async () => {
    let onMessage: ((message: unknown) => void) | undefined;
    const subscribe = (_channel: string, cb: (message: unknown) => void): void => { onMessage = cb; };
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    const { child, emitExit } = fakeChild({ pid: 9001, killed: true });
    onMessage!({ process: child });
    emitExit(0, null);

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending')], [], 'passed');

    const body = lines.join('\n');
    expect(body).toContain('not recorded');
    expect(body).not.toContain('9001');
  });

  it('ignores an exit from a child process that is not a Vitest fork worker', async () => {
    let onMessage: ((message: unknown) => void) | undefined;
    const subscribe = (_channel: string, cb: (message: unknown) => void): void => { onMessage = cb; };
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    const { child, emitExit } = fakeChild({ pid: 9001, spawnargs: ['/usr/bin/git', 'status'] });
    onMessage!({ process: child });
    emitExit(null, 'SIGTERM');

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending')], [], 'passed');

    const body = lines.join('\n');
    expect(body).toContain('not recorded');
    expect(body).not.toContain('9001');
  });

  it('clears exits recorded in an earlier run on the next onTestRunStart', async () => {
    let onMessage: ((message: unknown) => void) | undefined;
    const subscribe = (_channel: string, cb: (message: unknown) => void): void => { onMessage = cb; };
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);
    const { child, emitExit } = fakeChild({ pid: 9001 });
    onMessage!({ process: child });
    emitExit(null, 'SIGTERM');
    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending')], [], 'passed');
    expect(lines.join('\n')).toContain('9001');

    lines.length = 0;
    await reporter.onTestRunStart([fakeSpecification('/repo/b.test.ts')]);
    reporter.onTestRunEnd([fakeModule('/repo/b.test.ts', 'pending')], [], 'passed');

    expect(lines.join('\n')).toContain('not recorded');
  });

  it('lists two dead workers separately and says their order is not matched', async () => {
    let onMessage: ((message: unknown) => void) | undefined;
    const subscribe = (_channel: string, cb: (message: unknown) => void): void => { onMessage = cb; };
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {}, subscribe });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts'), fakeSpecification('/repo/b.test.ts')]);

    const first = fakeChild({ pid: 1111 });
    onMessage!({ process: first.child });
    first.emitExit(null, 'SIGTERM');
    const second = fakeChild({ pid: 2222 });
    onMessage!({ process: second.child });
    second.emitExit(null, 'SIGKILL');

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending'), fakeModule('/repo/b.test.ts', 'pending')], [], 'passed');

    const body = lines.join('\n');
    expect(body).toContain('1111');
    expect(body).toContain('2222');
    expect(body).toContain('order is not matched');
  });
});
