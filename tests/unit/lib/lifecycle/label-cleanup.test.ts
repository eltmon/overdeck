import { describe, it, expect, beforeEach, vi } from 'vitest';

// Use vi.hoisted to avoid initialization order issues
const { mockExecAsync, mockRunGh, mockGetLinearApiKey } = vi.hoisted(() => ({
  mockExecAsync: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  mockRunGh: vi.fn().mockResolvedValue({ stdout: '' }),
  mockGetLinearApiKey: vi.fn().mockReturnValue(null),
}));

vi.mock('child_process', () => ({
  exec: vi.fn(),
}));
vi.mock('util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('util')>();
  return {
    ...actual,
    promisify: () => mockExecAsync,
  };
});
// PAN-6698: every gh call goes through the metered door, as an argument vector.
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh: mockRunGh }));

vi.mock('../../../../src/lib/lifecycle/types.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/lifecycle/types.js')>();
  return {
    ...actual,
    getLinearApiKey: mockGetLinearApiKey,
  };
});

// Linear SDK mock — controls what the SDK returns per-test
const mockIssueUpdate = vi.fn().mockResolvedValue({});
const mockIssueLabels = vi.fn().mockResolvedValue({ nodes: [] });
const mockClientIssues = vi.fn();
const mockClientIssueLabels = vi.fn();
const mockClientCreateIssueLabel = vi.fn();

vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () { return {
    issues: mockClientIssues,
    issueLabels: mockClientIssueLabels,
    createIssueLabel: mockClientCreateIssueLabel,
  }; }),
}));

import { Effect } from 'effect';
import { cleanupMergedLabels as cleanupMergedLabelsProgram } from '../../../../src/lib/lifecycle/label-cleanup.js';

const cleanupMergedLabels = (...args: Parameters<typeof cleanupMergedLabelsProgram>) =>
  Effect.runPromise(cleanupMergedLabelsProgram(...args));

describe('cleanupMergedLabels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetLinearApiKey.mockReturnValue(null); // Default: no Linear
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mockRunGh.mockReset();
    mockRunGh.mockResolvedValue({ stdout: '' });
  });

  describe('GitHub', () => {
    const door = { caller: 'lifecycle', timeout: 0 };
    const ghCalls = (): string[][] => mockRunGh.mock.calls.map((c: any[]) => c[0] as string[]);
    const isLabelRead = (args: string[]) =>
      args[0] === 'issue' && args[1] === 'view' && args[args.indexOf('--json') + 1] === 'labels';

    const ctx = {
      issueId: 'PAN-338',
      projectPath: '/tmp/test',
      github: { owner: 'eltmon', repo: 'overdeck', number: 338 },
    };

    it('returns ok with merged label applied', async () => {
      const result = await cleanupMergedLabels(ctx);

      expect(result.step).toBe('label-cleanup:merged');
      expect(result.success).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.details?.some(d => d.includes('merged'))).toBe(true);
    });

    it('calls gh label create to ensure merged label exists', async () => {
      await cleanupMergedLabels(ctx);

      // The description has spaces: it arrives as one argument.
      expect(mockRunGh).toHaveBeenCalledWith(
        ['label', 'create', 'merged', '--repo', 'eltmon/overdeck', '--color', '0e8a16', '--description', 'Merged to main', '--force'],
        door,
      );
    });

    it('still adds the merged label when creating it fails', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (args[0] === 'label' && args[1] === 'create') throw new Error('label create refused');
        return { stdout: '' };
      });

      const result = await cleanupMergedLabels(ctx);

      expect(result.success).toBe(true);
      expect(mockRunGh).toHaveBeenCalledWith(['issue', 'edit', '338', '--repo', 'eltmon/overdeck', '--add-label', 'merged'], door);
    });

    it('calls gh issue edit to add merged label', async () => {
      await cleanupMergedLabels(ctx);

      expect(mockRunGh).toHaveBeenCalledWith(['issue', 'edit', '338', '--repo', 'eltmon/overdeck', '--add-label', 'merged'], door);
    });

    // PAN-5279: an open epic's slice merge strips workflow labels but never adds `merged`.
    it('removes workflow labels without adding merged when addMergedLabel is false', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (isLabelRead(args)) return { stdout: 'in-review\nepic\n' };
        return { stdout: '' };
      });

      const result = await cleanupMergedLabels(ctx, { addMergedLabel: false });

      const calls = ghCalls();
      expect(calls.some(c => c.includes('--add-label'))).toBe(false);
      expect(calls.some(c => c[0] === 'label' && c[1] === 'create')).toBe(false);
      expect(calls).toContainEqual(['issue', 'view', '338', '--repo', 'eltmon/overdeck', '--json', 'labels', '--jq', '.labels[].name']);
      expect(calls.filter(c => c.includes('--remove-label'))).toEqual([
        ['issue', 'edit', '338', '--repo', 'eltmon/overdeck', '--remove-label', 'in-review'],
      ]);
      expect(result.success).toBe(true);
    });

    it('adds merged and removes the workflow labels that are there in one edit (PAN-7381)', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (isLabelRead(args)) return { stdout: 'in-review\nin-progress\nbug\n' };
        return { stdout: '' };
      });

      await cleanupMergedLabels(ctx);

      expect(ghCalls().map((c) => c.slice(0, 2).join(' '))).toEqual(['issue view', 'label create', 'issue edit']);
      expect(ghCalls().at(-1)).toEqual(['issue', 'edit', '338', '--repo', 'eltmon/overdeck', '--add-label', 'merged', '--remove-label', 'in-review', '--remove-label', 'in-progress']);
      for (const [, options] of mockRunGh.mock.calls) expect(options).toEqual(door);
    });

    it('writes nothing when nothing changes (PAN-7381)', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => ({ stdout: isLabelRead(args) ? 'merged\nepic\n' : '' }));
      expect((await cleanupMergedLabels(ctx)).success).toBe(true);
      expect((await cleanupMergedLabels(ctx, { addMergedLabel: false })).success).toBe(true);
      expect(ghCalls().map((c) => c.slice(0, 2).join(' '))).toEqual(['issue view', 'issue view']);
    });

    it('adds merged alone when the labels cannot be read, and says that none was removed (PAN-7381)', async () => {
      mockRunGh.mockImplementation(async (args: string[]) => {
        if (isLabelRead(args)) throw new Error('offline');
        return { stdout: '' };
      });
      const result = await cleanupMergedLabels(ctx);
      expect(ghCalls().filter((c) => c[1] === 'edit')).toEqual([['issue', 'edit', '338', '--repo', 'eltmon/overdeck', '--add-label', 'merged']]);
      expect(result.details?.join(' ')).toContain('could not be read');
    });

    it('returns stepFailed when gh CLI throws', async () => {
      mockRunGh.mockRejectedValue(new Error('gh: command not found'));

      const result = await cleanupMergedLabels(ctx);

      expect(result.step).toBe('label-cleanup:merged');
      expect(result.success).toBe(false);
      expect(result.error).toContain('gh: command not found');
    });
  });

  describe('Linear', () => {
    const ctx = { issueId: 'PAN-338', projectPath: '/tmp/test' };

    /** Minimal mock for a Linear issue node */
    function makeIssueNode(labelNames: string[] = ['in-review', 'in-progress']) {
      return {
        update: mockIssueUpdate,
        labels: mockIssueLabels.mockResolvedValue({
          nodes: labelNames.map((name, i) => ({ id: `label-${i}`, name })),
        }),
      };
    }

    beforeEach(() => {
      mockGetLinearApiKey.mockReturnValue('test-linear-key');
    });

    it('applies merged label and removes workflow labels (happy path)', async () => {
      mockClientIssues.mockResolvedValue({ nodes: [makeIssueNode()] });
      mockClientIssueLabels.mockResolvedValue({ nodes: [{ id: 'merged-label-id', name: 'merged' }] });

      const result = await cleanupMergedLabels(ctx);

      expect(result.step).toBe('label-cleanup:merged');
      expect(result.success).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.details?.some(d => d.includes('merged'))).toBe(true);
      // update() was called with labelIds that include the merged label
      expect(mockIssueUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ labelIds: expect.arrayContaining(['merged-label-id']) }),
      );
    });

    it('creates merged label when it does not exist', async () => {
      mockClientIssues.mockResolvedValue({ nodes: [makeIssueNode()] });
      mockClientIssueLabels.mockResolvedValue({ nodes: [] }); // label doesn't exist
      mockClientCreateIssueLabel.mockResolvedValue({
        issueLabel: Promise.resolve({ id: 'new-merged-id' }),
      });

      const result = await cleanupMergedLabels(ctx);

      expect(result.success).toBe(true);
      expect(mockClientCreateIssueLabel).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'merged' }),
      );
      expect(mockIssueUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ labelIds: expect.arrayContaining(['new-merged-id']) }),
      );
    });

    it('returns skipped when issue not found in Linear', async () => {
      mockClientIssues.mockResolvedValue({ nodes: [] });

      const result = await cleanupMergedLabels(ctx);

      expect(result.step).toBe('label-cleanup:merged');
      expect(result.skipped).toBe(true);
    });

    it('returns stepFailed when Linear SDK throws', async () => {
      mockClientIssues.mockRejectedValue(new Error('Linear API error'));

      const result = await cleanupMergedLabels(ctx);

      expect(result.step).toBe('label-cleanup:merged');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Linear API error');
    });

    it('strips workflow labels from existing label IDs before applying merged', async () => {
      makeIssueNode(['in-review', 'in-progress', 'merge-agent', 'bug']);
      mockClientIssues.mockResolvedValue({
        nodes: [makeIssueNode(['in-review', 'in-progress', 'merge-agent', 'bug'])],
      });
      mockClientIssueLabels.mockResolvedValue({ nodes: [{ id: 'merged-id', name: 'merged' }] });

      await cleanupMergedLabels(ctx);

      const updateArg = mockIssueUpdate.mock.calls[0][0];
      const labelIds: string[] = updateArg.labelIds;
      // bug label should survive, workflow labels should not
      expect(labelIds).toContain('merged-id');
      // in-review, in-progress, merge-agent nodes had ids label-0, label-1, label-2
      expect(labelIds).not.toContain('label-0'); // in-review
      expect(labelIds).not.toContain('label-1'); // in-progress
      expect(labelIds).not.toContain('label-2'); // merge-agent
      expect(labelIds).toContain('label-3');     // bug — preserved
    });
  });

  describe('no tracker', () => {
    it('returns skipped when no GitHub context and no Linear key', async () => {
      const ctx = { issueId: 'PAN-338', projectPath: '/tmp/test' };

      const result = await cleanupMergedLabels(ctx);

      expect(result.step).toBe('label-cleanup:merged');
      expect(result.skipped).toBe(true);
    });
  });
});
