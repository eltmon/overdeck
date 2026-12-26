/**
 * PAN-7419: what the automatic close-out knows about a waiting issue survives a
 * restart of the deacon, and is read again only when something about the issue changed.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KeptAnswers } from '../../kept-answers.js';
import type { CloseOutHold } from '../../lifecycle/close-out-holds.js';
import {
  AUTO_CLOSE_OUT_RETRY_MS, AUTO_CLOSE_OUT_SCAN_INTERVAL_MS, KEPT_WAIT_MAX_MS, UNKNOWN_CHANGES_WAIT_MS,
  __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues, type AutoCloseOutDeps, type KeptCloseOut,
} from '../auto-close-out-patrol.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-26T20:00:00Z');
const HELD: CloseOutHold[] = [{ kind: 'partial', text: '#1 merged without closing it' }];
const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `PAN-${from + i}`);
/** Merged an hour and more ago, so the delay is over, but something says that they are not finished. */
const held = ids(100, 11);
/** Merged just now: they wait for the delay. */
const fresh = ids(200, 11);

let dir: string;
let now: number;
let updatedAt: Map<string, string>;
/** `undefined`: no local GitHub state. `null`: it does not know the repository yet. */
let marks: 'known' | null | undefined;
/** The pull requests that name an issue, as far as they are known now. */
let naming: Map<string, string[]>;
let holdsOf: (issueId: string) => CloseOutHold[];

function makeDeps() {
  return {
    readSettings: async () => ({ auto: true, delayMinutes: 60 }),
    listCandidates: async () => [...held, ...fresh].map((issueId) => ({ issueId, labels: ['verifying-on-main'], updatedAt: updatedAt.get(issueId) ?? 'u1' })),
    noteOutlook: vi.fn(),
    issuePause: () => 'unpaused' as const,
    changeMark: vi.fn((candidate: { issueId: string; updatedAt?: string }) => (marks === 'known' ? { updatedAt: candidate.updatedAt!, pullRequests: naming.get(candidate.issueId) ?? [] } : marks)),
    kept: new KeptAnswers<KeptCloseOut>('close-out', { path: join(dir, 'kept.json'), now: () => now }),
    readMerge: vi.fn(async (issueId: string) => ({ mergedAt: new Date(held.includes(issueId) ? START - 90 * MINUTE : START - MINUTE).toISOString(), closedBy: 1 })),
    resolveContext: (issueId: string) => ({ issueId, projectPath: '/repo', github: { owner: 'o', repo: 'r', number: 1 } }),
    workspacePath: () => null,
    checkDeploy: vi.fn(),
    readHolds: vi.fn(async ({ issueId }: { issueId: string }) => holdsOf(issueId)),
    writeRefusal: vi.fn(async (): Promise<string | null> => null),
    readOpenLabels: vi.fn(async (): Promise<string[] | null> => ['verifying-on-main']),
    runCloseOut: vi.fn(async (ctx: { issueId: string }) => ({ workflow: 'close-out', issueId: ctx.issueId, success: true, steps: [], duration: 1 })),
    notifyClosed: vi.fn(async () => {}),
    announce: vi.fn(async () => 'posted' as const),
  };
}
type Deps = ReturnType<typeof makeDeps>;
const run = (deps: Deps) => autoCloseOutVerifiedIssues(now, deps as unknown as AutoCloseOutDeps);
const readIssues = (deps: Deps) => [...new Set([...deps.readMerge.mock.calls.map(([id]) => id), ...deps.readHolds.mock.calls.map(([ctx]) => ctx.issueId)])];

/** A deacon that has looked once, and stopped. */
async function firstLife(): Promise<void> {
  const deps = makeDeps();
  await run(deps);
  expect(readIssues(deps)).toHaveLength(22);
  await deps.kept.flush();
  __resetAutoCloseOutPatrolForTests();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'close-out-kept-'));
  now = START;
  updatedAt = new Map();
  naming = new Map(held.map((issueId) => [issueId, ['#1 merged u1']]));
  marks = 'known';
  holdsOf = (issueId) => (held.includes(issueId) ? HELD : []);
  __resetAutoCloseOutPatrolForTests();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('the close-out after a restart', () => {
  it('reads no issue when nothing changed, and still says why each waits', async () => {
    await firstLife();
    now += 2 * MINUTE;
    const deps = makeDeps();
    const actions = await run(deps);
    expect(readIssues(deps)).toEqual([]);
    expect(actions.filter((line) => line.includes('#1 merged without closing it'))).toHaveLength(11);
    now += AUTO_CLOSE_OUT_RETRY_MS + AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    await run(deps);
    expect(readIssues(deps)).toEqual([]);
  });

  it('knows again what holds an issue, without a read (PAN-7452)', async () => {
    await firstLife();
    const deps = makeDeps();
    deps.listCandidates = async () => [{ issueId: 'PAN-100', labels: ['verifying-on-main'], updatedAt: 'u1' }];
    await run(deps);
    expect(readIssues(deps)).toEqual([]);
    expect(deps.noteOutlook.mock.calls).toEqual([['PAN-100', expect.objectContaining({
      status: 'held', reason: 'no merged pull request finishes it', details: expect.stringContaining('#1 merged without closing it'), needsYou: true,
    })]]);
  });

  it('leaves an issue unknown whose kept reason has no outlook yet, and does not read it early (PAN-7452)', async () => {
    const deps = makeDeps();
    deps.listCandidates = async () => [{ issueId: 'PAN-100', labels: ['verifying-on-main'], updatedAt: 'u1' }];
    deps.kept.set('wait:PAN-100', 'u1', { wait: 'waits', pullRequests: ['#1 merged u1'] });
    await run(deps);
    expect(readIssues(deps)).toEqual([]);
    expect(deps.noteOutlook).not.toHaveBeenCalled();
    now += KEPT_WAIT_MAX_MS;
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-100']);
    expect(deps.noteOutlook).toHaveBeenCalledTimes(1);
  });

  it('reads only the issue that changed', async () => {
    await firstLife();
    updatedAt.set('PAN-103', 'u2');
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-103']);
  });

  it('does not take a pull request that is not known after the start for a change', async () => {
    await firstLife();
    naming.clear();
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual([]);
  });

  it.each([['a new pull request', ['#1 merged u1', '#8 open u1']], ['a new state of one', ['#1 merged u2']]])('reads an issue again after %s', async (_, now_) => {
    await firstLife();
    naming.set('PAN-104', now_);
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-104']);
  });

  it('reads an issue again when the pull request that was open is gone from the list', async () => {
    naming.set('PAN-104', ['#80 open u1', '#1 merged u1']);
    await firstLife();
    naming.set('PAN-104', ['#1 merged u1']);
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-104']);
  });

  it('does not keep that no merged pull request was found when the read failed', async () => {
    const failing = makeDeps();
    failing.readMerge.mockImplementation(async () => ({ waitingOn: 'the pull request could not be read: offline', unread: true }) as never);
    await run(failing);
    await failing.kept.flush();
    __resetAutoCloseOutPatrolForTests();
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toHaveLength(22);
  });

  it('reads a held issue again after 6 hours, because not every reason leaves a mark', async () => {
    await firstLife();
    now += KEPT_WAIT_MAX_MS;
    const deps = makeDeps();
    deps.listCandidates = async () => [{ issueId: 'PAN-100', labels: ['verifying-on-main'], updatedAt: 'u1' }];
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-100']);
  });

  it('does not keep a reason that could not be read', async () => {
    holdsOf = (issueId) => (held.includes(issueId) ? [...HELD, { kind: 'unreadable', text: 'could not read the pushed branches' }] : []);
    await firstLife();
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual(held);
  });

  it('waits while nobody knows yet what changed, then asks as before', async () => {
    await firstLife();
    marks = null;
    const deps = makeDeps();
    await run(deps);
    now += MINUTE;
    await run(deps);
    expect(readIssues(deps)).toEqual([]);
    now += UNKNOWN_CHANGES_WAIT_MS;
    await run(deps);
    expect(readIssues(deps)).toEqual(held);
  });

  it('reads the held ones as before without a local GitHub state', async () => {
    await firstLife();
    marks = undefined;
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual(held);
  });

  it('asks GitHub right before it closes one, and leaves it open without its word', async () => {
    await firstLife();
    now += 61 * MINUTE;
    const refused = makeDeps();
    refused.listCandidates = async () => [{ issueId: 'PAN-200', labels: ['verifying-on-main'], updatedAt: 'u1' }];
    refused.readOpenLabels.mockResolvedValue(null);
    await run(refused);
    expect(refused.runCloseOut).not.toHaveBeenCalled();

    __resetAutoCloseOutPatrolForTests();
    const deps = makeDeps();
    deps.listCandidates = refused.listCandidates;
    await run(deps);
    expect(deps.readHolds).toHaveBeenCalledTimes(1);
    expect(deps.readMerge).toHaveBeenCalledTimes(1);
    expect(deps.writeRefusal).toHaveBeenCalledTimes(1);
    expect(deps.readOpenLabels).toHaveBeenCalledTimes(1);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });
});
