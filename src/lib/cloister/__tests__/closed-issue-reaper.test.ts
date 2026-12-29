import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentGitHubEvent } from '../../github-quota/event.js';
import { Effect } from 'effect';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

const mocks = vi.hoisted(() => ({
  emitActivityEntry: vi.fn(),
  exec: vi.fn(),
  getPrFacts: vi.fn(),
  isIssueClosed: vi.fn(),
  needsNoRead: vi.fn((_issueId: string) => false),
  readIssueStates: vi.fn(),
  isNotedClosed: vi.fn(),
  stopAnswer: vi.fn(),
  listLiveAgentPanes: vi.fn(),
  forgetStopNotice: vi.fn(),
  tellWorkerPane: vi.fn(),
  listRunningAgents: vi.fn(),
  listProjectsSync: vi.fn(),
  listLiveAgentIds: vi.fn(),
  reapIssueResidue: vi.fn(),
  resolveProjectForIssue: vi.fn(),
  stopAgent: vi.fn(),
  collectClosedIssueResidueSnapshot: vi.fn(),
  issueDockerResidue: vi.fn(),
  createBranchRefIndex: vi.fn(),
  hasClosedIssueResidue: vi.fn(),
  isFolderKept: vi.fn(),
  lookIfClosed: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    exec: mocks.exec,
  };
});

vi.mock('../../agents.js', () => ({
  listRunningAgents: mocks.listRunningAgents,
  stopAgent: mocks.stopAgent,
}));

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: mocks.emitActivityEntry,
}));

vi.mock('../../paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../paths.js')>()),
  get AGENTS_DIR() {
    return `${process.env.OVERDECK_HOME ?? '/tmp'}/agents`;
  },
}));

vi.mock('../../projects.js', () => ({
  listProjectsSync: mocks.listProjectsSync,
  resolveProjectFromIssueSync: (issueId: string) => ({ projectKey: issueId.startsWith('PAN-') ? 'overdeck' : 'other' }),
}));

vi.mock('../../overdeck/issue-projects.js', () => ({
  resolveProjectForIssue: mocks.resolveProjectForIssue,
}));

// PAN-3917: the by-name backstop sweeps the SELECTED backend's inventory, not
// a tmux census — under Herdr there is no tmux session to list.
vi.mock('../../terminal-backends/inventory.js', () => ({
  listLiveAgentIds: mocks.listLiveAgentIds,
  listLiveAgentPanes: mocks.listLiveAgentPanes,
}));

// closed-issue-stop.test.ts has the live question and the notice (PAN-7311).
vi.mock('../closed-issue-stop.js', () => ({
  askTracker: async (issueId: string) => (await mocks.isIssueClosed(issueId) ? 'closed' : 'open'),
  issueClosedNow: async (issueId: string, deps: { maybeClosed: () => Promise<boolean>; liveState?: (issueId: string) => Promise<string> }) => {
    if (!await deps.maybeClosed() || mocks.needsNoRead(issueId)) return false;
    if (!deps.liveState) return mocks.isIssueClosed(issueId);
    return deps.liveState(issueId).then((state) => state === 'closed', () => false);
  },
  stopAnswer: mocks.stopAnswer,
  forgetStopNotice: mocks.forgetStopNotice,
  tellWorkerPane: mocks.tellWorkerPane,
}));

vi.mock('../closed-issue-recheck.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../closed-issue-recheck.js')>()),
  isFolderKept: mocks.isFolderKept,
  lookIfClosed: mocks.lookIfClosed,
}));

vi.mock('../issue-state-index.js', () => ({ readIssueStates: mocks.readIssueStates }));
vi.mock('../issue-closed.js', () => ({ isNotedClosed: mocks.isNotedClosed }));

vi.mock('../reap-issue-residue.js', () => ({
  reapIssueResidue: mocks.reapIssueResidue,
}));

vi.mock('../closed-issue-residue.js', () => ({
  collectClosedIssueResidueSnapshot: mocks.collectClosedIssueResidueSnapshot,
  issueDockerResidue: mocks.issueDockerResidue,
  createBranchRefIndex: mocks.createBranchRefIndex,
  hasClosedIssueResidue: mocks.hasClosedIssueResidue,
}));

// PAN-7991: whether the reaper may delete feature branches; the default is no.
const closeOut = vi.hoisted(() => ({ delete_feature_branch: false }));
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  loadCloisterConfigSync: () => ({ close_out: closeOut }),
}));

vi.mock('../../tracker-utils.js', () => ({
  resolveGitHubIssue: (issueId: string) => (issueId.startsWith('PAN-') ? { isGitHub: true, owner: 'o', repo: 'r', prefix: 'PAN', number: Number(issueId.slice(4)) } : { isGitHub: false }),
}));

// PAN-3917: "did this issue's PR merge?" is the forge's answer now.
vi.mock('../pr-facts.js', () => ({
  getPrFacts: mocks.getPrFacts,
}));

import { setDeferred } from '../../github-state/deferred.js';
import { setGitHubLocalState } from '../../github-state/local-state.js';
import { localStateFrom } from '../../github-state/local-view.js';
import { KeptAnswers } from '../../kept-answers.js';
import { closedOutLately, forgetClosedOut, noteClosedOut } from '../../lifecycle/closed-out-lately.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import {
  clearReapedResidueMemo,
  handleIssueStatusChangedClosed,
  keepReapedIssues,
  LIVE_READS_PER_PASS,
  REAPED_RESIDUE_RECHECK_MS,
  UNCLEAR_RETRY_MS,
  reconcileClosedIssueAgents,
} from '../closed-issue-reaper.js';

describe('reconcileClosedIssueAgents', () => {
  let overdeckHome: string;

  beforeEach(() => {
    vi.clearAllMocks();
    clearReapedResidueMemo();
    overdeckHome = mkdtempSync(join(tmpdir(), 'closed-issue-reaper-'));
    process.env.OVERDECK_HOME = overdeckHome;
    delete process.env.OVERDECK_NO_RESUME;
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([]));
    mocks.listProjectsSync.mockReturnValue([]);
    mocks.listLiveAgentIds.mockResolvedValue(new Set<string>());
    mocks.getPrFacts.mockResolvedValue({ merged: false });
    mocks.reapIssueResidue.mockResolvedValue([]);
    mocks.resolveProjectForIssue.mockReturnValue(null);
    mocks.stopAgent.mockReturnValue(Effect.succeed(undefined));
    mocks.stopAnswer.mockResolvedValue('stop');
    mocks.listLiveAgentPanes.mockResolvedValue([]);
    mocks.isIssueClosed.mockResolvedValue(false);
    // The dashboard calls every issue closed, so each test decides with the tracker's own answer.
    mocks.readIssueStates.mockImplementation(async (ids: string[]) => new Map(ids.filter(Boolean).map((id) => [id, 'closed'])));
    mocks.isNotedClosed.mockResolvedValue(false);
    mocks.collectClosedIssueResidueSnapshot.mockResolvedValue({ docker: null, sessionNames: new Set<string>() });
    mocks.issueDockerResidue.mockReturnValue(null);
    mocks.createBranchRefIndex.mockReturnValue(async () => false);
    // PAN-6066: default true so every pre-existing test (which predates the
    // residue gate) keeps reaching the tracker read it already asserts on.
    mocks.hasClosedIssueResidue.mockResolvedValue(true);
    mocks.exec.mockImplementation((_command: string, opts: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const cb = typeof opts === 'function' ? opts : callback;
      cb?.(null, { stdout: '', stderr: '' });
      return { on: vi.fn() };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(overdeckHome, { recursive: true, force: true });
    delete process.env.OVERDECK_HOME;
    delete process.env.OVERDECK_NO_RESUME;
  });

  it.each([[true, 1], [false, 0]])('asks for left branches only when it may delete them: %s (PAN-7991)', async (mayDelete, asked) => {
    mkdirSync(join(overdeckHome, 'agents', 'agent-pan-60'), { recursive: true });
    mocks.resolveProjectForIssue.mockReturnValue({ path: overdeckHome });
    mocks.hasClosedIssueResidue.mockImplementation(async (_snapshot, hasBranch, path, id) => hasBranch(path, id));
    mocks.createBranchRefIndex.mockReturnValue(async () => true);
    mocks.isIssueClosed.mockResolvedValue(true);
    closeOut.delete_feature_branch = mayDelete;
    try {
      await reconcileClosedIssueAgents();
    } finally {
      closeOut.delete_feature_branch = false;
    }
    expect(mocks.createBranchRefIndex).toHaveBeenCalledTimes(asked);
    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(asked);
  });

  it.each([
    ['patrol', () => reconcileClosedIssueAgents()],
    ['closed event', () => handleIssueStatusChangedClosed('PAN-1613')],
  ])('keeps everything of the issue while one of its agents was only told, and goes on at a later look: %s (PAN-7311)', async (_name, run) => {
    const project = join(overdeckHome, 'project');
    mkdirSync(join(project, 'workspaces', 'feature-pan-1613'), { recursive: true });
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([
      { id: 'agent-pan-1613', issueId: 'PAN-1613', role: 'work', status: 'running' },
      { id: 'agent-pan-1613-test', issueId: 'PAN-1613', role: 'test', status: 'running' },
    ]));
    mocks.listProjectsSync.mockReturnValue([{ key: 'p', config: { path: project } }]);
    mocks.resolveProjectForIssue.mockReturnValue({ path: project });
    mocks.isIssueClosed.mockResolvedValue(true);
    mocks.stopAnswer.mockImplementation(async (id: string) => (id === 'agent-pan-1613' ? 'later' : 'stop'));

    await run();
    expect(mocks.stopAgent.mock.calls).toEqual([['agent-pan-1613-test']]);
    expect(mocks.reapIssueResidue).not.toHaveBeenCalled();

    mocks.stopAnswer.mockResolvedValue('stop');
    await reconcileClosedIssueAgents();
    expect(mocks.stopAgent).toHaveBeenCalledWith('agent-pan-1613');
    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
  });

  describe('an issue that this process closed out a moment ago (PAN-7527)', () => {
    const merged = { issueId: 'PAN-1613', pr: { number: 9, mergedAt: '2026-12-28T10:00:00Z' } } as never;
    beforeEach(() => {
      mocks.resolveProjectForIssue.mockReturnValue({ path: join(overdeckHome, 'project') });
      noteClosedOut('PAN-1613', merged);
    });
    afterEach(() => forgetClosedOut('PAN-1613'));

    it('is asked about live, and then cleaned up with its merged pull request', async () => {
      mocks.listRunningAgents.mockReturnValue(Effect.succeed([{ id: 'agent-pan-1613', issueId: 'PAN-1613', role: 'work', status: 'running' }]));
      mocks.isIssueClosed.mockResolvedValue(true);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(1);
      expect(mocks.stopAgent.mock.calls).toEqual([['agent-pan-1613']]);
      const options = mocks.reapIssueResidue.mock.calls[0]![2] as { readPullRequest: () => Promise<unknown> };
      expect(await options.readPullRequest()).toBe(merged);
      expect(closedOutLately('PAN-1613')).toBeNull();
    });

    it.each([
      ['an agent', () => mocks.listRunningAgents.mockReturnValue(Effect.succeed([{ id: 'agent-pan-1613', issueId: 'PAN-1613', role: 'work', status: 'running' }]))],
      ['a session', () => mocks.listLiveAgentIds.mockResolvedValue(new Set(['strike-pan-1613']))],
      ['its folder', () => {
        mkdirSync(join(overdeckHome, 'project', 'workspaces', 'feature-pan-1613'), { recursive: true });
        mocks.listProjectsSync.mockReturnValue([{ key: 'p', config: { path: join(overdeckHome, 'project') } }]);
      }],
    ])('keeps %s when it was opened again and the dashboard does not know it yet', async (_what, has) => {
      has();
      mocks.isIssueClosed.mockResolvedValue(false);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(1);
      expect(mocks.stopAnswer).not.toHaveBeenCalled();
      expect(mocks.stopAgent).not.toHaveBeenCalled();
      expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
    });
  });

  it('keeps the panes of an issue while a worker without an agent record works, and closes them later (PAN-7311)', async () => {
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([{ id: 'agent-pan-1613', issueId: 'PAN-1613', role: 'work', status: 'running' }]));
    mocks.resolveProjectForIssue.mockReturnValue({ path: join(overdeckHome, 'project') });
    mocks.isIssueClosed.mockResolvedValue(true);
    mocks.listLiveAgentPanes.mockResolvedValue([
      { agentId: 'pan-1613-item-2', state: 'working' },
      { agentId: 'pan-1613-item-1', state: 'idle' },
      { agentId: 'pan-16130-item-1', state: 'working' },
    ]);
    mocks.stopAnswer.mockImplementation(async (id: string) => (id === 'pan-1613-item-2' ? 'later' : 'stop'));

    await reconcileClosedIssueAgents();
    expect(mocks.stopAgent.mock.calls).toEqual([['agent-pan-1613']]);
    expect(mocks.stopAnswer.mock.calls.map(([id, , deps]) => [id, deps?.idleMs()])).toEqual([['agent-pan-1613', undefined], ['pan-1613-item-2', 0], ['pan-1613-item-1', null]]);
    expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
    expect(mocks.forgetStopNotice.mock.calls).toEqual([['agent-pan-1613']]);

    mocks.stopAnswer.mockResolvedValue('stop');
    await reconcileClosedIssueAgents();
    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
  });

  it('workers told at different passes do not renew each other\'s wait, with the real notices (PAN-7311)', async () => {
    const real = await vi.importActual<typeof import('../closed-issue-stop.js')>('../closed-issue-stop.js');
    real._resetClosedIssueStopForTests();
    let now = 0;
    const tell = vi.fn(async () => undefined);
    mocks.stopAnswer.mockImplementation((id: string, issue: string, deps: object) => real.stopAnswer(id, issue, { ...deps, now: () => now, tell }));
    mocks.forgetStopNotice.mockImplementation(real.forgetStopNotice);
    mocks.tellWorkerPane.mockResolvedValue(undefined);
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([]));
    mocks.listLiveAgentIds.mockResolvedValue(new Set(['strike-pan-1613']));
    mocks.resolveProjectForIssue.mockReturnValue({ path: join(overdeckHome, 'project') });
    mocks.isIssueClosed.mockResolvedValue(true);
    const pane = (item: string, state: string) => ({ agentId: `pan-1613-${item}`, paneId: `w1:${item}`, state });
    const passes = [
      [pane('a', 'working'), pane('b', 'idle')],
      [pane('a', 'idle'), pane('b', 'working')],
      [pane('a', 'working'), pane('b', 'working')],
      [pane('a', 'working'), pane('b', 'working')],
    ];
    const reaped: number[] = [];
    for (const panes of passes) {
      mocks.listLiveAgentPanes.mockResolvedValue(panes);
      await reconcileClosedIssueAgents();
      reaped.push(mocks.reapIssueResidue.mock.calls.length);
      now += 60_500;
    }
    expect(reaped).toEqual([0, 0, 0, 1]);
    expect(mocks.tellWorkerPane.mock.calls.map(([paneId]) => paneId)).toEqual(['w1:a', 'w1:b']);
    expect(tell.mock.calls.map(([session]: string[]) => session)).toEqual(['conv-flywheel', 'conv-flywheel']);
  });

  it('never stops a conversation of the issue, and still clears the rest (PAN-7311)', async () => {
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([{ id: 'conv-1613', issueId: 'PAN-1613', role: 'conversation', status: 'running' }]));
    mocks.resolveProjectForIssue.mockReturnValue({ path: join(overdeckHome, 'project') });
    mocks.isIssueClosed.mockResolvedValue(true);
    mocks.stopAnswer.mockResolvedValue('never');
    await reconcileClosedIssueAgents();
    expect(mocks.stopAgent).not.toHaveBeenCalled();
    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
  });

  it('asks about each closed issue in an event of its own, also when the webhook says it is closed (PAN-7520)', async () => {
    const seen: string[] = [];
    // A pass asks about one issue.
    for (const issueId of ['PAN-1613', 'PAN-1614']) mocks.listRunningAgents.mockReturnValueOnce(Effect.succeed([{ id: `agent-${issueId.toLowerCase()}`, issueId, role: 'work', status: 'running' }]));
    mocks.isIssueClosed.mockImplementation(async () => { seen.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject}`); return true; });
    await reconcileClosedIssueAgents();
    await reconcileClosedIssueAgents();
    expect(new Set(seen)).toEqual(new Set(['clean-up PAN-1613', 'clean-up PAN-1614']));
    seen.length = 0;
    await handleIssueStatusChangedClosed('pan-1613');
    expect(new Set(seen)).toEqual(new Set(['clean-up PAN-1613']));
  });

  it('stops running agents whose parent issue is closed', async () => {
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([
      { id: 'agent-pan-1613-ship', issueId: 'PAN-1613', role: 'ship', status: 'running' },
      { id: 'agent-pan-1614', issueId: 'PAN-1614', role: 'work', status: 'running' },
      { id: 'agent-pan-1615', issueId: 'PAN-1615', role: 'work', status: 'stopped' },
    ]));
    mocks.isIssueClosed.mockImplementation(async (issueId: string) => issueId === 'PAN-1613');

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([
      'Reaped agent-pan-1613-ship — parent issue PAN-1613 is closed',
    ]);

    expect(mocks.stopAgent).toHaveBeenCalledTimes(1);
    expect(mocks.stopAgent).toHaveBeenCalledWith('agent-pan-1613-ship');
    expect(mocks.emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      source: 'cloister',
      level: 'info',
      issueId: 'PAN-1613',
      message: '[deacon] reaped agent-pan-1613-ship — parent issue PAN-1613 is closed',
    }));
  });

  it('does not stop open issues, verifying-on-main issues, or already stopped agents', async () => {
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([
      { id: 'agent-pan-2001', issueId: 'PAN-2001', role: 'work', status: 'running' },
      { id: 'agent-pan-2002-ship', issueId: 'PAN-2002', role: 'ship', status: 'running' },
      { id: 'agent-pan-2003', issueId: 'PAN-2003', role: 'work', status: 'stopped' },
    ]));
    mocks.isIssueClosed.mockResolvedValue(false);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);

    expect(mocks.stopAgent).not.toHaveBeenCalled();
    expect(mocks.emitActivityEntry).not.toHaveBeenCalled();
  });

  it('evaluates isIssueClosed once per distinct issue per pass and is idempotent after agents are stopped', async () => {
    mocks.listRunningAgents
      .mockReturnValueOnce(Effect.succeed([
        { id: 'agent-pan-3001', issueId: 'PAN-3001', role: 'work', status: 'running' },
        { id: 'agent-pan-3001-review', issueId: 'PAN-3001', role: 'review', status: 'running' },
      ]))
      .mockReturnValueOnce(Effect.succeed([
        { id: 'agent-pan-3001', issueId: 'PAN-3001', role: 'work', status: 'stopped' },
        { id: 'agent-pan-3001-review', issueId: 'PAN-3001', role: 'review', status: 'stopped' },
      ]));
    mocks.isIssueClosed.mockResolvedValue(true);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([
      'Reaped agent-pan-3001 — parent issue PAN-3001 is closed',
      'Reaped agent-pan-3001-review — parent issue PAN-3001 is closed',
    ]);
    expect(mocks.isIssueClosed).toHaveBeenCalledTimes(1);
    expect(mocks.stopAgent).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();
    mocks.listLiveAgentIds.mockResolvedValue(new Set<string>());
    mocks.stopAgent.mockReturnValue(Effect.succeed(undefined));
    mocks.stopAnswer.mockResolvedValue('stop');
    mocks.listLiveAgentPanes.mockResolvedValue([]);
    mocks.isIssueClosed.mockResolvedValue(true);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);
    expect(mocks.isIssueClosed).not.toHaveBeenCalled();
    expect(mocks.stopAgent).not.toHaveBeenCalled();
  });

  it('stops inspect-shaped backend panes whose parent issue is closed', async () => {
    mocks.listLiveAgentIds.mockResolvedValue(new Set([
      'inspect-pan-1613-workspace-rn3ha',
      'inspect-pan-1614-workspace-b95lw',
      'agent-pan-1613',
    ]));
    mocks.isIssueClosed.mockImplementation(async (issueId: string) => issueId === 'PAN-1613');

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([
      'Reaped inspect-pan-1613-workspace-rn3ha — parent issue PAN-1613 is closed',
    ]);

    expect(mocks.stopAgent).toHaveBeenCalledTimes(1);
    expect(mocks.stopAgent).toHaveBeenCalledWith('inspect-pan-1613-workspace-rn3ha');
    expect(mocks.isIssueClosed).toHaveBeenCalledWith('PAN-1613');
    expect(mocks.isIssueClosed).toHaveBeenCalledWith('PAN-1614');
  });

  it('stops strike-shaped backend panes whose parent issue is closed (PAN-1721)', async () => {
    mocks.listLiveAgentIds.mockResolvedValue(new Set([
      'strike-pan-1716',
      'strike-pan-1717',
      'agent-pan-1716',
    ]));
    mocks.isIssueClosed.mockImplementation(async (issueId: string) => issueId === 'PAN-1716');

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([
      'Reaped strike-pan-1716 — parent issue PAN-1716 is closed',
    ]);

    expect(mocks.stopAgent).toHaveBeenCalledTimes(1);
    expect(mocks.stopAgent).toHaveBeenCalledWith('strike-pan-1716');
  });

  it('reaps closed-issue agents even when OVERDECK_NO_RESUME was set at boot', async () => {
    process.env.OVERDECK_NO_RESUME = '1';
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([
      { id: 'agent-pan-1613', issueId: 'PAN-1613', role: 'work', status: 'running' },
    ]));
    mocks.listLiveAgentIds.mockResolvedValue(new Set(['inspect-pan-1613-workspace-rn3ha']));
    mocks.isIssueClosed.mockResolvedValue(true);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([
      'Reaped agent-pan-1613 — parent issue PAN-1613 is closed',
      'Reaped inspect-pan-1613-workspace-rn3ha — parent issue PAN-1613 is closed',
    ]);

    expect(mocks.listRunningAgents).toHaveBeenCalledTimes(1);
    expect(mocks.listLiveAgentIds).toHaveBeenCalledTimes(1);
    expect(mocks.isIssueClosed).toHaveBeenCalledWith('PAN-1613');
    expect(mocks.stopAgent).toHaveBeenCalledWith('agent-pan-1613');
    expect(mocks.stopAgent).toHaveBeenCalledWith('inspect-pan-1613-workspace-rn3ha');
  });

  it('reaps closed pure-disk residue discovered from configured project workspaces', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-5555'), { recursive: true });
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: { name: 'Overdeck', path: projectPath } }]);
    mocks.isIssueClosed.mockImplementation(async (issueId: string) => issueId === 'PAN-5555');
    mocks.reapIssueResidue.mockResolvedValue(['removed residue PAN-5555']);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual(['removed residue PAN-5555']);

    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
    expect(mocks.reapIssueResidue).toHaveBeenCalledWith(projectPath, 'PAN-5555', expect.objectContaining({ silentWhenNothingDone: true }));
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('reaps what a closed Rally issue left, and keeps the open one with the same number (PAN-6605)', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
    mkdirSync(join(projectPath, 'workspaces', 'feature-us100'), { recursive: true });
    mkdirSync(join(projectPath, 'workspaces', 'feature-de100'), { recursive: true });
    mocks.listProjectsSync.mockReturnValue([{ key: 'shop', config: { name: 'Shop', path: projectPath } }]);
    mocks.resolveProjectForIssue.mockReturnValue({ name: 'Shop', path: projectPath });
    mocks.listLiveAgentIds.mockResolvedValue(new Set(['strike-us100', 'strike-de100']));
    mocks.isIssueClosed.mockImplementation(async (issueId: string) => issueId === 'US100');
    mocks.reapIssueResidue.mockResolvedValue(['removed residue US100']);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([
      'Reaped strike-us100 — parent issue US100 is closed',
      'removed residue US100',
    ]);

    expect(mocks.stopAgent.mock.calls).toEqual([['strike-us100']]);
    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
    expect(mocks.reapIssueResidue).toHaveBeenCalledWith(projectPath, 'US100', expect.objectContaining({ silentWhenNothingDone: true }));
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('asks nothing about what a closed ticket of a resting project left, and reaps it after the project woke up (PAN-7684)', async () => {
    const [resting, awake] = ['a', 'b'].map((name) => mkdtempSync(join(tmpdir(), `closed-project-${name}-`))) as [string, string];
    mkdirSync(join(resting, 'workspaces', 'feature-pan-5555'), { recursive: true });
    mkdirSync(join(awake, 'workspaces', 'feature-min-1'), { recursive: true });
    mkdirSync(join(overdeckHome, 'agents', 'agent-pan-5556'), { recursive: true });
    mocks.exec.mockImplementation((command: string, opts: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const stdout = command.includes('docker network ls') ? 'overdeck-feature-pan-5558_devnet\n' : '';
      (typeof opts === 'function' ? opts as typeof callback : callback)?.(null, { stdout, stderr: '' });
      return { on: vi.fn() };
    });
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: { path: resting } }, { key: 'other', config: { path: awake } }]);
    mocks.resolveProjectForIssue.mockReturnValue({ path: resting });
    mocks.isIssueClosed.mockResolvedValue(true);
    const asked = () => mocks.isIssueClosed.mock.calls.map(([issueId]) => issueId).sort();
    setResting({ projects: ['overdeck'], repositories: [], linear: false }, 24 * 60 * 60_000);
    try {
      await reconcileClosedIssueAgents();
      expect(asked()).toEqual(['MIN-1']);
      expect(mocks.readIssueStates.mock.calls.flat(2).filter(Boolean)).toEqual(['MIN-1']);
      expect(mocks.reapIssueResidue.mock.calls.map(([, issueId]) => issueId)).toEqual(['MIN-1']);
    } finally {
      setResting(NOTHING_RESTS, 0);
    }
    await reconcileClosedIssueAgents();
    expect(asked()).toEqual(['MIN-1', 'PAN-5555', 'PAN-5556', 'PAN-5558']);
    rmSync(resting, { recursive: true, force: true });
    rmSync(awake, { recursive: true, force: true });
  });

  it('reaps closed pure-disk residue discovered from agent state directories', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
    mkdirSync(join(overdeckHome, 'agents', 'agent-pan-5556'), { recursive: true });
    mocks.resolveProjectForIssue.mockReturnValue({ name: 'Overdeck', path: projectPath });
    mocks.isIssueClosed.mockImplementation(async (issueId: string) => issueId === 'PAN-5556');
    mocks.reapIssueResidue.mockResolvedValue(['removed agent residue PAN-5556']);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual(['removed agent residue PAN-5556']);

    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
    expect(mocks.reapIssueResidue).toHaveBeenCalledWith(projectPath, 'PAN-5556', expect.objectContaining({ silentWhenNothingDone: true }));
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('reaps closed-issue residue discovered from leaked _devnet networks', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
    mocks.exec.mockImplementation((command: string, opts: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const cb = typeof opts === 'function' ? opts : callback;
      const stdout = String(command).includes('docker network ls')
        ? 'myn-feature-min-729_devnet\noverdeck-feature-pan-5558_devnet\nbridge\n'
        : '';
      cb?.(null, { stdout, stderr: '' });
      return { on: vi.fn() };
    });
    mocks.resolveProjectForIssue.mockImplementation((issueId: string) =>
      issueId === 'PAN-5558' ? { name: 'Overdeck', path: projectPath } : null,
    );
    mocks.isIssueClosed.mockImplementation(async (issueId: string) => issueId === 'PAN-5558');
    mocks.reapIssueResidue.mockResolvedValue(['removed network residue PAN-5558']);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual(['removed network residue PAN-5558']);

    expect(mocks.isIssueClosed).toHaveBeenCalledWith('MIN-729');
    expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
    expect(mocks.reapIssueResidue).toHaveBeenCalledWith(projectPath, 'PAN-5558', expect.objectContaining({ silentWhenNothingDone: true }));
    rmSync(projectPath, { recursive: true, force: true });
  });

  describe('which issues the tracker is asked about (PAN-7396)', () => {
    const agents = (...ids: string[]) => mocks.listRunningAgents.mockReturnValue(Effect.succeed(ids.map((id) => ({ id: `agent-${id.toLowerCase()}`, issueId: id, role: 'work', status: 'running' }))));

    it('asks the dashboard once in a pass, and the tracker only about issues that look closed', async () => {
      const projectPath = mkdtempSync(join(tmpdir(), 'states-project-'));
      mkdirSync(join(projectPath, 'workspaces', 'feature-pan-12'), { recursive: true });
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-13'), { recursive: true });
      mocks.listProjectsSync.mockReturnValue([{ key: 'p', config: { path: projectPath } }]);
      mocks.resolveProjectForIssue.mockReturnValue({ path: projectPath });
      mocks.listLiveAgentIds.mockResolvedValue(new Set(['strike-pan-11']));
      agents('PAN-10', 'PAN-14', 'PAN-15');
      mocks.readIssueStates.mockResolvedValue(new Map([['PAN-10', 'open'], ['PAN-11', 'closed'], ['PAN-12', 'unknown'], ['PAN-13', 'unknown'], ['PAN-14', 'unknown'], ['PAN-15', 'open']]));
      mocks.isNotedClosed.mockImplementation(async (id: string) => id === 'PAN-14' || id === 'PAN-15');

      await reconcileClosedIssueAgents();

      expect(mocks.readIssueStates).toHaveBeenCalledTimes(1);
      expect(mocks.readIssueStates.mock.calls[0]![0]).toEqual(expect.arrayContaining(['PAN-10', 'PAN-11', 'PAN-12', 'PAN-13']));
      expect(mocks.isIssueClosed.mock.calls.map(([id]) => id).sort()).toEqual(['PAN-11', 'PAN-14']);
      rmSync(projectPath, { recursive: true, force: true });
    });

    it('stops nothing and asks nobody while the dashboard does not answer', async () => {
      agents('PAN-10');
      mocks.readIssueStates.mockResolvedValue(null);
      mocks.isNotedClosed.mockResolvedValue(true);
      mocks.isIssueClosed.mockResolvedValue(true);
      await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);
      expect(mocks.isIssueClosed).not.toHaveBeenCalled();
    });

    it('reads at most five issues in a pass, and the others in the next ones', async () => {
      mocks.exec.mockImplementation((command: string, opts: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
        const cb = typeof opts === 'function' ? opts : callback;
        cb?.(null, { stdout: String(command).includes('docker network ls') ? Array.from({ length: 8 }, (_, index) => `overdeck-feature-pan-${6000 + index}_devnet`).join('\n') : '', stderr: '' });
        return { on: vi.fn() };
      });
      mocks.resolveProjectForIssue.mockReturnValue({ path: overdeckHome });
      mocks.isIssueClosed.mockResolvedValue(true);

      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(LIVE_READS_PER_PASS);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(8);
      expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(8);
    });

    it('issues without a clear answer, or without a question, do not keep a later one from being reaped', async () => {
      const ids = Array.from({ length: 12 }, (_, index) => `PAN-${6100 + index}`);
      agents(...ids);
      mocks.readIssueStates.mockResolvedValue(new Map(ids.map((id) => [id, 'closed'])));
      mocks.needsNoRead.mockImplementation((id) => ids.indexOf(id) < 6);
      mocks.isIssueClosed.mockImplementation(async (id: string) => { if (ids.indexOf(id) < 11) throw new Error('two tickets have this number'); return true; });
      try {
        await reconcileClosedIssueAgents();
        expect(mocks.isIssueClosed.mock.calls.map(([id]) => id)).toEqual(ids.slice(6, 11));
        mocks.isIssueClosed.mockClear();
        await reconcileClosedIssueAgents();
        expect(mocks.isIssueClosed.mock.calls.map(([id]) => id)).toEqual([ids[11]]);
      } finally {
        mocks.needsNoRead.mockImplementation(() => false);
      }
    });

    it('a closed event asks the tracker although the dashboard still says open', async () => {
      mocks.readIssueStates.mockResolvedValue(new Map([['PAN-10', 'open']]));
      await expect(handleIssueStatusChangedClosed('PAN-10')).resolves.toEqual([]);
      expect(mocks.isIssueClosed).toHaveBeenCalledExactlyOnceWith('PAN-10');
    });
  });

  it('preserves open pure-disk residue', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'open-project-'));
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-5557'), { recursive: true });
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: { name: 'Overdeck', path: projectPath } }]);
    mocks.isIssueClosed.mockResolvedValue(false);

    await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);

    expect(mocks.isIssueClosed).toHaveBeenCalledWith('PAN-5557');
    expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
    rmSync(projectPath, { recursive: true, force: true });
  });

  describe('reaped-residue memo (PAN-5001)', () => {
    it('does not ask the tracker again about an agent dir whose residue it already reaped', async () => {
      const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-7001'), { recursive: true });
      mocks.resolveProjectForIssue.mockReturnValue({ name: 'Overdeck', path: projectPath });
      mocks.isIssueClosed.mockResolvedValue(true);
      mocks.reapIssueResidue.mockResolvedValue(['pruned PAN-7001']);

      await expect(reconcileClosedIssueAgents()).resolves.toEqual(['pruned PAN-7001']);
      await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);

      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(1);
      expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
      rmSync(projectPath, { recursive: true, force: true });
    });

    it('skips a reaped workspace dir and a reaped devnet on later passes', async () => {
      const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
      mkdirSync(join(projectPath, 'workspaces', 'feature-pan-7002'), { recursive: true });
      mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: { name: 'Overdeck', path: projectPath } }]);
      mocks.resolveProjectForIssue.mockReturnValue({ name: 'Overdeck', path: projectPath });
      mocks.exec.mockImplementation((command: string, opts: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
        const cb = typeof opts === 'function' ? opts : callback;
        const stdout = String(command).includes('docker network ls') ? 'overdeck-feature-pan-7003_devnet\n' : '';
        cb?.(null, { stdout, stderr: '' });
        return { on: vi.fn() };
      });
      mocks.isIssueClosed.mockResolvedValue(true);

      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(2);
      expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(2);

      await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(2);
      expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(2);
      rmSync(projectPath, { recursive: true, force: true });
    });

    it('never asks the tracker about a closed agent dir whose issue resolves to no project (PAN-6066 D8)', async () => {
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-7006'), { recursive: true });
      mocks.resolveProjectForIssue.mockReturnValue(null);
      mocks.isIssueClosed.mockResolvedValue(true);

      await reconcileClosedIssueAgents();
      await reconcileClosedIssueAgents();

      expect(mocks.isIssueClosed).not.toHaveBeenCalled();
      expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
    });

    it('checks a reaped issue again once the recheck window has passed', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-04T10:00:00.000Z'));
      const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-7004'), { recursive: true });
      mocks.resolveProjectForIssue.mockReturnValue({ name: 'Overdeck', path: projectPath });
      mocks.isIssueClosed.mockResolvedValue(true);

      await reconcileClosedIssueAgents();
      vi.setSystemTime(Date.now() + REAPED_RESIDUE_RECHECK_MS - 1);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 1);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(2);
      expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(2);
      rmSync(projectPath, { recursive: true, force: true });
    });

    it('still stops a running agent whose issue residue was already reaped', async () => {
      const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-7005'), { recursive: true });
      mocks.resolveProjectForIssue.mockReturnValue({ name: 'Overdeck', path: projectPath });
      mocks.isIssueClosed.mockResolvedValue(true);
      await reconcileClosedIssueAgents();

      mocks.listRunningAgents.mockReturnValue(Effect.succeed([
        { id: 'agent-pan-7005', issueId: 'PAN-7005', role: 'work', status: 'running' },
      ]));
      await expect(reconcileClosedIssueAgents()).resolves.toContain(
        'Reaped agent-pan-7005 — parent issue PAN-7005 is closed',
      );
      expect(mocks.stopAgent).toHaveBeenCalledWith('agent-pan-7005');
      rmSync(projectPath, { recursive: true, force: true });
    });
  });

  describe('over a restart (PAN-7441)', () => {
    const HOUR = 60 * 60_000;
    const TEN = Array.from({ length: 10 }, (_, index) => `PAN-${7100 + index}`);
    /** When an issue of the repository last changed; null while GitHub did not say. */
    let changedAt: string | null;
    let withdraw = (): void => undefined;
    let store: KeptAnswers<{ issues: string | null }>;

    const restartAfter = async (ms: number) => {
      await store?.flush();
      vi.setSystemTime(Date.now() + ms);
      clearReapedResidueMemo();
      store = new KeptAnswers('reaped-issues', { path: join(overdeckHome, 'reaped.json') });
      keepReapedIssues(store);
      vi.clearAllMocks();
    };
    /** Closed issues with a folder left, reaped before the stop. */
    const reaped = async (ids: readonly string[]) => {
      for (const id of ids) mkdirSync(join(overdeckHome, 'agents', `agent-${id.toLowerCase()}`), { recursive: true });
      mocks.isIssueClosed.mockResolvedValue(true);
      for (let pass = 0; pass < Math.ceil(ids.length / LIVE_READS_PER_PASS); pass += 1) await reconcileClosedIssueAgents();
      expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(ids.length);
    };

    beforeEach(async () => {
      vi.useFakeTimers({ now: Date.parse('2026-12-26T12:00:00Z') });
      changedAt = '2026-12-26T11:00:00Z';
      withdraw = setGitHubLocalState(localStateFrom(() => ({
        open: null, finished: null, defaultBranch: null, issuesChangedAt: changedAt === null ? null : { value: changedAt, confirmedAt: 1, restored: false },
      }), { refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined }));
      mocks.resolveProjectForIssue.mockReturnValue({ path: overdeckHome });
      await restartAfter(0);
    });
    afterEach(() => {
      withdraw();
      keepReapedIssues(null);
    });

    it('asks nothing about ten reaped issues 8 hours later when nothing changed, and again after 6 more', async () => {
      await reaped(TEN);
      await restartAfter(8 * HOUR);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + REAPED_RESIDUE_RECHECK_MS);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).toHaveBeenCalledTimes(LIVE_READS_PER_PASS);
    });

    it('skips an issue reaped less than 6 hours ago, whatever changed or is not known', async () => {
      await reaped(['PAN-7100', 'MIN-7']);
      changedAt = '2026-12-26T13:00:00Z';
      await restartAfter(5 * HOUR);
      await reconcileClosedIssueAgents();
      changedAt = null;
      await restartAfter(HOUR - 1);
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed).not.toHaveBeenCalled();
    });

    it.each([
      ['its repository changed', 'PAN-7100', '2026-12-26T19:00:00Z'],
      ['it is not known what changed', 'PAN-7100', null],
      ['its tracker has no mark', 'MIN-7', '2026-12-26T11:00:00Z'],
    ])('asks the tracker live about an older entry when %s, and removes nothing of a reopened issue', async (_name, issueId, now) => {
      await reaped([issueId]);
      changedAt = now;
      await restartAfter(8 * HOUR);
      mocks.isIssueClosed.mockResolvedValue(false);
      await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);
      expect(mocks.isIssueClosed).toHaveBeenCalledExactlyOnceWith(issueId);
      expect(mocks.stopAgent).not.toHaveBeenCalled();
      expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
    });

    it('asks nothing while the turn of the repository has not come, and then as before (PAN-7683)', async () => {
      await reaped(['PAN-7100']);
      changedAt = null;
      await restartAfter(8 * HOUR);
      try {
        setDeferred(['o/r'], 24 * HOUR);
        for (let minute = 0; minute < 70; minute += 10) {
          await reconcileClosedIssueAgents();
          vi.setSystemTime(Date.now() + 10 * 60_000);
        }
        expect(mocks.isIssueClosed).not.toHaveBeenCalled();
        setDeferred([], 0);
        await reconcileClosedIssueAgents();
        expect(mocks.isIssueClosed).toHaveBeenCalledExactlyOnceWith('PAN-7100');
      } finally {
        setDeferred([], 0);
      }
    });

    it('still asks about an issue with a kept entry when an agent or a session of it runs', async () => {
      await reaped(['PAN-7100', 'PAN-7101']);
      await restartAfter(HOUR);
      mocks.isIssueClosed.mockImplementation(async (id: string) => id === 'PAN-7101');
      mocks.listRunningAgents.mockReturnValue(Effect.succeed([{ id: 'agent-pan-7100', issueId: 'PAN-7100', role: 'work', status: 'running' }]));
      mocks.listLiveAgentIds.mockResolvedValue(new Set(['strike-pan-7101']));
      await reconcileClosedIssueAgents();
      expect(mocks.isIssueClosed.mock.calls.map(([id]) => id)).toEqual(['PAN-7100', 'PAN-7101']);
      expect(mocks.stopAgent.mock.calls).toEqual([['strike-pan-7101']]);
    });

    it('a process that keeps nothing, such as the dashboard, writes nothing', async () => {
      const set = vi.spyOn(store, 'set');
      keepReapedIssues(null);
      mocks.isIssueClosed.mockResolvedValue(true);
      await handleIssueStatusChangedClosed('PAN-7100');
      expect(mocks.reapIssueResidue).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
    });
  });

  describe('a later clean-up (PAN-7767)', () => {
    const HOUR = 60 * 60_000;
    const NOTHING = { stack: false, volumes: false };
    let events: Array<[string, string | undefined]>;

    const passAfter = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      events.length = 0;
      await reconcileClosedIssueAgents();
    };

    beforeEach(async () => {
      vi.useFakeTimers({ now: Date.parse('2026-12-28T12:00:00Z') });
      events = [];
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-7767'), { recursive: true });
      mocks.resolveProjectForIssue.mockReturnValue({ path: overdeckHome });
      mocks.issueDockerResidue.mockReturnValue(NOTHING);
      mocks.isFolderKept.mockImplementation(async () => { events.push(['folder', currentGitHubEvent()?.kind]); return false; });
      mocks.lookIfClosed.mockImplementation(async () => { events.push(['look', currentGitHubEvent()?.kind]); return 'closed'; });
      mocks.isIssueClosed.mockImplementation(async () => { events.push(['live', currentGitHubEvent()?.kind]); return true; });
      mocks.reapIssueResidue.mockImplementation(async () => { events.push(['clean-up', currentGitHubEvent()?.kind]); return []; });
      await passAfter(0);
      // The first one is not known here, so it asks as work and looks at no folder.
      expect(events).toEqual([['live', 'clean-up'], ['clean-up', 'clean-up']]);
    });

    it('looks at the folder after 6 hours, asks after 24 with a look, and then cleans up as work', async () => {
      await passAfter(REAPED_RESIDUE_RECHECK_MS - 1);
      expect(events).toEqual([]);
      for (const hours of [6, 6, 6]) {
        await passAfter(hours * HOUR);
        expect(events).toEqual([['folder', undefined]]);
      }
      await passAfter(6 * HOUR);
      expect(events).toEqual([['folder', undefined], ['look', undefined], ['clean-up', 'clean-up']]);
      await passAfter(60_000);
      expect(events).toEqual([]);
    });

    it('asks nobody while the folder is kept, and at the next look at it once it is not', async () => {
      mocks.isFolderKept.mockResolvedValue(true);
      for (let look = 0; look < 6; look += 1) await passAfter(6 * HOUR);
      expect(mocks.lookIfClosed).not.toHaveBeenCalled();
      mocks.isFolderKept.mockResolvedValue(false);
      await passAfter(6 * HOUR);
      expect(events).toEqual([['look', undefined], ['clean-up', 'clean-up']]);
    });

    it.each<[string, () => void]>([
      ['a Docker stack', () => mocks.issueDockerResidue.mockReturnValue({ stack: true, volumes: false })],
      ['a Docker that cannot be read', () => mocks.issueDockerResidue.mockReturnValue(null)],
      ['a pane of a worker', () => mocks.listLiveAgentIds.mockResolvedValue(new Set(['pan-7767-item']))],
      ['a session', () => mocks.collectClosedIssueResidueSnapshot.mockResolvedValue({ docker: null, sessionNames: new Set(['review-pan-7767-1']) })],
      ['panes that cannot be read', () => mocks.listLiveAgentIds.mockResolvedValue(null)],
    ])('with %s left it goes on as the first one, although the folder is kept', async (_name, leave) => {
      mocks.isFolderKept.mockResolvedValue(true);
      leave();
      await passAfter(6 * HOUR);
      expect(events).toEqual([['live', 'clean-up'], ['clean-up', 'clean-up']]);
    });

    it('a refused look, or "open", remembers nothing: no clean-up, and asked again after 10 minutes', async () => {
      for (const answer of [null, 'open'] as const) {
        mocks.lookIfClosed.mockResolvedValueOnce(answer);
        await passAfter(answer === null ? 24 * HOUR : UNCLEAR_RETRY_MS);
        expect(events).toEqual([['folder', undefined]]);
        await passAfter(UNCLEAR_RETRY_MS - 1);
        expect(events).toEqual([]);
        vi.setSystemTime(Date.now() - UNCLEAR_RETRY_MS + 1);
      }
      await passAfter(UNCLEAR_RETRY_MS);
      expect(events).toEqual([['folder', undefined], ['look', undefined], ['clean-up', 'clean-up']]);
    });

    it('a closed event does not wait for the day', async () => {
      await handleIssueStatusChangedClosed('PAN-7767');
      expect(events.slice(-2)).toEqual([['live', 'clean-up'], ['clean-up', 'clean-up']]);
      expect(mocks.lookIfClosed).not.toHaveBeenCalled();
    });

    it('knows over a restart when GitHub was asked last', async () => {
      const path = join(overdeckHome, 'reaped.json');
      const first = new KeptAnswers<{ issues: string | null }>('reaped-issues', { path });
      keepReapedIssues(first);
      try {
        await handleIssueStatusChangedClosed('PAN-7767');
        await first.flush();
        clearReapedResidueMemo();
        keepReapedIssues(new KeptAnswers('reaped-issues', { path }));
        await passAfter(8 * HOUR);
        expect(events).toEqual([['folder', undefined]]);
        await passAfter(16 * HOUR);
        expect(events).toEqual([['folder', undefined], ['look', undefined], ['clean-up', 'clean-up']]);
      } finally {
        keepReapedIssues(null);
      }
    });
  });

  describe('residue gate on the agent-dir scan (PAN-6066)', () => {
    it('skips an agent dir without residue without asking the tracker', async () => {
      const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-8001'), { recursive: true });
      mocks.resolveProjectForIssue.mockReturnValue({ name: 'Overdeck', path: projectPath });
      mocks.hasClosedIssueResidue.mockResolvedValue(false);

      await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);

      expect(mocks.isIssueClosed).not.toHaveBeenCalled();
      expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
      rmSync(projectPath, { recursive: true, force: true });
    });

    it('skips an agent dir whose issue resolves to no project without asking the tracker', async () => {
      mkdirSync(join(overdeckHome, 'agents', 'agent-pan-8002'), { recursive: true });
      mocks.resolveProjectForIssue.mockReturnValue(null);

      await expect(reconcileClosedIssueAgents()).resolves.toEqual([]);

      expect(mocks.isIssueClosed).not.toHaveBeenCalled();
      expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
    });

    it('builds one residue snapshot per pass across many agent dirs', async () => {
      const projectPath = mkdtempSync(join(tmpdir(), 'closed-project-'));
      for (let i = 0; i < 50; i += 1) {
        mkdirSync(join(overdeckHome, 'agents', `agent-pan-${8100 + i}`), { recursive: true });
      }
      mocks.resolveProjectForIssue.mockReturnValue({ name: 'Overdeck', path: projectPath });
      mocks.isIssueClosed.mockResolvedValue(true);
      mocks.reapIssueResidue.mockResolvedValue([]);

      await reconcileClosedIssueAgents();

      expect(mocks.collectClosedIssueResidueSnapshot).toHaveBeenCalledTimes(1);
      rmSync(projectPath, { recursive: true, force: true });
    });
  });
});

describe('a closed issue of another dashboard (PAN-7850)', () => {
  let home: string;
  let restore: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    clearReapedResidueMemo();
    home = mkdtempSync(join(tmpdir(), 'closed-issue-elsewhere-'));
    process.env.OVERDECK_HOME = home;
    restore = usersHomeInUse('projects: [');
    const project = join(home, 'project');
    mkdirSync(join(project, 'workspaces', 'feature-pan-1613'), { recursive: true });
    mkdirSync(join(home, 'agents', 'agent-pan-1614'), { recursive: true });
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: { path: project } }]);
    mocks.resolveProjectForIssue.mockReturnValue({ path: project });
    mocks.listRunningAgents.mockReturnValue(Effect.succeed([{ id: 'agent-pan-1613', issueId: 'PAN-1613', role: 'work', status: 'running' }]));
    mocks.listLiveAgentIds.mockResolvedValue(new Set(['strike-pan-1613']));
    mocks.collectClosedIssueResidueSnapshot.mockResolvedValue({ docker: null, sessionNames: new Set<string>() });
    mocks.hasClosedIssueResidue.mockResolvedValue(true);
    mocks.isIssueClosed.mockResolvedValue(true);
    mocks.stopAnswer.mockResolvedValue('stop');
    mocks.exec.mockImplementation((_command: string, opts: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const cb = typeof opts === 'function' ? opts : callback;
      cb?.(null, { stdout: 'overdeck-feature-pan-1615_devnet\n', stderr: '' });
      return { on: vi.fn() };
    });
  });

  afterEach(() => {
    restore();
    rmSync(home, { recursive: true, force: true });
    delete process.env.OVERDECK_HOME;
  });

  it.each([
    ['patrol', () => reconcileClosedIssueAgents()],
    ['closed event', () => handleIssueStatusChangedClosed('PAN-1613')],
  ])('is not asked about, stopped or cleaned up: %s', async (_name, run) => {
    expect(await run()).toEqual([]);
    expect(mocks.isIssueClosed).not.toHaveBeenCalled();
    expect(mocks.stopAgent).not.toHaveBeenCalled();
    expect(mocks.reapIssueResidue).not.toHaveBeenCalled();
  });
});
