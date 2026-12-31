import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../tracker-utils.js', () => ({
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: vi.fn(),
}));

// PAN-6698: the label edit goes through the metered door, as an argument vector.
vi.mock('../../github-quota/run-gh.js', () => ({
  runGh: vi.fn(),
}));

vi.mock('../../tracker/github-issue-write.js', () => ({
  githubIssueWriteRefusal: vi.fn(),
}));

import { applyIssueParkedLabel, applyIssueReleasedLabel, removeIssueReleasedLabel, removeParkedLabelOrSay, PARKED_LABEL } from '../label-ops.js';
import { resolveGitHubIssue } from '../../tracker-utils.js';
import { runGh } from '../../github-quota/run-gh.js';
import { githubIssueWriteRefusal } from '../../tracker/github-issue-write.js';

const mockRunGh = vi.mocked(runGh);
const mockResolve = vi.mocked(resolveGitHubIssue);

beforeEach(() => {
  vi.clearAllMocks();
  mockRunGh.mockResolvedValue({ stdout: '' });
  vi.mocked(githubIssueWriteRefusal).mockResolvedValue(null);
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

    expect(await removeParkedLabelOrSay('PAN-1866', ['parked'])).toBeNull();

    expect(mockRunGh).toHaveBeenCalledWith(
      ['issue', 'edit', '1866', '--repo', 'eltmon/overdeck', '--remove-label', PARKED_LABEL],
      { caller: 'lifecycle', timeout: 0 },
    );
  });

  it('says why a label was not added, and does not reject (PAN-8032)', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });
    mockRunGh.mockRejectedValue(new Error("'parked' not found"));

    expect(await applyIssueParkedLabel('PAN-1866')).toBe('the label "parked" could not be added: \'parked\' not found');
  });

  it('counts a label that the repository does not know as removed', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });
    mockRunGh.mockRejectedValue(new Error("'released' not found"));

    expect(await removeIssueReleasedLabel('PAN-1866')).toBeNull();
  });

  it('writes nothing and says so when the issue is not a GitHub issue', async () => {
    mockResolve.mockReturnValue({ isGitHub: false });

    expect(await applyIssueParkedLabel('MIN-999')).toContain('cannot change labels in its tracker');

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

describe('removeParkedLabelOrSay (PAN-7962)', () => {
  it('says why the label is still there', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });
    mockRunGh.mockRejectedValue(new Error('error connecting to api.github.com\ncheck your connection'));
    expect(await removeParkedLabelOrSay('PAN-1866', ['parked'])).toBe('the label "parked" could not be removed: error connecting to api.github.com');
  });

  it('counts a label that the repository does not know as gone', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });
    mockRunGh.mockRejectedValue(new Error("Command failed: gh issue edit\n'parked' not found"));
    expect(await removeParkedLabelOrSay('PAN-1866', [])).toBeNull();
  });

  it('is stopped by another tracker only when the issue has the label', async () => {
    mockResolve.mockReturnValue({ isGitHub: false });
    expect(await removeParkedLabelOrSay('MIN-9', [])).toBeNull();
    expect(await removeParkedLabelOrSay('MIN-9', ['Parked'])).toContain('cannot change labels in its tracker');
    expect(mockRunGh).not.toHaveBeenCalled();
  });
});

describe('Release (PAN-8053)', () => {
  it('says that another tracker takes no label', async () => {
    mockResolve.mockReturnValue({ isGitHub: false });

    expect(await applyIssueReleasedLabel('MIN-9')).toBe('Overdeck cannot change labels in its tracker.');

    expect(mockRunGh).not.toHaveBeenCalled();
  });

  it('says why a write was refused', async () => {
    mockResolve.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1866 });
    vi.mocked(githubIssueWriteRefusal).mockResolvedValue('another dashboard acts on it');

    expect(await applyIssueReleasedLabel('PAN-1866')).toBe('another dashboard acts on it');

    expect(mockRunGh).not.toHaveBeenCalled();
  });
});
