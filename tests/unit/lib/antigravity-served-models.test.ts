import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGY_MODELS_FAILURE_TTL_MS,
  AGY_MODELS_TIMEOUT_MS,
  AGY_MODELS_TTL_MS,
  invalidateAntigravityServedModels,
  parseAgyModelsOutput,
  readAntigravityServedModels,
} from '../../../src/lib/antigravity-served-models.js';

const AGY = '/fake/bin/agy';

/** The 20 lines of PRD finding 1/2: 8 base ids, the orchestrators with no effort suffix. */
const FINDING_1_STDOUT = [
  'Fetching available models...', // the stderr banner, mixed in to prove it is ignored (no tab)
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (Extra High)',
  'gemini-pro-orchestrator-neon\tGemini Pro Orchestrator Neon',
  'gemini-pro-orchestrator\tGemini Pro Orchestrator',
  'gemini-pro-orchestrator-argon\tGemini Pro Orchestrator Argon',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n');

describe('parseAgyModelsOutput (PAN-6468 D2)', () => {
  it('parses the 20 lines from finding 1 into the 8 base ids, ignoring the stderr line', () => {
    const map = parseAgyModelsOutput(FINDING_1_STDOUT);
    expect(map).not.toBeNull();
    expect([...map!.keys()]).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    expect(map!.get('gemini-4-neon')).toEqual(['high', 'xhigh', 'medium', 'low']);
    expect(map!.get('gemini-4-carbon')).toEqual(['low', 'medium', 'high']);
    expect(map!.get('gemini-4-hydrogen')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(map!.get('claude-opus-5-5')).toEqual(['low', 'medium', 'high']);
    expect(map!.get('claude-sonnet-5-5')).toEqual(['low', 'medium', 'high']);
    expect(map!.get('gemini-pro-orchestrator-neon')).toEqual([]);
    expect(map!.get('gemini-pro-orchestrator')).toEqual([]);
    expect(map!.get('gemini-pro-orchestrator-argon')).toEqual([]);
  });

  it('is null when no line matches <id><tab><name>', () => {
    expect(parseAgyModelsOutput('Fetching available models...')).toBeNull();
    expect(parseAgyModelsOutput('')).toBeNull();
  });

  it('does not duplicate a level seen twice for the same base id', () => {
    const map = parseAgyModelsOutput(['gemini-4-neon-high\tA', 'gemini-4-neon-high\tA again'].join('\n'));
    expect(map!.get('gemini-4-neon')).toEqual(['high']);
  });
});

type Run = (binaryPath: string, args: readonly string[], timeoutMs: number) => Promise<{ code: number; stdout: string }>;

function fakeRun(result: { code: number; stdout: string } | (() => { code: number; stdout: string })): { run: Run; calls: Array<readonly [string, readonly string[], number]> } {
  const calls: Array<readonly [string, readonly string[], number]> = [];
  const run: Run = async (binaryPath, args, timeoutMs) => {
    calls.push([binaryPath, args, timeoutMs]);
    return typeof result === 'function' ? result() : result;
  };
  return { run, calls };
}

const OK_RESULT = { code: 0, stdout: FINDING_1_STDOUT };
const FAIL_RESULT = { code: 1, stdout: '' };

/** `run` resolves through plain promise chains, not real timers; a few microtask ticks settle a detached background refresh. */
async function flushMicrotasks(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

describe('readAntigravityServedModels (PAN-6468 D3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invalidateAntigravityServedModels();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs agy once for a second call within 10 minutes', async () => {
    const { run, calls } = fakeRun(OK_RESULT);
    const first = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(first?.get('gemini-4-neon')).toEqual(['high', 'xhigh', 'medium', 'low']);

    await vi.advanceTimersByTimeAsync(AGY_MODELS_TTL_MS - 1);
    const second = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(second).toBe(first);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([AGY, ['models'], AGY_MODELS_TIMEOUT_MS]);
  });

  it('runs agy once for two concurrent first calls', async () => {
    const { run, calls } = fakeRun(OK_RESULT);
    const [first, second] = await Promise.all([
      readAntigravityServedModels({ binaryPath: AGY, run }),
      readAntigravityServedModels({ binaryPath: AGY, run }),
    ]);
    expect(first).toBe(second);
    expect(calls).toHaveLength(1);
  });

  it('returns the old map at once after 10 minutes, refreshes once in the background, then serves the new map', async () => {
    let stdout = OK_RESULT.stdout;
    const { run, calls } = fakeRun(() => ({ code: 0, stdout }));
    const first = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(calls).toHaveLength(1);

    stdout = ['gemini-4-neon-low\tNeon (Low)'].join('\n');
    await vi.advanceTimersByTimeAsync(AGY_MODELS_TTL_MS + 1);
    const second = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(second).toBe(first); // the expired map, returned at once
    expect(calls).toHaveLength(2); // the background refresh already started

    await flushMicrotasks();
    const third = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(third?.get('gemini-4-neon')).toEqual(['low']);
    expect(calls).toHaveLength(2); // the refreshed map is now fresh; no new run
  });

  it('keeps the old map and does not re-run within 60 s after a failed refresh', async () => {
    let fail = false;
    const { run, calls } = fakeRun(() => (fail ? FAIL_RESULT : OK_RESULT));
    const first = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(calls).toHaveLength(1);

    fail = true;
    await vi.advanceTimersByTimeAsync(AGY_MODELS_TTL_MS + 1);
    const second = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(second).toBe(first);
    expect(calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(AGY_MODELS_FAILURE_TTL_MS - 1);
    const third = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(third).toBe(first);
    expect(calls).toHaveLength(2); // still within the 60 s failure TTL: no re-run

    await vi.advanceTimersByTimeAsync(2);
    const fourth = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(fourth).toBe(first);
    expect(calls).toHaveLength(3); // the 60 s TTL has passed: re-run, which also fails, old map kept
  });

  it('returns null without running agy twice when a failure has no earlier success', async () => {
    const { run, calls } = fakeRun(FAIL_RESULT);
    const first = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(first).toBeNull();
    expect(calls).toHaveLength(1);

    const second = await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(second).toBeNull();
    expect(calls).toHaveLength(1); // within the 60 s failure TTL
  });

  it('runs agy only with argv ["models"], and invalidateAntigravityServedModels forces a re-run', async () => {
    const { run, calls } = fakeRun(OK_RESULT);
    await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(calls).toEqual([[AGY, ['models'], AGY_MODELS_TIMEOUT_MS]]);

    invalidateAntigravityServedModels();
    await readAntigravityServedModels({ binaryPath: AGY, run });
    expect(calls).toHaveLength(2);
  });
});
