import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

let mockExecAsync: ReturnType<typeof vi.fn>;
let mockRunGh: ReturnType<typeof vi.fn>;

const { mockLinearIssues, mockLinearIssueLabels } = vi.hoisted(() => ({
  mockLinearIssues: vi.fn().mockResolvedValue({ nodes: [] }),
  mockLinearIssueLabels: vi.fn().mockResolvedValue({ nodes: [] }),
}));

vi.mock('child_process', () => ({
  exec: vi.fn(),
  execFile: vi.fn(),
}));
vi.mock('util', () => ({
  promisify: () => (...args: any[]) => mockExecAsync(...args),
}));
// PAN-6698: every gh call goes through the metered door, as an argument vector.
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({
  runGh: (...args: any[]) => mockRunGh(...args),
}));
vi.mock('../../../../src/lib/agents.js', async () => {
  const { Effect } = await import('effect');
  return {
    getAgentState: vi.fn(() => null),
    getAgentStateAsync: vi.fn().mockResolvedValue(null),
    getAgentStateProgram: vi.fn(() => Effect.succeed(null)),
    markAgentStoppedState: vi.fn((state: unknown) => state),
    saveAgentState: vi.fn(() => Effect.succeed(undefined)),
    saveAgentStateAsync: vi.fn().mockResolvedValue(undefined),
    saveAgentStateProgram: vi.fn(() => Effect.succeed(undefined)),
  };
});

// Mock lifecycle helpers used by close-issue
vi.mock('../../../../src/lib/lifecycle/types.js', () => ({
  stepOk: (step: string, details?: string[]) => ({ step, success: true, skipped: false, details }),
  stepSkipped: (step: string, details?: string[]) => ({ step, success: true, skipped: true, details }),
  stepFailed: (step: string, error: string) => ({ step, success: false, skipped: false, error }),
  getLinearApiKey: vi.fn().mockResolvedValue(null),
}));

vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () {
    return {
      issues: mockLinearIssues,
      issueLabels: mockLinearIssueLabels,
      createIssueLabel: vi.fn(),
    };
  }),
}));

import { Effect } from 'effect';
import { closeIssue as closeIssueProgram, POST_MERGE_RESIDUE_LABELS, WORKFLOW_LABELS } from '../../../../src/lib/lifecycle/close-issue.js';

const closeIssue = (...args: Parameters<typeof closeIssueProgram>) =>
  Effect.runPromise(closeIssueProgram(...args));

describe('close-issue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecAsync = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    mockRunGh = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'pr' && args[1] === 'list') return { stdout: '' };
      return { stdout: '' };
    });
    mockLinearIssues.mockResolvedValue({ nodes: [] });
    mockLinearIssueLabels.mockResolvedValue({ nodes: [] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('GitHub issue close', () => {
    it('should close a GitHub issue via gh CLI', async () => {
      mockRunGh.mockResolvedValue({ stdout: '' });

      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx);
      const closeResult = results.find(r => r.step === 'close-issue:transition');
      expect(closeResult).toBeDefined();
      expect(closeResult!.success).toBe(true);
      expect(mockRunGh).toHaveBeenCalledWith(
        ['pr', 'list', '--repo', 'eltmon/overdeck', '--head', 'feature/pan-100', '--state', 'open', '--json', 'number,mergedAt,mergeCommit,isCrossRepository', '--limit', '100'],
        { caller: 'lifecycle', timeout: 0 },
      );
      expect(mockRunGh).toHaveBeenCalledWith(
        ['issue', 'close', '100', '--repo', 'eltmon/overdeck'],
        { caller: 'lifecycle', timeout: 0 },
      );
    });

    it('passes a close comment with spaces and quotes as one argument', async () => {
      const comment = 'Closed out. Deleted "feature/pan-100" and $HOME stays literal';
      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      await closeIssue(ctx, { comment, applyLabel: false });

      expect(mockRunGh).toHaveBeenCalledWith(
        ['issue', 'close', '100', '--repo', 'eltmon/overdeck', '--comment', comment],
        { caller: 'lifecycle', timeout: 0 },
      );
    });

    it('closes a merged open PR with the lifecycle comment as one argument', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (args[0] === 'pr' && args[1] === 'list') {
          return { stdout: JSON.stringify([{ number: 77, mergedAt: '2026-07-26T12:00:00Z', mergeCommit: { oid: 'abc' }, isCrossRepository: false }]) };
        }
        return { stdout: '' };
      });
      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx, { applyLabel: false });

      expect(results.find(r => r.step === 'close-issue:close-pr')).toMatchObject({ success: true, skipped: false });
      expect(mockRunGh).toHaveBeenCalledWith(
        ['pr', 'close', '77', '--repo', 'eltmon/overdeck', '--comment', 'Merged via Overdeck lifecycle'],
        { caller: 'lifecycle', timeout: 0 },
      );
    });

    it('should include the PR-close step for GitHub issues', async () => {
      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx);
      const prResult = results.find(r => r.step === 'close-issue:close-pr');
      expect(prResult).toBeDefined();
      expect(prResult!.success).toBe(true);
    });

    it('should skip PR close when no open PR exists', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (args[0] === 'pr' && args[1] === 'list') return { stdout: '' };
        return { stdout: '' };
      });

      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx);
      const prResult = results.find(r => r.step === 'close-issue:close-pr');
      expect(prResult).toBeDefined();
      expect(prResult!.skipped).toBe(true);
    });

    it('should not attempt PR close for non-GitHub issues', async () => {
      const ctx = {
        issueId: 'MIN-100',
        projectPath: '/tmp/test',
      };

      // Will fail to close (no tracker available), but should not attempt PR close
      const results = await closeIssue(ctx);
      const prResult = results.find(r => r.step === 'close-issue:close-pr');
      expect(prResult).toBeUndefined();
    });

    it('should apply labels on GitHub', async () => {
      mockRunGh.mockResolvedValue({ stdout: '' });

      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx, { applyLabel: true });
      const labelResult = results.find(r => r.step === 'close-issue:label');
      expect(labelResult).toBeDefined();
      expect(labelResult!.success).toBe(true);
      expect(mockRunGh).toHaveBeenCalledWith(
        ['label', 'create', 'closed-out', '--repo', 'eltmon/overdeck', '--color', '1d4ed8', '--description', 'Verified and closed out', '--force'],
        { caller: 'lifecycle', timeout: 0 },
      );
      expect(mockRunGh).toHaveBeenCalledWith(
        ['issue', 'view', '100', '--repo', 'eltmon/overdeck', '--json', 'labels', '--jq', '[.labels[].name]'],
        { caller: 'lifecycle', timeout: 0 },
      );
      // No workflow label is on the issue, so the edit carries no --remove-label.
      expect(mockRunGh).toHaveBeenCalledWith(
        ['issue', 'edit', '100', '--repo', 'eltmon/overdeck', '--add-label', 'closed-out'],
        { caller: 'lifecycle', timeout: 0 },
      );
    });

    it('still edits the issue when creating the closed-out label fails', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (args[0] === 'label' && args[1] === 'create') throw new Error('label create refused');
        return { stdout: '' };
      });

      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx, { applyLabel: true });

      expect(results.find(r => r.step === 'close-issue:label')).toMatchObject({ success: true, skipped: false });
      expect(mockRunGh).toHaveBeenCalledWith(
        ['issue', 'edit', '100', '--repo', 'eltmon/overdeck', '--add-label', 'closed-out'],
        { caller: 'lifecycle', timeout: 0 },
      );
    });

    it('adds closed-out and removes workflow labels in one GitHub edit', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (args[0] === 'issue' && args[1] === 'view' && args[args.indexOf('--json') + 1] === 'labels') {
          return { stdout: JSON.stringify(['verifying-on-main', 'needs-close-out', 'merged', 'ready']) };
        }
        return { stdout: '' };
      });

      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      await closeIssue(ctx, { applyLabel: true });

      const editCalls = mockRunGh.mock.calls
        .filter(([args]: [string[]]) => args[0] === 'issue' && args[1] === 'edit' && args[2] === '100');
      expect(editCalls).toHaveLength(1);
      // Each flag and each label is its own argument, in CLOSE_OUT_LABELS_TO_REMOVE order.
      expect(editCalls[0]).toEqual([
        [
          'issue', 'edit', '100', '--repo', 'eltmon/overdeck', '--add-label', 'closed-out',
          '--remove-label', 'needs-close-out',
          '--remove-label', 'verifying-on-main',
          '--remove-label', 'merged',
          '--remove-label', 'ready',
        ],
        { caller: 'lifecycle', timeout: 0 },
      ]);
    });

    it('should skip labels when applyLabel is false', async () => {
      mockRunGh.mockResolvedValue({ stdout: '' });

      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx, { applyLabel: false });
      const labelResult = results.find(r => r.step === 'close-issue:label');
      expect(labelResult).toBeUndefined();
    });
  });

  describe('labelOnly mode', () => {
    it('should skip issue transition when labelOnly is true', async () => {
      mockRunGh.mockResolvedValue({ stdout: '' });

      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
        github: { owner: 'eltmon', repo: 'overdeck', number: 100 },
      };

      const results = await closeIssue(ctx, { labelOnly: true });
      const closeResult = results.find(r => r.step === 'close-issue:transition');
      expect(closeResult).toBeUndefined();
    });
  });

  describe('tracker label management', () => {
    it('removes workflow and post-merge residue labels through the tracker abstraction', async () => {
      const updateIssue = vi.fn(() => Effect.succeed(undefined));
      const tracker = {
        name: 'github',
        transitionIssue: vi.fn(() => Effect.succeed(undefined)),
        addComment: vi.fn(() => Effect.succeed(undefined)),
        getIssue: vi.fn(() => Effect.succeed({
          labels: ['bug', 'merged', 'ready', 'needs-close-out', 'verifying-on-main'],
        })),
        updateIssue,
      } as any;
      const ctx = {
        issueId: 'PAN-100',
        projectPath: '/tmp/test',
      };

      await closeIssue(ctx, { tracker, applyLabel: true });

      expect(updateIssue).toHaveBeenCalledWith('PAN-100', {
        labels: ['bug', 'closed-out'],
      });
    });
  });

  describe('Linear label management', () => {
    it('removes workflow and post-merge residue labels when applying closed-out', async () => {
      const update = vi.fn().mockResolvedValue(undefined);
      const labels = vi.fn().mockResolvedValue({
        nodes: [
          { id: 'bug-id', name: 'bug' },
          { id: 'merged-id', name: 'merged' },
          { id: 'ready-id', name: 'ready' },
          { id: 'needs-close-out-id', name: 'needs-close-out' },
        ],
      });
      mockLinearIssues.mockResolvedValue({
        nodes: [{ labels, update }],
      });
      mockLinearIssueLabels.mockResolvedValue({
        nodes: [{ id: 'closed-out-id', name: 'closed-out' }],
      });
      const { getLinearApiKey } = await import('../../../../src/lib/lifecycle/types.js');
      vi.mocked(getLinearApiKey).mockResolvedValueOnce('linear-key');
      const ctx = {
        issueId: 'MIN-100',
        projectPath: '/tmp/test',
      };

      const results = await closeIssue(ctx, { applyLabel: true, labelOnly: true });

      expect(results.find(r => r.step === 'close-issue:label')?.success).toBe(true);
      expect(update).toHaveBeenCalledWith({ labelIds: ['bug-id', 'closed-out-id'] });
    });
  });
});

describe('WORKFLOW_LABELS — canonical current-phase labels stripped on close', () => {
  it('includes every current-phase label so all close paths clear them', () => {
    for (const label of ['in-progress', 'in-review', 'planned', 'in-planning', 'verifying-on-main', 'ready-for-merge', 'needs-close-out']) {
      expect(WORKFLOW_LABELS).toContain(label);
    }
  });

  it("includes 'planned' (regression: its absence left ~82 closed issues falsely labelled)", () => {
    expect(WORKFLOW_LABELS).toContain('planned');
  });
});

describe('POST_MERGE_RESIDUE_LABELS — non-terminal post-merge labels stripped on close-out', () => {
  it("contains exactly 'merged' and 'ready' without changing WORKFLOW_LABELS", () => {
    expect(POST_MERGE_RESIDUE_LABELS).toEqual(['merged', 'ready']);
    expect(WORKFLOW_LABELS).not.toContain('merged');
    expect(WORKFLOW_LABELS).not.toContain('ready');
  });
});
