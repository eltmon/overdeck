/** PAN-7616: the `merge.completed` entry keeps when the checks passed, because the rows of a merged pull request are soon gone. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
  runGh: vi.fn(),
  closeAgentPane: vi.fn(),
  isAlive: vi.fn(),
  workspace: '',
}));

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: mocks.emitActivityEntry,
  emitActivityTts: mocks.emitActivityTts,
}));
vi.mock('../merge-verification.js', () => ({
  verifyMergedBeforeLifecycle: async () => ({ merged: true, reason: 'merged on the forge' }),
}));
vi.mock('../merge-train.js', () => ({ runMergeTrainReconcile: async () => undefined }));
vi.mock('../advisory-followup.js', () => ({ fileAdvisoryFollowups: async () => undefined }));
vi.mock('../merged-docker-cleanup-worker.js', () => ({ enqueueMergedDockerCleanup: vi.fn() }));
vi.mock('../review-agent.js', () => ({ killAllReviewerSessions: async () => ({ killed: ['agent-pan-1-review'] }) }));
vi.mock('../../overdeck/issue-projects.js', () => ({ getIssueWorkspacePath: () => mocks.workspace }));
vi.mock('../../overdeck/derived-issue-state.js', () => ({ readIssueFromTracker: async () => null }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tracker-utils.js')>()),
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'test', repo: 'test', number: 1 }),
  resolveTrackerType: () => 'github',
}));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'overdeck' }),
  getProjectSync: () => ({ name: 'Overdeck', path: '/workspace' }),
  findProjectByPath: () => ({ name: 'Overdeck', path: '/workspace', github_repo: 'acme/web' }),
}));
vi.mock('../../lifecycle/label-cleanup.js', () => ({
  cleanupMergedLabels: () => Effect.succeed({ success: true, skipped: false, details: ['Labels cleaned'] }),
}));
// The two steps of an issue that spans projects; `merge-agent-labels.test.ts` has the one write.
vi.mock('../merged-ticket-write.js', () => ({ writesLabelsAtOnce: () => false, writeMergedTicket: vi.fn(), reopenAfterMerge: vi.fn(async () => undefined) }));
vi.mock('../../workspace-manager/docker.js', () => ({
  teardownWorkspaceDockerByName: async () => ({ networkRemoved: true, steps: ['Removed network'] }),
}));
vi.mock('../../tmux.js', () => ({
  killSession: () => Effect.void,
  listSessionNames: () => Effect.succeed(['agent-pan-1-test']),
}));
vi.mock('../../terminal-backends/launch.js', () => ({
  closeAgentPane: mocks.closeAgentPane,
  closeIssuePanes: async () => [],
}));
vi.mock('../../agents/liveness.js', () => ({ isAlive: mocks.isAlive }));
vi.mock('../../agents.js', () => ({
  setAgentPaused: (id: string) => Effect.succeed(id === 'agent-pan-1' ? { id } : null),
  getAgentState: (id: string) => ({ id, paused: true }),
  markAgentStoppedState: () => undefined,
  saveAgentState: () => Effect.void,
}));
vi.mock('../../memory/cli.js', () => ({ createResetMarker: async () => ({ id: 'reset-1' }) }));
vi.mock('../../config-yaml.js', () => ({ loadConfigSync: () => ({ config: { knowledge: { postMergeAutoRetro: false } } }) }));
vi.mock('../../telemetry/pipeline.js', () => ({ capturePipelineStageForIssue: async () => undefined }));
vi.mock('../../registry/feature-registry-population.js', () => ({ recordFeatureRegistryLifecycle: async () => undefined }));

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { setGitHubLocalState, type GitHubLocalState } from '../../github-state/local-state.js';
import { postMergeLifecycle, resetPostMergeState } from '../merge-agent.js';
import { readPipelineJournal } from '../pipeline-journal.js';

const check = (name: string, conclusion: string, completedAt: string) => ({ name, status: 'completed', conclusion, startedAt: null, completedAt });

describe('the merge.completed entry', () => {
  let release: (() => void) | undefined;
  const asked = vi.fn();
  const holds = (answer: () => unknown[]) => {
    release = setGitHubLocalState({
      pullRequestByHead: (repository: string, branch: string) => {
        asked(repository, branch);
        return { value: { checkRows: answer() }, confirmedAt: 1, restored: false };
      },
    } as unknown as GitHubLocalState);
  };
  const entry = async () => {
    await postMergeLifecycle('PAN-1', '/workspace', 'feature/pan-1');
    return readPipelineJournal(mocks.workspace).find(({ type }) => type === 'merge.completed');
  };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
    mocks.workspace = mkdtempSync(join(tmpdir(), 'pan-merge-checks-'));
    mkdirSync(join(mocks.workspace, '.overdeck'));
    resetPostMergeState('PAN-1');
    mocks.runGh.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.closeAgentPane.mockResolvedValue(true);
    mocks.isAlive.mockResolvedValue({ alive: false });
  });
  afterEach(() => {
    release?.();
    release = undefined;
    vi.restoreAllMocks();
    rmSync(mocks.workspace, { recursive: true, force: true });
  });

  it('carries the end of the newest green check', async () => {
    holds(() => [check('lint', 'success', '2026-12-27T10:04:00Z'), check('test', 'success', '2026-12-27T10:09:00Z')]);
    expect((await entry())?.data).toEqual({
      reason: 'merged on the forge', sourceBranch: 'feature/pan-1', checksPassedAt: Date.parse('2026-12-27T10:09:00Z'),
    });
    expect(asked).toHaveBeenCalledWith('acme/web', 'feature/pan-1');
  });

  it.each<[string, (() => unknown[]) | null]>([
    ['this process holds no GitHub state', null],
    ['the rows are gone', () => []],
    ['a check failed', () => [check('test', 'failure', '2026-12-27T10:09:00Z')]],
    ['the read fails', () => { throw new Error('store closed'); }],
  ])('is written without it when %s', async (_, answer) => {
    if (answer) holds(answer);
    expect((await entry())?.data).toEqual({ reason: 'merged on the forge', sourceBranch: 'feature/pan-1' });
  });
});
