import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../tracker-utils.js', () => ({
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: vi.fn(),
}));

// PAN-6698: the label edit goes through the metered door, as an argument vector.
vi.mock('../../github-quota/run-gh.js', () => ({
  runGh: vi.fn(),
}));

import { applyIssueParkedLabel, removeIssueParkedLabel, PARKED_LABEL } from '../label-ops.js';
import { resolveGitHubIssue } from '../../tracker-utils.js';
import { runGh } from '../../github-quota/run-gh.js';

const mockRunGh = vi.mocked(runGh);
const mockResolve = vi.mocked(resolveGitHubIssue);

beforeEach(() => {
  vi.clearAllMocks();
  mockRunGh.mockResolvedValue({ stdout: '' });
});

describe('applyIssueParkedLabel – FR-15 parked label on gate=blocked', () => {
  it('calls gh issue edit with parked label when issue resolves to GitHub', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });

    await applyIssueParkedLabel('PAN-1866');

    expect(mockRunGh).toHaveBeenCalledOnce();
    // The label is one argument: no shell quoting is left around it.
    expect(mockRunGh).toHaveBeenCalledWith(
      ['issue', 'edit', '1866', '--repo', 'eltmon/overdeck', '--add-label', PARKED_LABEL],
      { caller: 'lifecycle', timeout: 0 },
    );
  });

  it('removes the parked label with --remove-label', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });

    await removeIssueParkedLabel('PAN-1866');

    expect(mockRunGh).toHaveBeenCalledWith(
      ['issue', 'edit', '1866', '--repo', 'eltmon/overdeck', '--remove-label', PARKED_LABEL],
      { caller: 'lifecycle', timeout: 0 },
    );
  });

  it('ignores a failed edit, as the `|| true` shell form did', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });
    mockRunGh.mockRejectedValue(new Error("'parked' not found"));

    await expect(applyIssueParkedLabel('PAN-1866')).resolves.toBeUndefined();
  });

  it('is a no-op when the issue is not a GitHub issue', async () => {
    mockResolve.mockReturnValue({ isGitHub: false });

    await applyIssueParkedLabel('MIN-999');

    expect(mockRunGh).not.toHaveBeenCalled();
  });

  it('resolves the issueId via resolveGitHubIssue', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'acme', repo: 'myproject', prefix: 'ACME', number: 42 });

    await applyIssueParkedLabel('ACME-42');

    expect(mockResolve).toHaveBeenCalledWith('ACME-42');
    const [args] = mockRunGh.mock.calls[0]!;
    expect(args.slice(0, 5)).toEqual(['issue', 'edit', '42', '--repo', 'acme/myproject']);
  });
});
