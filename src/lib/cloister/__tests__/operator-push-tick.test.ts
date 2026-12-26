/**
 * PAN-7128 WI-15: the operator-push tick reads the remote at most once per
 * three minutes per issue, starts review once a non-draft pull request
 * exists, and runs no git without an open wait or for a paused issue.
 * Fake timers drive the clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetOperatorPushTickStateForTests,
  OPERATOR_PUSH_INTERVAL_MS,
  tickOperatorPush,
  type OperatorPushTickDeps,
} from '../operator-push-tick.js';
import type { OperatorPushWait } from '../operator-push-wait.js';

const ISSUE = 'PAN-1';
const pushWait: OperatorPushWait = {
  status: 'push',
  at: '2026-12-23T00:00:00Z',
  repos: [{ repoKey: 'app', dir: '/ws', branch: 'feature/pan-1', targetBranch: 'main', head: 'h', remoteTip: null, commitCount: 1, commits: [], planFiles: [] }],
};
const prWait: OperatorPushWait = { status: 'pull-request', at: '2026-12-23T00:00:00Z', repos: [] };

function deps(wait: OperatorPushWait | null, extra: Partial<OperatorPushTickDeps> = {}): OperatorPushTickDeps & Record<string, ReturnType<typeof vi.fn>> {
  return {
    listWorkspaces: () => [{ issueId: ISSUE, path: '/ws' }],
    readWait: () => wait,
    getIssuePause: () => ({ status: 'unpaused' }),
    trackingRefsMoved: vi.fn(async () => false),
    settle: vi.fn(async () => ({ kind: 'waiting' as const, message: 'waiting' })),
    findPullRequest: vi.fn(async () => null),
    linkPullRequest: vi.fn(),
    startReview: vi.fn(async () => ({ started: true })),
    log: () => {},
    ...extra,
  } as never;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T00:00:00Z'));
  __resetOperatorPushTickStateForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('tickOperatorPush (PAN-7128)', () => {
  it('reads the remote at most four times in ten one-minute ticks (ac1)', async () => {
    const d = deps(pushWait);
    for (let tick = 0; tick < 10; tick += 1) {
      await tickOperatorPush(d);
      vi.advanceTimersByTime(OPERATOR_PUSH_INTERVAL_MS);
    }
    expect(d.trackingRefsMoved).toHaveBeenCalledTimes(10);
    expect(d.settle).toHaveBeenCalledTimes(4);
  });

  it('settles at once when a local tracking ref already moved', async () => {
    const d = deps(pushWait, { trackingRefsMoved: vi.fn(async () => true) });
    await tickOperatorPush(d);
    vi.advanceTimersByTime(OPERATOR_PUSH_INTERVAL_MS);
    await tickOperatorPush(d);
    expect(d.settle).toHaveBeenCalledTimes(2);
  });

  it('links an open non-draft pull request and starts review once (ac2)', async () => {
    const d = deps(prWait, { findPullRequest: vi.fn(async () => ({ url: 'https://github.com/o/r/pull/9', draft: false })) });
    const actions = await tickOperatorPush(d);
    expect(d.linkPullRequest).toHaveBeenCalledWith(ISSUE, 'https://github.com/o/r/pull/9', '/ws');
    expect(d.startReview).toHaveBeenCalledOnce();
    expect(d.startReview).toHaveBeenCalledWith(ISSUE);
    expect(actions).toEqual([`${ISSUE}: pull request https://github.com/o/r/pull/9 found; review started`]);
  });

  it.each([
    ['a draft pull request', { url: 'https://github.com/o/r/pull/9', draft: true }],
    ['no pull request', null],
  ])('starts no review for %s (ac3)', async (_label, pr) => {
    const d = deps(prWait, { findPullRequest: vi.fn(async () => pr) });
    await tickOperatorPush(d);
    expect(d.linkPullRequest).not.toHaveBeenCalled();
    expect(d.startReview).not.toHaveBeenCalled();
  });

  it('asks the forge for the pull request at most once per three minutes', async () => {
    const d = deps(prWait);
    for (let tick = 0; tick < 4; tick += 1) {
      await tickOperatorPush(d);
      vi.advanceTimersByTime(OPERATOR_PUSH_INTERVAL_MS);
    }
    expect(d.findPullRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no wait', null, { status: 'unpaused' as const }],
    ['a nothing-to-push wait', { status: 'nothing-to-push' as const, at: 'x', repos: [] }, { status: 'unpaused' as const }],
    ['a paused issue', pushWait, { status: 'paused' as const, agentId: 'agent-pan-1' }],
  ])('runs no git for %s (ac4)', async (_label, wait, pause) => {
    const d = deps(wait, { getIssuePause: () => pause });
    await tickOperatorPush(d);
    expect(d.trackingRefsMoved).not.toHaveBeenCalled();
    expect(d.settle).not.toHaveBeenCalled();
    expect(d.findPullRequest).not.toHaveBeenCalled();
  });
});
