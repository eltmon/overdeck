/** PAN-7335: the review that runs beside verification, and the verdict that waits for it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { admitVerdict, claimHeldVerdict, readEarlyReview, verificationWorkerDir } from '../early-review-admission.js';
import { settleEarlyReview, startEarlyReview, stopEarlyReview, type EarlyReviewDeps } from '../early-review.js';
import { holdReviewVerdict, pendingHeldVerdict, recordHeldVerdict } from '../held-review-verdict.js';
import { appendPipelineEntry, lastPipelineEntry, pipelineRunInFlight, readPipelineJournal } from '../pipeline-journal.js';
import { createRequestReviewPipeline } from '../request-review-pipeline.js';

const ISSUE = 'PAN-7311';
const RUN = 'agent-pan-7311-review-84d383df';
let root: string;
let workspace: string;
let previousHome: string | undefined;
let head: string;
let reviewer: { alive: boolean; reason?: string };
let deps: Partial<EarlyReviewDeps>;
let push: ReturnType<typeof vi.fn>;
let dispatch: ReturnType<typeof vi.fn>;
let recordHeld: ReturnType<typeof vi.fn>;
let stopReviewers: ReturnType<typeof vi.fn>;
let runs: Array<string | undefined>;

const journal = (type: string, data: Record<string, unknown> = {}) => {
  vi.advanceTimersByTime(1_000);
  appendPipelineEntry(workspace, { type: type as never, issueId: ISSUE, source: 'request-review', data });
};
/** What the worker's own files say: a running verification has no result. */
function verification(result: Record<string, unknown> | null): void {
  const dir = verificationWorkerDir(ISSUE);
  mkdirSync(dir, { recursive: true });
  const resultPath = join(dir, `result-${Math.random()}.json`);
  if (result) writeFileSync(resultPath, JSON.stringify(result));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ issueId: ISSUE, pid: 1, runId: 'r', workspacePath: workspace, startedAt: new Date().toISOString(), resultPath }));
}
const start = (options: { retry?: boolean; mayStart?: boolean } = {}) =>
  startEarlyReview({ issueId: ISSUE, workspacePath: workspace, retry: options.retry ?? false, mayStart: async () => options.mayStart ?? true, push, dispatch }, deps);
const settle = () => settleEarlyReview(ISSUE, workspace, deps);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-24T12:58:37Z'));
  root = mkdtempSync(join(tmpdir(), 'early-review-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(root, 'home');
  workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  head = '84d383df08a9';
  reviewer = { alive: true };
  push = vi.fn(async () => undefined);
  dispatch = vi.fn(async () => true);
  recordHeld = vi.fn(async () => true);
  stopReviewers = vi.fn(async () => ({ killed: ['agent-pan-7311-review'], failed: [] }));
  runs = [RUN, RUN];
  deps = {
    isAlive: async () => reviewer as never, readHead: async () => head, readRunHead8: async () => head.slice(0, 8),
    recordHeld: recordHeld as never, stopReviewers: stopReviewers as never, reviewedRuns: () => runs,
  };
  journal('verification.started', { head: '84d383df' });
  verification(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('a verdict counts only for a verified commit', () => {
  it('waits until verification has passed, whatever else happens to it', async () => {
    await start();
    expect(admitVerdict(ISSUE, RUN)).toBe('hold');
    verification({ outcome: 'deferred', reason: 'container down' });
    expect(admitVerdict(ISSUE, RUN)).toBe('hold');
    verification({ outcome: 'error', message: 'worker died' });
    expect(admitVerdict(ISSUE, RUN)).toBe('hold');
    verification({ outcome: 'failed', failedCheck: 'typecheck' });
    expect(admitVerdict(ISSUE, RUN)).toBe('hold');
    verification({ outcome: 'passed' });
    expect(admitVerdict(ISSUE, RUN)).toBe('record');
  });

  it("is not fooled by a pass in the workspace journal, which the work agent can write", async () => {
    await start();
    journal('verification.passed', { head: '84d383df' });
    expect(admitVerdict(ISSUE, RUN)).toBe('hold');
  });

  it('holds before the reviewer exists, and also when its start failed halfway', async () => {
    dispatch.mockImplementation(async () => { expect(admitVerdict(ISSUE, RUN)).toBe('hold'); return false; });
    await start();
    expect(dispatch).toHaveBeenCalled();
    expect(admitVerdict(ISSUE, RUN)).toBe('hold');
  });

  it('records a review that started after verification at once', () => {
    expect(admitVerdict(ISSUE, RUN)).toBe('record');
  });
});

describe('one reviewer per commit', () => {
  it('pushes, then starts the reviewer, and a pass dispatches no second one', async () => {
    await start();
    expect(push.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!);
    expect(readEarlyReview(ISSUE)).toMatchObject({ runId: RUN, head });
    journal('verification.passed');
    expect(await settle()).toBe(true);
    expect(recordHeld).not.toHaveBeenCalled();
  });

  it('keeps the reviewer when a restarted dashboard resumes the same verification', async () => {
    await start();
    await start({ retry: true, mayStart: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
    journal('verification.passed');
    expect(await settle()).toBe(true);
  });

  it("keeps it when Overdeck retries a verification that decided nothing, and the retry's pass settles it", async () => {
    await start();
    journal('verification.deferred');
    journal('verification.started');
    expect(await settle()).toBe(false); // nobody took it over yet
    await start({ retry: true, mayStart: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
    journal('verification.passed');
    expect(await settle()).toBe(true);
  });

  // The reviewer's pane stays open after its turn, so `alive` is true in every one of these.
  it.each<[string, () => void]>([
    ['its reviewer ended its turn without a verdict', () => { journal('verification.passed'); }],
    ['its verdict could not be recorded', () => {
      journal('verification.passed');
      holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
      journal('review.verdict-replay-gave-up', { runId: RUN, reason: 'failed' });
    }],
    ['the forge took its verdict in no replay', () => {
      journal('review.verdict-deferred', { runId: RUN });
      journal('verification.passed');
      journal('review.verdict-replay-gave-up', { runId: RUN, reason: 'cap' });
    }],
    ['its verification was deferred, and a person asks', () => { journal('verification.deferred'); }],
  ])('starts a new review of the same commit on request when %s', async (_name, before) => {
    await start();
    before();
    journal('verification.started');
    expect(await settle()).toBe(false);
    await start();
    expect(dispatch).toHaveBeenCalledTimes(2);
    journal('verification.passed');
    expect(await settle()).toBe(true);
  });

  it('starts a new one also in a retry once a verification of the commit was decided', async () => {
    await start();
    journal('verification.passed');
    journal('verification.started');
    await start({ retry: true });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('keeps a verdict that waits, whoever asks', async () => {
    await start();
    holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
    journal('verification.deferred');
    journal('verification.started');
    await start();
    expect(dispatch).toHaveBeenCalledTimes(1);
    journal('verification.passed');
    expect(await settle()).toBe(true);
    expect(recordHeld).toHaveBeenCalledTimes(1);
  });

  it('starts a new one for a commit that replaced the first', async () => {
    await start();
    head = '8e4f94ab6449';
    expect(await settle()).toBe(false);
    await start();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(admitVerdict(ISSUE, RUN)).toBe('record'); // the replaced run: its verdict is bound to its own commit
    expect(admitVerdict(ISSUE, 'agent-pan-7311-review-8e4f94ab')).toBe('hold');
  });

  it('reviews the same commit again when someone asks after a verdict or an abort', async () => {
    for (const answer of ['review.verdict', 'review.aborted']) {
      dispatch.mockClear();
      await start();
      journal(answer, { runId: RUN });
      expect(await settle(), answer).toBe(true);
      journal('verification.started');
      expect(await settle(), `${answer}, asked again`).toBe(false);
      await start();
      expect(dispatch, answer).toHaveBeenCalledTimes(answer === 'review.verdict' ? 2 : 1);
      journal('verification.passed');
    }
  });

  it('leaves the start to the pass when the push, the start or the reviewer fails', async () => {
    push.mockRejectedValueOnce(new Error('non-fast-forward'));
    await start();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await settle()).toBe(false);
    dispatch.mockResolvedValueOnce(false);
    await start();
    expect(await settle()).toBe(false);
    dispatch.mockRejectedValueOnce(new Error('spawn failed'));
    await start();
    expect(await settle()).toBe(false);
    await start();
    reviewer = { alive: false, reason: 'no-session' };
    expect(await settle()).toBe(false);
  });

  it('never takes an unknown reviewer for a dead one', async () => {
    await start();
    reviewer = { alive: false, reason: 'runtime-indeterminate' };
    expect(await settle()).toBe(true);
  });
});

describe('when verification ends', () => {
  it('records the verdict that waited', async () => {
    await start();
    holdReviewVerdict(workspace, ISSUE, { status: 'blocked', runId: RUN, notes: 'a mock lacks a function', callerId: 'agent-pan-7311-review' });
    reviewer = { alive: false, reason: 'no-session' };
    expect(await settle()).toBe(true);
    expect(recordHeld).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN, issueId: ISSUE }));
  });

  it('does not keep the door closed while the verdict is being recorded', async () => {
    await start();
    holdReviewVerdict(workspace, ISSUE, { status: 'blocked', runId: RUN, callerId: null });
    recordHeld.mockReturnValue(new Promise(() => {}));
    expect(await settle()).toBe(true);
  });

  it('stops the reviewer of a commit that failed, and no other', async () => {
    await stopEarlyReview(ISSUE, workspace, deps);
    expect(stopReviewers).not.toHaveBeenCalled();
    await start();
    await stopEarlyReview(ISSUE, workspace, deps);
    expect(stopReviewers).toHaveBeenCalledTimes(1);
    holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
    await stopEarlyReview(ISSUE, workspace, deps);
    head = 'moved';
    await stopEarlyReview(ISSUE, workspace, deps);
    expect(stopReviewers).toHaveBeenCalledTimes(1);
  });

  it('stops a reviewer that waited for the retry, when the retry fails before it could take it over', async () => {
    await start();
    journal('verification.deferred');
    journal('verification.started');
    // The runner journals the failure before the pipeline asks for the stop.
    journal('verification.failed', { failedCheck: 'plan-integrity' });
    await stopEarlyReview(ISSUE, workspace, deps);
    expect(stopReviewers).toHaveBeenCalledTimes(1);
  });

  it('is asked for the stop by the request pipeline after the failure is in the journal', async () => {
    await start();
    journal('verification.deferred');
    const failed = new Promise<void>((resolve) => {
      createRequestReviewPipeline().start(ISSUE, {
        verify: async () => {
          journal('verification.started');
          journal('verification.failed', { failedCheck: 'plan-integrity' });
          return { outcome: 'failed', failedCheck: 'plan-integrity' } as never;
        },
        earlyReview: { start: async () => undefined, settle: async () => false, stop: () => stopEarlyReview(ISSUE, workspace, deps) },
        pushBranch: async () => undefined, dispatchReview: async () => undefined, onVerificationError: () => undefined,
        onVerificationFailed: () => resolve(),
      });
    });
    await failed;
    expect(stopReviewers).toHaveBeenCalledTimes(1);
  });

  it('stops it also after several retries, and when CI turned red in between', async () => {
    await start();
    journal('verification.deferred');
    journal('verification.started');
    journal('verification.failed', { via: 'ci' });
    journal('verification.deferred');
    journal('verification.started');
    journal('verification.failed', { failedCheck: 'test-skip' });
    await stopEarlyReview(ISSUE, workspace, deps);
    expect(stopReviewers).toHaveBeenCalledTimes(1);
  });

  it.each(['verification.passed', 'verification.failed'])('leaves an open pane alone whose review was over before this verification: %s', async (decided) => {
    await start();
    journal(decided);
    journal('verification.started');
    journal('verification.failed', { failedCheck: 'plan-integrity' });
    await stopEarlyReview(ISSUE, workspace, deps);
    expect(stopReviewers).not.toHaveBeenCalled();
  });

  describe('a retry that merged main into the branch before it failed (PAN-7428)', () => {
    const failsAtAnotherCommit = async () => {
      journal('verification.deferred');
      journal('verification.started');
      head = '8e4f94ab6449';
      journal('verification.failed', { failedCheck: 'plan-integrity' });
      await stopEarlyReview(ISSUE, workspace, deps);
    };

    it('stops the reviewer of the old commit', async () => {
      await start();
      await failsAtAnotherCommit();
      expect(stopReviewers).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the record names another run', ['agent-pan-7311-review-8e4f94ab', RUN]],
      ['the state names another run', [RUN, 'agent-pan-7311-review-8e4f94ab']],
      ['the record is missing', [undefined, RUN]],
      ['the state is missing', [RUN, undefined]],
    ])('stops nothing when %s', async (_name, reviewed) => {
      await start();
      runs = reviewed;
      await failsAtAnotherCommit();
      expect(stopReviewers).not.toHaveBeenCalled();
    });

    it('leaves a verdict that waits, and its pane', async () => {
      await start();
      holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
      await failsAtAnotherCommit();
      expect(stopReviewers).not.toHaveBeenCalled();
    });
  });

  it('stops the reviewer of the same commit as before when nothing names its run', async () => {
    await start();
    runs = [undefined, undefined];
    journal('verification.failed');
    await stopEarlyReview(ISSUE, workspace, deps);
    expect(stopReviewers).toHaveBeenCalledTimes(1);
  });

  it('keeps the journal readable in the old order: the pass is the last step, and the verdict comes after it', async () => {
    await start();
    holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
    expect(lastPipelineEntry(workspace)?.type).toBe('verification.started');
    expect(pipelineRunInFlight(readPipelineJournal(workspace))).toBe(true);
    journal('verification.passed');
    expect(lastPipelineEntry(workspace)?.type).toBe('verification.passed');
    journal('review.verdict', { runId: RUN });
    expect(pipelineRunInFlight(readPipelineJournal(workspace))).toBe(false);
  });
});

describe('pipelineRunInFlight after an early review', () => {
  it('ends with an abort before the pass, and not with one of an earlier run', async () => {
    journal('review.aborted', { runId: 'earlier' });
    journal('verification.started');
    await start();
    journal('verification.passed');
    expect(pipelineRunInFlight(readPipelineJournal(workspace))).toBe(true);
    journal('verification.started');
    journal('review.aborted', { runId: RUN });
    journal('verification.passed');
    expect(pipelineRunInFlight(readPipelineJournal(workspace))).toBe(false);
  });
});

describe('recordHeldVerdict', () => {
  const run = () => ({ issueId: ISSUE, workspacePath: workspace, runId: RUN, startedAt: '2026-12-24T12:58:00Z' });

  it('runs the verdict command as the reviewer, once', async () => {
    holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, notes: 'fine', callerId: 'agent-pan-7311-review' });
    const command = vi.fn(async (_args: string[], _env: NodeJS.ProcessEnv) => { journal('review.verdict', { runId: RUN }); });
    const needsYou = vi.fn();
    expect(await recordHeldVerdict(run(), { run: command, needsYou })).toBe(true);
    expect(command.mock.calls[0]![0]).toEqual(['admin', 'specialists', 'done', 'review', ISSUE, '--status', 'passed', '--run-id', RUN, '--notes', 'fine']);
    expect(command.mock.calls[0]![1]['OVERDECK_AGENT_ID']).toBe('agent-pan-7311-review');
    expect(await recordHeldVerdict(run(), { run: command, needsYou })).toBe(false);
    expect(command).toHaveBeenCalledTimes(1);
    expect(needsYou).not.toHaveBeenCalled();
  });

  it('tells the operator when nothing recorded it, but not when the command saved or refused it itself', async () => {
    const needsYou = vi.fn();
    holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
    await recordHeldVerdict(run(), { run: async () => { journal('review.verdict-deferred', { runId: RUN }); throw new Error('rate limit'); }, needsYou });
    expect(needsYou).not.toHaveBeenCalled();
    vi.advanceTimersByTime(11 * 60_000);
    await recordHeldVerdict(run(), { run: async () => { throw new Error('no open pull request'); }, needsYou });
    expect(needsYou).toHaveBeenCalledWith(ISSUE, expect.stringContaining('no open pull request'));
    // Announced once, then nothing tries again.
    vi.advanceTimersByTime(11 * 60_000);
    await recordHeldVerdict(run(), { run: async () => { throw new Error('no open pull request'); }, needsYou });
    expect(needsYou).toHaveBeenCalledTimes(1);
  });

  it('is recorded by one side only, and a claim whose owner died is free again', async () => {
    const { at } = holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
    expect(claimHeldVerdict(ISSUE, at)).toBe(true);
    const command = vi.fn(async () => { journal('review.verdict', { runId: RUN }); });
    expect(await recordHeldVerdict(run(), { run: command, needsYou: vi.fn() })).toBe(false);
    expect(command).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10 * 60_000);
    expect(await recordHeldVerdict(run(), { run: command, needsYou: vi.fn() })).toBe(true);
  });

  it('ignores a held verdict from before this run started', () => {
    holdReviewVerdict(workspace, ISSUE, { status: 'passed', runId: RUN, callerId: null });
    expect(pendingHeldVerdict(readPipelineJournal(workspace), run())).not.toBeNull();
    expect(pendingHeldVerdict(readPipelineJournal(workspace), { runId: RUN, startedAt: '2026-12-24T14:00:00Z' })).toBeNull();
    expect(pendingHeldVerdict(readPipelineJournal(workspace), { runId: 'other', startedAt: '2026-12-24T12:00:00Z' })).toBeNull();
  });
});
