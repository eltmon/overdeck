/**
 * PAN-7428: a failed retry stops the reviewer that waited for it, and never a
 * review of a newer commit that starts in the same moment, in this process or
 * in the deacon's (which has a guard of its own).
 *
 * Only the tmux boundary and the process sweep are fake. The review guard, the
 * loop that closes the reviewers, `stopAgent`, the agent state and the server's
 * record of review runs are the real code.
 */
import { Effect } from 'effect';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmux = vi.hoisted(() => ({
  live: new Map<string, string>(),
  /** Runs while the stop lists the sessions, before it closes one. */
  whileListing: async (): Promise<void> => undefined,
  afterKill: (_name: string): void => undefined,
}));

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
vi.mock('../../terminal-backends/select.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../terminal-backends/select.js')>(),
  hostTerminalBackendName: vi.fn(async () => 'tmux'),
}));
vi.mock('../../tmux.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...await importOriginal<typeof import('../../tmux.js')>(),
    sessionExists: vi.fn((name: string) => E.succeed(tmux.live.has(name))),
    listSessionNames: vi.fn(() => E.promise(async () => {
      const names = [...tmux.live.keys()];
      await tmux.whileListing();
      return names;
    })),
    capturePane: vi.fn(async () => ''),
    killSession: vi.fn((name: string) => E.sync(() => { tmux.live.delete(name); tmux.afterKill(name); })),
  };
});
vi.mock('child_process', async (importOriginal) => {
  const none = (...args: unknown[]) => {
    const done = args.findLast((arg) => typeof arg === 'function') as ((error: Error) => void) | undefined;
    done?.(Object.assign(new Error('no match'), { code: 1 }));
  };
  return { ...await importOriginal<typeof import('child_process')>(), exec: vi.fn(none), execFile: vi.fn(none) };
});
vi.mock('../../agent-runtime.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return { ...await importOriginal<typeof import('../../agent-runtime.js')>(), emitAgentEvent: vi.fn(() => E.void) };
});

import { getAgentState } from '../../agents/agent-state-read.js';
import { saveAgentStateSync } from '../../agents.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { withReviewLifecycleGuard } from '../../review-lifecycle-guard.js';
import { startEarlyReview, stopEarlyReview } from '../early-review.js';
import { appendPipelineEntry } from '../pipeline-journal.js';
import { appendReviewRunRecord } from '../review-run-records.js';

const ISSUE = 'PAN-7428';
const REVIEWER = 'agent-pan-7428-review';
const LANE = `${REVIEWER}-security`;
const OLD = `${REVIEWER}-84d383df`;
const NEW = `${REVIEWER}-8e4f94ab`;
let root: string;
let workspace: string;
let head: string;
let clock: number;
let previousHome: string | undefined;

const journal = (type: string, data: Record<string, unknown> = {}) => {
  vi.setSystemTime(clock += 1_000);
  appendPipelineEntry(workspace, { type: type as never, issueId: ISSUE, source: 'request-review', data });
};
/** What a dispatch leaves: the server's record first, then the sessions and their state. */
function reviewStarts(runId: string, ids = [REVIEWER]): void {
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'dispatched', mode: 'quick', anchor: null, source: 'review-dispatch' });
  for (const id of ids) {
    tmux.live.set(id, runId);
    saveAgentStateSync({
      id, issueId: ISSUE, workspace, harness: 'claude-code', role: 'review', status: 'running',
      startedAt: new Date().toISOString(), reviewRunId: runId,
    } as never);
  }
}
const deps = { isAlive: async () => ({ alive: true }) as never, readHead: async () => head as never, readRunHead8: async () => head.slice(0, 8) };
const stop = () => stopEarlyReview(ISSUE, workspace, deps);

beforeEach(async () => {
  // Only the clock: the code under test does real I/O.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(clock = Date.parse('2026-12-27T08:00:00Z'));
  root = mkdtempSync(join(tmpdir(), 'pan-7428-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(root, 'home');
  workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  tmux.live.clear();
  tmux.whileListing = async () => undefined;
  tmux.afterKill = () => undefined;
  head = '84d383df08a9';
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  journal('verification.started');
  await startEarlyReview({
    issueId: ISSUE, workspacePath: workspace, retry: false, mayStart: async () => true, push: async () => undefined,
    dispatch: async () => { reviewStarts(OLD, [REVIEWER, LANE]); return true; },
  }, deps);
  // The retry merges main into the branch, then fails.
  journal('verification.deferred');
  journal('verification.started');
  head = '8e4f94ab6449';
  journal('verification.failed', { failedCheck: 'plan-integrity' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('a retry that moved the commit and failed', () => {
  it('stops every reviewer of the old commit', async () => {
    await stop();
    expect([...tmux.live.keys()]).toEqual([]);
    expect(getAgentState(REVIEWER)?.status).toBe('stopped');
    expect(getAgentState(LANE)?.status).toBe('stopped');
  });

  it('leaves a review of the new commit alone that started before', async () => {
    reviewStarts(NEW);
    await stop();
    expect(tmux.live.get(REVIEWER)).toBe(NEW);
    expect(getAgentState(REVIEWER)?.status).toBe('running');
  });

  it('leaves a review of the new commit alone that starts while the old one is being stopped', async () => {
    const order: string[] = [];
    let listing = (): void => undefined;
    // Asked for from outside the stop, as every door does: inside it, the guard would let it through.
    const starting = new Promise<void>((resolve) => { listing = resolve; })
      .then(() => withReviewLifecycleGuard(ISSUE, async () => { order.push(`starts with ${tmux.live.size} old`); reviewStarts(NEW); }));
    tmux.whileListing = async () => {
      listing();
      // One turn of the event loop: a start that nothing holds back has run by then.
      await new Promise((resolve) => { setImmediate(resolve); });
    };
    await Promise.all([stop(), starting]);
    expect(order).toEqual(['starts with 0 old']);
    expect(tmux.live.get(REVIEWER)).toBe(NEW);
    expect(getAgentState(REVIEWER)).toMatchObject({ status: 'running', reviewRunId: NEW });
  });

  it('waits for a start that is under way, and then sees it', async () => {
    let finish = (): void => undefined;
    let listed = false;
    tmux.whileListing = async () => { listed = true; finish(); };
    const starting = withReviewLifecycleGuard(ISSUE, async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      reviewStarts(NEW);
    });
    const stopping = stop();
    await new Promise((resolve) => { setImmediate(resolve); });
    // Without the guard, the stop would have found the old run and be at the sessions now.
    finish();
    await Promise.all([starting, stopping]);
    expect(listed).toBe(false);
    expect(tmux.live.get(REVIEWER)).toBe(NEW);
    expect(getAgentState(REVIEWER)?.status).toBe('running');
  });

  it('leaves a review alone that the deacon process starts while the sessions are listed', async () => {
    tmux.whileListing = async () => { reviewStarts(NEW); };
    await stop();
    expect(tmux.live.get(REVIEWER)).toBe(NEW);
    expect(getAgentState(REVIEWER)?.status).toBe('running');
  });

  it('leaves a review alone that the deacon process starts between two closes', async () => {
    tmux.afterKill = (name) => { if (name === REVIEWER) reviewStarts(NEW); };
    await stop();
    expect(tmux.live.get(REVIEWER)).toBe(NEW);
    expect(getAgentState(REVIEWER)?.status).toBe('running');
  });

  it('stops nothing when the state and the record do not agree', async () => {
    appendReviewRunRecord({ issueId: ISSUE, runId: NEW, kind: 'dispatched', mode: 'quick', anchor: null, source: 'review-dispatch' });
    await stop();
    expect(tmux.live.get(REVIEWER)).toBe(OLD);
  });
});
