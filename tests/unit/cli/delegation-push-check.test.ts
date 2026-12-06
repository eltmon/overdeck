/** PAN-4651 WI-13 (D-4651-7): unpushed commits before delegating to another machine. */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { checkUnpushedCommits, type GitRunner } from '../../../src/cli/commands/delegation-push-check.js';

const execFileAsync = promisify(execFile);

function gitError(message: string, code: number): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}

function git(answers: {
  count?: string | Error;
  unbornCount?: string | Error;
  branch?: string;
  merge?: string | Error;
  push?: Error | null;
}) {
  return vi.fn<GitRunner>(async (args) => {
    if (args[0] === 'rev-list') {
      if (args.includes('--remotes=origin')) {
        if (answers.unbornCount instanceof Error) throw answers.unbornCount;
        return { stdout: `${answers.unbornCount ?? '0'}\n` };
      }
      if (answers.count instanceof Error) throw answers.count;
      return { stdout: `${answers.count ?? '0'}\n` };
    }
    if (args[0] === 'branch') return { stdout: `${answers.branch ?? 'feature/pan-9'}\n` };
    if (args[0] === 'config') {
      if (answers.merge instanceof Error) throw answers.merge;
      return { stdout: `${answers.merge ?? ''}\n` };
    }
    if (args[0] === 'rev-parse') return { stdout: `${answers.branch ?? 'feature/pan-9'}\n` };
    if (args[0] === 'push') {
      if (answers.push) throw answers.push;
      return { stdout: '' };
    }
    throw new Error(`unexpected git ${args.join(' ')}`);
  });
}

describe('checkUnpushedCommits (D-4651-7)', () => {
  it('ac13: 2 unpushed commits refuse with the re-run choices', async () => {
    const result = await checkUnpushedCommits('/ws', { label: 'desk' }, git({ count: '2' }));
    expect(result).toEqual({
      ok: false,
      message: '2 commits on feature/pan-9 are not pushed; desk starts from origin. Re-run with --push-first to push them, or --ignore-unpushed.',
    });
  });

  it('--push-first pushes, then proceeds; a failed push refuses', async () => {
    const runner = git({ count: '2' });
    expect(await checkUnpushedCommits('/ws', { label: 'desk', pushFirst: true }, runner)).toEqual({ ok: true, note: 'Pushed 2 commits on feature/pan-9.' });
    expect(runner).toHaveBeenCalledWith(['push'], '/ws', 120_000);
    const failing = await checkUnpushedCommits('/ws', { label: 'desk', pushFirst: true }, git({ count: '1', push: new Error('rejected\nhint') }));
    expect(failing).toEqual({ ok: false, message: 'git push failed, so nothing was started on desk: rejected' });
  });

  it('--ignore-unpushed skips the check; no upstream counts as zero with a note; zero passes', async () => {
    const runner = git({ count: '5' });
    expect(await checkUnpushedCommits('/ws', { label: 'desk', ignoreUnpushed: true }, runner)).toEqual({ ok: true, note: null });
    expect(runner).not.toHaveBeenCalled();
    const noUpstream = await checkUnpushedCommits('/ws', { label: 'desk' }, git({ count: new Error('no upstream configured') }));
    expect(noUpstream).toMatchObject({ ok: true });
    expect((noUpstream as { note: string }).note).toContain('no upstream');
    expect(await checkUnpushedCommits('/ws', { label: 'desk' }, git({ count: '0' }))).toEqual({ ok: true, note: null });
  });

  it('counts local-only commits when the configured upstream ref is unborn', async () => {
    const runner = git({
      count: new Error('unknown revision @{u}'),
      branch: 'feature/pan-9',
      merge: 'refs/heads/feature/pan-9',
      unbornCount: '1',
    });

    expect(await checkUnpushedCommits('/ws', { label: 'desk' }, runner)).toEqual({
      ok: false,
      message: '1 commit on feature/pan-9 is not pushed; desk starts from origin. Re-run with --push-first to push them, or --ignore-unpushed.',
    });
    expect(runner).toHaveBeenCalledWith(
      ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'],
      '/ws',
      10_000,
    );
  });

  it('passes a configured unborn upstream with no commit absent from origin', async () => {
    const runner = git({
      count: new Error('unknown revision @{u}'),
      merge: 'refs/heads/feature/pan-9',
      unbornCount: '0',
    });

    expect(await checkUnpushedCommits('/ws', { label: 'desk' }, runner)).toEqual({ ok: true, note: null });
    expect(runner).not.toHaveBeenCalledWith(['push'], expect.anything(), expect.anything());
  });

  it('--push-first pushes a configured unborn upstream before proceeding', async () => {
    const runner = git({
      count: new Error('unknown revision @{u}'),
      merge: 'refs/heads/feature/pan-9',
      unbornCount: '2',
    });

    expect(await checkUnpushedCommits('/ws', { label: 'desk', pushFirst: true }, runner)).toEqual({
      ok: true,
      note: 'Pushed 2 commits on feature/pan-9.',
    });
    expect(runner).toHaveBeenCalledWith(['push'], '/ws', 120_000);
  });

  it('keeps an explicit no-upstream note for detached and unconfigured branches', async () => {
    const detached = await checkUnpushedCommits('/ws', { label: 'desk' }, git({
      count: new Error('unknown revision @{u}'),
      branch: '',
    }));
    const unconfigured = await checkUnpushedCommits('/ws', { label: 'desk' }, git({
      count: new Error('no upstream configured'),
      merge: gitError('missing branch merge config', 1),
    }));

    expect(detached).toMatchObject({ ok: true });
    expect((detached as { note: string }).note).toContain('no upstream');
    expect(unconfigured).toMatchObject({ ok: true });
    expect((unconfigured as { note: string }).note).toContain('no upstream');
  });

  it('fails closed on other config errors and names the bypass option', async () => {
    const result = await checkUnpushedCommits('/ws', { label: 'desk' }, git({
      count: new Error('no upstream configured'),
      merge: gitError('config permission denied', 128),
    }));

    expect(result).toEqual({
      ok: false,
      message: 'Could not check commits absent from origin, so nothing was started on desk: config permission denied. Re-run with --ignore-unpushed to bypass this check.',
    });
  });

  it('keeps the no-upstream note for a real Git branch with no merge config', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'delegation-push-check-'));
    try {
      await execFileAsync('git', ['init', '--initial-branch=main', repo]);
      await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Test User']);
      await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
      await writeFile(join(repo, 'README.md'), 'fixture\n');
      await execFileAsync('git', ['-C', repo, 'add', 'README.md']);
      await execFileAsync('git', ['-C', repo, 'commit', '-m', 'fixture']);
      await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'local-only']);

      const result = await checkUnpushedCommits(repo, { label: 'desk' });

      expect(result).toEqual({
        ok: true,
        note: "This branch has no upstream; desk starts from origin's default branch state.",
      });

      await execFileAsync('git', ['-C', repo, 'config', 'branch.local-only.merge', 'refs/heads/local-only']);
      await expect(checkUnpushedCommits(repo, { label: 'desk' })).resolves.toEqual({
        ok: true,
        note: "This branch has no upstream; desk starts from origin's default branch state.",
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('keeps the ordinary resolved-upstream path on @{u}..HEAD', async () => {
    const runner = git({ count: '2' });

    await checkUnpushedCommits('/ws', { label: 'desk' }, runner);

    expect(runner).toHaveBeenCalledWith(['rev-list', '--count', '@{u}..HEAD'], '/ws', 10_000);
    expect(runner.mock.calls.some(([args]) => args[0] === 'config')).toBe(false);
  });
});
