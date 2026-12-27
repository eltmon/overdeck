/**
 * PAN-7611: an issue that a merge closed, and that nobody reopened, on its way through the close-out patrol.
 * What is kept is a real file, because a restart is part of the promises.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KeptAnswers } from '../../kept-answers.js';
import type { CloseOutHold } from '../../lifecycle/close-out-holds.js';
import type { WorkflowResult } from '../../lifecycle/types.js';
import {
  AUTO_CLOSE_OUT_RETRY_MS, __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues, type AutoCloseOutDeps, type AutoCloseOutWait, type KeptCloseOut,
} from '../auto-close-out-patrol.js';
import type { ClosedTicketEntry } from '../closed-ticket-entry.js';

const MINUTE = 60_000;
const ISSUE = 'PAN-7428';
/** The merge of another ticket's pull request, which closed it. */
const MERGED_AT = Date.parse('2026-12-27T15:09:41Z');
const CLOSED = { issueId: ISSUE, labels: ['verifying-on-main'], updatedAt: 'u1', closed: { at: '2026-12-27T15:09:43Z', by: 7609 } };
const OPEN = { issueId: ISSUE, labels: ['verifying-on-main'], updatedAt: 'u2' };

let dir: string;
let now: number;
let candidates: object[];
let closedLabels: string[] | null;
let holds: CloseOutHold[];
let closeOut: Partial<WorkflowResult>;
/** GitHub has answered for the repository. */
let answered: boolean;
let auto: boolean;
/** What stands on the page, and every write of it. */
let entry: ClosedTicketEntry | null;
let writes: number;
let deps: ReturnType<typeof makeDeps>;

const missed = (...ids: string[]): Partial<WorkflowResult> => ({
  success: false, dodGate: { rows: ids.map((id) => ({ id, num: 2, title: `row ${id}`, expected: '', observed: `${id} is red`, status: 'miss' })), passed: false, misses: ids, accepted: [] },
} as unknown as Partial<WorkflowResult>);

function makeDeps() {
  return {
    readSettings: async () => ({ auto, delayMinutes: 60 }),
    listCandidates: async () => candidates,
    noteOutlook: vi.fn(),
    issuePause: () => 'unpaused' as const,
    changeMark: (candidate: { updatedAt: string }) => ({ updatedAt: candidate.updatedAt, pullRequests: ['#7609 merged u1'] }),
    kept: new KeptAnswers<KeptCloseOut>('close-out', { path: join(dir, 'kept.json'), now: () => now }),
    readMerge: vi.fn(async (): Promise<{ mergedAt: string; mergeCommit: string } | AutoCloseOutWait> => ({ mergedAt: new Date(MERGED_AT).toISOString(), mergeCommit: 'abc' })),
    resolveContext: (issueId: string) => ({ issueId, projectPath: '/repo', github: { owner: 'o', repo: 'r', number: 7428 } }),
    workspacePath: () => null,
    checkDeploy: vi.fn(async () => ({ id: 'deploy', num: 8, title: '', expected: '', observed: 'not in the build', status: 'pass' })),
    readHolds: vi.fn(async () => holds),
    writeRefusal: async () => null,
    readOpenLabels: vi.fn(async (): Promise<string[] | null> => null),
    readClosedLabels: vi.fn(async () => closedLabels),
    knowsWaiting: () => answered,
    setClosedTicketEntry: vi.fn(async (_issueId: string, next: ClosedTicketEntry | null) => { entry = next; writes += 1; return true; }),
    runCloseOut: vi.fn(async () => ({ workflow: 'close-out', issueId: ISSUE, success: true, steps: [], duration: 1, ...closeOut })),
    notifyClosed: vi.fn(async () => {}),
    announce: vi.fn(async () => 'posted' as const),
  };
}
/** One look at `minutes` after the merge. */
function look(minutes: number): Promise<string[]> {
  now = MERGED_AT + minutes * MINUTE;
  return autoCloseOutVerifiedIssues(now, deps as unknown as AutoCloseOutDeps);
}
async function restart(): Promise<void> {
  await deps.kept.flush();
  __resetAutoCloseOutPatrolForTests();
  deps = makeDeps();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'close-out-closed-'));
  now = MERGED_AT;
  candidates = [CLOSED];
  closedLabels = ['verifying-on-main', 'merged'];
  holds = [];
  closeOut = {};
  answered = true;
  auto = true;
  entry = null;
  writes = 0;
  __resetAutoCloseOutPatrolForTests();
  deps = makeDeps();
  await look(0);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('an issue that a merge closed (PAN-7611)', () => {
  it('is closed out 60 minutes after its last merge, also when the deacon restarted in between', async () => {
    await look(30);
    await restart();
    await look(50);
    await look(59);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    expect(await look(65)).toContain(`auto-close-out: closed out ${ISSUE}`);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
    expect(deps.notifyClosed).toHaveBeenCalledWith(ISSUE);
    expect([entry, writes]).toEqual([null, 0]);
    // The dashboard shows what happens next only for an open issue.
    expect(deps.noteOutlook.mock.calls.filter(([, outlook]) => outlook !== null)).toEqual([]);
  });

  it('counts from a later merge that is found right before the close-out', async () => {
    deps.readMerge.mockResolvedValue({ mergedAt: new Date(MERGED_AT + 40 * MINUTE).toISOString(), mergeCommit: 'def' });
    await look(65);
    await look(95);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    await look(101);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it('waits while its change is not live, without an entry', async () => {
    deps.checkDeploy.mockResolvedValue({ id: 'deploy', num: 8, title: '', expected: '', observed: 'not in the build', status: 'miss' });
    expect(await look(65)).toEqual([`auto-close-out: ${ISSUE} waits on DoD row 8 (deploy): not in the build`]);
    expect(deps.announce).not.toHaveBeenCalled();
    expect(writes).toBe(0);
  });

  it('is left alone, without an entry, when a person has closed it since it was listed', async () => {
    closedLabels = null;
    holds = [{ kind: 'partial', text: 'something' }];
    closeOut = missed('tests');
    expect(await look(65)).toEqual([`auto-close-out: ${ISSUE} waits: GitHub does not confirm that a merge closed it`]);
    expect(deps.readHolds).not.toHaveBeenCalled();
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    expect(writes).toBe(0);
  });

  it.each<[string, string[]]>([['lost its label', ['merged']], ['was parked', ['verifying-on-main', 'parked']]])('is left alone when it %s since it was listed', async (_, labels) => {
    closedLabels = labels;
    await look(65);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    expect(writes).toBe(0);
  });
});

describe('its entry (PAN-7611)', () => {
  const ACT = `If work is left, reopen it. If it is finished, run \`pan close ${ISSUE}\`.`;

  it('is in Needs you for a missed check, once, and says what happened and what to do', async () => {
    closeOut = missed('tests', 'main-verify');
    expect(await look(65)).toEqual([`auto-close-out: ${ISSUE}, which #7609 closed, is not finished: DoD missed main-verify (main-verify is red), tests (tests is red)`]);
    expect(entry).toEqual({
      message: `${ISSUE} was closed by the merge of #7609, but these checks did not pass: main-verify, tests. ${ACT}`,
      details: 'Row 2 (tests) row tests: tests is red\nRow 2 (main-verify) row main-verify: main-verify is red',
      needsYou: true,
    });
    expect(deps.announce).not.toHaveBeenCalled();

    await look(65 + AUTO_CLOSE_OUT_RETRY_MS / MINUTE + 1);
    await restart();
    await look(140);
    await look(170);
    expect(deps.runCloseOut).toHaveBeenCalled();
    expect(writes).toBe(1);

    closeOut = missed('tests');
    await look(201);
    expect(entry?.message).toContain('but this check did not pass: tests. If work');
    expect(writes).toBe(2);
  });

  it.each<[string, CloseOutHold[], ClosedTicketEntry | null]>([
    ['a hold that only a person can end', [{ kind: 'open-branch', text: 'the pushed branch x has commits that are not merged' }],
      { message: `${ISSUE} was closed by the merge of #7609, but the pushed branch x has commits that are not merged. ${ACT}`, needsYou: true }],
    ['work that goes on', [{ kind: 'open-pr', text: 'pull request #9 of the issue is still open' }],
      { message: `${ISSUE} was closed by the merge of #7609, but pull request #9 of the issue is still open.`, needsYou: false }],
    ['a read that failed', [{ kind: 'unreadable', text: 'offline' }], null],
  ])('of %s', async (_, found, expected) => {
    holds = found;
    await look(65);
    expect(entry).toEqual(expected);
    expect(deps.announce).not.toHaveBeenCalled();
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it('is in Needs you for a close-out that failed', async () => {
    closeOut = { success: false, steps: [{ step: 'teardown:worktree', success: false, skipped: false, error: 'worktree locked' }] };
    await look(65);
    expect(entry).toEqual({ message: `${ISSUE} was closed by the merge of #7609, but its close-out failed at teardown:worktree. ${ACT}`, details: 'worktree locked', needsYou: true });
  });

  describe('ends', () => {
    beforeEach(async () => {
      closeOut = missed('tests');
      await look(65);
      expect(entry).not.toBeNull();
    });

    it.each<[string, () => void]>([
      ['was reopened', () => { candidates = [OPEN]; }],
      ['was closed out by hand, closed by a person, or more than 7 days ago', () => { candidates = []; }],
      ['was parked', () => { candidates = [{ ...CLOSED, labels: ['verifying-on-main', 'Parked'] }]; }],
      ['is not looked at any more, because the automatic close-out is off', () => { auto = false; }],
    ])('when the issue %s, over a restart too', async (_, change) => {
      await restart();
      change();
      await look(71);
      expect(entry).toBeNull();
      await look(77);
      expect(writes).toBe(2);
    });

    it('when the issue is closed out by itself', async () => {
      closeOut = {};
      await look(96);
      expect(deps.runCloseOut).toHaveBeenCalledTimes(2);
      expect(entry).toBeNull();
    });

    it('not while GitHub has not answered for the repository, and later when the end could not be stored', async () => {
      candidates = [];
      answered = false;
      await look(71);
      expect(entry).not.toBeNull();
      answered = true;
      deps.setClosedTicketEntry.mockResolvedValueOnce(false);
      await look(77);
      expect(entry).not.toBeNull();
      await look(83);
      expect(entry).toBeNull();
    });
  });
});
