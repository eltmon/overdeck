import { describe, expect, it, vi } from 'vitest';

import { getMergeTrainBoard, parseBranch, type BoardDeps, type OpenPr } from '../merge-train-board.js';
import type { PrFacts } from '../../../../lib/cloister/pr-facts.js';
import type { PendingAutoMerge } from '../../../../lib/overdeck/merge-types.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import type { MergeRun } from '../merge-queue-service.js';
import type { UatGenerationPayload } from '../uat-train.js';

const NOW = Date.parse('2026-11-14T12:00:00.000Z');

const AUTO: ProjectConfig = { name: 'overdeck', path: '/repos/overdeck', github_repo: 'eltmon/overdeck' } as ProjectConfig;
const HOLD: ProjectConfig = { name: 'myn', path: '/repos/myn', github_repo: 'eltmon/myn', auto_merge_default: 'hold' } as ProjectConfig;

function facts(issueId: string, overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    issueId, forge: 'github', url: `https://github.com/eltmon/overdeck/pull/${issueId.split('-')[1]}`,
    number: Number(issueId.split('-')[1]), exists: true, open: true, merged: false, closed: false, draft: false,
    headSha: `head-${issueId}`, headBranch: `feature/${issueId.toLowerCase()}`, reviewDecision: 'APPROVED',
    approved: true, approvedAtHead: true, changesRequested: false, mergeable: true, mergeableState: 'mergeable',
    checks: 'green', testChecks: 'green', ...overrides,
  };
}

function open(issueId: string, overrides: Partial<OpenPr> = {}): OpenPr {
  return {
    issueId, kind: 'feature', branch: `feature/${issueId.toLowerCase()}`, number: Number(issueId.split('-')[1]),
    url: `https://github.com/eltmon/overdeck/pull/${issueId.split('-')[1]}`, title: `Title ${issueId}`,
    headSha: `head-${issueId}`, draft: false, reviewDecided: true, readySince: NOW - 60_000, ...overrides,
  };
}

function row(issueId: string, status: PendingAutoMerge['status'], overrides: Partial<PendingAutoMerge> = {}): PendingAutoMerge {
  return {
    id: 7, issueId, prUrl: `https://github.com/eltmon/overdeck/pull/${issueId.split('-')[1]}`, projectKey: 'overdeck',
    forge: 'github', status, scheduledAt: '2026-11-14T11:58:00.000Z', scheduledMergeAt: '2026-11-14T12:03:00.000Z',
    ...overrides,
  };
}

function batch(name: string, status: UatGenerationPayload['status'], members: string[]): UatGenerationPayload {
  return {
    name, status, baseSha: 'b', createdAt: '', updatedAt: '', heldOut: [], resolutions: [],
    members: members.map((issueId, i) => ({ issueId, title: issueId, branch: `feature/${issueId.toLowerCase()}`, mergeOrder: i + 1, acceptanceCriteria: [] })),
    versionSyncConfigured: false, shipStatus: null, statusReason: null, voidedBy: null, repos: [],
    stack: { status: 'absent', frontendUrl: '' },
  };
}

interface Fixture {
  projects?: Array<{ key: string; config: ProjectConfig }>;
  open?: OpenPr[];
  facts?: Record<string, PrFacts>;
  rows?: Record<string, PendingAutoMerge>;
  runs?: MergeRun[];
  labels?: Record<string, string[]>;
  batches?: UatGenerationPayload[];
  trainOn?: boolean;
  master?: boolean;
  dropped?: string[];
  listingThrowsFor?: string;
  trackerType?: 'github' | 'linear';
  threads?: Record<number, number>;
  skips?: Array<{ issueId: string; projectKey: string; reason: string; scope?: 'project' }>;
  verdicts?: string[];
  env?: NodeJS.ProcessEnv;
  forgeOf?: () => 'github' | 'gitlab';
  titles?: Record<string, string>;
}

function deps(f: Fixture): BoardDeps {
  return {
    listProjects: () => f.projects ?? [{ key: 'overdeck', config: AUTO }],
    masterEnabled: () => f.master ?? true,
    projectEnabled: () => f.trainOn ?? true,
    requireUat: () => false,
    forgeOf: f.forgeOf ?? (() => 'github'),
    env: f.env ?? {},
    listing: async (projectPath) => {
      if (f.listingThrowsFor && projectPath.endsWith(f.listingThrowsFor)) throw new Error('gh: bad credentials');
      return { open: projectPath.endsWith('overdeck') ? (f.open ?? []) : [], merged: [] };
    },
    unresolvedThreads: async () => new Map(Object.entries(f.threads ?? {}).map(([k, v]) => [Number(k), v])),
    approvalAtHead: () => undefined,
    facts: async (issueId) => f.facts?.[issueId] ?? null,
    latestAutoMerge: (issueId) => f.rows?.[issueId] ?? null,
    autoMergeRows: () => Object.values(f.rows ?? {}),
    notScheduled: () => f.skips ?? [],
    mergeRuns: () => f.runs ?? [],
    issueLabels: (issueId) => f.labels?.[issueId] ?? [],
    issueTitle: (issueId) => f.titles?.[issueId] ?? null,
    projectKeyOfIssue: () => 'overdeck',
    journal: (issueId) => ((f.verdicts ?? []).includes(issueId)
      ? [{ at: '2026-11-14T11:00:00.000Z', type: 'review.verdict', issueId, data: { verdict: 'APPROVED' } }]
      : []),
    generations: async () => f.batches ?? [],
    promoted: () => [],
    droppedFromBatch: (issueId) => (f.dropped ?? []).includes(issueId),
    lacksBatchCi: () => false,
    trackerType: () => f.trackerType ?? 'github',
    batchSize: () => 3,
    batchWaitMinutes: () => 30,
    now: () => NOW,
  };
}

async function onlyCar(f: Fixture) {
  const board = await getMergeTrainBoard({}, deps(f));
  expect(board.projects[0]!.cars).toHaveLength(1);
  return board.projects[0]!.cars[0]!;
}

describe('parseBranch', () => {
  it.each([
    ['feature/us100', { kind: 'feature', issueId: 'US100' }],
    ['strike/de100', { kind: 'strike', issueId: 'DE100' }],
    ['feature/pan-1', { kind: 'feature', issueId: 'PAN-1' }],
    ['feature/us100abc', null],
    ['feature/update2', null],
  ])('%s', (branch, parsed) => expect(parseBranch(branch)).toEqual(parsed));
});

describe('getMergeTrainBoard cars (PAN-4753 WI-7)', () => {
  it('merging: a live merge run wins, with its step', async () => {
    const car = await onlyCar({
      open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1', { checks: 'red' }) },
      runs: [{ issueId: 'PAN-1', phase: 'merging', step: 'rebasing', updatedAt: '' }],
    });
    expect(car).toMatchObject({ state: 'merging', step: 'rebasing' });
  });

  it('failed: a failed row at the current head carries its reason', async () => {
    const car = await onlyCar({
      open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') },
      rows: { 'PAN-1': row('PAN-1', 'failed', { headSha: 'head-PAN-1', failureReason: 'rebase conflict' }) },
    });
    expect(car).toMatchObject({ state: 'failed', notes: 'rebase conflict' });
  });

  it('says how old the number of open review threads is while the limit for looks holds it back (PAN-7499)', async () => {
    const f: Fixture = { open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } };
    const noticesOf = async (held: { countedAt: number | null; againAt: number } | null, over: Fixture = f) => (await getMergeTrainBoard({}, { ...deps(over), threadsHeldBack: () => held })).projects[0]!.notices;
    expect(await noticesOf({ countedAt: NOW - 130_000, againAt: NOW + 40_000 })).toEqual(['The number of open review threads is 2 minutes old. Overdeck asks GitHub again in 1 minute. No merge waits for it.']);
    expect(await noticesOf({ countedAt: null, againAt: NOW + 170_000 })).toEqual(['Whether review threads are open is not known yet. Overdeck asks GitHub again in 3 minutes. No merge waits for it.']);
    expect(await noticesOf(null)).toEqual([]);
    // With no pull request in the train there is no number to speak of.
    expect(await noticesOf({ countedAt: null, againAt: NOW + 1 }, {})).toEqual([]);
  });

  it('blocked: forge blockers, including unresolved threads, with failing check names', async () => {
    const car = await onlyCar({
      open: [open('PAN-1')],
      facts: { 'PAN-1': facts('PAN-1', { checks: 'red', checkFailures: [{ name: 'test (22)', conclusion: 'FAILURE' }] }) },
      threads: { 1: 2 },
    });
    expect(car.state).toBe('blocked');
    expect(car.blockers.map((b) => b.type)).toEqual(['failing_checks', 'unresolved_conversations']);
    expect(car.blockers[0]!.details).toBe('failing: test (22)');
  });

  it('cooldown: a pending row gives mergeAt and the row id', async () => {
    const car = await onlyCar({
      trainOn: false, open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') }, rows: { 'PAN-1': row('PAN-1', 'pending') },
    });
    expect(car).toMatchObject({ state: 'cooldown', mergeAt: '2026-11-14T12:03:00.000Z', autoMergeRowId: 7, route: 'auto-merge' });
  });

  it('cooldown: names what the row waits for while CI runs (PAN-7368)', async () => {
    const at = async (overrides: object) => (await onlyCar({
      trainOn: false, open: [open('PAN-1')], facts: { 'PAN-1': { ...facts('PAN-1'), number: 1, ...overrides } }, rows: { 'PAN-1': row('PAN-1', 'pending') },
    }));
    expect(await at({ checks: 'pending', pendingChecks: 20 })).toMatchObject({ state: 'cooldown', autoMergeRowId: 7, notes: 'waits for 20 checks of #1' });
    expect(await at({ checks: 'green' })).toMatchObject({ state: 'cooldown', notes: null });
  });

  it('a pending row re-armed after a journaled failure shows the cooldown, not the old failure (review of #5300)', async () => {
    const d = deps({
      trainOn: false, open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') }, rows: { 'PAN-1': row('PAN-1', 'pending') },
    });
    d.journal = (issueId) => [{ at: '2026-11-14T11:00:00.000Z', type: 'merge.failed', issueId, data: { reason: 'old failure' } }];
    const board = await getMergeTrainBoard({}, d);
    expect(board.projects[0]!.cars[0]).toMatchObject({ state: 'cooldown', autoMergeRowId: 7 });
  });

  it('held: a ready, batch-routed feature not in a live batch', async () => {
    const car = await onlyCar({ open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } });
    expect(car).toMatchObject({ state: 'held', route: 'batch', effectivePolicy: 'auto', policy: null });
  });

  it('ready: a per-PR feature not yet scheduled', async () => {
    const car = await onlyCar({ trainOn: false, open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } });
    expect(car).toMatchObject({ state: 'ready', route: 'auto-merge', readyAt: new Date(NOW - 60_000).toISOString() });
  });

  it('a live-batch member carries liveBatch and is not held', async () => {
    const car = await onlyCar({
      open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') },
      batches: [batch('uat/pan-train-otter-1114-1', 'ready', ['PAN-1'])],
    });
    expect(car).toMatchObject({ state: 'ready', liveBatch: 'uat/pan-train-otter-1114-1' });
  });

  it('routes per R1: hold label batches, critical and dropped go per-PR, train off goes per-PR', async () => {
    const board = await getMergeTrainBoard({}, deps({
      open: ['PAN-1', 'PAN-2', 'PAN-3'].map((id) => open(id)),
      facts: Object.fromEntries(['PAN-1', 'PAN-2', 'PAN-3'].map((id) => [id, facts(id)])),
      labels: { 'PAN-1': ['hold-for-uat', 'critical'], 'PAN-2': ['critical'], 'PAN-3': ['auto-merge'] },
      dropped: ['PAN-3'],
    }));
    const byId = Object.fromEntries(board.projects[0]!.cars.map((c) => [c.issueId, c]));
    expect(byId['PAN-1']).toMatchObject({ route: 'batch', policy: 'hold', effectivePolicy: 'hold' });
    expect(byId['PAN-2']).toMatchObject({ route: 'auto-merge', policy: null });
    expect(byId['PAN-3']).toMatchObject({ route: 'auto-merge', policy: 'auto' });
  });

  it('policyWritable is true for a GitHub tracker and false for any other (R9, WI-8)', async () => {
    const linear = await onlyCar({ trackerType: 'linear', open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } });
    expect(linear.policyWritable).toBe(false);
    const github = await onlyCar({ trackerType: 'github', open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } });
    expect(github.policyWritable).toBe(true);
  });

  it('finds a marker-approved PR the forge shows no decision for, through its journaled verdict', async () => {
    const pr = open('PAN-1', { reviewDecided: false });
    const none = await getMergeTrainBoard({}, deps({ open: [pr], facts: { 'PAN-1': facts('PAN-1', { checks: 'red' }) } }));
    expect(none.projects[0]!.cars).toEqual([]);
    const car = await onlyCar({ open: [pr], facts: { 'PAN-1': facts('PAN-1', { checks: 'red' }) }, verdicts: ['PAN-1'] });
    expect(car.state).toBe('blocked');
  });

  it('carries the scheduler skip reason on a ready car, and a project-wide skip as a notice', async () => {
    const board = await getMergeTrainBoard({}, deps({
      trainOn: false,
      open: [open('PAN-1', { reviewDecided: false })],
      facts: { 'PAN-1': facts('PAN-1') },
      skips: [
        { issueId: 'PAN-1', projectKey: 'overdeck', reason: 'the Deft human-merge hold applies' },
        { issueId: 'overdeck', projectKey: 'overdeck', reason: 'the PR listing could not be read', scope: 'project' },
        { issueId: 'MIN-1', projectKey: 'myn', reason: 'elsewhere' },
      ],
    }));
    expect(board.projects[0]!.cars[0]).toMatchObject({ issueId: 'PAN-1', state: 'ready', notes: 'Not scheduled: the Deft human-merge hold applies' });
    expect(board.projects[0]!.notices).toEqual(['Not scheduled: the PR listing could not be read']);
  });

  it('skips an open PR nobody approved, and a merged PR', async () => {
    const board = await getMergeTrainBoard({}, deps({
      open: [open('PAN-1'), open('PAN-2')],
      facts: { 'PAN-1': facts('PAN-1', { approved: false, approvedAtHead: undefined }), 'PAN-2': facts('PAN-2', { merged: true, open: false }) },
    }));
    expect(board.projects[0]!.cars).toEqual([]);
  });

  it('reports the batch window: waiting count and when the next batch assembles', async () => {
    const board = await getMergeTrainBoard({}, deps({ open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } }));
    expect(board.projects[0]!.window).toEqual({
      size: 3, waitMinutes: 30, waiting: 1, nextBatchAt: new Date(NOW - 60_000 + 30 * 60_000).toISOString(),
    });
  });
});

// PAN-5774: the board reads a car as merging only while a merge is really in
// progress. The route and the executor's sweep end every stopped run, so what
// the board sees after each stop is a terminal run or none.
describe('getMergeTrainBoard merging only while a merge is in progress (PAN-5774)', () => {
  const base = { open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } };

  it('a deferred automatic merge whose row is then blocked: the sweep failed the run, so it is not merging', async () => {
    const car = await onlyCar({
      ...base,
      rows: { 'PAN-1': row('PAN-1', 'blocked', { headSha: 'head-PAN-1', failureReason: 'PAN-1 PR head moved' }) },
      runs: [{ issueId: 'PAN-1', phase: 'failed', step: 'verifying', notes: 'PAN-1 PR head moved', updatedAt: '' }],
    });
    expect(car).toMatchObject({ state: 'failed', notes: 'PAN-1 PR head moved' });
  });

  it('a deferred automatic merge whose row is then cancelled: the run is cleared, so it is not merging', async () => {
    const car = await onlyCar({ ...base, rows: { 'PAN-1': row('PAN-1', 'cancelled') } });
    // Back to waiting for the next batch, as before the merge was scheduled.
    expect(car.state).toBe('held');
  });

  it('says who cancelled the auto-merge of the open PR, and nothing for an earlier PR of the issue (PAN-7352)', async () => {
    const pr = open('PAN-1');
    const cancelled = row('PAN-1', 'cancelled', {
      prUrl: pr.url!, headSha: 'an-older-head', cancelledBy: 'conv-flywheel', cancelledAt: '2026-11-14T11:30:00.000Z',
    });
    expect((await onlyCar({ ...base, open: [pr], rows: { 'PAN-1': cancelled } })).autoMergeCancelled)
      .toEqual({ by: 'conv-flywheel', at: '2026-11-14T11:30:00.000Z' });
    expect((await onlyCar({ ...base, open: [pr], rows: { 'PAN-1': { ...cancelled, prUrl: `${pr.url}9` } } })).autoMergeCancelled).toBeNull();
    // A merge under way is not held by an earlier cancel.
    expect((await onlyCar({
      ...base, open: [pr], rows: { 'PAN-1': cancelled }, runs: [{ issueId: 'PAN-1', phase: 'merging', step: 'rebasing', updatedAt: '' }],
    })).autoMergeCancelled).toBeNull();
  });

  it('says who cancelled the auto-merge of a strike PR (PAN-7352)', async () => {
    const pr: OpenPr = { ...open('PAN-1'), kind: 'strike', branch: 'strike/pan-1' };
    const board = await getMergeTrainBoard({}, deps({
      open: [pr], facts: { 'PAN-1': facts('PAN-1') }, rows: { 'PAN-1': row('PAN-1', 'cancelled', { prUrl: pr.url!, cancelledBy: 'operator' }) },
    }));
    expect(board.projects[0]!.strikes[0]!.autoMergeCancelled).toEqual({ by: 'operator', at: null });
  });

  it('a transient merge error: the run ends failed with the row, so it is not merging', async () => {
    const error = 'github merge failed: Timed out waiting for GitHub PR to merge';
    const car = await onlyCar({
      ...base,
      rows: { 'PAN-1': row('PAN-1', 'failed', { headSha: 'head-PAN-1', failureReason: error }) },
      runs: [{ issueId: 'PAN-1', phase: 'failed', step: 'squash-merging', notes: error, updatedAt: '' }],
    });
    expect(car).toMatchObject({ state: 'failed', notes: error });
  });

  it('a manual merge waiting in the merge queue still shows as queued', async () => {
    const car = await onlyCar({ ...base, runs: [{ issueId: 'PAN-1', phase: 'queued', step: 'queued', updatedAt: '' }] });
    expect(car).toMatchObject({ state: 'merging', step: 'queued' });
  });

  it('a merge in progress still shows as merging', async () => {
    const car = await onlyCar({
      ...base,
      rows: { 'PAN-1': row('PAN-1', 'merging', { headSha: 'head-PAN-1' }) },
      runs: [{ issueId: 'PAN-1', phase: 'verifying', step: 'verifying', updatedAt: '' }],
    });
    expect(car).toMatchObject({ state: 'merging', step: 'verifying' });
  });
});

describe('getMergeTrainBoard strikes', () => {
  const strike = (id: string) => open(id, { kind: 'strike', branch: `strike/${id.toLowerCase()}` });

  it('flagged carries the reviewer summary; waiting-uat in a hold project; ready when approved', async () => {
    const d = deps({
      projects: [{ key: 'overdeck', config: AUTO }],
      open: [strike('PAN-5'), strike('PAN-6'), strike('PAN-7'), strike('PAN-8')],
      facts: {
        'PAN-5': facts('PAN-5', { changesRequested: true, approved: false }),
        'PAN-6': facts('PAN-6', { checks: 'pending' }),
        'PAN-7': facts('PAN-7', { approvedAtHead: undefined, approved: false }),
        'PAN-8': facts('PAN-8'),
      },
      labels: { 'PAN-8': ['hold-for-uat'] },
    });
    d.journal = (issueId) => (issueId === 'PAN-5'
      ? [{ at: '', type: 'review.verdict', issueId, data: { verdict: 'CHANGES_REQUESTED', summary: 'drops the health probe' } }]
      : []);
    const board = await getMergeTrainBoard({}, d);
    const byId = Object.fromEntries(board.projects[0]!.strikes.map((s) => [s.issueId, s]));
    expect(byId['PAN-5']).toMatchObject({ state: 'flagged', reviewSummary: 'drops the health probe' });
    expect(byId['PAN-6']!.state).toBe('checks-pending');
    expect(byId['PAN-7']!.state).toBe('reviewing');
    expect(byId['PAN-8']).toMatchObject({ state: 'waiting-uat', route: 'batch' });
  });

  it('an approved strike in an auto project is ready on the auto-merge route', async () => {
    const board = await getMergeTrainBoard({}, deps({ open: [strike('PAN-9')], facts: { 'PAN-9': facts('PAN-9') } }));
    expect(board.projects[0]!.strikes[0]).toMatchObject({ state: 'ready', route: 'auto-merge' });
  });

  it('a scheduled strike keeps its time and says what it waits for while CI runs (PAN-7368)', async () => {
    const d = deps({
      projects: [{ key: 'overdeck', config: AUTO }], open: [strike('PAN-6')],
      facts: { 'PAN-6': facts('PAN-6', { number: 6, checks: 'pending', pendingChecks: 3 }) }, rows: { 'PAN-6': row('PAN-6', 'pending') },
    });
    const board = await getMergeTrainBoard({}, d);
    expect(board.projects[0]!.strikes[0]).toMatchObject({ state: 'queued', mergeAt: '2026-11-14T12:03:00.000Z', notes: 'waits for 3 checks of #6' });
  });

  it('a ci: none member strike with no checks is not checks-pending; the same without ciNone is (PAN-5637)', async () => {
    const board = await getMergeTrainBoard({}, deps({
      open: [strike('PAN-10'), strike('PAN-11')],
      facts: {
        'PAN-10': facts('PAN-10', { checks: 'none', ciNone: true }),
        'PAN-11': facts('PAN-11', { checks: 'none' }),
      },
    }));
    const byId = Object.fromEntries(board.projects[0]!.strikes.map((s) => [s.issueId, s]));
    expect(byId['PAN-10']!.state).not.toBe('checks-pending');
    expect(byId['PAN-11']!.state).toBe('checks-pending');
  });
});

describe('car titles (PAN-6130)', () => {
  it('falls back to the issue title when the PR is titled with the bare issue id', async () => {
    const car = await onlyCar({
      open: [open('PAN-1', { title: 'PAN-1' })],
      facts: { 'PAN-1': facts('PAN-1') },
      titles: { 'PAN-1': 'Fix the board' },
    });
    expect(car.title).toBe('Fix the board');
  });

  it('falls back to the issue title when the PR title is null', async () => {
    const car = await onlyCar({
      open: [open('PAN-1', { title: null })],
      facts: { 'PAN-1': facts('PAN-1') },
      titles: { 'PAN-1': 'Fix the board' },
    });
    expect(car.title).toBe('Fix the board');
  });

  it('keeps a real PR title as-is', async () => {
    const car = await onlyCar({
      open: [open('PAN-1', { title: 'Real PR title' })],
      facts: { 'PAN-1': facts('PAN-1') },
      titles: { 'PAN-1': 'Fix the board' },
    });
    expect(car.title).toBe('Real PR title');
  });

  it('strips the issue-id prefix off a PR title that carries one', async () => {
    const car = await onlyCar({
      open: [open('PAN-1', { title: 'PAN-1: Fix the board' })],
      facts: { 'PAN-1': facts('PAN-1') },
    });
    expect(car.title).toBe('Fix the board');
  });

  it('falls back to the bare issue id when neither the PR title nor the issue title is known', async () => {
    const car = await onlyCar({
      open: [open('PAN-1', { title: 'PAN-1' })],
      facts: { 'PAN-1': facts('PAN-1') },
    });
    expect(car.title).toBe('PAN-1');
  });

  it('a strike entry also resolves its title through the issue title', async () => {
    const board = await getMergeTrainBoard({}, deps({
      open: [open('PAN-9', { kind: 'strike', branch: 'strike/pan-9', title: 'PAN-9' })],
      facts: { 'PAN-9': facts('PAN-9') },
      titles: { 'PAN-9': 'Fix the board' },
    }));
    expect(board.projects[0]!.strikes[0]!.title).toBe('Fix the board');
  });
});

describe('getMergeTrainBoard projects', () => {
  it('one failing project yields an error card while the others render (NFR-7)', async () => {
    const board = await getMergeTrainBoard({}, deps({
      projects: [{ key: 'overdeck', config: AUTO }, { key: 'myn', config: HOLD }],
      listingThrowsFor: 'myn',
    }));
    expect(board.projects.map((p) => [p.projectKey, p.error ?? null])).toEqual([
      ['overdeck', null],
      ['myn', 'gh: bad credentials'],
    ]);
    expect(board.projects[1]).toMatchObject({ mode: 'hold', cars: [], strikes: [], batches: [], recent: [] });
  });

  it('a polyrepo project lists every member repo with its own forge, one PR link per repo (PAN-3657)', async () => {
    const POLY = { name: 'myn', path: '/repos/myn', auto_merge_default: 'hold', workspace: { type: 'polyrepo', repos: [] } } as unknown as ProjectConfig;
    const listed: Array<[string, string]> = [];
    const base = deps({ projects: [{ key: 'myn', config: POLY }] });
    const board = await getMergeTrainBoard({}, {
      ...base,
      memberFacts: async (_repo, issueId) => facts(issueId),
      memberRepos: () => [
        { repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'gitlab' },
        { repoKey: 'skills', repoPath: '/repos/myn/myn-skills', forge: 'github' },
      ],
      listing: async (repoPath, forge) => {
        listed.push([repoPath, forge]);
        return repoPath.endsWith('frontend')
          ? {
            open: [open('MIN-1', { number: 11, url: 'https://gitlab.com/x/fe/-/merge_requests/11' })],
            merged: [{ issueId: 'MIN-2', branch: 'feature/min-2', url: null, mergedAt: '2026-11-14T11:00:00.000Z', sha: 'abc1234' }],
          }
          : { open: [open('MIN-1', { number: 30, url: 'https://github.com/x/skills/pull/30' })], merged: [] };
      },
    });
    expect(listed).toEqual([['/repos/myn/frontend', 'gitlab'], ['/repos/myn/myn-skills', 'github']]);
    const project = board.projects[0]!;
    expect(project.error).toBeUndefined();
    expect(project.cars.map((car) => [car.issueId, car.prs.map((pr) => pr.label)])).toEqual([['MIN-1', ['fe !11', 'skills #30']]]);
    expect(project.recent.flatMap((merge) => merge.issueIds)).toEqual(['MIN-2']);
  });

  it('a polyrepo project never calls forgeOf and never lists the project root itself (PAN-5789 WI-4)', async () => {
    const POLY = { name: 'myn', path: '/repos/myn', workspace: { type: 'polyrepo', repos: [] } } as unknown as ProjectConfig;
    const forgeOf = vi.fn(() => { throw new Error('forgeOf must not run for a polyrepo project'); });
    const listedPaths: string[] = [];
    const base = deps({ projects: [{ key: 'myn', config: POLY }] });

    const board = await getMergeTrainBoard({}, {
      ...base,
      forgeOf,
      memberRepos: () => [{ repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'gitlab' }],
      listing: async (repoPath) => {
        if (repoPath === '/repos/myn') return Promise.reject(new Error('listing must never read the project root'));
        listedPaths.push(repoPath);
        return { open: [], merged: [] };
      },
    });

    expect(forgeOf).not.toHaveBeenCalled();
    expect(board.projects[0]!.error).toBeUndefined();
    expect(listedPaths).toEqual(['/repos/myn/frontend']);
  });

  it('a polyrepo issue whose first member PR is approved stays a candidate when a later one is undecided', async () => {
    const POLY = { name: 'myn', path: '/repos/myn', workspace: { type: 'polyrepo', repos: [] } } as unknown as ProjectConfig;
    const base = deps({ projects: [{ key: 'myn', config: POLY }] });
    const board = await getMergeTrainBoard({}, {
      ...base,
      memberFacts: async (repo, issueId) => (repo.repoKey === 'fe'
        ? facts(issueId)
        : facts(issueId, { approved: false, approvedAtHead: undefined, reviewDecision: 'REVIEW_REQUIRED' })),
      memberRepos: () => [
        { repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'github' },
        { repoKey: 'api', repoPath: '/repos/myn/api', forge: 'github' },
      ],
      listing: async (repoPath) => ({
        open: [open('MIN-1', { number: repoPath.endsWith('frontend') ? 11 : 12, reviewDecided: repoPath.endsWith('frontend') })],
        merged: [],
      }),
    });
    expect(board.projects[0]!.cars.map((car) => [car.issueId, car.prs.map((pr) => pr.label)])).toEqual([['MIN-1', ['fe #11', 'api #12']]]);
    expect(board.projects[0]!.cars[0]).toMatchObject({ state: 'ready', readyAt: null, notes: 'Awaiting approval: api #12' });
  });

  it('filters to one project and reports mode, override and master flag', async () => {
    const board = await getMergeTrainBoard({ projectKey: 'myn' }, deps({
      master: false,
      projects: [{ key: 'overdeck', config: AUTO }, { key: 'myn', config: { ...HOLD, merge_train: 'disabled' } as ProjectConfig }],
    }));
    expect(board.masterEnabled).toBe(false);
    expect(board.projects).toHaveLength(1);
    expect(board.projects[0]).toMatchObject({
      projectKey: 'myn', mode: 'hold', override: 'disabled', enabled: false, window: null, repo: 'eltmon/myn', cooldownMinutes: 5,
    });
  });
});

// PAN-5641: a polyrepo car is judged across its member PRs and MRs. `getPrFacts`
// cannot see a GitHub member PR of a Linear-tracked project, so `facts` never
// decides a polyrepo car.
describe('polyrepo cars read their member PRs (PAN-5641)', () => {
  const POLY = { name: 'myn', path: '/repos/myn', auto_merge_default: 'hold', workspace: { type: 'polyrepo', repos: [] } } as unknown as ProjectConfig;
  const REPOS = [
    { repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'gitlab' as const },
    { repoKey: 'skills', repoPath: '/repos/myn/myn-skills', forge: 'github' as const },
  ];

  function polyDeps(
    member: (repoKey: string, issueId: string) => PrFacts | Promise<PrFacts>,
    options: { both?: boolean; rows?: Record<string, PendingAutoMerge> } = {},
  ): BoardDeps & { memberCalls: string[]; factsCalls: string[] } {
    const memberCalls: string[] = [];
    const factsCalls: string[] = [];
    return {
      // Unprotected GitHub members decide by marker, so the journaled verdict makes the candidate.
      ...deps({ projects: [{ key: 'myn', config: POLY }], rows: options.rows, verdicts: ['MIN-1'] }),
      memberRepos: () => REPOS,
      listing: async (repoPath) => {
        if (repoPath.endsWith('frontend')) {
          return { open: options.both ? [open('MIN-1', { number: 11, headSha: 'fe-head' })] : [], merged: [] };
        }
        return { open: [open('MIN-1', { number: 30, headSha: 'skills-head', reviewDecided: false })], merged: [] };
      },
      facts: async (issueId) => {
        factsCalls.push(issueId);
        return null;
      },
      memberFacts: async (repo, issueId) => {
        memberCalls.push(repo.repoKey);
        return member(repo.repoKey, issueId);
      },
      memberCalls,
      factsCalls,
    };
  }

  async function polyCar(d: BoardDeps) {
    const board = await getMergeTrainBoard({}, d);
    expect(board.projects[0]!.error).toBeUndefined();
    return board.projects[0]!.cars;
  }

  it('an approved GitHub-only member PR makes a held car though getPrFacts finds nothing', async () => {
    const d = polyDeps((_repo, issueId) => facts(issueId));
    const cars = await polyCar(d);
    expect(cars.map((car) => [car.issueId, car.state, car.prs.map((pr) => pr.label)])).toEqual([['MIN-1', 'held', ['skills #30']]]);
    expect(d.memberCalls).toEqual(['skills']);
    expect(d.factsCalls).toEqual([]);
  });

  it('one red member blocks the car, naming the repo', async () => {
    const d = polyDeps((repo, issueId) => (repo === 'fe' ? facts(issueId, { forge: 'gitlab', checks: 'red' }) : facts(issueId)), { both: true });
    const [car] = await polyCar(d);
    expect(car).toMatchObject({ state: 'blocked' });
    expect(car!.blockers.map((b) => [b.type, b.summary.split(':')[0]])).toEqual([['failing_checks', 'fe !11']]);
  });

  it('every member ready on the batch route is held', async () => {
    const d = polyDeps((repo, issueId) => facts(issueId, repo === 'fe' ? { forge: 'gitlab', approvedAtHead: undefined } : {}), { both: true });
    const [car] = await polyCar(d);
    expect(car).toMatchObject({ state: 'held', route: 'batch' });
    expect(car!.readyAt).not.toBeNull();
  });

  it('a ci: none member with no pipeline passes', async () => {
    const d = polyDeps((repo, issueId) => (repo === 'fe'
      ? facts(issueId, { forge: 'gitlab', checks: 'none', ciNone: true })
      : facts(issueId)), { both: true });
    expect((await polyCar(d))[0]).toMatchObject({ state: 'held' });
  });

  it('a failed member read is never ready and never fails the project card', async () => {
    const failing = polyDeps((repo, issueId) => (repo === 'fe' ? facts(issueId, { error: 'glab: HTTP 429' }) : facts(issueId)), { both: true });
    expect(await polyCar(failing)).toEqual([]);
    const throwing = polyDeps((repo, issueId) => (repo === 'fe' ? Promise.reject(new Error('boom')) : facts(issueId)), { both: true });
    expect(await polyCar(throwing)).toEqual([]);
    // A live row keeps the car on the board, but not as held.
    const withRow = polyDeps((repo, issueId) => (repo === 'fe' ? facts(issueId, { error: 'glab: HTTP 429' }) : facts(issueId)), {
      both: true, rows: { 'MIN-1': row('MIN-1', 'blocked', { projectKey: 'myn' }) },
    });
    expect((await polyCar(withRow)).map((car) => car.state)).toEqual(['blocked']);
  });

  it("a failed row stays a failure while it names a member head that has not moved", async () => {
    const failedAt = (headSha: string) => polyDeps((_repo, issueId) => facts(issueId), {
      both: true, rows: { 'MIN-1': row('MIN-1', 'failed', { projectKey: 'myn', headSha, failureReason: 'merge conflict in fe' }) },
    });
    expect((await polyCar(failedAt('fe-head')))[0]).toMatchObject({ state: 'failed', notes: 'merge conflict in fe' });
    expect((await polyCar(failedAt('old-head')))[0]!.state).not.toBe('failed');
  });

  it('a car with no open member PR left is gone, whatever its auto-merge row says', async () => {
    const d = { ...polyDeps((_repo, issueId) => facts(issueId), { rows: { 'MIN-1': row('MIN-1', 'failed', { projectKey: 'myn' }) } }), listing: async () => ({ open: [], merged: [] }) };
    expect(await polyCar(d)).toEqual([]);
  });

  it('a monorepo project never calls the member reader', async () => {
    const memberFacts = vi.fn();
    const board = await getMergeTrainBoard({}, {
      ...deps({ open: [open('PAN-1')], facts: { 'PAN-1': facts('PAN-1') } }),
      memberFacts,
    });
    expect(board.projects[0]!.cars.map((car) => car.issueId)).toEqual(['PAN-1']);
    expect(memberFacts).not.toHaveBeenCalled();
  });
});

describe('manualMerge (PAN-5965)', () => {
  it('is null for the GitHub monorepo AUTO fixture', async () => {
    const board = await getMergeTrainBoard({}, deps({}));
    expect(board.projects[0]!.manualMerge).toBeNull();
  });

  it('is gitlab when forgeOf returns gitlab', async () => {
    const board = await getMergeTrainBoard({}, deps({ forgeOf: () => 'gitlab' }));
    expect(board.projects[0]!.manualMerge).toBe('gitlab');
  });

  it('is polyrepo for a polyrepo workspace that has not opted in, null once it sets auto_merge_polyrepo (PAN-6070)', async () => {
    const POLY = { name: 'myn', path: '/repos/myn', workspace: { type: 'polyrepo', repos: [] } } as unknown as ProjectConfig;
    const off = await getMergeTrainBoard({}, deps({ projects: [{ key: 'myn', config: POLY }], forgeOf: () => 'gitlab' }));
    expect(off.projects[0]!.manualMerge).toBe('polyrepo');
    const on = await getMergeTrainBoard({}, deps({ projects: [{ key: 'myn', config: { ...POLY, auto_merge_polyrepo: true } }], forgeOf: () => 'gitlab' }));
    expect(on.projects[0]!.manualMerge).toBeNull();
  });

  it('is disabled when the kill switch env var is set', async () => {
    const board = await getMergeTrainBoard({}, deps({ env: { OVERDECK_DISABLE_AUTO_MERGE: '1' } }));
    expect(board.projects[0]!.manualMerge).toBe('disabled');
  });

  it('preserves the computed manualMerge on an error card; only projectIdentity throwing falls back to null', async () => {
    const board = await getMergeTrainBoard({}, deps({
      projects: [{ key: 'overdeck', config: AUTO }],
      forgeOf: () => 'gitlab',
      listingThrowsFor: 'overdeck',
    }));
    expect(board.projects[0]!.error).toBeDefined();
    expect(board.projects[0]!.manualMerge).toBe('gitlab');
  });
});
