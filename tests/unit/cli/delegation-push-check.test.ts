/** PAN-4651 WI-13 (D-4651-7): unpushed commits before delegating to another machine. */
import { describe, expect, it, vi } from 'vitest';

import { checkUnpushedCommits, type GitRunner } from '../../../src/cli/commands/delegation-push-check.js';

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
      merge: '',
    }));

    expect(detached).toMatchObject({ ok: true });
    expect((detached as { note: string }).note).toContain('no upstream');
    expect(unconfigured).toMatchObject({ ok: true });
    expect((unconfigured as { note: string }).note).toContain('no upstream');
  });

  it('keeps the ordinary resolved-upstream path on @{u}..HEAD', async () => {
    const runner = git({ count: '2' });

    await checkUnpushedCommits('/ws', { label: 'desk' }, runner);

    expect(runner).toHaveBeenCalledWith(['rev-list', '--count', '@{u}..HEAD'], '/ws', 10_000);
    expect(runner.mock.calls.some(([args]) => args[0] === 'config')).toBe(false);
  });
});
