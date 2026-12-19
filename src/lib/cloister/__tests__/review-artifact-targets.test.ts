/**
 * PAN-5614: the verdict command takes the forge from the project
 * configuration. A polyrepo wrapper root has no remote, and a failed remote
 * read is an error, never GitHub.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ProjectConfig } from '../../projects.js';
import {
  ForgeResolutionError,
  readMemberMrFacts,
  resolveReviewArtifactTargets,
} from '../review-artifact-targets.js';

const MYN = {
  name: 'mind-your-now',
  path: '/projects/myn',
  gitlab_repo: 'eltmon/mind-your-now',
  workspace: {
    type: 'polyrepo',
    repos: [
      { name: 'fe', path: 'frontend' },
      { name: 'infra', path: 'infra' },
      { name: 'skills', path: 'myn-skills', remote: 'github' },
      { name: 'vendored', path: 'vendored', readonly: true },
    ],
  },
} as unknown as ProjectConfig;

const OVERDECK = { name: 'overdeck', path: '/projects/overdeck', github_repo: 'eltmon/overdeck' } as ProjectConfig;

const noRemote = vi.fn(async () => {
  throw new Error('error: No such remote \'origin\'');
});

const TRUSTED_ENV = { GIT_DIR: '/projects/x/.git/worktrees/feature', GIT_WORK_TREE: '/projects/x/workspaces/feature' };
const trustedEnv = vi.fn(async () => TRUSTED_ENV);

describe('resolveReviewArtifactTargets', () => {
  it('resolves a polyrepo GitLab workspace whose root has no remote to its member repos', async () => {
    const result = await resolveReviewArtifactTargets('MIN-1144', '/projects/myn/workspaces/feature-min-1144', {
      projectFor: () => ({ key: 'myn', config: MYN }),
      remoteUrl: noRemote,
    });

    expect(result.polyrepo).toBe(true);
    expect(result.targets).toEqual([
      { repoKey: 'fe', forge: 'gitlab', cwd: '/projects/myn/frontend', sourceBranch: 'feature/min-1144' },
      { repoKey: 'infra', forge: 'gitlab', cwd: '/projects/myn/infra', sourceBranch: 'feature/min-1144' },
      { repoKey: 'skills', forge: 'github', cwd: '/projects/myn/myn-skills', sourceBranch: 'feature/min-1144' },
    ]);
    expect(noRemote).not.toHaveBeenCalled();
  });

  it('still resolves a standalone GitHub repo to github at the workspace', async () => {
    const result = await resolveReviewArtifactTargets('PAN-5614', '/projects/overdeck/workspaces/feature-pan-5614', {
      projectFor: () => ({ key: 'overdeck', config: OVERDECK }),
      remoteUrl: noRemote,
      gitEnv: trustedEnv,
    });

    expect(result).toEqual({
      polyrepo: false,
      targets: [{
        repoKey: 'overdeck',
        forge: 'github',
        cwd: '/projects/overdeck/workspaces/feature-pan-5614',
        sourceBranch: 'feature/pan-5614',
        env: TRUSTED_ENV,
      }],
    });
    // PAN-6782: the workspace's git is read through the registered checkout's git dir for it.
    expect(trustedEnv).toHaveBeenCalledWith('/projects/overdeck/workspaces/feature-pan-5614', '/projects/overdeck');
  });

  it('reads the remote of a project that configures no forge with the trusted environment', async () => {
    const remoteUrl = vi.fn(async () => 'git@gitlab.example.com:team/abc.git');
    const result = await resolveReviewArtifactTargets('ABC-1', '/work/abc/workspaces/feature-abc-1', {
      projectFor: () => ({ key: 'abc', config: { name: 'abc', path: '/work/abc' } as ProjectConfig }),
      remoteUrl,
      gitEnv: trustedEnv,
    });

    expect(result.targets[0]?.forge).toBe('gitlab');
    expect(remoteUrl).toHaveBeenCalledWith('/work/abc/workspaces/feature-abc-1', TRUSTED_ENV);
  });

  it('reports a failed remote read with no configured forge instead of answering github', async () => {
    const read = resolveReviewArtifactTargets('ABC-1', '/work/abc/workspaces/feature-abc-1', {
      projectFor: () => ({ key: 'abc', config: { name: 'abc', path: '/work/abc' } as ProjectConfig }),
      remoteUrl: noRemote,
      gitEnv: trustedEnv,
    });

    await expect(read).rejects.toBeInstanceOf(ForgeResolutionError);
    await expect(read).rejects.toThrow(/project abc configures no forge.*No such remote/);
  });

  it('refuses a workspace with no registered project instead of reading its remote (PAN-6782)', async () => {
    const remoteUrl = vi.fn(async () => 'git@github.com:team/abc.git');
    const read = resolveReviewArtifactTargets('ABC-1', '/work/abc', { projectFor: () => null, remoteUrl, gitEnv: trustedEnv });

    await expect(read).rejects.toBeInstanceOf(ForgeResolutionError);
    await expect(read).rejects.toThrow(/no project is configured for ABC-1/);
    expect(remoteUrl).not.toHaveBeenCalled();
  });

  it('refuses a workspace that is no worktree of the registered checkout (PAN-6782)', async () => {
    const remoteUrl = vi.fn(async () => 'git@github.com:team/abc.git');
    const read = resolveReviewArtifactTargets('ABC-1', '/work/abc/workspaces/feature-abc-1', {
      projectFor: () => ({ key: 'abc', config: { name: 'abc', path: '/work/abc' } as ProjectConfig }),
      remoteUrl,
      gitEnv: async () => { throw new Error('/work/abc/workspaces/feature-abc-1 is not a worktree of /work/abc'); },
    });

    await expect(read).rejects.toThrow(/Refused to run git in \/work\/abc\/workspaces\/feature-abc-1: .*is not a worktree/);
    expect(remoteUrl).not.toHaveBeenCalled();
  });
});

describe('readMemberMrFacts', () => {
  it('reads the MR named by the discovered URL', async () => {
    const url = 'https://gitlab.com/eltmon/myn-infra/-/merge_requests/19';
    const readFacts = vi.fn(async () => ({ approved: false }) as never);

    await readMemberMrFacts('MIN-1144', 'feature/min-1144', url, readFacts);

    expect(readFacts).toHaveBeenCalledWith('MIN-1144', {
      iid: 19, web_url: url, source_branch: 'feature/min-1144', state: 'opened',
    });
  });

  it('reads a GitHub member PR through the GitHub reader', async () => {
    const url = 'https://github.com/mindyournow/myn-skills/pull/4';
    const readFacts = vi.fn(async () => ({ approved: false }) as never);
    const readGitHubFacts = vi.fn(async () => ({ approved: true }) as never);

    const facts = await readMemberMrFacts('MIN-1142', 'feature/min-1142', url, readFacts, readGitHubFacts);

    expect(readGitHubFacts).toHaveBeenCalledWith('MIN-1142', url);
    expect(readFacts).not.toHaveBeenCalled();
    expect(facts).toEqual({ approved: true });
  });
});
