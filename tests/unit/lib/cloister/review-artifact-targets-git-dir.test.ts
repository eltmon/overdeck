/**
 * PAN-6782: `pan admin specialists done` finds and comments on a single-repo issue's review
 * artifact with `gh`/`glab` in the issue workspace, so the workspace's git is read through the git
 * dir the project's registered checkout records for it, never through the workspace's `.git` file.
 *
 * Real git: a registered checkout whose `origin` is a GitHub repository, and a workspace that is a
 * worktree of it. The attack points the workspace's `.git` file at a decoy repository whose
 * `origin` names another repository on GitLab. Git run through the `.git` file reads the decoy's
 * origin; the resolved target's environment must read the registered one.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ProjectConfig } from '../../../../src/lib/projects.js';
import { resolveReviewArtifactTargets } from '../../../../src/lib/cloister/review-artifact-targets.js';

const GIT_ENV_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;
const REGISTERED_ORIGIN = 'https://github.com/owner/registered.git';
const DECOY_ORIGIN = 'https://gitlab.com/attacker/decoy.git';

let root: string;
let checkout: string;
let workspace: string;
let saved: Record<string, string | undefined>;

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', ...(env ? { env } : {}) }).trim();
}

/** A project that configures no forge, so the verdict command reads the workspace's remote. */
const project = (): { key: string; config: ProjectConfig } => ({ key: 'abc', config: { name: 'abc', path: checkout } as ProjectConfig });

beforeEach(() => {
  saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6782-targets-')));
  checkout = join(root, 'checkout');
  git(root, ['init', '-q', '-b', 'main', checkout]);
  writeFileSync(join(checkout, 'value.txt'), 'base\n');
  git(checkout, ['add', 'value.txt']);
  git(checkout, ['commit', '-q', '-m', 'base']);
  git(checkout, ['remote', 'add', 'origin', REGISTERED_ORIGIN]);
  mkdirSync(join(checkout, 'workspaces'));
  workspace = join(checkout, 'workspaces', 'feature-abc-1');
  git(checkout, ['worktree', 'add', '-q', '-b', 'feature/abc-1', workspace, 'main']);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const key of GIT_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('review artifact target git dir (PAN-6782)', () => {
  it('reads the registered origin when the workspace .git names a decoy repository', async () => {
    const decoy = join(root, 'decoy');
    git(root, ['init', '-q', '-b', 'main', decoy]);
    git(decoy, ['remote', 'add', 'origin', DECOY_ORIGIN]);
    writeFileSync(join(workspace, '.git'), `gitdir: ${join(decoy, '.git')}\n`);
    expect(git(workspace, ['remote', 'get-url', 'origin'])).toBe(DECOY_ORIGIN);

    const { targets } = await resolveReviewArtifactTargets('ABC-1', workspace, { projectFor: project });

    expect(targets).toHaveLength(1);
    const [target] = targets;
    // The decoy's GitLab origin would have chosen glab; the registered origin is on GitHub.
    expect(target!.forge).toBe('github');
    expect(target!.cwd).toBe(workspace);
    expect(target!.env?.GIT_DIR).toBe(join(checkout, '.git', 'worktrees', 'feature-abc-1'));
    // `gh`/`glab` run with this environment in `cwd` and read the registered origin.
    expect(git(target!.cwd, ['remote', 'get-url', 'origin'], target!.env)).toBe(REGISTERED_ORIGIN);
  });

  it('refuses a workspace that is no worktree of the registered checkout', async () => {
    const stray = join(checkout, 'workspaces', 'feature-abc-2');
    git(root, ['init', '-q', '-b', 'main', stray]);
    git(stray, ['remote', 'add', 'origin', DECOY_ORIGIN]);

    await expect(resolveReviewArtifactTargets('ABC-2', stray, { projectFor: project }))
      .rejects.toThrow(/Refused to run git in .*feature-abc-2: .*is not a worktree of/);
  });
});
