import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetProjectSync = vi.hoisted(() => vi.fn());

vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  getProjectSync: mockGetProjectSync,
}));

import { __testInternals } from '../../../src/cli/commands/start.js';
import {
  createPlanningProgress,
  createPrepProgress,
  PrepStepTimeoutError,
  runStateReconcile,
  START_PREP_STEP_POLICIES,
  warnSyncMainFailure,
} from '../../../src/cli/commands/start-prep-progress.js';
import { UnsafeSyncMainStateError } from '../../../src/lib/cloister/sync-main-git.js';

// PAN-3917: reconcileStartState (the pre-spawn state-worktree migration) is
// gone with the state layer — start.ts no longer runs it, so __testInternals
// no longer exposes it. The 'state-reconcile' prep-step budget/timeout tests
// below still exercise the generic runStateReconcile/runStartPrepStep
// machinery with ad-hoc callbacks, unrelated to that deleted function.
const { createIssueWorkspace, runStartPrepStep } = __testInternals;
type PrepProgress = Parameters<typeof runStartPrepStep>[0];
type PrepStepName = keyof typeof START_PREP_STEP_POLICIES;

function createTimeoutPrep(): PrepProgress {
  return {
    update: vi.fn(),
    step: vi.fn((name: string, budgetMs: number) => new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new PrepStepTimeoutError(name, budgetMs)), budgetMs);
    })),
  } as unknown as PrepProgress;
}

describe('pan start creates the workspace', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('does not pass on the conversation that ran it, so the workspace has no creator (PAN-7582)', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-c');
    vi.stubEnv('OVERDECK_HOME', '/homes/test');
    const run = vi.fn(async (_command: string, _options: { cwd: string; env: NodeJS.ProcessEnv }) => ({ stdout: '', stderr: '' }));

    await createIssueWorkspace('PAN-2', '/projects/overdeck', run);

    expect(run).toHaveBeenCalledTimes(1);
    const [command, options] = run.mock.calls[0]!;
    expect(command).toBe('pan workspace create PAN-2 --local');
    expect(options.cwd).toBe('/projects/overdeck');
    expect(options.env).not.toHaveProperty('OVERDECK_AGENT_ID');
    expect(options.env.OVERDECK_HOME).toBe('/homes/test');
    expect(options.env.PATH).toContain(process.env.PATH);
  });
});

describe('pan start prep step wiring', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('routes all four phases through prep.step with their configured budgets', async () => {
    const events: string[] = [];
    const prep = {
      update: vi.fn(),
      step: vi.fn(async (name: string, _budgetMs: number, fn: () => Promise<string>) => {
        events.push(`step:${name}`);
        return fn();
      }),
    } as unknown as PrepProgress;
    const spinner = { warn: vi.fn() };
    const phases = Object.keys(START_PREP_STEP_POLICIES) as PrepStepName[];

    for (const phase of phases) {
      await runStartPrepStep(prep, spinner, phase, async () => {
        events.push(`fn:${phase}`);
        return phase;
      });
    }

    expect(prep.step).toHaveBeenNthCalledWith(1, 'state-reconcile', 60_000, expect.any(Function), { awaitQuiescence: true });
    expect(prep.step).toHaveBeenNthCalledWith(2, 'sync-main', 240_000, expect.any(Function), { awaitQuiescence: true });
    expect(prep.step).toHaveBeenNthCalledWith(3, 'tracker-context', 60_000, expect.any(Function), { awaitQuiescence: true });
    expect(prep.step).toHaveBeenNthCalledWith(4, 'spawn', 600_000, expect.any(Function), { awaitQuiescence: true });
    expect(events).toEqual([
      'step:state-reconcile',
      'fn:state-reconcile',
      'step:sync-main',
      'fn:sync-main',
      'step:tracker-context',
      'fn:tracker-context',
      'step:spawn',
      'fn:spawn',
    ]);
  });

  it('bounds local reconciliation but leaves remote reconciliation unbounded', async () => {
    let localSignal: AbortSignal | undefined;
    const prep = {
      update: vi.fn(),
      step: vi.fn(async (_name: string, _budgetMs: number, fn: (signal: AbortSignal) => Promise<void>) => {
        localSignal = new AbortController().signal;
        return fn(localSignal);
      }),
    } as unknown as PrepProgress;
    const spinner = { warn: vi.fn() };
    const receivedSignals: AbortSignal[] = [];
    const reconcile = vi.fn(async (signal: AbortSignal) => { receivedSignals.push(signal); });

    await runStateReconcile(prep, spinner, false, reconcile);
    expect(prep.step).toHaveBeenCalledWith(
      'state-reconcile',
      60_000,
      reconcile,
      { awaitQuiescence: true },
    );
    expect(receivedSignals[0]).toBe(localSignal);

    vi.mocked(prep.step).mockClear();
    await runStateReconcile(prep, spinner, true, reconcile);
    expect(prep.step).not.toHaveBeenCalled();
    expect(receivedSignals[1]?.aborted).toBe(false);
  });

  it('keeps planning stream updates on the Ora spinner', () => {
    const spinner = { text: '' };
    const onComplete = vi.fn();
    const progress = createPlanningProgress(spinner, onComplete);

    progress.setSpinnerText('Planning: inspecting repository');
    progress.onComplete('planning-pan-1897');

    expect(spinner.text).toBe('Planning: inspecting repository');
    expect(onComplete).toHaveBeenCalledWith('planning-pan-1897');
  });

  it('fails start on unsafe sync state but warns for ordinary sync failures', () => {
    const spinner = { warn: vi.fn() };
    const unsafe = new UnsafeSyncMainStateError('Git quiescence could not be established');

    expect(() => warnSyncMainFailure(spinner, unsafe)).toThrow(unsafe);
    expect(spinner.warn).not.toHaveBeenCalled();

    warnSyncMainFailure(spinner, new Error('fetch failed'));
    expect(spinner.warn).toHaveBeenCalledWith('Sync main failed: fetch failed');
  });

  it.each([
    ['sync-main', 240_000, undefined],
    ['tracker-context', 60_000, ''],
  ] as const)('degrades when %s exceeds its budget', async (phase, budgetMs, fallback) => {
    const prep = createTimeoutPrep();
    const spinner = { warn: vi.fn() };
    const resultPromise = runStartPrepStep(
      prep,
      spinner,
      phase,
      () => new Promise<never>(() => undefined),
      fallback,
    );

    await vi.advanceTimersByTimeAsync(budgetMs);

    await expect(resultPromise).resolves.toBe(fallback);
    expect(spinner.warn).toHaveBeenCalledWith(
      `Prep step '${phase}' exceeded its ${budgetMs / 1_000}s budget`,
    );
  });

  it('degrades when state reconciliation exceeds its budget (PAN-3848 W24)', async () => {
    // state-reconcile is best-effort migration at spawn time (FR-19); a slow
    // reconcile warns and continues instead of failing the start.
    const prep = createTimeoutPrep();
    const spinner = { warn: vi.fn() };
    const resultPromise = runStartPrepStep(
      prep,
      spinner,
      'state-reconcile',
      () => new Promise<never>(() => undefined),
      undefined,
    );

    await vi.advanceTimersByTimeAsync(60_000);

    await expect(resultPromise).resolves.toBeUndefined();
    expect(spinner.warn).toHaveBeenCalledWith(
      "Prep step 'state-reconcile' exceeded its 60s budget",
    );
  });

  it('aborts local reconciliation and waits for cleanup before degrading', async () => {
    const prep = createPrepProgress(
      { text: '' },
      { stream: { isTTY: false, write: vi.fn() } },
    );
    const spinner = { warn: vi.fn() };
    let receivedSignal: AbortSignal | undefined;
    let finishCleanup!: () => void;
    let settled = false;
    const resultPromise = runStateReconcile(prep, spinner, false, (signal) => {
      receivedSignal = signal;
      return new Promise<void>((resolve) => { finishCleanup = resolve; });
    });
    void resultPromise.then(() => { settled = true; }, () => { settled = true; });

    await vi.advanceTimersByTimeAsync(60_000);

    expect(receivedSignal?.aborted).toBe(true);
    expect(settled).toBe(false);
    finishCleanup();
    // PAN-3848 (W24): state-reconcile degrades — the timeout warns and the
    // start continues instead of rejecting.
    await expect(resultPromise).resolves.toBeUndefined();
    expect(spinner.warn).toHaveBeenCalledWith(
      "Prep step 'state-reconcile' exceeded its 60s budget",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for spawn quiescence before returning its timeout', async () => {
    const prep = createPrepProgress(
      { text: '' },
      { stream: { isTTY: false, write: vi.fn() } },
    );
    const spinner = { warn: vi.fn() };
    let receivedSignal: AbortSignal | undefined;
    let finishSpawn!: () => void;
    let settled = false;
    const resultPromise = runStartPrepStep(
      prep,
      spinner,
      'spawn',
      (signal) => {
        receivedSignal = signal;
        return new Promise<void>((resolve) => { finishSpawn = resolve; });
      },
    );
    void resultPromise.then(() => { settled = true; }, () => { settled = true; });

    await vi.advanceTimersByTimeAsync(600_000);

    expect(receivedSignal?.aborted).toBe(true);
    expect(settled).toBe(false);
    expect(spinner.warn).not.toHaveBeenCalled();

    finishSpawn();
    await expect(resultPromise).rejects.toMatchObject({
      name: 'PrepStepTimeoutError',
      message: "Prep step 'spawn' exceeded its 600s budget",
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
