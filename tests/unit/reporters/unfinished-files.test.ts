import { describe, expect, it, vi } from 'vitest';
import type { Reporter, Vitest } from 'vitest/node';

import UnfinishedFilesReporter from '../../reporters/unfinished-files.js';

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

describe('UnfinishedFilesReporter', () => {
  it('prints and writes nothing when every module passed, failed or was skipped', async () => {
    const write = vi.fn();
    const log = vi.fn();
    const reporter = new UnfinishedFilesReporter({ write, log, env: {} });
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
    const reporter = new UnfinishedFilesReporter({ write, log, env: {} });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo' }));
    await reporter.onTestRunStart([fakeSpecification('/repo/a.test.ts')]);

    reporter.onTestRunEnd([fakeModule('/repo/a.test.ts', 'pending')], [], 'interrupted');

    expect(write).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('reports a pending module between the markers, writes it, and emits one annotation, even when reason is passed', async () => {
    const write = vi.fn();
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write, log: (line) => lines.push(line), env: {} });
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

  it('reports a scheduled file that is absent from testModules, even when reason is failed', async () => {
    const lines: string[] = [];
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {} });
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
    const reporter = new UnfinishedFilesReporter({ write, log: (line) => lines.push(line), env: {} });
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
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {} });
    reporter.onInit(fakeVitest({
      shard: { index: 1, count: 2 },
      root: '/repo',
      sequence: { sequencer: FakeSequencer } as unknown as Vitest['config']['sequence'],
    }));
    await reporter.onTestRunStart([
      fakeSpecification('/repo/shard1.test.ts'),
      fakeSpecification('/repo/shard2.test.ts'),
    ]);

    // Both files are absent from testModules; only the shard's own file
    // belongs on this reporter's list.
    reporter.onTestRunEnd([], [], 'passed');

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
    const reporter = new UnfinishedFilesReporter({ write: () => {}, log: (line) => lines.push(line), env: {} });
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
