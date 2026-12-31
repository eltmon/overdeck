/**
 * PAN-4547: the automatic close-out patrol.
 *
 * Every read and write is injected except the pipeline journal, which is real
 * (in a temp workspace) because it carries the delay anchor across deacon
 * restarts. The clock is faked: each pass reads `Date.now()`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';
import { setGitHubBudgetDoor, type BudgetDoor } from '../../github-quota/budget.js';
import { resetFirstStartForTests } from '../../github-quota/first-start.js';
import type { DodRowResult } from '../../lifecycle/dod.js';
import type { LifecycleContext, WorkflowResult } from '../../lifecycle/types.js';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
const world = vi.hoisted(() => ({ resting: [] as string[], listed: [] as object[], asked: [] as object[][] }));
vi.mock('../../projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects.js')>();
  return { ...actual, resolveProjectFromIssueSync: (issueId: string) => (world.resting.includes(issueId) ? { projectKey: 'resting', projectName: 'Resting', projectPath: '/resting' } : actual.resolveProjectFromIssueSync(issueId)) };
});
vi.mock('../verifying-on-main-listing.js', () => ({ listVerifyingOnMainIssues: async (_now: number, { repos }: { repos: () => object[] }) => { world.asked.push(repos()); return world.listed; }, knowsWaitingIssues: () => true }));
vi.mock('../closed-by-reference.js', async (importOriginal) => ({ ...(await importOriginal<object>()), listClosedByReferenceIssues: async (_now: number, { repos }: { repos: () => object[] }) => { world.asked.push(repos()); return []; } }));
vi.mock('../../lifecycle/close-out-gate.js', async (importOriginal) => ({ ...(await importOriginal<object>()), oneQuestionAnswers: () => true }));
vi.mock('../../tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tracker-utils.js')>();
  return { ...actual, parseGitHubRepos: () => [{ owner: 'o', repo: 'r', prefix: 'PAN' }], resolveGitHubIssue: (issueId: string) => (world.resting.includes(issueId) ? { isGitHub: true, owner: 'o', repo: 'r', number: 9001 } : actual.resolveGitHubIssue(issueId)) };
});

/** What `readCloseOutSettings` returns for `close_out.auto_delay_minutes` (PAN-6809). */
let rawDelay: unknown = 60;
vi.mock('../close-out-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../close-out-settings.js')>()),
  readCloseOutSettings: vi.fn(async () => ({
    remove_workspace: { value: true, source: 'default' },
    delete_feature_branch: { value: false, source: 'default' },
    auto: { value: true, source: 'default' },
    auto_delay_minutes: { value: rawDelay, source: 'cloister.toml' },
  })),
}));

const { NOTHING_RESTS, setResting } = await import('../../projects/resting.js');
const { KeptAnswers } = await import('../../kept-answers.js');
const { readPipelineJournal } = await import('../pipeline-journal.js');
const { productionAutoCloseOutDeps } = await import('../auto-close-out-deps.js');
const {
  AUTO_CLOSE_OUT_MAX_PER_PASS,
  AUTO_CLOSE_OUT_RETRY_MS,
  AUTO_CLOSE_OUT_SCAN_INTERVAL_MS,
  CLOSE_OUT_HOLD_REPOST_MS,
  __resetAutoCloseOutPatrolForTests,
  autoCloseOutVerifiedIssues,
} = await import('../auto-close-out-patrol.js');
type AutoCloseOutDeps = import('../auto-close-out-patrol.js').AutoCloseOutDeps;
type CloseOutOutlook = import('../close-out-outlook.js').CloseOutOutlook;

const MINUTE = 60_000;
const MERGED_AT = Date.parse('2026-12-19T10:00:00.000Z');
const MERGE_COMMIT = 'abc1234def5678';
const ISSUE = 'PAN-9001';

function row(id: DodRowResult['id'], num: DodRowResult['num'], status: DodRowResult['status'], observed: string): DodRowResult {
  return { id, num, title: `row ${id}`, expected: `expected ${id}`, observed, status };
}

function passedCloseOut(issueId: string): WorkflowResult {
  return {
    workflow: 'close-out',
    issueId,
    success: true,
    steps: [{ step: 'close:issue', success: true, skipped: false }],
    duration: 1,
    dodGate: { rows: [row('review', 1, 'pass', 'approved')], passed: true, misses: [], accepted: [] },
  };
}

function missedCloseOut(issueId: string, missed: DodRowResult): WorkflowResult {
  return {
    workflow: 'close-out',
    issueId,
    success: false,
    steps: [
      { step: `dod:${missed.id}`, success: false, skipped: false, error: missed.observed },
      { step: 'close-out:dod-gate', success: false, skipped: false, error: 'Definition-of-Done gate blocked close-out' },
    ],
    duration: 1,
    dodGate: {
      rows: [row('review', 1, 'pass', 'approved'), missed],
      passed: false,
      misses: [missed.id],
      accepted: [],
    },
  };
}

let workspace: string;
let posted: Map<string, { message: string; details?: string }>;
/** Every outlook the patrol noted, in order (PAN-7452). */
let noted: Array<CloseOutOutlook | null>;

function makeDeps(overrides: Partial<AutoCloseOutDeps> = {}): AutoCloseOutDeps & {
  runCloseOut: ReturnType<typeof vi.fn>;
  notifyClosed: ReturnType<typeof vi.fn>;
  checkDeploy: ReturnType<typeof vi.fn>;
  listCandidates: ReturnType<typeof vi.fn>;
} {
  const deps = {
    readSettings: vi.fn(async () => ({ auto: true, delayMinutes: 60 })),
    listCandidates: vi.fn(async () => [{ issueId: ISSUE, labels: ['verifying-on-main'] }]),
    noteOutlook: vi.fn((_issueId: string, outlook: CloseOutOutlook | null) => { noted.push(outlook); }),
    issuePause: vi.fn(() => 'unpaused' as const),
    readMerge: vi.fn(async () => ({ mergedAt: new Date(MERGED_AT).toISOString(), mergeCommit: MERGE_COMMIT })),
    resolveContext: vi.fn((issueId: string): LifecycleContext => ({
      issueId,
      projectPath: '/repo',
      github: { owner: 'eltmon', repo: 'overdeck', number: 9001 },
    })),
    workspacePath: vi.fn(() => workspace),
    checkDeploy: vi.fn(async () => row('deploy', 8, 'pass', `build contains merge ${MERGE_COMMIT.slice(0, 8)}`)),
    readHolds: vi.fn(async () => []),
    writeRefusal: vi.fn(async (): Promise<string | null> => null),
    readOpenLabels: vi.fn(async (): Promise<string[] | null> => ['verifying-on-main']),
    runCloseOut: vi.fn(async (ctx: LifecycleContext) => passedCloseOut(ctx.issueId)),
    notifyClosed: vi.fn(async () => {}),
    // emitOnce's contract: one post per id, ever.
    announce: vi.fn(async (id: string, entry: { message: string; details?: string }) => {
      if (posted.has(id)) return 'duplicate' as const;
      posted.set(id, { message: entry.message, details: entry.details });
      return 'posted' as const;
    }),
    ...overrides,
  };
  return deps as never;
}

/** One pass at the faked current time. */
function pass(deps: AutoCloseOutDeps): Promise<string[]> {
  return autoCloseOutVerifiedIssues(Date.now(), deps);
}

/** Move the faked clock to `minutes` after the merge. */
function at(minutes: number): void {
  vi.setSystemTime(MERGED_AT + minutes * MINUTE);
}

beforeEach(() => {
  vi.useFakeTimers();
  workspace = mkdtempSync(join(tmpdir(), 'auto-close-out-'));
  posted = new Map();
  noted = [];
  rawDelay = 60;
  __resetAutoCloseOutPatrolForTests();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

describe('autoCloseOutVerifiedIssues (PAN-4547)', () => {
  it('lists nothing in the first start of a home that knows nothing, and runs after 5 minutes at the latest (PAN-7499)', async () => {
    const deps = makeDeps();
    vi.stubEnv('OVERDECK_HOME', workspace);
    setGitHubBudgetDoor({} as BudgetDoor);
    resetFirstStartForTests();
    at(10);
    expect(await pass(deps)).toEqual([]);
    at(14);
    await pass(deps);
    expect(deps.listCandidates).not.toHaveBeenCalled();
    at(15);
    expect(await pass(deps)).toHaveLength(1);
    setGitHubBudgetDoor(null);
    resetFirstStartForTests();
    vi.unstubAllEnvs();
  });

  it('closes a verifying-on-main issue whose DoD passes once the delay has passed since its deploy, with no override', async () => {
    const deps = makeDeps();

    // The first scan after the merge sees the live build contain it: the delay clock starts here.
    at(10);
    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} live build contains its merge; closing after 60 min`]);
    expect(deps.checkDeploy).toHaveBeenCalledTimes(1);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    const observed = readPipelineJournal(workspace).filter((entry) => entry.type === 'close-out.deploy-observed');
    expect(observed).toHaveLength(1);
    expect(observed[0].data).toEqual({ mergeCommit: MERGE_COMMIT });

    at(65);
    await pass(deps);
    expect(deps.runCloseOut).not.toHaveBeenCalled();

    at(71);
    const actions = await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
    const [ctx] = deps.runCloseOut.mock.calls[0] as [LifecycleContext];
    expect(ctx).toMatchObject({ issueId: ISSUE, auto: true });
    expect(deps.notifyClosed).toHaveBeenCalledWith(ISSUE);
    expect(actions).toContain(`auto-close-out: closed out ${ISSUE}`);
    expect(deps.checkDeploy).toHaveBeenCalledTimes(1); // the journal entry answers later scans
    expect(deps.readMerge).toHaveBeenCalledTimes(2); // once per issue, and once more just before close-out
    expect(posted.size).toBe(0);
  });

  it('fails closed when close_out.auto_delay_minutes is not a number', async () => {
    const deps = makeDeps({ readSettings: vi.fn(async () => ({ auto: true, delayMinutes: Number.NaN })) });
    at(24 * 60);

    expect(await pass(deps)).toEqual([]);
    expect(deps.listCandidates).not.toHaveBeenCalled();
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it.each([false, '', '60', true])(
    'fails closed when cloister.toml holds auto_delay_minutes = %j, read through the production settings reader',
    async (value) => {
      rawDelay = value;
      const deps = makeDeps({ readSettings: productionAutoCloseOutDeps().readSettings });
      at(24 * 60);

      expect(await pass(deps)).toEqual([]);
      expect(deps.listCandidates).not.toHaveBeenCalled();
      expect(deps.runCloseOut).not.toHaveBeenCalled();
    },
  );

  it('accepts a numeric 0 delay from the production settings reader', async () => {
    rawDelay = 0;
    const deps = makeDeps({ readSettings: productionAutoCloseOutDeps().readSettings });
    at(10);

    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it('does not close out an issue the operator paused while the merge and deploy reads ran', async () => {
    const issuePause = vi.fn<AutoCloseOutDeps['issuePause']>()
      .mockReturnValueOnce('unpaused')
      .mockReturnValue('paused');
    const deps = makeDeps({ issuePause });
    at(10);
    await pass(deps); // deploy observed at merge + 10
    issuePause.mockReset().mockReturnValueOnce('unpaused').mockReturnValue('paused');

    at(75);
    expect(await pass(deps)).toEqual([]);
    expect(issuePause).toHaveBeenCalledTimes(2);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it('treats a pause that closeOut sees after its gate as a hold: no failure entry and no back-off', async () => {
    const held: WorkflowResult = {
      workflow: 'close-out',
      issueId: ISSUE,
      success: false,
      steps: [{ step: 'close-out:operator-hold', success: false, skipped: false, error: 'Stopped — the operator paused this issue' }],
      duration: 1,
    };
    const deps = makeDeps({ runCloseOut: vi.fn(async () => held) });
    at(10);
    await pass(deps); // deploy observed at merge + 10

    at(75);
    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} held, the operator paused it during close-out`]);
    expect(deps.announce).not.toHaveBeenCalled();

    // No 30-minute back-off: the next scan tries again.
    at(75 + AUTO_CLOSE_OUT_SCAN_INTERVAL_MS / MINUTE);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(2);
  });

  it('looks again after 30 minutes, without a failure entry, when the last look found a change (PAN-7465)', async () => {
    const changed: WorkflowResult = {
      workflow: 'close-out', issueId: ISSUE, success: false, duration: 1,
      steps: [{ step: 'close-out:last-look', success: false, skipped: false, error: 'Stopped before any cleanup: the pushed branch feature/pan-9001 got new commits' }],
    };
    const deps = makeDeps({ runCloseOut: vi.fn(async () => changed) });
    at(10);
    await pass(deps); // deploy observed at merge + 10

    at(75);
    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} waits: Stopped before any cleanup: the pushed branch feature/pan-9001 got new commits`]);
    expect(deps.announce).not.toHaveBeenCalled();
    expect(noted.at(-1)).toBeNull();

    at(75 + AUTO_CLOSE_OUT_RETRY_MS / MINUTE - 5);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
    // The pull request that finishes the issue may be another one now, so its merge is read again.
    const reads = vi.mocked(deps.readMerge).mock.calls.length;
    at(75 + AUTO_CLOSE_OUT_RETRY_MS / MINUTE + 1);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.readMerge).mock.calls.length).toBe(reads + 2);
  });

  it('keeps the delay anchored to the first deploy observation across a deacon restart', async () => {
    const deps = makeDeps();
    at(60);
    await pass(deps); // deploy observed and journaled at merge + 60

    // A pan reload restarts the deacon child: every in-memory map is gone.
    __resetAutoCloseOutPatrolForTests();
    at(121);
    await pass(deps);

    expect(deps.checkDeploy).toHaveBeenCalledTimes(1);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it('anchors on the merge time when the deploy row does not apply to the project', async () => {
    const deps = makeDeps({
      checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'live dashboard serves another repo')),
    });
    at(30);
    await pass(deps);
    expect(deps.runCloseOut).not.toHaveBeenCalled();

    at(61);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
    expect(readPipelineJournal(workspace)).toEqual([]);
  });

  it('leaves the issue open and posts one activity entry naming the missed DoD row', async () => {
    const missed = row('main-verify', 6, 'miss', 'main CI red on the merge commit');
    const deps = makeDeps({
      checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')),
      runCloseOut: vi.fn(async (ctx: LifecycleContext) => missedCloseOut(ctx.issueId, missed)),
    });

    at(61);
    const actions = await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
    expect(deps.notifyClosed).not.toHaveBeenCalled();
    expect(actions).toEqual([`auto-close-out: ${ISSUE} stays open, DoD missed main-verify (main CI red on the merge commit)`]);

    // Backed off: the next scan does not re-run the gate.
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_SCAN_INTERVAL_MS);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);

    // After the back-off it runs again, misses the same row, and posts nothing new.
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_RETRY_MS);
    expect(await pass(deps)).toEqual([]); // and logs nothing new
    expect(deps.runCloseOut).toHaveBeenCalledTimes(2);

    expect([...posted.entries()]).toEqual([[
      `auto-close-out-miss:${ISSUE}:main-verify`,
      {
        message: `Automatic close-out held ${ISSUE}: Definition-of-Done row missed: main-verify (main CI red on the merge commit)`,
        details: 'Row 6 (main-verify) row main-verify: main CI red on the merge commit',
      },
    ]]);
  });

  it('does nothing when close_out.auto is false', async () => {
    const deps = makeDeps({ readSettings: vi.fn(async () => ({ auto: false, delayMinutes: 60 })) });
    at(24 * 60);

    expect(await pass(deps)).toEqual([]);
    expect(deps.listCandidates).not.toHaveBeenCalled();
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it('reads close_out.auto on every scan, so turning it on takes effect without a restart', async () => {
    let auto = false;
    const deps = makeDeps({ readSettings: vi.fn(async () => ({ auto, delayMinutes: 0 })) });
    at(5);
    await pass(deps);
    expect(deps.runCloseOut).not.toHaveBeenCalled();

    auto = true;
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_SCAN_INTERVAL_MS);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the parked label', { listCandidates: vi.fn(async () => [{ issueId: ISSUE, labels: ['verifying-on-main', 'Parked'] }]) }],
    ['an operator pause', { issuePause: vi.fn(() => 'paused' as const) }],
    ['an unreadable pause', { issuePause: vi.fn(() => 'unknown' as const) }],
  ])('never closes an issue held by %s', async (_hold, overrides) => {
    const deps = makeDeps(overrides as Partial<AutoCloseOutDeps>);
    at(24 * 60);

    await pass(deps);
    expect(deps.checkDeploy).not.toHaveBeenCalled();
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it('waits for a merge that is not live yet, and says so once when the delay has passed', async () => {
    const notLive = row('deploy', 8, 'miss', 'build commit 11111111 does not contain merge abc1234d');
    const checkDeploy = vi.fn(async () => notLive);
    const deps = makeDeps({ checkDeploy });

    // Not live 30 minutes after the merge: still inside the delay, so it is logged but not posted.
    at(30);
    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} waits on DoD row 8 (deploy): build commit 11111111 does not contain merge abc1234d`]);
    expect(checkDeploy).toHaveBeenCalledTimes(1);
    expect(posted.size).toBe(0);

    at(61);
    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} stays open, DoD missed deploy (build commit 11111111 does not contain merge abc1234d)`]);
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_SCAN_INTERVAL_MS);
    expect(await pass(deps)).toEqual([]);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    expect(posted.size).toBe(1);

    // The deploy lands: the clock starts then, not at the merge.
    checkDeploy.mockResolvedValue(row('deploy', 8, 'pass', 'build contains merge'));
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_SCAN_INTERVAL_MS);
    await pass(deps);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60 * MINUTE);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it('logs the row an unmerged issue waits on, once per change', async () => {
    const readMerge = vi.fn(async () => ({ waitingOn: '1 of 3 member PRs merged' }) as Awaited<ReturnType<AutoCloseOutDeps['readMerge']>>);
    const deps = makeDeps({ readMerge });
    at(24 * 60);

    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} waits on DoD row 4 (merged): 1 of 3 member PRs merged`]);
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_RETRY_MS);
    expect(await pass(deps)).toEqual([]);
    expect(readMerge).toHaveBeenCalledTimes(2);

    readMerge.mockResolvedValue({ waitingOn: '2 of 3 member PRs merged' });
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_RETRY_MS);
    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} waits on DoD row 4 (merged): 2 of 3 member PRs merged`]);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it('logs why an issue without a resolvable project waits', async () => {
    const deps = makeDeps({ resolveContext: vi.fn(() => null) });
    at(24 * 60);

    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} waits: no registered GitHub project owns it`]);
  });

  it('runs at most AUTO_CLOSE_OUT_MAX_PER_PASS close-outs in one pass', async () => {
    const issues = Array.from({ length: AUTO_CLOSE_OUT_MAX_PER_PASS + 2 }, (_, index) => ({
      issueId: `PAN-${9100 + index}`,
      labels: ['verifying-on-main'],
    }));
    const closed = new Set<string>();
    const deps = makeDeps({
      // A closed issue loses its verifying-on-main label, so it drops out of the listing.
      listCandidates: vi.fn(async () => issues.filter((issue) => !closed.has(issue.issueId))),
      checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')),
      runCloseOut: vi.fn(async (ctx: LifecycleContext) => {
        closed.add(ctx.issueId);
        return passedCloseOut(ctx.issueId);
      }),
    });
    at(61);

    // Without a kept merge the other two are not known to be due, so they are read in the next pass.
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(AUTO_CLOSE_OUT_MAX_PER_PASS);
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_SCAN_INTERVAL_MS);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(issues.length);
  });

  it('scans at most once per AUTO_CLOSE_OUT_SCAN_INTERVAL_MS', async () => {
    const deps = makeDeps();
    at(0);
    await pass(deps);
    vi.advanceTimersByTime(MINUTE);
    await pass(deps);
    expect(deps.listCandidates).toHaveBeenCalledTimes(1);
  });

  it('announces a close-out that fails after the gate and backs off', async () => {
    const deps = makeDeps({
      checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')),
      runCloseOut: vi.fn(async (ctx: LifecycleContext): Promise<WorkflowResult> => ({
        workflow: 'close-out',
        issueId: ctx.issueId,
        success: false,
        steps: [{ step: 'teardown:worktree', success: false, skipped: false, error: 'worktree locked' }],
        duration: 1,
        dodGate: { rows: [row('review', 1, 'pass', 'approved')], passed: true, misses: [], accepted: [] },
      })),
    });
    at(61);

    expect(await pass(deps)).toEqual([`auto-close-out: ${ISSUE} close-out failed at teardown:worktree: worktree locked`]);
    expect(posted.get(`auto-close-out-failed:${ISSUE}:teardown:worktree`)).toEqual({
      message: `Automatic close-out of ${ISSUE} failed at teardown:worktree`,
      details: 'worktree locked',
    });
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_SCAN_INTERVAL_MS);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it('starts the delay again when a later pull request finished the issue (PAN-7259)', async () => {
    const readMerge = vi.fn(async () => ({ mergedAt: new Date(MERGED_AT).toISOString() }));
    const deps = makeDeps({ readMerge, checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')) });
    at(10);
    await pass(deps);
    readMerge.mockResolvedValue({ mergedAt: new Date(MERGED_AT + 60 * MINUTE).toISOString() });
    at(61);
    await pass(deps);
    at(100);
    await pass(deps);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    at(121);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['is closed, or GitHub gives no answer', null],
    ['was parked meanwhile', ['verifying-on-main', 'Parked']],
    ['lost its label', ['in-progress']],
  ])('does not close out from an old list an issue that %s (PAN-7396)', async (_name, labels) => {
    const readOpenLabels = vi.fn(async (): Promise<string[] | null> => labels);
    const deps = makeDeps({ readOpenLabels, checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')) });
    await autoCloseOutVerifiedIssues(MERGED_AT + 61 * MINUTE, deps);
    expect(readOpenLabels).toHaveBeenCalledWith(ISSUE);
    expect(deps.runCloseOut).not.toHaveBeenCalled();

    readOpenLabels.mockResolvedValue(['verifying-on-main']);
    await autoCloseOutVerifiedIssues(MERGED_AT + 61 * MINUTE + AUTO_CLOSE_OUT_RETRY_MS, deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it.each(['epic', 'planned', 'in-progress'])('does not close an issue found by reference that became %s since (PAN-7396)', async (label) => {
    const deps = makeDeps({
      listCandidates: vi.fn(async () => [{ issueId: ISSUE, labels: ['performance'] }]),
      readOpenLabels: vi.fn(async () => ['performance', label]),
      checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')),
    });
    await autoCloseOutVerifiedIssues(MERGED_AT + 61 * MINUTE, deps);
    expect(deps.readOpenLabels).toHaveBeenCalled();
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it('leaves an issue alone whose GitHub number is not known to be it, and closes it once that is settled (PAN-7293)', async () => {
    const writeRefusal = vi.fn(async (): Promise<string | null> => 'acme/app#1 is a pull request');
    const deps = makeDeps({ writeRefusal, checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')) });
    at(61);
    await pass(deps);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
    expect(deps.notifyClosed).not.toHaveBeenCalled();
    writeRefusal.mockResolvedValue(null);
    at(200);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
  });

  it('posts why an issue is held when the reasons change, also back, and again before the entry expires (PAN-7259)', async () => {
    const part = { kind: 'partial' as const, text: '#7 merged without closing it' };
    const open = { kind: 'open-pr' as const, text: 'pull request #8 of the issue is still open' };
    const readHolds = vi.fn(async () => [part] as Awaited<ReturnType<AutoCloseOutDeps['readHolds']>>);
    const deps = makeDeps({ readHolds, checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')) });
    const messages = () => [...posted.values()].map(({ message }) => message.replace(/^.* open: /, ''));

    at(61);
    await pass(deps);
    at(95);
    await pass(deps);
    expect(messages()).toEqual([part.text]);
    __resetAutoCloseOutPatrolForTests(); // a deacon restart
    at(130);
    await pass(deps);
    expect(messages()).toEqual([part.text]);

    readHolds.mockResolvedValue([part, open]);
    at(165);
    await pass(deps);
    readHolds.mockResolvedValue([part]);
    at(200);
    await pass(deps);
    expect(messages()).toEqual([part.text, `${part.text}; ${open.text}`, part.text]);

    vi.advanceTimersByTime(CLOSE_OUT_HOLD_REPOST_MS);
    await pass(deps);
    expect(messages()).toHaveLength(4);

    // A restart in between: the entry is there already, and a change after it is still posted.
    __resetAutoCloseOutPatrolForTests();
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_RETRY_MS);
    await pass(deps);
    readHolds.mockResolvedValue([open]);
    vi.advanceTimersByTime(AUTO_CLOSE_OUT_RETRY_MS);
    await pass(deps);
    expect(messages().slice(4)).toEqual([open.text]);
    expect(deps.runCloseOut).not.toHaveBeenCalled();
  });

  it('closes an issue that another issue\'s pull request closes, counting the delay from that merge (PAN-7265)', async () => {
    const readMerge = vi.fn(async () => ({ mergedAt: new Date(MERGED_AT).toISOString(), mergeCommit: MERGE_COMMIT, closedBy: 7230 }));
    const checkDeploy = vi.fn(async () => row('deploy', 8, 'miss', 'build does not contain the merge'));
    const deps = makeDeps({ readMerge, checkDeploy, workspacePath: vi.fn(() => null) });
    at(61);
    await pass(deps);
    expect(deps.runCloseOut).not.toHaveBeenCalled();

    // Live now. The issue has no journal, so a deacon restart must not start the delay again.
    checkDeploy.mockResolvedValue(row('deploy', 8, 'pass', 'build contains the merge'));
    __resetAutoCloseOutPatrolForTests();
    at(70);
    await pass(deps);
    expect(deps.runCloseOut).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ issueId: ISSUE, auto: true, closedBy: 7230 }));
  });

  it('tries a hold reason again when it could not be posted (PAN-7265)', async () => {
    const announce = vi.fn(async () => 'failed' as 'failed' | 'posted');
    const deps = makeDeps({
      announce, checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')),
      readHolds: vi.fn(async () => [{ kind: 'partial' as const, text: '#7 merged without closing it' }]),
    });
    at(61);
    await pass(deps);
    announce.mockResolvedValue('posted');
    at(95);
    await pass(deps);
    at(130);
    await pass(deps);
    expect(announce).toHaveBeenCalledTimes(2);
  });
});

describe('the outlook of a waiting issue (PAN-7452)', () => {
  const LIVE = { checkDeploy: vi.fn(async () => row('deploy', 8, 'skip', 'not this project')) };
  const held = (reason: string, details: string, needsYou: boolean): CloseOutOutlook => ({ status: 'held', reason, details, needsYou });
  const failedAt = (step: string, error?: string): WorkflowResult => ({
    workflow: 'close-out', issueId: ISSUE, success: false, steps: [{ step, success: false, skipped: false, error }], duration: 1,
  });
  const PAUSED = held('its agent is paused', 'The agent of the issue is paused.', false);
  const part = { kind: 'partial' as const, text: '#7 merged without closing it' };
  const PART: CloseOutOutlook = { ...held(
    'no merged pull request finishes it',
    '#7 merged without closing it. The issue closes by itself after a pull request that says "Closes #9001" merges and nothing else of it is open. If it is finished already, run `pan close PAN-9001`.',
    true,
  ), unfinished: true } as CloseOutOutlook;

  it.each<[string, Partial<AutoCloseOutDeps>, Array<CloseOutOutlook | null>]>([
    ['parked', { listCandidates: async () => [{ issueId: ISSUE, labels: ['verifying-on-main', 'Parked'] }] }, [held('it is parked', 'The issue has the label "parked".', false)]],
    ['paused', { issuePause: () => 'paused' }, [PAUSED]],
    ['paused, or not: the pause cannot be read', { issuePause: () => 'unknown' }, [null]],
    ['paused just before its close-out', { issuePause: vi.fn<AutoCloseOutDeps['issuePause']>().mockReturnValueOnce('unpaused').mockReturnValue('paused') }, [PAUSED]],
    ['paused during its close-out', { runCloseOut: async () => failedAt('close-out:operator-hold') }, [PAUSED]],
    ['of no project', { resolveContext: () => null }, [null]],
    ['not merged everywhere', { readMerge: async () => ({ waitingOn: 'PR #8 is not merged' }) }, [held('not every pull request of it is merged', 'PR #8 is not merged', false)]],
    ['not readable: its merge', { readMerge: async () => ({ waitingOn: 'offline', unread: true }) }, []],
    ['not live', { checkDeploy: async () => row('deploy', 8, 'miss', 'build 1111 does not contain the merge') }, [{ status: 'not-live', details: 'build 1111 does not contain the merge' }]],
    ['held', { readHolds: async () => [part] }, [PART]],
    ['held, and a read failed', { readHolds: async () => [part, { kind: 'unreadable', text: 'offline' }] }, [{ ...PART, needsYou: false } as CloseOutOutlook]],
    ['not readable: its holds', { readHolds: async () => [{ kind: 'unreadable', text: 'offline' }] }, []],
    ['perhaps not this ticket', { writeRefusal: async () => 'acme/app#1 is a pull request' }, [held('the GitHub issue may not be this ticket', 'acme/app#1 is a pull request', true)]],
    ['relabelled meanwhile', { readOpenLabels: async () => ['in-progress'] }, [null]],
    ['not confirmed as open', { readOpenLabels: async () => null }, []],
    ['short of a last check', { runCloseOut: async () => missedCloseOut(ISSUE, row('main-verify', 6, 'miss', 'main CI red')) }, [held('a last check did not pass', 'Row 6 (main-verify) row main-verify: main CI red', true)]],
    ['not closed by a failed step', { runCloseOut: async () => failedAt('teardown:worktree', 'worktree locked') }, [held('the close-out failed', 'teardown:worktree: worktree locked', true)]],
    ['closed', {}, [null]],
    ['in error', { readHolds: async () => { throw new Error('boom'); } }, []],
  ])('of an issue that is %s', async (_name, overrides, expected) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    at(61);
    await pass(makeDeps({ ...LIVE, ...overrides }));
    vi.mocked(console.warn).mockRestore();
    expect(noted).toEqual(expected);
  });

  it('gives the start of the delay while it runs, and nothing in a back-off', async () => {
    const deps = makeDeps({ readHolds: vi.fn(async () => [part]) });
    at(10);
    await pass(deps);
    at(40);
    await pass(deps);
    const since = new Date(MERGED_AT + 10 * MINUTE).toISOString();
    expect(noted).toEqual([{ status: 'scheduled', since }, { status: 'scheduled', since }]);
    at(75);
    await pass(deps);
    at(81);
    await pass(deps);
    expect(noted.slice(2)).toEqual([PART]);
  });

  it('never shows a held issue as closing when it is read again', async () => {
    const deps = makeDeps({ readHolds: vi.fn(async () => [part]) });
    at(10);
    await pass(deps);
    noted = [];
    for (const minute of [75, 110, 145]) {
      at(minute);
      await pass(deps);
    }
    expect(deps.readHolds).toHaveBeenCalledTimes(3);
    expect(noted).toEqual([PART, PART, PART]);
  });
});

describe('a project that rests (PAN-7684)', () => {
  afterEach(() => {
    setResting(NOTHING_RESTS, 0);
    Object.assign(world, { resting: [], listed: [] });
  });

  it("a sleeping project's entry stays, and goes on after waking", async () => {
    world.resting = [ISSUE];
    world.listed = [{ issueId: ISSUE, labels: ['verifying-on-main'], updatedAt: 'u1', closed: { at: new Date(MERGED_AT).toISOString(), by: 7 } }];
    const { listCandidates, knowsWaiting } = productionAutoCloseOutDeps();
    let missed = true;
    const setClosedTicketEntry = vi.fn(async (_issueId: string, _entry: object | null) => true);
    const deps = makeDeps({
      listCandidates: listCandidates as never, knowsWaiting, setClosedTicketEntry,
      kept: new KeptAnswers('close-out', { path: join(workspace, 'kept.json') }) as never,
      readClosedLabels: async () => ['verifying-on-main'],
      runCloseOut: vi.fn(async () => (missed ? missedCloseOut(ISSUE, row('tests', 2, 'miss', 'red')) : passedCloseOut(ISSUE))) as never,
    });
    at(10);
    await pass(deps);
    at(75);
    await pass(deps);
    expect(setClosedTicketEntry.mock.calls).toEqual([[ISSUE, expect.objectContaining({ needsYou: true })]]);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);

    missed = false;
    setResting({ projects: ['resting'], repositories: [], linear: false }, 24 * 60 * 60_000);
    const reads = vi.mocked(deps.readMerge).mock.calls.length;
    for (let minute = 80; minute < 600; minute += 20) {
      at(minute);
      expect(await pass(deps)).toEqual([]);
    }
    expect(setClosedTicketEntry).toHaveBeenCalledTimes(1);
    expect(deps.runCloseOut).toHaveBeenCalledTimes(1);
    expect(deps.readMerge).toHaveBeenCalledTimes(reads);

    setResting(NOTHING_RESTS, 0);
    at(620);
    expect(await pass(deps)).toContain(`auto-close-out: closed out ${ISSUE}`);
    expect(setClosedTicketEntry).toHaveBeenLastCalledWith(ISSUE, null);
  });
});

it('asks the tracker about no repository of another dashboard (PAN-7850)', async () => {
  const { listCandidates, knowsWaiting } = productionAutoCloseOutDeps();
  world.asked = [];
  await listCandidates();
  expect(world.asked).toEqual([[expect.objectContaining({ prefix: 'PAN' })], [expect.objectContaining({ prefix: 'PAN' })]]);
  expect(knowsWaiting(ISSUE)).toBe(true);

  const restore = usersHomeInUse();
  try {
    world.asked = [];
    expect(await listCandidates()).toEqual([]);
    expect(world.asked).toEqual([[], []]);
    expect(knowsWaiting(ISSUE)).toBe(false);
  } finally {
    restore();
  }
});
