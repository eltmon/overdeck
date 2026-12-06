import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exec: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const exec = vi.fn();
  (exec as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.exec;
  return { ...actual, exec };
});

const { getForgeAdapter } = await import('../forge.js');

const DANGEROUS_TITLE = 'PAN-1: Fix `pan done` $(touch x) "quoted"';

describe('forge createReviewArtifact title injection safety (PAN-6130)', () => {
  beforeEach(() => mocks.exec.mockReset());

  it('passes the GitHub PR title through an env var, never interpolated into the command string', async () => {
    mocks.exec
      .mockResolvedValueOnce({ stdout: '', stderr: '' }) // getExistingGitHubArtifact: no existing PR
      .mockResolvedValueOnce({ stdout: 'https://github.com/org/repo/pull/5\n', stderr: '' }) // gh pr create
      .mockResolvedValueOnce({ stdout: '', stderr: '' }); // post-create lookup

    await getForgeAdapter('github').createReviewArtifact({
      title: DANGEROUS_TITLE,
      sourceBranch: 'feature/pan-1',
      targetBranch: 'main',
      cwd: '/repos/org/repo',
    });

    const createCall = mocks.exec.mock.calls[1]!;
    const [command, options] = createCall as [string, { env?: Record<string, string | undefined> }];
    expect(command).toContain('--title "$PAN_PR_TITLE"');
    expect(command).not.toContain(DANGEROUS_TITLE);
    expect(options.env?.PAN_PR_TITLE).toBe(DANGEROUS_TITLE);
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
