import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exec: vi.fn(), runGh: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const exec = vi.fn();
  (exec as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.exec;
  return { ...actual, exec };
});

// PAN-6698: gh goes through the metered door, which execs an argument vector with no shell.
vi.mock('../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));

const { getForgeAdapter } = await import('../forge.js');

const DANGEROUS_TITLE = 'PAN-1: Fix `pan done` $(touch x) "quoted"';

describe('forge createReviewArtifact title injection safety (PAN-6130)', () => {
  beforeEach(() => {
    mocks.exec.mockReset();
    mocks.runGh.mockReset();
  });

  it('passes the GitHub PR title as one argv element, never through a shell', async () => {
    mocks.runGh
      .mockResolvedValueOnce({ stdout: '' }) // getExistingGitHubArtifact: no existing PR
      .mockResolvedValueOnce({ stdout: 'https://github.com/org/repo/pull/5\n' }) // gh pr create
      .mockResolvedValueOnce({ stdout: '' }); // post-create lookup

    await getForgeAdapter('github').createReviewArtifact({
      title: DANGEROUS_TITLE,
      sourceBranch: 'feature/pan-1',
      targetBranch: 'main',
      cwd: '/repos/org/repo',
    });

    const [args, options] = mocks.runGh.mock.calls[1]! as [string[], Record<string, unknown>];
    expect(args).toEqual(['pr', 'create', '--head', 'feature/pan-1', '--base', 'main', '--title', DANGEROUS_TITLE]);
    expect(options).toEqual({ caller: 'merge', cwd: '/repos/org/repo', timeout: 0 });
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it('passes the GitLab MR title through an env var alongside PAN_MR_BODY, never interpolated', async () => {
    mocks.exec
      .mockResolvedValueOnce({ stdout: '', stderr: '' }) // getExistingGitLabArtifact: no existing MR
      .mockResolvedValueOnce({ stdout: 'https://gitlab.com/org/repo/-/merge_requests/5\n', stderr: '' }) // glab mr create
      .mockResolvedValueOnce({ stdout: '', stderr: '' }); // post-create lookup

    await getForgeAdapter('gitlab').createReviewArtifact({
      title: DANGEROUS_TITLE,
      body: 'Some body',
      sourceBranch: 'feature/pan-1',
      targetBranch: 'main',
      cwd: '/repos/org/repo',
    });

    const createCall = mocks.exec.mock.calls[1]!;
    const [command, options] = createCall as [string, { env?: Record<string, string | undefined> }];
    expect(command).toContain('--title "$PAN_MR_TITLE"');
    expect(command).not.toContain(DANGEROUS_TITLE);
    expect(options.env?.PAN_MR_TITLE).toBe(DANGEROUS_TITLE);
    expect(options.env?.PAN_MR_BODY).toBe('Some body');
  });
});
