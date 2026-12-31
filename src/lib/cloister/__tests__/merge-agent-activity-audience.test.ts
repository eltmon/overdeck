/**
 * PAN-6732 WI-2: the rows the merge path writes. Cleanup steps are one issue's history, so they are
 * `timeline` and carry the issueId; the failure row says the merge landed when only its label step failed.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmitActivityOptions } from '../../activity-logger.js';

const mocks = vi.hoisted(() => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
  runGh: vi.fn(),
  closeAgentPane: vi.fn(),
  isAlive: vi.fn(),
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
vi.mock('../../overdeck/issue-projects.js', () => ({ getIssueWorkspacePath: () => null }));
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

import { postMergeLifecycle, resetPostMergeState } from '../merge-agent.js';

const rows = () => mocks.emitActivityEntry.mock.calls.map(([row]) => row as EmitActivityOptions);

describe('merge path activity rows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
    resetPostMergeState('PAN-1');
    mocks.runGh.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.closeAgentPane.mockResolvedValue(true);
    mocks.isAlive.mockResolvedValue({ alive: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('merge cleanup rows are timeline and carry the issueId', async () => {
    await postMergeLifecycle('PAN-1', '/workspace', 'feature/pan-1');

    expect(rows().map((row) => row.message)).toEqual([
      'Freed resources: closed terminal for agent-pan-1',
      'Removed Docker stack/network for PAN-1: Removed network',
      'Labels cleaned',
      'Killed 1 reviewer session(s) for PAN-1 on merge',
      'Killed 1 review/test/ship session(s) for PAN-1 on merge',
      'Merge completed for PAN-1',
      'Merged PAN-1. Awaiting close-out (verify on main).',
    ]);
    for (const row of rows()) {
      expect(row).toMatchObject({ audience: 'timeline', issueId: 'PAN-1', level: 'success' });
    }
  });

  it('a live terminal that stays open after the merge is a timeline error: the merge itself did not fail', async () => {
    mocks.closeAgentPane.mockResolvedValue(false);
    mocks.isAlive.mockResolvedValue({ alive: true });

    await postMergeLifecycle('PAN-1', '/workspace', 'feature/pan-1');

    expect(rows()[0]).toMatchObject({
      message: 'Could not close the live terminal for agent-pan-1 after merge',
      audience: 'timeline',
      issueId: 'PAN-1',
      level: 'error',
    });
  });

  it('a failed label transition says the merge landed, as a timeline warning', async () => {
    mocks.runGh.mockImplementation(async (args: string[]) => {
      if (args.includes('--add-label')) throw new Error('tracker transition failed');
      return { stdout: '', stderr: '' };
    });

    await expect(postMergeLifecycle('PAN-1', '/workspace', 'feature/pan-1')).rejects.toThrow('tracker transition failed');

    const row = rows().at(-1)!;
    expect(row).toMatchObject({ level: 'warn', audience: 'timeline', issueId: 'PAN-1' });
    expect(row.message).toMatch(/^Merged PAN-1, but the post-merge label transition failed: .*tracker transition failed/);
    expect(rows().some((entry) => entry.message.startsWith('Merge failed'))).toBe(false);
    expect(mocks.emitActivityTts).not.toHaveBeenCalled();
  });
});
