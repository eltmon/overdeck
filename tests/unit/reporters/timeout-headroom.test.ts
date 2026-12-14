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

  it('does not reject onTestRunEnd when the injected write throws', async () => {
    const write = vi.fn(() => {
      throw new Error('boom');
    });
    const log = vi.fn();
    const reporter = new TimeoutHeadroomReporter({ write, log, env: { OVERDECK_TEST_HEADROOM: '1' } });
    reporter.onInit(fakeVitest({ shard: undefined, root: '/repo', testTimeout: 5000 }));
    await expect(reporter.onTestRunEnd([])).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[timeout-headroom] boom'));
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
    await vi.advanceTimersByTimeAsync(15_000);
    await reporter.onTestRunEnd([]);
    expect(write).toHaveBeenCalledTimes(1);
    const markdown = write.mock.calls[0]?.[0] as string;
    expect(markdown.startsWith('## Test timing — shard 2/4')).toBe(true);
    expect(markdown).toContain('| cpu | 12.5 |');
  });
});
