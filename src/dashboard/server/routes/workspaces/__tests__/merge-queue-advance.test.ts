import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState, IssueState } from '@overdeck/contracts';

// merge-strike pulls in lib/agents for the rebase-escalation path, which still
// reaches the record plane W3 is deleting. These tests exercise the queue walk
// only, so the agent surface is stubbed rather than loaded.
vi.mock('../../../../../lib/agents.js', () => ({
  getAgentState: vi.fn(),
  messageAgent: vi.fn(),
  spawnAgent: vi.fn(),
}));
vi.mock('../../../../../lib/agents/agent-state.js', () => ({
  clearYieldForResume: vi.fn(),
  decideResumeGate: vi.fn(() => ({ decision: 'proceed' })),
  getAgentResumeGateBlockReason: vi.fn(() => null),
  getAgentState: vi.fn(() => null),
  saveAgentStateSync: vi.fn(),
}));
// config-yaml's defaults pull tier-table, which still imports the record plane
// W3 is deleting. Only the default tiered-execution block is needed here.
vi.mock('../../../../../lib/agents/tier-table.js', () => ({
  DEFAULT_TIERED_EXECUTION_CONFIG: { enabled: false, tiers: [], subscription: 'all' },
}));
vi.mock('../../../../../lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: vi.fn(() => ({ hasLiveTmuxSession: false, canResumeSession: false, canStartFresh: false })),
}));

const {
  _resetQueuedWaitsForTests,
  advanceMergeQueue,
  journalQueueDrop,
  automaticMergePin,
  manualMergeHeadMoved,
  mergeHeadPin,
  automaticMergeStartRefusal,
  forgeMergeGateRefusal,
  mergeGateRefusal,
  mergeTargetRefusal,
} = await import('../merge-strike.js');
const { readPipelineJournal } = await import('../../../../../lib/cloister/pipeline-journal.js');
const { emptyPrFacts, evaluateMergeReadiness } = await import('../../../../../lib/cloister/pr-facts.js');
type MergeQueueAdvanceDeps = Parameters<typeof advanceMergeQueue>[0];
type MergeGateVerdict = Awaited<ReturnType<MergeQueueAdvanceDeps['checkMergeGate']>>;

/**
 * PAN-3328: the merge queue must not be able to wedge behind an entry that
 * `triggerMerge()` would bounce before it claims the queue. These tests lock the
 * drain: unstartable heads are removed, the first startable entry is triggered,
 * and the walk always terminates.
 *
 * PAN-3917: startability is now the forge's answer. #3983: the merge gate
 * judges approval, checks and mergeability; the derived state refuses only a
 * merged issue. The harness's default gate is ready exactly for `ready` rows.
 *
 * #4016/#4021/#4036: every entry, whatever branches the issue has, also passes
 * the forge-facts merge gate (CI test job, failed required UAT).
 */

function derived(issueId: string, state: IssueState): DerivedIssueState {
  return state === 'ready'
    ? { issueId, state, pr: { url: `https://github.com/o/r/pull/1`, number: 1, reviewState: 'approved', checks: 'green', mergeable: true } }
    : { issueId, state };
}

beforeEach(() => _resetQueuedWaitsForTests());

/** Build deps over an in-memory queue that behaves like dequeueMerge(). */
function harness(
  queue: string[],
  states: Record<string, IssueState>,
  gates: Record<string, MergeGateVerdict> = {},
): { deps: MergeQueueAdvanceDeps; queue: string[]; triggered: Array<[string, unknown]>; warnings: string[] } {
  const triggered: Array<[string, unknown]> = [];
  const warnings: string[] = [];
  const deps: MergeQueueAdvanceDeps = {
    dequeue: (_projectKey, completedIssueId) => {
      if (completedIssueId) {
        const index = queue.indexOf(completedIssueId);
        if (index >= 0) queue.splice(index, 1);
      }
      return queue[0] ?? null;
    },
    listQueued: () => [...queue],
    getDerivedState: async (issueId) => derived(issueId, states[issueId] ?? 'backlog'),
    checkMergeGate: async (issueId) => gates[issueId]
      ?? (states[issueId] === 'ready' ? { ready: true } : { ready: false, reason: 'no pull request for this issue' }),
    triggerMerge: async (issueId, ...rest: unknown[]) => {
      triggered.push([issueId, rest[0]]);
      return { success: true };
    },
    log: () => {},
    warn: (message) => warnings.push(message),
  };
  return { deps, queue, triggered, warnings };
}

describe('advanceMergeQueue', () => {
  it('drops heads the forge would reject and starts the first ready entry', async () => {
    const { deps, queue, triggered, warnings } = harness(
      ['PAN-100', 'PAN-200', 'PAN-300'],
      {
        // No PR at all — exactly the shape of the 12 rows that wedged the real
        // queue for 26 days.
        'PAN-100': 'planned',
        'PAN-200': 'merged',
        'PAN-300': 'ready',
      },
    );

    await advanceMergeQueue(deps, 'pan');

    expect(triggered).toEqual([['PAN-300', undefined]]);
    expect(queue).toEqual(['PAN-300']);
    expect(warnings.join('\n')).toContain('Dropped PAN-100 from the pan merge queue');
    expect(warnings.join('\n')).toContain('Dropped PAN-200 from the pan merge queue');
  });

  // PAN-5774: a dropped entry's run waited in the queue; nothing replays it now.
  it('reports each dropped entry, and never the one it starts, so their runs end', async () => {
    const { deps } = harness(['PAN-100', 'PAN-200'], { 'PAN-100': 'planned', 'PAN-200': 'ready' });
    const dropped: string[] = [];

    await advanceMergeQueue({ ...deps, dropped: (issueId) => dropped.push(issueId) }, 'pan');

    expect(dropped).toEqual(['PAN-100']);
  });

  it('names the missing forge condition when it drops a head', async () => {
    const { deps, warnings } = harness(['PAN-100'], { 'PAN-100': 'in-review' });
    await advanceMergeQueue(deps, 'pan');
    expect(warnings.join('\n')).toContain('Cannot merge: no pull request for this issue');
  });

  it('removes the completed issue before choosing the next entry', async () => {
    const { deps, queue, triggered } = harness(
      ['PAN-100', 'PAN-200'],
      { 'PAN-100': 'ready', 'PAN-200': 'ready' },
    );

    await advanceMergeQueue(deps, 'pan', 'PAN-100');

    expect(queue).toEqual(['PAN-200']);
    expect(triggered).toEqual([['PAN-200', undefined]]);
  });

  it('empties a queue in which nothing can start, instead of stopping on the head', async () => {
    const { deps, queue, triggered } = harness(
      ['PAN-100', 'PAN-200'],
      { 'PAN-100': 'planned', 'PAN-200': 'planned' },
    );

    await advanceMergeQueue(deps, 'pan');

    expect(queue).toEqual([]);
    expect(triggered).toEqual([]);
  });

  it('never turns an entry into a strike landing that skips the gate (#4016)', async () => {
    // PAN-400 has a pushed strike branch whose PR has red checks. The queue
    // used to see `origin/strike/pan-400` and land it without asking the gate;
    // now the entry is judged like any other and the red PR is dropped.
    const { deps, queue, triggered, warnings } = harness(
      ['PAN-400'],
      { 'PAN-400': 'in-review' },
    );

    await advanceMergeQueue(deps, 'pan');

    expect(triggered).toEqual([]);
    expect(queue).toEqual([]);
    expect(warnings.join('\n')).toContain('Dropped PAN-400 from the pan merge queue');
  });

  it('triggers a ready entry as a normal merge, with no strike request', async () => {
    const { deps, triggered } = harness(['PAN-400'], { 'PAN-400': 'ready' });

    await advanceMergeQueue(deps, 'pan');

    expect(triggered).toEqual([['PAN-400', undefined]]);
  });

  it('drops a ready entry the forge-facts merge gate refuses and starts the next one', async () => {
    const { deps, queue, triggered, warnings } = harness(
      ['PAN-500', 'PAN-600'],
      { 'PAN-500': 'ready', 'PAN-600': 'ready' },
      { 'PAN-500': { ready: false, reason: 'browser UAT failed on PR HEAD abc1234' } },
    );

    await advanceMergeQueue(deps, 'pan');

    expect(triggered).toEqual([['PAN-600', undefined]]);
    expect(queue).toEqual(['PAN-600']);
    expect(warnings.join('\n')).toContain('Dropped PAN-500 from the pan merge queue: Cannot merge: browser UAT failed on PR HEAD abc1234');
  });

  it('terminates when the queue keeps handing back the same unstartable entry', async () => {
    const dequeue = vi.fn(() => 'PAN-100');
    await advanceMergeQueue(
      {
        dequeue,
        listQueued: () => ['PAN-100'],
        getDerivedState: async (issueId) => derived(issueId, 'planned'),
        checkMergeGate: async () => ({ ready: false, reason: 'no pull request for this issue' }),
        triggerMerge: async () => ({ success: true }),
        log: () => {},
        warn: () => {},
      },
      'pan',
    );

    // The advance itself, and one drop.
    expect(dequeue).toHaveBeenCalledTimes(2);
  });
});

/**
 * PAN-5876: a queued head whose CI is still running (the merge door's own
 * sync just pushed it) is waited for, bounded, instead of dropped; and every
 * drop journals `merge.failed` so no run looks alive after it ended (MIN-1201).
 */
describe('advanceMergeQueue: CI still running on the head (PAN-5876)', () => {
  const head = 'f40c4ea766f2b8be53573d339d055a99198a89a1';
  // The reason is the readiness check's own, so a rewording cannot silently stop the wait.
  const pending: MergeGateVerdict = {
    ...evaluateMergeReadiness({ exists: true, approved: true, checks: 'pending', headSha: head } as Parameters<typeof evaluateMergeReadiness>[0]),
    facts: { headBranch: 'feature/min-1201', headSha: head, checks: 'pending' },
  };
  it('reads a running pipeline with the reason the wait matches', () => {
    expect(pending).toMatchObject({ ready: false, reason: `CI checks still pending on PR HEAD ${head}` });
  });
  const green: MergeGateVerdict = { ready: true, facts: { headBranch: 'feature/min-1201', headSha: head, checks: 'green' } };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function pendingHarness(verdicts: MergeGateVerdict[], entries = ['MIN-1201']) {
    const { deps, queue, triggered, warnings } = harness(entries, { 'MIN-1201': 'in-review', 'MIN-1300': 'ready' });
    const reads: Array<{ fresh?: boolean } | undefined> = [];
    const drops: Array<[string, string, boolean]> = [];
    let next = 0;
    const checkMergeGate = vi.fn(async (issueId: string, options?: { fresh?: boolean }) => {
      if (issueId !== 'MIN-1201') return { ready: true } as MergeGateVerdict;
      reads.push(options);
      return verdicts[Math.min(next++, verdicts.length - 1)];
    });
    return {
      deps: { ...deps, checkMergeGate, dropped: (issueId: string, reason: string, merged: boolean) => drops.push([issueId, reason, merged]) },
      queue, triggered, warnings, reads, drops,
    };
  }

  it('after the sync push, waits while CI on the head is pending, then starts the merge', async () => {
    const { deps, queue, triggered, reads, drops } = pendingHarness([pending, pending, pending, green]);

    const walk = advanceMergeQueue(deps, 'min');
    await vi.advanceTimersByTimeAsync(0);
    expect(triggered).toEqual([]);

    await vi.advanceTimersByTimeAsync(30_000);
    await walk;

    expect(triggered).toEqual([['MIN-1201', undefined]]);
    expect(drops).toEqual([]);
    expect(queue).toEqual(['MIN-1201']);
    // Every read is fresh: a cached one can still name the head from before the push.
    expect(reads).toEqual([{ fresh: true }, { fresh: true }, { fresh: true }, { fresh: true }]);
  });

  it('drops the entry with the bound in its reason when CI is still pending after 60 minutes', async () => {
    const { deps, queue, triggered, warnings, drops } = pendingHarness([pending]);

    const walk = advanceMergeQueue(deps, 'min');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 10_000);
    expect(drops).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await walk;

    const reason = `Cannot merge: after 60 minutes, CI checks still pending on PR HEAD ${head}`;
    expect(drops).toEqual([['MIN-1201', reason, false]]);
    expect(warnings).toContain(`[merge] Dropped MIN-1201 from the min merge queue: ${reason}`);
    expect(triggered).toEqual([]);
    expect(queue).toEqual([]);
  });

  // PAN-5915: one failed forge read says nothing about the CI it could not see.
  const lookupError = 'GitLab MR lookup failed: 429 Too Many Requests';
  const failedFacts = emptyPrFacts('MIN-1201', lookupError);
  const failedRead: MergeGateVerdict = { ...evaluateMergeReadiness(failedFacts), facts: failedFacts };

  it.each([
    { name: 'a lookup error', read: failedRead },
    { name: 'no facts at all', read: { ready: false, reason: 'gate unavailable' } as MergeGateVerdict },
  ])('keeps waiting through a failed forge read ($name), then starts the merge on green', async ({ read }) => {
    const { deps, queue, triggered, drops } = pendingHarness([pending, read, green]);

    const walk = advanceMergeQueue(deps, 'min');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(triggered).toEqual([]);
    expect(drops).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    await walk;

    expect(triggered).toEqual([['MIN-1201', undefined]]);
    expect(drops).toEqual([]);
    expect(queue).toEqual(['MIN-1201']);
  });

  it('drops with the last real reason and the read error when the forge refuses the read for good until the deadline', async () => {
    const gone = 'HTTP 404: Not Found';
    const { deps, drops } = pendingHarness([pending, { ...failedRead, facts: { ...failedFacts, error: gone } }]);

    const walk = advanceMergeQueue(deps, 'min');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 10_000);
    expect(drops).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await walk;

    expect(drops).toEqual([[
      'MIN-1201',
      `Cannot merge: after 60 minutes, CI checks still pending on PR HEAD ${head} (the last forge read failed: ${gone})`,
      false,
    ]]);
  });

  it('forgets a failed read once a later read succeeds', async () => {
    const { deps, drops } = pendingHarness([pending, failedRead, pending]);

    const walk = advanceMergeQueue(deps, 'min');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 10_000); // the read without an answer does not count (PAN-7580)
    await walk;

    expect(drops).toEqual([['MIN-1201', `Cannot merge: after 60 minutes, CI checks still pending on PR HEAD ${head}`, false]]);
  });

  it('neither starts nor drops an entry that left the queue while it waited', async () => {
    const { deps, queue, triggered, drops } = pendingHarness([pending, pending, green]);

    const walk = advanceMergeQueue(deps, 'min');
    await vi.advanceTimersByTimeAsync(0);
    queue.splice(queue.indexOf('MIN-1201'), 1); // an auto-merge cancel removes the waiting entry
    await vi.advanceTimersByTimeAsync(20_000);
    await walk;

    expect(drops).toEqual([]);
    expect(triggered).toEqual([]);
  });

  it('journals merge.failed with the bound when the wait runs out', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-5876-'));
    try {
      const { deps } = pendingHarness([pending]);
      const walk = advanceMergeQueue({
        ...deps,
        dropped: (issueId, reason, merged, wait) => journalQueueDrop(issueId, reason, merged, () => workspace, wait),
      }, 'min');
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      await walk;

      expect(readPipelineJournal(workspace)).toEqual([expect.objectContaining({
        type: 'merge.failed',
        issueId: 'MIN-1201',
        // PAN-7580: which head it was about, and since when it had waited for what.
        data: { reason: `Cannot merge: after 60 minutes, CI checks still pending on PR HEAD ${head}`, head: head.slice(0, 8), passing: 'checks', since: expect.any(String) },
      })]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('stops waiting and drops at once when the checks fail', async () => {
    const red: MergeGateVerdict = { ready: false, reason: `CI checks failing on PR HEAD ${head}`, facts: { headBranch: 'feature/min-1201', headSha: head, checks: 'red' } };
    const { deps, drops } = pendingHarness([pending, red]);

    const walk = advanceMergeQueue(deps, 'min');
    await vi.advanceTimersByTimeAsync(10_000);
    await walk;

    expect(drops).toEqual([['MIN-1201', `Cannot merge: CI checks failing on PR HEAD ${head}`, false]]);
  });

  it('does not wait when pending checks are not what refuses the merge', async () => {
    const closed: MergeGateVerdict = { ready: false, reason: 'PR is closed', facts: { headBranch: 'feature/min-1201', headSha: head, checks: 'pending' } };
    const { deps, drops } = pendingHarness([closed]);

    await advanceMergeQueue(deps, 'min');

    expect(drops).toEqual([['MIN-1201', 'Cannot merge: PR is closed', false]]);
  });

  it('marks a drop of an already merged issue as merged', async () => {
    const { deps, drops } = pendingHarness([{ ready: false, reason: 'PR is already merged', facts: { headBranch: 'feature/min-1201', merged: true } }]);

    await advanceMergeQueue(deps, 'min');

    expect(drops).toEqual([['MIN-1201', 'Cannot merge: PR is already merged', true]]);
  });

  it('while one walk waits, another call for the project only removes the entry that completed', async () => {
    const { deps, queue, triggered } = pendingHarness([pending, green]);
    queue.unshift('MIN-1100');

    const walk = advanceMergeQueue(deps, 'min', 'MIN-1100');
    await vi.advanceTimersByTimeAsync(0);
    queue.push('MIN-1400');
    await advanceMergeQueue(deps, 'min', 'MIN-1400');
    expect(queue).toEqual(['MIN-1201']);

    await vi.advanceTimersByTimeAsync(10_000);
    await walk;
    expect(triggered).toEqual([['MIN-1201', undefined]]);
  });
});

/**
 * PAN-7238: an entry that waits for the forge keeps its place, and never stops
 * a ready one behind it.
 */
describe('advanceMergeQueue: a waiting head does not hold the queue (PAN-7238)', () => {
  const head = '5ce196dfbc3e7a4748afc432ddfc57464209d227';
  const pending: MergeGateVerdict = {
    ready: false,
    reason: `CI checks still pending on PR HEAD ${head}`,
    facts: { headBranch: 'feature/pan-7176', headSha: head, number: 7227, open: true, checks: 'pending', pendingChecks: 20 },
  };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function waitingHarness(first: () => MergeGateVerdict, entries = ['PAN-7176', 'PAN-7218']) {
    const base = harness(entries, { 'PAN-7176': 'in-review', 'PAN-7218': 'ready' });
    const waits: Array<[string, number | undefined]> = [];
    const drops: Array<[string, string]> = [];
    const deps: MergeQueueAdvanceDeps = {
      ...base.deps,
      checkMergeGate: async (issueId) => (issueId === 'PAN-7176' ? first() : { ready: true }),
      waiting: (issueId, verdict) => waits.push([issueId, verdict.facts?.pendingChecks]),
      dropped: (issueId, reason) => drops.push([issueId, reason]),
    };
    return { ...base, deps, waits, drops };
  }

  it('merges the ready second entry first, and the waiting head keeps the front', async () => {
    const { deps, queue, triggered, waits, drops } = waitingHarness(() => pending);

    await advanceMergeQueue(deps, 'pan');

    expect(triggered).toEqual([['PAN-7218', undefined]]);
    expect(queue).toEqual(['PAN-7176', 'PAN-7218']);
    expect(waits).toEqual([['PAN-7176', 20]]);
    expect(drops).toEqual([]);
  });

  it('merges the waiting head before the others once its CI is done', async () => {
    let verdict = pending;
    const { deps, triggered } = waitingHarness(() => verdict, ['PAN-7176', 'PAN-7218', 'PAN-7135']);
    await advanceMergeQueue(deps, 'pan');
    verdict = { ready: true };

    await advanceMergeQueue(deps, 'pan', 'PAN-7218');

    expect(triggered).toEqual([['PAN-7218', undefined], ['PAN-7176', undefined]]);
  });

  it('counts the wait of a head across walks, so passing merges never make it endless', async () => {
    const { deps, drops } = waitingHarness(() => pending);
    await advanceMergeQueue(deps, 'pan');
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    await advanceMergeQueue(deps, 'pan', 'PAN-7218');

    expect(drops).toEqual([['PAN-7176', `Cannot merge: after 60 minutes, ${pending.reason}`]]);
  });

  it.each([
    ['a head whose checks have not started', { checks: 'none' as const, mergeable: true }],
    ['mergeability the forge still computes after another merge', { checks: 'green' as const, mergeable: null }],
    ['a forge read that failed for good', { error: 'HTTP 404: Not Found' }],
  ])('waits up to 10 minutes for %s', async (_name, facts) => {
    const verdict: MergeGateVerdict = { ready: false, reason: 'not known yet', facts: { headBranch: 'feature/pan-7176', headSha: head, open: true, ...facts } };
    const { deps, drops } = waitingHarness(() => verdict, ['PAN-7176']);

    const walk = advanceMergeQueue(deps, 'pan');
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 10_000);
    expect(drops).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await walk;

    expect(drops[0]?.[1]).toContain('Cannot merge: after 10 minutes, not known yet');
  });

  it.each(['GitHub API GET failed: 502', 'fetch failed', 'GitHub core calls paused until 5:00 PM (rate limit)'])('waits as long as GitHub gives no answer, and merges with the first one (PAN-7580): %s', async (error) => {
    let verdict: MergeGateVerdict = { ready: false, reason: 'not known yet', facts: { headBranch: 'feature/pan-7176', headSha: head, open: true, error } };
    const { deps, drops, triggered } = waitingHarness(() => verdict, ['PAN-7176']);
    const walk = advanceMergeQueue(deps, 'pan');
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(drops).toEqual([]);
    verdict = { ready: true, facts: { headBranch: 'feature/pan-7176', headSha: head, open: true } };
    await vi.advanceTimersByTimeAsync(60_000);
    await walk;
    expect(drops).toEqual([]);
    expect(triggered).toEqual([['PAN-7176', undefined]]);
  });

  // Review of #7584: the usual state after the server pushed a new head is one answer, and then the outage.
  it.each<[string, MergeGateVerdict, number]>([
    ['checks that have not started', { ready: false, reason: 'no checks yet', facts: { headBranch: 'b', headSha: head, open: true, checks: 'none', mergeable: true } }, 10],
    ['mergeability that is not known yet', { ready: false, reason: 'not known yet', facts: { headBranch: 'b', headSha: head, open: true, checks: 'green', mergeable: null } }, 10],
    ['checks that still run', pending, 60],
  ])('keeps an entry when GitHub goes silent after one answer: %s', async (_, answered, limit) => {
    const silent: MergeGateVerdict = { ready: false, reason: 'could not read the pull request', facts: { headBranch: null, headSha: null, error: 'fetch failed' } };
    let verdict = answered;
    const { deps, drops, triggered } = waitingHarness(() => verdict, ['PAN-7176']);
    const unanswered: Array<string | undefined> = [];
    const walk = advanceMergeQueue({ ...deps, waiting: (_issueId, _verdict, error) => { unanswered.push(error); } }, 'pan');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(new Set(unanswered)).toEqual(new Set([undefined]));
    verdict = silent;
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(drops).toEqual([]);
    expect(unanswered.at(-1)).toBe('fetch failed');
    // The time without an answer does not count against the limit of what it waited for before.
    verdict = answered;
    await vi.advanceTimersByTimeAsync((limit - 2) * 60_000);
    expect(drops).toEqual([]);
    expect(unanswered.at(-1)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await walk;
    expect(drops).toHaveLength(1);
    expect(triggered).toEqual([]);
  });

  it('keeps an entry whose merge could not read what it needs before it began', async () => {
    const { deps, queue, drops } = waitingHarness(() => ({ ready: true }), ['PAN-7176']);
    const waiting = vi.fn();
    await advanceMergeQueue({ ...deps, waiting, triggerMerge: async () => ({ success: false, error: 'Cannot merge: fetch failed' }) }, 'pan');
    await vi.advanceTimersByTimeAsync(0);
    expect(drops).toEqual([]);
    expect(queue).toEqual(['PAN-7176']);
    expect(waiting).toHaveBeenLastCalledWith('PAN-7176', { ready: false }, 'Cannot merge: fetch failed');
  });

  // Review of #7271: another merge moves main during the CI run, so mergeability is unknown just as CI turns green.
  it('gives mergeability its own 10 minutes after a 25-minute CI run', async () => {
    const computing: MergeGateVerdict = { ready: false, reason: 'the forge has not computed mergeability yet', facts: { headBranch: 'feature/pan-7176', headSha: head, open: true, checks: 'green', mergeable: null } };
    let verdict = pending;
    const { deps, triggered, drops } = waitingHarness(() => verdict, ['PAN-7176']);

    const walk = advanceMergeQueue(deps, 'pan');
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    verdict = computing;
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(drops).toEqual([]);
    verdict = { ready: true };
    await vi.advanceTimersByTimeAsync(10_000);
    await walk;

    expect(drops).toEqual([]);
    expect(triggered).toEqual([['PAN-7176', undefined]]);
  });

  it('keeps 60 minutes as the bound over all reasons', async () => {
    const unstarted: MergeGateVerdict = { ready: false, reason: 'no CI checks', facts: { headBranch: 'feature/pan-7176', headSha: head, open: true, checks: 'none' } };
    let reads = 0;
    const { deps, drops } = waitingHarness(() => (Math.floor(reads++ / 30) % 2 ? unstarted : pending), ['PAN-7176']);

    const walk = advanceMergeQueue(deps, 'pan');
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 10_000);
    expect(drops).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await walk;

    expect(drops[0]?.[1]).toContain('Cannot merge: after 60 minutes');
  });

  it('forgets the wait of a cancelled entry, so a later merge of it waits from the start', async () => {
    const { deps, queue, drops } = waitingHarness(() => pending);
    await advanceMergeQueue(deps, 'pan');
    queue.splice(queue.indexOf('PAN-7176'), 1);
    await advanceMergeQueue(deps, 'pan');
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    queue.unshift('PAN-7176');

    await advanceMergeQueue(deps, 'pan');

    expect(drops).toEqual([]);
  });

  it('starts nothing while a merge holds the slot: that merge advances the queue when it ends', async () => {
    const { deps, triggered, waits } = waitingHarness(() => pending);

    await advanceMergeQueue({ ...deps, slotBusy: () => true }, 'pan');

    expect(triggered).toEqual([]);
    expect(waits).toEqual([]);
  });

  it('holds a ready entry while main is red, without a limit, and starts a repair behind it (PAN-7272)', async () => {
    const { deps, triggered, queue } = harness(['PAN-1', 'PAN-2'], { 'PAN-1': 'ready', 'PAN-2': 'ready' });
    let red = true;
    const hold = async (issueId: string) => (red && issueId === 'PAN-1' ? 'waits because main is red' : null);
    await advanceMergeQueue({ ...deps, hold }, 'pan');
    expect(triggered).toEqual([['PAN-2', undefined]]);

    const walk = advanceMergeQueue({ ...deps, hold }, 'pan', 'PAN-2');
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(queue).toEqual(['PAN-1']);
    red = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await walk;
    expect(triggered[1]).toEqual(['PAN-1', undefined]);
  });

  it.each([['nothing holds it', null], ['main is red', 'waits because main is red']])('starts and notes nothing for an entry that is cancelled while the hold is read, and %s (PAN-7272)', async (_name, answer) => {
    const { deps, triggered, queue } = harness(['PAN-1'], { 'PAN-1': 'ready' });
    const held = vi.fn();
    await advanceMergeQueue({ ...deps, held, hold: async () => { queue.splice(0, 1); return answer; } }, 'pan');
    expect(triggered).toEqual([]);
    expect(held).not.toHaveBeenCalled();
  });

  it('drops an entry whose merge is refused before it takes the slot, so no walk tries it for ever', async () => {
    const { deps, queue } = harness(['PAN-1'], { 'PAN-1': 'ready' });
    const drops: string[] = [];

    await advanceMergeQueue({
      ...deps,
      triggerMerge: async () => ({ success: false, error: 'Cannot merge: wrong branch' }),
      dropped: (issueId, reason) => drops.push(`${issueId} ${reason}`),
    }, 'pan');
    await vi.advanceTimersByTimeAsync(0);

    expect(drops).toEqual(['PAN-1 Cannot merge: wrong branch']);
    expect(queue).toEqual([]);
  });

  it('keeps an entry whose merge gave the slot back to wait for new checks', async () => {
    const { deps, queue } = harness(['PAN-1'], { 'PAN-1': 'ready' });

    await advanceMergeQueue({ ...deps, triggerMerge: async () => ({ success: false, deferred: true, error: 'waits for checks' }) }, 'pan');
    await vi.advanceTimersByTimeAsync(0);

    expect(queue).toEqual(['PAN-1']);
  });
});

/**
 * PAN-5916: one walk per project. The walk claims the project before its first
 * await, so a second advance cannot start its own walk beside it.
 */
describe('advanceMergeQueue: overlapping advances of one project (PAN-5916)', () => {
  const pending: MergeGateVerdict = {
    ...evaluateMergeReadiness({ exists: true, approved: true, checks: 'pending', headSha: 'abc1234' } as Parameters<typeof evaluateMergeReadiness>[0]),
    facts: { headBranch: null, checks: 'pending' },
  };
  const red: MergeGateVerdict = { ready: false, reason: 'CI checks failing', facts: { headBranch: null, checks: 'red' } };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('walks once, and while it waits a later advance only removes its completed entry', async () => {
    const { deps, queue, triggered } = harness(['PAN-1', 'PAN-2', 'PAN-3'], { 'PAN-1': 'in-review', 'PAN-2': 'in-review', 'PAN-3': 'in-review' });
    const verdicts: Record<string, MergeGateVerdict[]> = { 'PAN-1': [pending, red], 'PAN-2': [pending, pending, { ready: true }], 'PAN-3': [pending] };
    const reads: string[] = [];
    const drops: string[] = [];
    const walkDeps: MergeQueueAdvanceDeps = {
      ...deps,
      checkMergeGate: async (issueId) => {
        reads.push(issueId);
        return verdicts[issueId]?.shift() ?? pending;
      },
      dropped: (issueId) => drops.push(issueId),
    };

    const walks = [advanceMergeQueue(walkDeps, 'pan'), advanceMergeQueue(walkDeps, 'pan')];
    await vi.advanceTimersByTimeAsync(0);
    // One pass reads each entry once, in order; three waiting ones are read every 30 s.
    expect(reads).toEqual(['PAN-1', 'PAN-2', 'PAN-3']);

    await advanceMergeQueue(walkDeps, 'pan', 'PAN-3');
    expect(queue).toEqual(['PAN-1', 'PAN-2']);
    expect(reads).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(drops).toEqual(['PAN-1']);
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(walks);
    expect(triggered).toEqual([['PAN-2', undefined]]);
  });

  it('goes on to the next entry when the one it reads completes before the read answers', async () => {
    const { deps, triggered } = harness(['PAN-1', 'PAN-2'], { 'PAN-1': 'ready', 'PAN-2': 'ready' });
    let answer!: (verdict: MergeGateVerdict) => void;
    const walk = advanceMergeQueue({
      ...deps,
      checkMergeGate: async (issueId) => issueId === 'PAN-1'
        ? new Promise<MergeGateVerdict>((resolve) => { answer = resolve; })
        : { ready: true },
    }, 'pan');
    await vi.advanceTimersByTimeAsync(0);

    await advanceMergeQueue(deps, 'pan', 'PAN-1');
    expect(triggered).toEqual([]);
    answer({ ready: true });
    await walk;

    expect(triggered).toEqual([['PAN-2', undefined]]);
  });

  it('walks two projects at the same time', async () => {
    const first = harness(['PAN-1'], { 'PAN-1': 'ready' });
    const second = harness(['MIN-1'], { 'MIN-1': 'ready' });

    await Promise.all([advanceMergeQueue(first.deps, 'pan'), advanceMergeQueue(second.deps, 'min')]);

    expect(first.triggered).toEqual([['PAN-1', undefined]]);
    expect(second.triggered).toEqual([['MIN-1', undefined]]);
  });

  it('releases the project when a walk throws, so the next advance walks', async () => {
    const { deps, triggered } = harness(['PAN-1'], { 'PAN-1': 'ready' });

    await expect(advanceMergeQueue({ ...deps, getDerivedState: async () => { throw new Error('read failed'); } }, 'pan')).rejects.toThrow('read failed');
    await advanceMergeQueue(deps, 'pan');

    expect(triggered).toEqual([['PAN-1', undefined]]);
  });
});

describe('journalQueueDrop (PAN-5876)', () => {
  let workspace: string;
  beforeEach(() => { workspace = mkdtempSync(join(tmpdir(), 'pan-5876-')); });
  afterEach(() => { rmSync(workspace, { recursive: true, force: true }); });

  it('journals merge.failed with the reason the queue dropped the entry', () => {
    journalQueueDrop('min-1201', 'Cannot merge: after 15 minutes, CI checks still pending on PR HEAD f40c4ea', false, () => workspace);

    expect(readPipelineJournal(workspace)).toEqual([expect.objectContaining({
      type: 'merge.failed',
      issueId: 'MIN-1201',
      source: 'merge-queue',
      data: { reason: 'Cannot merge: after 15 minutes, CI checks still pending on PR HEAD f40c4ea' },
    })]);
  });

  it('journals nothing for an issue already merged, or one with no workspace', () => {
    journalQueueDrop('MIN-1201', 'Cannot merge: PR is already merged', true, () => workspace);
    journalQueueDrop('MIN-1201', 'Cannot merge: no pull request for this issue', false, () => null);

    expect(readPipelineJournal(workspace)).toEqual([]);
  });
});

describe('mergeGateRefusal', () => {
  it('lets a ready gate through', () => {
    expect(mergeGateRefusal({ ready: true, facts: { headBranch: 'feature/pan-1' } })).toBeNull();
  });

  it('refuses with the gate reason', () => {
    expect(mergeGateRefusal({ ready: false, reason: 'CI checks failing on PR HEAD abc' })).toEqual({
      success: false,
      statusCode: 400,
      error: 'Cannot merge: CI checks failing on PR HEAD abc',
    });
  });

  it('refuses a strike landing gated on some other PR than strike/<issue> (#4016)', () => {
    const refusal = mergeGateRefusal({ ready: true, facts: { headBranch: 'feature/pan-400' } }, 'strike/pan-400');
    expect(refusal?.error).toBe('Cannot merge: the open pull request is on feature/pan-400, not strike/pan-400');
  });

  it('refuses a strike whose own PR has red checks (#4016)', () => {
    const refusal = mergeGateRefusal(
      { ready: false, reason: 'CI checks failing on PR HEAD def5678', facts: { headBranch: 'strike/pan-400' } },
      'strike/pan-400',
    );
    expect(refusal?.error).toBe('Cannot merge: CI checks failing on PR HEAD def5678');
  });

  it('refuses an automatic merge whose PR head moved off the scheduled one (#3983)', () => {
    const verdict = { ready: true, facts: { headBranch: 'feature/pan-1', headSha: 'bbbbbbbbbbbbbbbb' } };
    expect(mergeGateRefusal(verdict, undefined, 'aaaaaaaaaaaaaaaa')).toEqual({
      success: false,
      statusCode: 409,
      error: 'Cannot merge: the PR head is bbbbbbbbbbbb, not aaaaaaaaaaaa as scheduled',
    });
    expect(mergeGateRefusal(verdict, undefined, 'bbbbbbbbbbbbbbbb')).toBeNull();
  });
});

describe('forgeMergeGateRefusal (#3983)', () => {
  it('asks the one gate, and holds an automatic merge to its scheduled head', async () => {
    const gate = vi.fn(async () => ({ ready: true, facts: { headBranch: 'feature/pan-1', headSha: 'aaaaaaaa' } }));
    await expect(forgeMergeGateRefusal('PAN-1', { kind: 'normal', expectedHeadSha: 'aaaaaaaa' }, gate)).resolves.toBeNull();
    // #4066 review: bound to the feature PR, which also skips the facts cache.
    expect(gate).toHaveBeenCalledWith('PAN-1', { preferBranch: 'feature/pan-1' });
    await expect(forgeMergeGateRefusal('PAN-1', { kind: 'normal', expectedHeadSha: 'bbbbbbbb' }, gate))
      .resolves.toEqual(expect.objectContaining({ statusCode: 409 }));
  });

  it('judges the manual Merge button by the same gate', async () => {
    const gate = vi.fn(async () => ({ ready: false, reason: 'PR is not approved at PR HEAD aaaaaaaa', facts: { headBranch: 'feature/pan-1' } }));
    await expect(forgeMergeGateRefusal('PAN-1', { kind: 'normal' }, gate))
      .resolves.toEqual(expect.objectContaining({ error: 'Cannot merge: PR is not approved at PR HEAD aaaaaaaa' }));
    expect(gate).toHaveBeenCalledWith('PAN-1', { preferBranch: 'feature/pan-1' });
  });

  // #4066 review: an approved strike PR must not stand in for the feature PR
  // a normal merge lands.
  it('refuses a normal merge whose gate passed a strike PR', async () => {
    const gate = vi.fn(async () => ({ ready: true, facts: { headBranch: 'strike/pan-1', headSha: 'aaaaaaaa' } }));
    await expect(forgeMergeGateRefusal('PAN-1', { kind: 'normal' }, gate))
      .resolves.toEqual(expect.objectContaining({ error: 'Cannot merge: the open pull request is on strike/pan-1, not feature/pan-1' }));
  });
});

describe('mergeTargetRefusal (#4066 review)', () => {
  const url = 'https://github.com/eltmon/overdeck/pull/1';
  it('lets through the PR the gate passed', () => {
    expect(mergeTargetRefusal({ headBranch: 'feature/pan-1', url }, `${url}/`)).toBeNull();
  });

  it('refuses any other PR, or none', () => {
    expect(mergeTargetRefusal({ headBranch: 'feature/pan-1', url }, 'https://github.com/eltmon/overdeck/pull/2'))
      .toEqual(expect.objectContaining({ statusCode: 409 }));
    expect(mergeTargetRefusal({ headBranch: 'feature/pan-1', url: null }, url))
      .toEqual(expect.objectContaining({ statusCode: 409 }));
  });
});

describe('mergeHeadPin and manualMergeHeadMoved (#4066 review)', () => {
  it('pins a manual merge (feature or strike) to the head it lands, and an automatic one as before', () => {
    expect(mergeHeadPin({ kind: 'normal' }, 'abc1234')).toEqual({ matchHeadCommit: 'abc1234' });
    expect(mergeHeadPin({ kind: 'normal' }, null)).toEqual({});
    expect(mergeHeadPin({ kind: 'normal', expectedHeadSha: 'abc1234' }, 'def5678')).toEqual({ matchHeadCommit: 'def5678' });
    expect(mergeHeadPin({ kind: 'normal', expectedHeadSha: 'abc1234' })).toEqual({ matchHeadCommit: 'abc1234' });
    expect(mergeHeadPin({
      kind: 'strike', markerHead: 'abc1234', workspacePath: '/w', branchName: 'strike/pan-1', recoveryTarget: 'agent-pan-1',
    }, 'abc1234')).toEqual({ matchHeadCommit: 'abc1234' });
  });

  it('refuses a manual merge only when the head it would land is not the gated head', () => {
    expect(manualMergeHeadMoved({ kind: 'normal' }, 'abc1234', 'abc1234ffff')).toBeNull();
    expect(manualMergeHeadMoved({ kind: 'normal' }, 'abc1234', 'def5678')).toContain('the PR head moved to def5678');
    expect(manualMergeHeadMoved({ kind: 'normal' }, null, 'def5678')).toBeNull();
    expect(manualMergeHeadMoved({ kind: 'normal', expectedHeadSha: 'abc1234' }, 'abc1234', 'def5678')).toBeNull();
  });
});

describe('automaticMergePin (#3983)', () => {
  it('pins nothing for a manual merge', () => {
    expect(automaticMergePin({ kind: 'normal' }, 'abc1234')).toEqual({});
  });

  it('pins a remote merge to the scheduled head', () => {
    expect(automaticMergePin({ kind: 'normal', expectedHeadSha: 'abc1234' })).toEqual({ matchHeadCommit: 'abc1234' });
  });

  it("pins a local merge to the commit the server verified (its rebase of the approved head)", () => {
    expect(automaticMergePin({ kind: 'normal', expectedHeadSha: 'abc1234' }, 'def5678')).toEqual({ matchHeadCommit: 'def5678' });
  });
});

describe('automaticMergeStartRefusal (#4066 review)', () => {
  const approved = 'a'.repeat(40);
  const git = (heads: Record<string, string>) => vi.fn(async (args: string[]) => {
    if (args[0] === 'fetch') return '';
    return heads[args[1] ?? ''] ?? '';
  });

  it('on the direct path, starts only from the approved PR head', async () => {
    await expect(automaticMergeStartRefusal(approved, approved, '/ws', 'feature/pan-1')).resolves.toBeNull();
    await expect(automaticMergeStartRefusal(approved, 'b'.repeat(40), '/ws', 'feature/pan-1'))
      .resolves.toEqual({ reason: expect.stringContaining('not the approved head') });
  });

  it('before a rebase, needs the worktree and the PR branch both at the approved head', async () => {
    await expect(automaticMergeStartRefusal(approved, null, '/ws', 'feature/pan-1',
      git({ HEAD: approved, 'origin/feature/pan-1': approved }))).resolves.toBeNull();
    await expect(automaticMergeStartRefusal(approved, null, '/ws', 'feature/pan-1',
      git({ HEAD: 'c'.repeat(40), 'origin/feature/pan-1': approved }))).resolves.toEqual({ reason: expect.stringContaining('worktree HEAD') });
    await expect(automaticMergeStartRefusal(approved, null, '/ws', 'feature/pan-1',
      git({ HEAD: approved, 'origin/feature/pan-1': 'd'.repeat(40) }))).resolves.toEqual({ reason: expect.stringContaining('PR branch is at') });
  });

  it('marks a failed git read retryable, so a transient failure never fails the head for good', async () => {
    const flaky = vi.fn(async (args: string[]) => {
      if (args[0] === 'fetch') throw new Error('Could not resolve host: github.com');
      return approved;
    });
    await expect(automaticMergeStartRefusal(approved, null, '/ws', 'feature/pan-1', flaky))
      .resolves.toEqual({ reason: expect.stringContaining('Could not resolve host'), retryable: true });
  });
});
