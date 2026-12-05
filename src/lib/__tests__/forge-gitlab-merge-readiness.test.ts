import { describe, expect, it } from 'vitest';
import { gitLabMergeReadiness } from '../forge-gitlab-merge.js';
import type { GitLabMrView } from '../forge-gitlab-merge.js';

const HEAD = 'f'.repeat(40);

function view(status: string, overrides: Partial<GitLabMrView> = {}): GitLabMrView {
  return {
    iid: 7, state: 'opened', sha: HEAD, detailed_merge_status: 'mergeable', has_conflicts: false,
    head_pipeline: { status, sha: HEAD, ref: 'feature/min-1' },
    ...overrides,
  };
}

describe('gitLabMergeReadiness requirePipelineRun (PAN-6070 review)', () => {
  it.each(['manual', 'skipped'])('reads a %s pipeline as ready for a manual merge', (status) => {
    expect(gitLabMergeReadiness(view(status), HEAD)).toEqual({ state: 'ready' });
  });

  it.each(['manual', 'skipped'])('reads a %s pipeline as pending for an automatic merge', (status) => {
    expect(gitLabMergeReadiness(view(status), HEAD, { requirePipelineRun: true }))
      .toEqual({ state: 'pending', reason: `pipeline is ${status}, so its jobs did not run` });
  });

  it('waits for a pipeline to exist for an automatic merge, and reads none as ready otherwise (CodeRabbit 4812740322)', () => {
    expect(gitLabMergeReadiness(view('success', { head_pipeline: null }), HEAD, { requirePipelineRun: true }))
      .toEqual({ state: 'pending', reason: 'has no pipeline for its head yet' });
    expect(gitLabMergeReadiness(view('success', { head_pipeline: null }), HEAD)).toEqual({ state: 'ready' });
  });

  it('still reads a passed pipeline as ready and a canceled one as blocked for an automatic merge', () => {
    expect(gitLabMergeReadiness(view('success'), HEAD, { requirePipelineRun: true })).toEqual({ state: 'ready' });
    expect(gitLabMergeReadiness(view('canceled'), HEAD, { requirePipelineRun: true })).toEqual({ state: 'blocked', reason: 'pipeline canceled' });
  });
});
