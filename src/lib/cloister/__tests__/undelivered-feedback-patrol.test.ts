/**
 * PAN-7274: who hears about feedback that reached nobody, and when the row goes away.
 *
 * The journals are the real ones of 2026-12-24 (shortened reasons). The rows go through the real
 * activity logger into an in-memory store with the production at-most-once contract, and from
 * there through the real feed fold, so "the operator sees" means what the Needs you list shows.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createActivityFeedFold, type FeedIssueRow, type FeedSourceEvent } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
vi.mock('../../agents/delivery.js', () => ({ deliverAgentMessage: vi.fn() }));
vi.mock('../../workspaces/resolver.js', () => ({ listWorkspaces: vi.fn(() => []) }));

const { setActivityEventStoreProvider } = await import('../../activity-logger.js');
const {
  __resetUndeliveredFeedbackPatrolForTests, RAISED_PR_READ_INTERVAL_MS, UNDELIVERED_RAISE_AFTER_MS, undeliveredCases, watchUndeliveredFeedback,
} = await import('../undelivered-feedback-patrol.js');
type Deps = NonNullable<Parameters<typeof watchUndeliveredFeedback>[2]>;

const MINUTE = 60_000;
type JournalLine = { at: string; type: string; data?: Record<string, unknown> };

const PAN_7255: JournalLine[] = [
  { at: '2026-12-24T08:59:05.113Z', type: 'verification.passed', data: { head: '5ca50bd5' } },
  { at: '2026-12-24T09:04:50.317Z', type: 'review.verdict', data: { verdict: 'CHANGES_REQUESTED', headSha: '5ca50bd5' } },
  {
    at: '2026-12-24T09:04:53.365Z',
    type: 'feedback.undelivered',
    data: { kind: 'review', dedupKey: 'review-feedback:pan-7255:6a95f62ecc4f55d8', reason: 'No live feedback target for PAN-7255: agent-pan-7255 is not running', feedbackPath: '/ws/.overdeck/feedback/002-review.md' },
  },
];
const PAN_7212: JournalLine[] = [
  { at: '2026-12-24T08:16:12.176Z', type: 'merge.completed', data: { reason: 'GitHub PR #7257 is merged' } },
  { at: '2026-12-24T08:30:18.082Z', type: 'review.requested', data: { note: 'PR opened on eltmon/overdeck#7262 — starting verification' } },
  { at: '2026-12-24T08:30:24.016Z', type: 'verification.started', data: { head: '459cc6da' } },
  {
    at: '2026-12-24T08:30:44.932Z',
    type: 'verification.failed',
    data: { failedCheck: 'test-skip', cycleCount: 1, summary: 'Verification FAILED at test-skip (141ms).', undelivered: 'No live feedback target for PAN-7212: agent-pan-7212 is not running' },
  },
];

const OPEN_PR = { exists: true, draft: false, merged: false, closed: false, approved: false, headSha: '5ca50bd5494f339197bd4b1076ec211b7486e8eb', number: 7266, checks: 'pending' as const };
const AUTHOR = { name: '20261224-e393', session: 'conv-20261224-e393' };

let root: string;
let events: Array<FeedSourceEvent>;
let keys: Set<string>;
let deps: Deps & { tellFlywheel: ReturnType<typeof vi.fn> };
let workspaces: Array<{ id: string; issueId: string; path: string }>;
let clock: number;

function workspace(issueId: string, lines: readonly JournalLine[]): string {
  const path = join(root, issueId);
  mkdirSync(join(path, '.overdeck'), { recursive: true });
  workspaces.push({ id: issueId, issueId, path });
  journal(issueId, ...lines);
  return path;
}

function journal(issueId: string, ...lines: readonly JournalLine[]): void {
  appendFileSync(join(root, issueId, '.overdeck', 'pipeline.jsonl'), lines.map((line) => `${JSON.stringify({ issueId, source: 'test', ...line })}\n`).join(''));
}

const patrol = () => watchUndeliveredFeedback(clock, undefined, deps);

/** What the Needs you list shows. */
function needsYou(): FeedIssueRow[] {
  const fold = createActivityFeedFold();
  for (const event of events) fold.apply(event);
  return fold.rows().filter((row): row is FeedIssueRow => row.kind === 'issue' && row.needsYou);
}

beforeEach(() => {
  __resetUndeliveredFeedbackPatrolForTests();
  root = mkdtempSync(join(tmpdir(), 'undelivered-'));
  events = [];
  keys = new Set();
  workspaces = [];
  clock = Date.parse('2026-12-24T09:05:00.000Z');
  setActivityEventStoreProvider(() => ({
    append: () => 1,
    appendAsync: async () => 1,
    appendOnce: (event: { type: string; payload: unknown }, key: string) => {
      if (keys.has(key)) return { outcome: 'duplicate' as const };
      keys.add(key);
      events.push({ type: event.type, timestamp: new Date(clock).toISOString(), payload: event.payload });
      return { outcome: 'appended' as const };
    },
  }) as never);
  deps = {
    listWorkspaces: () => workspaces as never,
    hasOneRepository: vi.fn(async () => true),
    readPr: vi.fn(async () => OPEN_PR),
    findAuthor: vi.fn(async () => AUTHOR),
    hadTurnSince: vi.fn(async () => false),
    conversationStartedSince: vi.fn(async () => null),
    flywheelRunning: vi.fn(async () => true),
    tellFlywheel: vi.fn(async () => {}),
  };
});

afterEach(() => {
  setActivityEventStoreProvider(null);
  rmSync(root, { recursive: true, force: true });
});

describe('the cases of 2026-12-24', () => {
  it('PAN-7255: tells the Flywheel at once and the operator after 10 minutes, with both ways out', async () => {
    workspace('PAN-7255', PAN_7255);

    await patrol();
    expect(deps.tellFlywheel).toHaveBeenCalledTimes(1);
    const told = deps.tellFlywheel.mock.calls[0]![0] as string;
    expect(told).toContain('PAN-7255: The review of #7266 has reached nobody');
    expect(told).toContain('pan tell conv-20261224-e393');
    expect(told).toContain('/ws/.overdeck/feedback/002-review.md');
    expect(needsYou()).toEqual([]);

    clock += UNDELIVERED_RAISE_AFTER_MS - MINUTE;
    await patrol();
    expect(needsYou()).toEqual([]);

    clock += MINUTE;
    await patrol();
    await patrol();
    expect(needsYou()).toEqual([expect.objectContaining({
      issueId: 'PAN-7255',
      summary: 'The review of #7266 has reached nobody. Open the conversation that wrote the change, or start an agent.',
      link: '/conv/20261224-e393',
    })]);
    expect(deps.tellFlywheel).toHaveBeenCalledTimes(1);
  });

  it('PAN-7255: the row goes away when its author conversation has had a turn since the review', async () => {
    workspace('PAN-7255', PAN_7255);
    await patrol();
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    expect(needsYou()).toHaveLength(1);

    deps.hadTurnSince = vi.fn(async (session: string, since: number) => session === AUTHOR.session && since < Date.parse('2026-12-24T09:08:22.000Z'));
    clock += MINUTE;
    __resetUndeliveredFeedbackPatrolForTests(); // The deacon restarted in between.
    await patrol();
    expect(needsYou()).toEqual([]);
  });

  it('PAN-7212: a draft pull request asks for nothing, and clears the row an older build raised', async () => {
    workspace('PAN-7212', PAN_7212);
    clock = Date.parse('2026-12-24T09:30:00.000Z');
    events.push({
      type: 'activity.entry',
      timestamp: '2026-12-24T08:44:00.000Z',
      payload: {
        id: 'verification-feedback-undelivered:PAN-7212:2026-12-24T08:30:44.932Z', audience: 'feed', needsYou: true, level: 'warn',
        issueId: 'PAN-7212', message: 'PAN-7212 needs you: No live feedback target for PAN-7212',
      },
    });
    expect(needsYou()).toHaveLength(1);
    deps.readPr = vi.fn(async () => ({ ...OPEN_PR, number: 7262, draft: true, headSha: '459cc6da35bc7e06c01c76589b977a93934a8563' }));

    await patrol();
    expect(needsYou()).toEqual([]);
    expect(deps.tellFlywheel).not.toHaveBeenCalled();
  });
});

describe('what settles a case', () => {
  const raised = async () => {
    workspace('PAN-7255', PAN_7255);
    await patrol();
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    expect(needsYou()).toHaveLength(1);
    clock += RAISED_PR_READ_INTERVAL_MS;
  };

  it.each([
    ['merged', { merged: true }],
    ['closed', { closed: true }],
    ['a draft', { draft: true }],
    ['approved', { approved: true }],
    ['at a newer commit', { headSha: 'e15fc4ccee6208ce4df290cdfae376e5e1e35418' }],
  ])('a pull request that is %s', async (_name, change) => {
    await raised();
    deps.readPr = vi.fn(async () => ({ ...OPEN_PR, ...change }));
    await patrol();
    expect(needsYou()).toEqual([]);
  });

  it('reads the pull request of a raised row every 5 minutes, and the conversation in every patrol', async () => {
    await raised();
    await patrol();
    vi.mocked(deps.readPr!).mockClear();
    vi.mocked(deps.hadTurnSince!).mockClear();
    clock += MINUTE;
    await patrol();
    expect(deps.readPr).not.toHaveBeenCalled();
    expect(deps.hadTurnSince).toHaveBeenCalled();
  });

  it('a conversation that was started on the issue since', async () => {
    await raised();
    deps.conversationStartedSince = vi.fn(async () => 'conv-20261224-aaaa');
    await patrol();
    expect(needsYou()).toEqual([]);
  });

  it.each([
    ['has several repositories', async () => false],
    ['has an unreadable layout', async () => { throw new Error('no such project'); }],
  ])('not a pull request when the issue %s: it can be another one, and the review names a digest', async (_name, hasOneRepository) => {
    workspace('PAN-7255', PAN_7255);
    deps.hasOneRepository = vi.fn(hasOneRepository);
    // Another repository's merge request: its head never matches the digest, and it is merged already.
    deps.readPr = vi.fn(async () => ({ ...OPEN_PR, number: 12, headSha: 'aaaaaaaa494f339197bd4b1076ec211b7486e8eb', merged: true, draft: true }));
    await patrol();
    expect(deps.readPr).not.toHaveBeenCalled();
    expect(deps.tellFlywheel).toHaveBeenCalledTimes(1);
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    expect(needsYou()).toEqual([expect.objectContaining({ summary: expect.stringContaining('The review of PAN-7255 has reached nobody.') })]);

    deps.hadTurnSince = vi.fn(async () => true);
    clock += MINUTE;
    await patrol();
    expect(needsYou()).toEqual([]);
  });

  it('a newer review in the journal, without asking the forge', () => {
    const at = '2026-12-24T09:40:00.000Z';
    const lines = [...PAN_7255, { at, type: 'review.verdict', data: { verdict: 'APPROVED', headSha: '5ca50bd5' } }]
      .map((line) => ({ issueId: 'PAN-7255', source: 'test', ...line })) as never;
    const { open, settled } = undeliveredCases('PAN-7255', lines, clock);
    expect(open).toEqual([]);
    expect(settled).toHaveLength(1);
  });

  it('a message of the same kind that now waits for memory settles the case (PAN-8472)', () => {
    const lines = [...PAN_7255, { at: '2026-12-24T09:40:00.000Z', type: 'feedback.waiting', data: { kind: 'review' } }]
      .map((line) => ({ issueId: 'PAN-7255', source: 'test', ...line })) as never;
    const { open, settled } = undeliveredCases('PAN-7255', lines, clock);
    expect(open).toEqual([]);
    expect(settled).toHaveLength(1);
  });

  it('an approval does not settle red CI on the same commit', () => {
    const lines = [
      { at: '2026-12-24T09:00:00.000Z', type: 'verification.failed', data: { via: 'ci', head: '5ca50bd5' } },
      { at: '2026-12-24T09:00:02.000Z', type: 'feedback.undelivered', data: { kind: 'ci', reason: 'pane gone', head: '5ca50bd5', prNumber: 7266 } },
      { at: '2026-12-24T09:03:00.000Z', type: 'review.verdict', data: { verdict: 'APPROVED', headSha: '5ca50bd5' } },
    ].map((line) => ({ issueId: 'PAN-7255', source: 'test', ...line })) as never;
    expect(undeliveredCases('PAN-7255', lines, clock).open).toEqual([expect.objectContaining({ kind: 'ci', head: '5ca50bd5', prNumber: 7266 })]);
  });

  it('counts a turn from the failed delivery on: an earlier one can be that delivery itself', async () => {
    workspace('PAN-7255', PAN_7255);
    await patrol();
    expect(deps.hadTurnSince).toHaveBeenCalledWith(AUTHOR.session, Date.parse('2026-12-24T09:04:53.365Z'));
    expect(deps.hadTurnSince).toHaveBeenCalledWith('agent-pan-7255', expect.any(Number));
  });
});

describe('who is told', () => {
  it('raises nothing while the pull request cannot be read', async () => {
    workspace('PAN-7255', PAN_7255);
    deps.readPr = vi.fn(async () => null);
    clock += 60 * MINUTE;
    await patrol();
    expect(needsYou()).toEqual([]);
    expect(deps.tellFlywheel).not.toHaveBeenCalled();
  });

  it('gives the operator the row after 10 minutes when no Flywheel runs, and names only what works', async () => {
    workspace('PAN-7255', PAN_7255);
    deps.flywheelRunning = vi.fn(async () => false);
    deps.findAuthor = vi.fn(async () => null);
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    expect(deps.tellFlywheel).not.toHaveBeenCalled();
    expect(needsYou()).toEqual([expect.objectContaining({
      summary: 'The review of #7266 has reached nobody. Start an agent to work on it.', link: null,
    })]);
  });

  it('gives the Flywheel its 10 minutes for a case that is already old when it is first seen', async () => {
    workspace('PAN-7255', PAN_7255);
    clock += 3 * 60 * MINUTE;
    await patrol();
    expect(deps.tellFlywheel).toHaveBeenCalledTimes(1);
    expect(needsYou()).toEqual([]);
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    expect(needsYou()).toHaveLength(1);
  });

  it('does not tell the Flywheel or raise the row again after a restart', async () => {
    workspace('PAN-7255', PAN_7255);
    await patrol();
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    const before = events.length;
    __resetUndeliveredFeedbackPatrolForTests();
    clock += MINUTE;
    await patrol();
    expect(events).toHaveLength(before);
    expect(deps.tellFlywheel).toHaveBeenCalledTimes(1);
  });

  it('leaves entries alone that have a row of their own, or are only advice', () => {
    const entry = (data: Record<string, unknown>) => ({ at: '2026-12-24T09:00:00.000Z', type: 'feedback.undelivered', issueId: 'PAN-1', source: 'test', data });
    const entries = [
      entry({ kind: 'review', reason: 'Review loop not converging (cycle counts: 3, 4, 4).' }),
      entry({ kind: 'review', reason: 'the forge does not report the rejection', ownRow: true }),
      entry({ kind: 'coderabbit', reason: 'pane gone', stage: 'approved' }),
      { ...entry({}), type: 'verification.failed', data: { summary: 'x', undelivered: 'paused', stuck: 'needs-you: verification stuck' } },
    ];
    expect(undeliveredCases('PAN-1', entries as never, clock)).toEqual({ open: [], settled: [] });
  });

  it('gives a later review of the same issue its own row', async () => {
    workspace('PAN-7255', PAN_7255);
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    journal('PAN-7255',
      { at: '2026-12-24T09:20:00.000Z', type: 'review.requested' },
      { at: '2026-12-24T09:25:00.000Z', type: 'review.verdict', data: { verdict: 'CHANGES_REQUESTED', headSha: '5ca50bd5' } },
      { at: '2026-12-24T09:25:03.000Z', type: 'feedback.undelivered', data: { kind: 'review', reason: 'again' } });
    clock = Date.parse('2026-12-24T09:26:00.000Z');
    await patrol();
    expect(needsYou()).toEqual([]);
    expect(deps.tellFlywheel).toHaveBeenCalledTimes(2);
    clock += UNDELIVERED_RAISE_AFTER_MS;
    await patrol();
    expect(needsYou()).toHaveLength(1);
  });
});
