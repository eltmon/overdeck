import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Vitest } from 'vitest/node';

import {
  atRiskTests,
  headroomAnnotations,
  renderSummary,
  slowestTests,
  summarizePressure,
  type TestTiming,
} from '../../reporters/timeout-headroom-core.js';
import TimeoutHeadroomReporter from '../../reporters/timeout-headroom.js';
import { CI_LIMIT_MS } from '../../setup/time-limits.js';

function timing(overrides: Partial<TestTiming> = {}): TestTiming {
  return {
    file: 'tests/example.test.ts',
    name: 'does a thing',
    durationMs: 100,
    timeoutMs: 1000,
    retries: 0,
    state: 'passed',
    ...overrides,
  };
}

function fakeVitest(config: Partial<Vitest['config']>): Vitest {
  return { config } as unknown as Vitest;
}

type FakeTestCase = Parameters<NonNullable<import('vitest/node').Reporter['onTestCaseResult']>>[0];

function fakeTestCase(t: TestTiming): FakeTestCase {
  return {
    module: { moduleId: t.file },
    fullName: t.name,
    diagnostic: () => ({ duration: t.durationMs, retryCount: t.retries }),
    options: { timeout: t.timeoutMs },
    result: () => ({ state: t.state }),
  } as unknown as FakeTestCase;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('slowestTests', () => {
  it('returns at most n rows, slowest first, dropping skipped tests', () => {
    const timings = [
      timing({ name: 'a', durationMs: 10 }),
      timing({ name: 'b', durationMs: 500 }),
      timing({ name: 'skipped', durationMs: 9999, state: 'skipped' }),
      timing({ name: 'c', durationMs: 200 }),
    ];
    expect(slowestTests(timings, 2).map((t) => t.name)).toEqual(['b', 'c']);
  });
});

describe('atRiskTests', () => {
  it('includes a test at exactly 0.40 and excludes one at 0.39', () => {
    const timings = [
      timing({ name: 'below', durationMs: 39, timeoutMs: 100 }),
      timing({ name: 'at', durationMs: 40, timeoutMs: 100 }),
    ];
    expect(atRiskTests(timings).map((t) => t.name)).toEqual(['at']);
  });

  it('sorts at-risk tests by ratio descending', () => {
    const timings = [
      timing({ name: 'mid', durationMs: 40, timeoutMs: 100 }),
      timing({ name: 'high', durationMs: 95, timeoutMs: 100 }),
      timing({ name: 'low-mid', durationMs: 79, timeoutMs: 100 }),
    ];
    expect(atRiskTests(timings).map((t) => t.name)).toEqual(['high', 'low-mid', 'mid']);
  });
});

describe('headroomAnnotations', () => {
  it('returns at most 5 lines, highest ratio first, only for ratio >= 0.80', () => {
    const timings = [
      timing({ name: 'a', durationMs: 95, timeoutMs: 100 }),
      timing({ name: 'b', durationMs: 90, timeoutMs: 100 }),
      timing({ name: 'c', durationMs: 85, timeoutMs: 100 }),
      timing({ name: 'd', durationMs: 82, timeoutMs: 100 }),
      timing({ name: 'e', durationMs: 81, timeoutMs: 100 }),
      timing({ name: 'f', durationMs: 80, timeoutMs: 100 }),
      timing({ name: 'below-threshold', durationMs: 79, timeoutMs: 100 }),
    ];
    const annotations = headroomAnnotations(timings);
    expect(annotations).toHaveLength(5);
    expect(annotations.every((line) => line.startsWith('::warning file='))).toBe(true);
    expect(annotations.map((line) => line.split('::')[2]?.split(' used')[0])).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('escapes a test name containing % and a newline', () => {
    const [annotation] = headroomAnnotations([timing({ name: '100%\ndone', durationMs: 90, timeoutMs: 100 })]);
    expect(annotation).toContain('100%25%0Adone');
    expect(annotation).not.toContain('100%\ndone');
  });
});

describe('summarizePressure', () => {
  it('returns null for a resource whose samples are all null and the right max/mean otherwise', () => {
    const summary = summarizePressure([
      { cpu: 10, io: null, memory: 5 },
      { cpu: 20, io: null, memory: 15 },
    ]);
    expect(summary.io).toBeNull();
    expect(summary.cpu).toEqual({ max: 20, mean: 15, samples: 2 });
    expect(summary.memory).toEqual({ max: 15, mean: 10, samples: 2 });
  });
});

describe('renderSummary', () => {
  it('prints the empty at-risk message and PSI unavailable when all resources are null', () => {
    const markdown = renderSummary({
      label: 'full run',
      slowest: [],
      atRisk: [],
      slowestFiles: [],
      pressure: summarizePressure([{ cpu: null, io: null, memory: null }]),
    });
    expect(markdown).toContain('No test used 40% or more of its timeout.');
    expect(markdown).toContain('PSI unavailable');
  });

  it('escapes a | in a test name and file path so it cannot add a table cell (CodeRabbit)', () => {
    const piped = timing({ name: 'pan machines versions|update', file: 'tests/unit/cli/ma|chines.test.ts' });
    const markdown = renderSummary({
      label: 'full run',
      slowest: [piped],
      atRisk: [],
      slowestFiles: [{ file: piped.file, durationMs: 1 }],
      pressure: summarizePressure([{ cpu: null, io: null, memory: null }]),
    });
    // The literal `|` is escaped to `\|`, which Markdown renders as a character,
    // not a cell break, so each still appears preceded by a backslash.
    expect(markdown).toContain('pan machines versions\\|update');
    expect(markdown).toContain('tests/unit/cli/ma\\|chines.test.ts');
    expect(markdown).not.toContain('pan machines versions|update');
  });
});

describe('TimeoutHeadroomReporter', () => {
  it('writes nothing to log or write when shard is undefined and OVERDECK_TEST_HEADROOM is unset', async () => {
    const write = vi.fn();
    const log = vi.fn();
    const reporter = new TimeoutHeadroomReporter({ write, log, env: {} });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo', testTimeout: 5000 }));
    await reporter.onTestRunEnd([]);
    expect(write).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('does not reject onTestRunEnd when the injected write throws, and still logs the report (CodeRabbit)', async () => {
    const write = vi.fn(() => {
      throw new Error('boom');
    });
    const lines: string[] = [];
    const reporter = new TimeoutHeadroomReporter({ write, log: (line) => lines.push(line), env: { OVERDECK_TEST_HEADROOM: '1' } });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo', testTimeout: 5000 }));
    reporter.onTestRunStart();
    await expect(reporter.onTestRunEnd([])).resolves.toBeUndefined();
    expect(lines.some((line) => line.includes('summary write failed') && line.includes('boom'))).toBe(true);
    // The write failure must not skip the unconditional stdout report (FR-3).
    expect(lines).toContain('[timeout-headroom:begin]');
    expect(lines).toContain('[timeout-headroom:end]');
  });

  it('logs begin, the summary, then end, in that order', async () => {
    const lines: string[] = [];
    const reporter = new TimeoutHeadroomReporter({
      write: () => {},
      log: (line) => lines.push(line),
      env: { OVERDECK_TEST_HEADROOM: '1' },
    });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo', testTimeout: 5000 }));
    await reporter.onTestRunEnd([]);
    expect(lines[0]).toBe('[timeout-headroom:begin]');
    expect(lines[1]).toContain('## Test timing — full run');
    expect(lines[2]).toBe('[timeout-headroom:end]');
  });

  it('samples PSI on an interval and reports shard label and cpu max in the written markdown', async () => {
    const write = vi.fn();
    const readPressure = vi.fn(async () => 'some avg10=12.50 avg60=1.00 avg300=0.00 total=1\n');
    const reporter = new TimeoutHeadroomReporter({
      write,
      log: () => {},
      readPressure,
      intervalMs: 5000,
      env: {},
    });
    reporter.onInit(fakeVitest({ shard: { index: 2, count: 4 }, root: '/repo', testTimeout: 5000 }));
    reporter.onTestRunStart();
    await vi.advanceTimersByTimeAsync(15_000);
    await reporter.onTestRunEnd([]);
    expect(write).toHaveBeenCalledTimes(1);
    const markdown = write.mock.calls[0]?.[0] as string;
    expect(markdown.startsWith('## Test timing — shard 2/4')).toBe(true);
    expect(markdown).toContain('| cpu | 12.5 |');
  });

  it('resets timings and PSI samples for each run, so a watch-mode rerun does not carry an earlier run forward (CodeRabbit)', async () => {
    const writes: string[] = [];
    const readPressure = vi.fn(async () => 'some avg10=1.00 avg60=1.00 avg300=0.00 total=1\n');
    const reporter = new TimeoutHeadroomReporter({
      write: (markdown) => writes.push(markdown),
      log: () => {},
      readPressure,
      intervalMs: 5000,
      env: { OVERDECK_TEST_HEADROOM: '1' },
    });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo', testTimeout: 5000 }));

    reporter.onTestRunStart();
    reporter.onTestCaseResult?.(fakeTestCase(timing({ name: 'first run test', durationMs: 900 })));
    await vi.advanceTimersByTimeAsync(5000);
    await reporter.onTestRunEnd([]);
    expect(writes[0]).toContain('first run test');

    // A second run in the same process (onInit does not fire again on a watch rerun).
    reporter.onTestRunStart();
    await reporter.onTestRunEnd([]);
    expect(writes[1]).not.toContain('first run test');
    expect(writes[1]).toContain('No tests recorded.');
  });

  it('measures a test of CI without a limit of its own against 5 s, and one with 20 s of its own against these (PAN-7760)', async () => {
    const writes: string[] = [];
    const logged: string[] = [];
    const reporter = new TimeoutHeadroomReporter({ write: (markdown) => writes.push(markdown), log: (line) => logged.push(line), readPressure: async () => '', env: {} });
    reporter.onInit(fakeVitest({ shard: { index: 1, count: 4 }, root: '/repo', testTimeout: CI_LIMIT_MS }));
    reporter.onTestRunStart();
    reporter.onTestCaseResult?.(fakeTestCase(timing({ name: 'no limit, 2 s', durationMs: 2_000, timeoutMs: CI_LIMIT_MS })));
    reporter.onTestCaseResult?.(fakeTestCase(timing({ name: 'no limit, 6 s', durationMs: 6_000, timeoutMs: CI_LIMIT_MS })));
    reporter.onTestCaseResult?.(fakeTestCase(timing({ name: '20 s of its own', durationMs: 6_000, timeoutMs: 20_000 })));
    await reporter.onTestRunEnd([]);
    const atRisk = writes[0]!.split('### At-risk tests')[1]!.split('###')[0]!;
    expect(atRisk).toMatch(/no limit, 2 s \| 2000 \| 5000 \| 40% /);
    expect(atRisk).toMatch(/no limit, 6 s \| 6000 \| 5000 \| 120% /);
    expect(atRisk).not.toContain('20 s of its own');
    expect(logged.filter((line) => line.startsWith('::warning'))).toEqual([expect.stringContaining('no limit, 6 s used 120% of its 5000 ms timeout')]);
  });
});

describe('the limit of a test and of a hook without one of their own (PAN-7760)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([['true', CI_LIMIT_MS], ['', 5_000]])('with CI=%j is %i ms', async (ci, limit) => {
    vi.stubEnv('CI', ci);
    vi.resetModules();
    const { default: config } = await import('../../../vitest.config.js') as { default: { test: { testTimeout: number; hookTimeout: number } } };
    expect(config.test).toMatchObject({ testTimeout: limit, hookTimeout: limit });
  });
});
