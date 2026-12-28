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
  AUTO_CLOSE_OUT_MAX_PER_PASS, AUTO_CLOSE_OUT_RETRY_MS, AUTO_CLOSE_OUT_SCAN_INTERVAL_MS, KEPT_WAIT_MAX_MS, UNKNOWN_CHANGES_WAIT_MS,
  __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues, type AutoCloseOutDeps, type KeptCloseOut,
} from '../auto-close-out-patrol.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-26T20:00:00Z');
/** Longer than the passes a first life needs. */
const DELAY_MINUTES = 180;
const LONG_AGO = new Date(START - (DELAY_MINUTES + 30) * MINUTE).toISOString();
const HELD: CloseOutHold[] = [{ kind: 'partial', text: '#1 merged without closing it' }];
const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `PAN-${from + i}`);
/** Merged so long ago that the delay is over, but something says that they are not finished. */
const held = ids(100, 11);
/** Merged just now: they wait for the delay. */
const fresh = ids(200, 11);

let dir: string;
let now: number;
let updatedAt: Map<string, string>;
/** `undefined`: no local GitHub state. `null`: it does not know the repository yet. */
let marks: 'known' | 'deferred' | null | undefined;
/** The pull requests that name an issue, as far as they are known now. */
let naming: Map<string, string[]>;
let holdsOf: (issueId: string) => CloseOutHold[];

function makeDeps() {
  return {
    readSettings: async () => ({ auto: true, delayMinutes: DELAY_MINUTES }),
    listCandidates: async () => [...held, ...fresh].map((issueId) => ({ issueId, labels: ['verifying-on-main'], updatedAt: updatedAt.get(issueId) ?? 'u1' })),
    noteOutlook: vi.fn(),
    issuePause: () => 'unpaused' as const,
    changeMark: vi.fn((candidate: { issueId: string; updatedAt?: string }) => (marks === 'known' ? { updatedAt: candidate.updatedAt!, pullRequests: naming.get(candidate.issueId) ?? [] } : marks)),
    kept: new KeptAnswers<KeptCloseOut>('close-out', { path: join(dir, 'kept.json'), now: () => now }),
    readMerge: vi.fn(async (issueId: string) => ({ mergedAt: held.includes(issueId) ? LONG_AGO : new Date(START - MINUTE).toISOString(), closedBy: 1 })),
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

/** As many passes as `issues` need, when each examines a few, and the first none that are new. */
async function runAll(deps: Deps, issues: number): Promise<void> {
  await run(deps);
  now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
  for (let left = issues; left > 0; left -= AUTO_CLOSE_OUT_MAX_PER_PASS) {
    await run(deps);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
  }
}

/** A deacon that has examined every issue once, and stopped. */
async function firstLife(): Promise<void> {
  const deps = makeDeps();
  await runAll(deps, 22);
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

  it('says in each pass how many due issues are left for the next one, and why (PAN-7465)', async () => {
    const due = ['PAN-301', 'PAN-302', 'PAN-303', 'PAN-304'];
    const closed = new Set<string>();
    const deps = makeDeps();
    deps.listCandidates = async () => due.filter((issueId) => !closed.has(issueId)).map((issueId) => ({ issueId, labels: ['verifying-on-main'], updatedAt: 'u1' }));
    deps.readMerge = vi.fn(async () => ({ mergedAt: LONG_AGO, closedBy: 1 }));
    deps.notifyClosed = vi.fn(async (issueId?: string) => { closed.add(issueId!); }) as never;
    for (const issueId of due) deps.kept.set(`merge:${issueId}`, 'merged', { merge: { mergedAt: LONG_AGO, closedBy: 1 } });

    expect(await run(deps)).toEqual(['auto-close-out: 4 due, 0 taken, 4 left for the next pass (the first pass after a start takes only what was looked at before it): PAN-301, PAN-302, PAN-303, PAN-304']);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    expect(await run(deps)).toEqual([
      ...due.slice(0, 3).map((issueId) => `auto-close-out: closed out ${issueId}`),
      'auto-close-out: 4 due, 3 taken, 1 left for the next pass (a pass takes at most 3): PAN-304',
    ]);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    expect(await run(deps)).toEqual(['auto-close-out: closed out PAN-304']);
  });

  it('says why it does not close a due issue that another pull request finished later (PAN-7465)', async () => {
    const deps = makeDeps();
    deps.listCandidates = async () => [{ issueId: 'PAN-301', labels: ['verifying-on-main'], updatedAt: 'u1' }];
    deps.kept.set('merge:PAN-301', 'merged', { merge: { mergedAt: LONG_AGO, closedBy: 1 } });
    await run(deps);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    expect(await run(deps)).toEqual([`auto-close-out: PAN-301 waits: another pull request finished it at ${new Date(START - MINUTE).toISOString()}, so its delay starts again`]);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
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

  it.each([['of its own', '#80 open u1'], ['of a member project (PAN-7441)', 'acme/api#80 open u1']])('reads an issue again when the pull request %s that was open is gone from the list', async (_, open) => {
    naming.set('PAN-104', [open, '#1 merged u1']);
    await firstLife();
    naming.set('PAN-104', ['#1 merged u1']);
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-104']);
  });

  it('does not keep that no merged pull request was found when the read failed', async () => {
    const failing = makeDeps();
    failing.readMerge.mockImplementation(async () => ({ waitingOn: 'the pull request could not be read: offline', unread: true }) as never);
    await runAll(failing, 22);
    await failing.kept.flush();
    __resetAutoCloseOutPatrolForTests();
    const deps = makeDeps();
    await runAll(deps, 22);
    expect(readIssues(deps)).toHaveLength(22);
  });

  it('reads a held issue again after 6 hours, because not every reason leaves a mark', async () => {
    await firstLife();
    now += KEPT_WAIT_MAX_MS;
    const deps = makeDeps();
    deps.listCandidates = async () => [{ issueId: 'PAN-100', labels: ['verifying-on-main'], updatedAt: 'u1' }];
    await run(deps);
    // Only its age counts against it, so not in the first pass after the start (PAN-7441).
    expect(readIssues(deps)).toEqual([]);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-100']);
  });

  it('does not keep a reason that could not be read', async () => {
    holdsOf = (issueId) => (held.includes(issueId) ? [...HELD, { kind: 'unreadable', text: 'could not read the pushed branches' }] : []);
    await firstLife();
    const deps = makeDeps();
    await runAll(deps, held.length);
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
    await runAll(deps, held.length);
    expect(readIssues(deps)).toEqual(held);
  });

  it('waits while the turn of the repository has not come, and 15 minutes after it did (PAN-7683)', async () => {
    await firstLife();
    marks = 'deferred';
    const deps = makeDeps();
    for (let minute = 0; minute < 70; minute += 1, now += MINUTE) await run(deps);
    // It is no reason to look every minute.
    expect(deps.changeMark).toHaveBeenCalledTimes(22 * 70 / 5);
    marks = null;
    for (let minute = 0; minute < 15; minute += 1, now += MINUTE) await run(deps);
    expect(readIssues(deps)).toEqual([]);
    now += UNKNOWN_CHANGES_WAIT_MS;
    await runAll(deps, held.length);
    expect(readIssues(deps)).toEqual(held);
  });

  it('reads the held ones as before without a local GitHub state', async () => {
    await firstLife();
    marks = undefined;
    const deps = makeDeps();
    await runAll(deps, held.length);
    expect(readIssues(deps)).toEqual(held);
  });

  it('examines at most 3 issues in a pass, and the others in the next ones, when all changed (PAN-7441)', async () => {
    await firstLife();
    const ten = held.slice(0, 10);
    for (const issueId of ten) updatedAt.set(issueId, 'u2');
    const deps = makeDeps();
    const counts: number[] = [];
    for (let pass = 0; pass < 5; pass += 1) {
      const before = readIssues(deps).length;
      await run(deps);
      counts.push(readIssues(deps).length - before);
      now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    }
    expect(counts).toEqual([3, 3, 3, 1, 0]);
    expect(readIssues(deps)).toEqual(ten);
  });

  it('examines every issue in turn, also when nothing can be kept and the first ones are due again (PAN-7441)', async () => {
    marks = undefined;
    const many = ids(300, 25);
    const deps = makeDeps();
    deps.listCandidates = async () => many.map((issueId) => ({ issueId, labels: ['verifying-on-main'], updatedAt: 'u1' }));
    deps.readMerge.mockImplementation(async () => ({ mergedAt: LONG_AGO, closedBy: 1 }));
    deps.readHolds.mockImplementation(async () => HELD);
    await runAll(deps, 27);
    expect(readIssues(deps)).toEqual(many);
  });

  it('leaves what an earlier life did not get to for the second pass, and examines what changed in the first (PAN-7441)', async () => {
    const short = makeDeps();
    await run(short);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    await run(short);
    expect(readIssues(short)).toEqual(held.slice(0, 3));
    await short.kept.flush();
    __resetAutoCloseOutPatrolForTests();
    updatedAt.set('PAN-101', 'u2');
    const deps = makeDeps();
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-101']);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    await run(deps);
    expect(readIssues(deps)).toEqual(['PAN-101', ...held.slice(3, 6)]);
  });

  describe('a missed Definition of Done (PAN-7441)', () => {
    const missed = async (ctx: { issueId: string }) => ({
      workflow: 'close-out', issueId: ctx.issueId, success: false, duration: 1, steps: [],
      dodGate: { rows: [{ id: 'main-verify', num: 6, title: 'main', status: 'miss', expected: '', observed: 'main CI red' }], passed: false, misses: ['main-verify'], accepted: [] },
    });
    const one = async () => [{ issueId: 'PAN-300', labels: ['verifying-on-main'], updatedAt: updatedAt.get('PAN-300') ?? 'u1' }];
    const deps = (runCloseOut: unknown = missed) => {
      const made = makeDeps();
      made.listCandidates = one;
      made.readMerge.mockImplementation(async () => ({ mergedAt: LONG_AGO, closedBy: 1 }));
      made.runCloseOut.mockImplementation(runCloseOut as never);
      return made;
    };
    /** A life that tried it once, in its second pass, because it is new. */
    const tried = async (): Promise<Deps> => {
      const made = deps();
      await run(made);
      now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
      await run(made);
      expect(made.runCloseOut).toHaveBeenCalledTimes(1);
      return made;
    };
    const restart = async (last: Deps) => {
      await last.kept.flush();
      __resetAutoCloseOutPatrolForTests();
    };

    it('is kept over a restart until its next try is due, and tried again then', async () => {
      const before = await tried();
      await restart(before);
      now += 10 * MINUTE;
      const after = deps();
      expect(await run(after)).toEqual(['auto-close-out: PAN-300 stays open, DoD missed main-verify (main CI red)']);
      // The dashboard still says what holds it, although nobody looks at the issue now (PAN-7452).
      expect(after.noteOutlook.mock.calls).toEqual([['PAN-300', { status: 'held', reason: 'a last check did not pass', details: 'Row 6 (main-verify) main: main CI red', needsYou: true }]]);
      now += 15 * MINUTE;
      await run(after);
      expect(readIssues(after)).toEqual([]);
      now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
      await run(after);
      expect(after.runCloseOut).toHaveBeenCalledTimes(1);
    });

    it('is not tried in the first pass after a long stop, but in the second', async () => {
      const before = await tried();
      await restart(before);
      now += 8 * 60 * MINUTE;
      const after = deps();
      await run(after);
      expect(readIssues(after)).toEqual([]);
      now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
      await run(after);
      expect(after.runCloseOut).toHaveBeenCalledTimes(1);
    });

    it('is tried at once when the issue changed, and a close-out that failed otherwise is not kept', async () => {
      const before = await tried();
      await restart(before);
      updatedAt.set('PAN-300', 'u2');
      const failing = deps(async (ctx: { issueId: string }) => ({ workflow: 'close-out', issueId: ctx.issueId, success: false, duration: 1, steps: [{ step: 'teardown', success: false, skipped: false }] }));
      await run(failing);
      expect(failing.runCloseOut).toHaveBeenCalledTimes(1);
      await restart(failing);
      const after = deps();
      await run(after);
      expect(after.runCloseOut).toHaveBeenCalledTimes(1);
    });
  });

  it('asks GitHub right before it closes one, and leaves it open without its word', async () => {
    await firstLife();
    now += (DELAY_MINUTES + 1) * MINUTE;
    const refused = makeDeps();
    refused.listCandidates = async () => [{ issueId: 'PAN-200', labels: ['verifying-on-main'], updatedAt: 'u1' }];
    refused.readOpenLabels.mockResolvedValue(null);
    await run(refused);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    await run(refused);
    expect(refused.readOpenLabels).toHaveBeenCalledTimes(1);
    expect(refused.runCloseOut).not.toHaveBeenCalled();

    __resetAutoCloseOutPatrolForTests();
    const deps = makeDeps();
    deps.listCandidates = refused.listCandidates;
    await run(deps);
    now += AUTO_CLOSE_OUT_SCAN_INTERVAL_MS;
    await run(deps);
    expect(deps.readHolds).toHaveBeenCalledTimes(1);
    expect(deps.readMerge).toHaveBeenCalledTimes(1);
    expect(deps.writeRefusal).toHaveBeenCalledTimes(1);
    expect(deps.readOpenLabels).toHaveBeenCalledTimes(1);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });
});
