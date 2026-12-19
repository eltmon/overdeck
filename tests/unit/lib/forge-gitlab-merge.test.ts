/**
 * PAN-5826: a GitLab merge lands now or fails now. `glab mr merge` defaults to
 * `--auto-merge=true`, which armed MIN-1163's api !114 to merge on its own
 * after the polyrepo run that merged it had failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execMock } = vi.hoisted(() => ({
  execMock: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
}));

vi.mock('child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  function exec(cmd: string, optionsOrCb: any, maybeCallback?: any) {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCallback;
    execMock(cmd, typeof optionsOrCb === 'object' ? optionsOrCb : undefined)
      .then(({ stdout, stderr }) => callback(null, stdout, stderr))
      .catch((err: any) => callback(err, err.stdout || '', err.stderr || ''));
  }
  (exec as any)[kCustom] = execMock;
  return { exec };
});

import {
  cancelGitLabAutoMerge,
  GITLAB_MERGE_POLL_INTERVAL_MS,
  GITLAB_MERGE_TIMEOUT_MS,
  gitLabMergeReadiness,
  mergeGitLabMrNow,
  type GitLabMrView,
} from '../../../src/lib/forge-gitlab-merge.js';
import { _resetGitLabGateForTests } from '../../../src/lib/gitlab-quota/gate.js';

const HEAD = '386ef34631e5c136644b7ee54e1d178852f016df';
const OLD = 'eea38c4657948869742cf0f38c68bde2c54b97c2';
const MR = { target: '114', cwd: '/ws/api' };

function view(patch: Partial<GitLabMrView> = {}): GitLabMrView {
  return {
    iid: 114,
    project_id: 32247047,
    web_url: 'https://gitlab.com/eltmon/myn-api/-/merge_requests/114',
    state: 'opened',
    sha: HEAD,
    draft: false,
    has_conflicts: false,
    detailed_merge_status: 'mergeable',
    merge_when_pipeline_succeeds: false,
    head_pipeline: { sha: HEAD, ref: 'refs/merge-requests/114/head', status: 'success' },
    ...patch,
  };
}

/** Route glab calls: `views` answers `glab mr view` in order (the last repeats). */
function forge(options: { views: GitLabMrView[]; merge?: () => Promise<void>; api?: () => Promise<void> }) {
  const views = [...options.views];
  execMock.mockImplementation(async (command) => {
    if (command.startsWith('glab mr view')) {
      const next = views.length > 1 ? views.shift()! : views[0];
      return { stdout: JSON.stringify(next), stderr: '' };
    }
    if (command.startsWith('glab mr merge')) {
      await (options.merge ?? (async () => {}))();
      return { stdout: '', stderr: '' };
    }
    if (command.startsWith('glab api')) {
      await (options.api ?? (async () => {}))();
      return { stdout: '{}', stderr: '' };
    }
    throw new Error(`unexpected command: ${command}`);
  });
}

const commands = (prefix: string) => execMock.mock.calls.map(([command]) => command).filter((command) => command.startsWith(prefix));

describe('gitLabMergeReadiness (PAN-5826)', () => {
  it.each([
    ['ready: open, green pipeline for the head, mergeable', view(), 'ready'],
    ['ready: a repo without CI has no head pipeline', view({ head_pipeline: null }), 'ready'],
    ['merged', view({ state: 'merged', detailed_merge_status: 'not_open' }), 'merged'],
    ['pending: pipeline running', view({ head_pipeline: { sha: HEAD, status: 'running' }, detailed_merge_status: 'ci_still_running' }), 'pending'],
    ['pending: pipeline created', view({ head_pipeline: { sha: HEAD, status: 'created' } }), 'pending'],
    ['pending: pipeline belongs to the previous head', view({ head_pipeline: { sha: OLD, ref: 'refs/merge-requests/114/head', status: 'success' } }), 'pending'],
    ['pending: GitLab still computing', view({ detailed_merge_status: 'checking' }), 'pending'],
    ['pending: ci_must_pass with no pipeline yet', view({ head_pipeline: null, detailed_merge_status: 'ci_must_pass' }), 'pending'],
    ['ready: merged-results pipeline carries a merge-ref SHA', view({ head_pipeline: { sha: OLD, ref: 'refs/merge-requests/114/merge', status: 'success' } }), 'ready'],
    ['blocked: pipeline failed', view({ head_pipeline: { sha: HEAD, status: 'failed' } }), 'blocked'],
    ['blocked: conflict', view({ has_conflicts: true }), 'blocked'],
    ['blocked: need_rebase', view({ detailed_merge_status: 'need_rebase' }), 'blocked'],
    ['blocked: discussions unresolved', view({ detailed_merge_status: 'discussions_not_resolved' }), 'blocked'],
    ['blocked: closed', view({ state: 'closed' }), 'blocked'],
    ['blocked: draft', view({ draft: true }), 'blocked'],
  ])('%s', (_label, mr, expected) => {
    expect(gitLabMergeReadiness(mr, HEAD).state).toBe(expected);
  });

  it('waits while GitLab shows a head other than the pinned one', () => {
    expect(gitLabMergeReadiness(view({ sha: OLD }), HEAD)).toEqual({
      state: 'pending',
      reason: `shows head ${OLD.slice(0, 12)}, not the pinned ${HEAD.slice(0, 12)}`,
    });
  });
});

describe('mergeGitLabMrNow (PAN-5826)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    execMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('merges a ready MR with auto-merge off and resolves once GitLab reports it merged', async () => {
    forge({ views: [view(), view({ state: 'merged' })] });

    await mergeGitLabMrNow(MR, { squash: true, pin: HEAD });

    expect(commands('glab mr merge')).toEqual([`glab mr merge 114 --squash --sha ${HEAD} --auto-merge=false --yes`]);
    expect(commands('glab api')).toEqual([]);
  });

  it('runs every glab command with the member\'s trusted git environment (PAN-6735)', async () => {
    forge({ views: [view(), view({ state: 'merged' })] });
    const env = { GIT_DIR: '/project/api/.git/worktrees/api', GIT_WORK_TREE: '/ws/api' };

    await mergeGitLabMrNow({ ...MR, env }, { squash: true, pin: HEAD });

    expect(execMock.mock.calls.length).toBeGreaterThan(0);
    for (const [, options] of execMock.mock.calls) expect(options).toEqual(expect.objectContaining({ cwd: '/ws/api', env }));
  });

  it('merges nothing and arms nothing while the pipeline still runs, then times out', async () => {
    forge({ views: [view({ head_pipeline: { sha: HEAD, status: 'running' }, detailed_merge_status: 'ci_still_running' })] });

    const result = mergeGitLabMrNow(MR, { squash: true, pin: HEAD });
    const settled = expect(result).rejects.toThrow('Timed out after 15 minutes waiting for GitLab MR 114: it pipeline is running');
    await vi.advanceTimersByTimeAsync(GITLAB_MERGE_TIMEOUT_MS + GITLAB_MERGE_POLL_INTERVAL_MS);
    await settled;

    expect(commands('glab mr view').length).toBeGreaterThan(2);
    expect(commands('glab mr merge')).toEqual([]);
    expect(commands('glab api')).toEqual([]);
  });

  it('merges once a running pipeline goes green', async () => {
    const running = view({ head_pipeline: { sha: HEAD, status: 'running' }, detailed_merge_status: 'ci_still_running' });
    forge({ views: [running, running, view(), view({ state: 'merged' })] });

    const result = mergeGitLabMrNow(MR, { squash: true, pin: HEAD });
    await vi.advanceTimersByTimeAsync(GITLAB_MERGE_POLL_INTERVAL_MS * 2);
    await result;

    expect(commands('glab mr merge')).toHaveLength(1);
  });

  it('fails at once, merging nothing, when the pipeline failed', async () => {
    forge({ views: [view({ head_pipeline: { sha: HEAD, status: 'failed' } })] });

    await expect(mergeGitLabMrNow(MR, { squash: true, pin: HEAD })).rejects.toThrow('GitLab MR 114 cannot merge: it pipeline failed');
    expect(commands('glab mr merge')).toEqual([]);
  });

  it('treats an exit 0 that left the MR armed as a failure and cancels the auto-merge', async () => {
    const armed = view({ merge_when_pipeline_succeeds: true, head_pipeline: { sha: HEAD, status: 'running' } });
    forge({ views: [view(), armed] });

    await expect(mergeGitLabMrNow(MR, { squash: true, pin: HEAD })).rejects.toThrow(
      'glab mr merge 114 exited 0 but GitLab reports the MR opened, not merged; its armed auto-merge was cancelled',
    );
    expect(commands('glab api')).toEqual([
      'glab api --method POST projects/32247047/merge_requests/114/cancel_merge_when_pipeline_succeeds --hostname gitlab.com',
    ]);
  });

  it('reports the merge error when GitLab refuses the merge, with nothing armed', async () => {
    forge({
      views: [view()],
      merge: async () => { throw Object.assign(new Error('Command failed'), { stderr: '405 Method Not Allowed' }); },
    });

    await expect(mergeGitLabMrNow(MR, { squash: true, pin: HEAD })).rejects.toThrow('glab mr merge 114 failed: 405 Method Not Allowed');
    expect(commands('glab api')).toEqual([]);
  });

  it('accepts a merge that landed even though the merge call errored', async () => {
    forge({
      views: [view(), view({ state: 'merged' })],
      merge: async () => { throw new Error('connection reset'); },
    });

    await expect(mergeGitLabMrNow(MR, { squash: true, pin: HEAD })).resolves.toBeUndefined();
  });

  it('re-reads while GitLab shows the MR locked mid-merge', async () => {
    forge({ views: [view(), view({ state: 'locked' }), view({ state: 'merged' })] });

    const result = mergeGitLabMrNow(MR, { squash: true, pin: HEAD });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toBeUndefined();
  });

  it('does not merge again an MR already merged at the pinned head', async () => {
    forge({ views: [view({ state: 'merged' })] });

    await mergeGitLabMrNow(MR, { squash: true, pin: HEAD });
    expect(commands('glab mr merge')).toEqual([]);
  });

  it('refuses an MR already merged at a head other than the pinned one', async () => {
    forge({ views: [view({ state: 'merged', sha: OLD })] });

    await expect(mergeGitLabMrNow(MR, { squash: true, pin: HEAD })).rejects.toThrow('already merged at head');
  });
});

describe('cancelGitLabAutoMerge (PAN-5826)', () => {
  beforeEach(() => {
    execMock.mockReset();
  });

  it('cancels an armed auto-merge through the GitLab API', async () => {
    forge({ views: [view({ merge_when_pipeline_succeeds: true })] });

    await expect(cancelGitLabAutoMerge(MR)).resolves.toBe('cancelled');
    expect(commands('glab api')).toEqual([
      'glab api --method POST projects/32247047/merge_requests/114/cancel_merge_when_pipeline_succeeds --hostname gitlab.com',
    ]);
  });

  it('leaves an MR with nothing armed alone', async () => {
    forge({ views: [view()] });

    await expect(cancelGitLabAutoMerge(MR)).resolves.toBe('not-armed');
    expect(commands('glab api')).toEqual([]);
  });

  it('reports an MR that already merged', async () => {
    forge({ views: [view({ state: 'merged', merge_when_pipeline_succeeds: true })] });

    await expect(cancelGitLabAutoMerge(MR)).resolves.toBe('merged');
    expect(commands('glab api')).toEqual([]);
  });

  it('reads a cancel refused because the MR merged meanwhile as merged', async () => {
    forge({
      views: [view({ merge_when_pipeline_succeeds: true }), view({ state: 'merged' })],
      api: async () => { throw new Error('405 Method Not Allowed'); },
    });

    await expect(cancelGitLabAutoMerge(MR)).resolves.toBe('merged');
  });
});

describe('mergeGitLabMrNow under GitLab\'s rate limit (PAN-5824)', () => {
  const limited = () => Object.assign(new Error('Command failed: glab mr'), { stderr: 'glab: HTTP 429\n' });

  /** Answer `glab mr view` from `views` in order (the last repeats); an Error is thrown. */
  function forgeWith(views: Array<GitLabMrView | Error>, merges: Array<Error | null> = [null]) {
    execMock.mockImplementation(async (command) => {
      const queue = command.startsWith('glab mr view') ? views : command.startsWith('glab mr merge') ? merges : null;
      if (!queue) throw new Error(`unexpected command: ${command}`);
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (next instanceof Error) throw next;
      return { stdout: next ? JSON.stringify(next) : '', stderr: '' };
    });
  }

  beforeEach(async () => {
    await _resetGitLabGateForTests();
    vi.useFakeTimers();
    execMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits out a refused read, sending nothing meanwhile, then merges', async () => {
    forgeWith([limited(), view(), view({ state: 'merged' })]);

    const result = mergeGitLabMrNow(MR, { squash: true, pin: HEAD });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(execMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBeUndefined();

    expect(commands('glab mr merge')).toHaveLength(1);
  });

  it('never merges while GitLab keeps refusing the read, and fails at the limit', async () => {
    forgeWith([limited()]);

    const settled = expect(mergeGitLabMrNow(MR, { squash: true, pin: HEAD })).rejects.toThrow('GitLab rate limit (HTTP 429)');
    await vi.advanceTimersByTimeAsync(GITLAB_MERGE_TIMEOUT_MS + 60_000);
    await settled;

    expect(commands('glab mr merge')).toEqual([]);
  });

  it('reads the MR again after a refused merge, and merges when it is still ready', async () => {
    forgeWith([view(), view(), view({ state: 'merged' })], [limited(), null]);

    const result = mergeGitLabMrNow(MR, { squash: true, pin: HEAD });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toBeUndefined();

    expect(commands('glab mr')).toHaveLength(5);
    expect(commands('glab mr merge')).toHaveLength(2);
  });

  it('does not merge a head that moved while it waited', async () => {
    forgeWith([view(), view({ state: 'closed', sha: OLD })], [limited()]);

    const settled = expect(mergeGitLabMrNow(MR, { squash: true, pin: HEAD })).rejects.toThrow('is closed, not open');
    await vi.advanceTimersByTimeAsync(60_000);
    await settled;

    expect(commands('glab mr merge')).toHaveLength(1);
  });

  it('reports a merge that landed as merged when the read-back is refused first', async () => {
    forgeWith([view(), limited(), view({ state: 'merged' })]);

    const result = mergeGitLabMrNow(MR, { squash: true, pin: HEAD });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toBeUndefined();

    expect(commands('glab mr merge')).toHaveLength(1);
  });
});
