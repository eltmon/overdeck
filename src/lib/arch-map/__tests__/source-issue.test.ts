/**
 * PAN-6658 WI-7: in-progress and made changes from an issue's workspace and PRs.
 *
 * Fixture git calls run isolated from the session running the tests (agent
 * git guard stripped from PATH, clean identity). The forge is a stub.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ResolvedProjectRepo } from '../../project-repos.js';
import { issueChanges } from '../source-issue.js';
import type { ForgeLookup } from '../source-issue.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'arch-map', GIT_AUTHOR_EMAIL: 'arch-map@example.test',
    GIT_COMMITTER_NAME: 'arch-map', GIT_COMMITTER_EMAIL: 'arch-map@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

const ISSUE = 'PAN-1';
const BRANCH = 'feature/pan-1';
const PR = 'https://github.com/example/demo/pull/1';

let root: string;
let project: string;
let workspace: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: fixtureEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(cwd: string, path: string, message: string): string {
  mkdirSync(join(cwd, path, '..'), { recursive: true });
  writeFileSync(join(cwd, path), `${message}\n`);
  git(cwd, ['add', '--', path]);
  git(cwd, ['commit', '--quiet', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

/** A primary checkout on main plus a worktree of it on the issue branch. */
function initRepo(primary: string, worktree: string): void {
  mkdirSync(primary, { recursive: true });
  git(primary, ['init', '--quiet', '-b', 'main']);
  commitFile(primary, 'README.md', 'init');
  git(primary, ['worktree', 'add', '--quiet', '-b', BRANCH, worktree]);
}

function repo(repoKey: string, repoPath: string): ResolvedProjectRepo {
  return {
    projectKey: 'demo',
    projectPath: project,
    repoKey,
    repoPath,
    forge: 'github',
    sourceBranch: BRANCH,
    targetBranch: 'main',
    mergeOrder: 0,
    required: true,
  };
}

function stubForge(answers: { open?: { url: string } | null; merged?: { url: string; mergeCommitOid?: string } | null; fail?: boolean }): ForgeLookup {
  return {
    openArtifact: async () => {
      if (answers.fail) throw new Error('gh: not authenticated');
      return answers.open ?? null;
    },
    mergedArtifact: async () => {
      if (answers.fail) throw new Error('gh: not authenticated');
      return answers.merged ?? null;
    },
  };
}

function summary(changes: Awaited<ReturnType<typeof issueChanges>>['changes']): string[] {
  return changes.map((c) => {
    const s = c.source;
    const detail = s.kind === 'pull-request' ? s.state : s.kind === 'workspace' ? `uncommitted=${s.uncommitted}` : '';
    return `${c.state} ${c.repo}:${c.path} ${s.kind}/${detail}`;
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6658-source-issue-'));
  project = join(root, 'demo');
  workspace = join(project, 'workspaces', 'feature-pan-1');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('issueChanges, single repo', () => {
  beforeEach(() => {
    initRepo(project, workspace);
    commitFile(workspace, 'src/committed.ts', 'committed');
    writeFileSync(join(workspace, 'src', 'dirty.ts'), 'dirty\n');
  });

  it('marks committed files of an open PR and uncommitted edits in progress', async () => {
    const result = await issueChanges({ issueId: ISSUE, repos: [repo('demo', project)], workspacePath: workspace, forge: stubForge({ open: { url: PR } }) });
    expect(result.warnings).toEqual([]);
    expect(summary(result.changes)).toEqual([
      'in_progress demo:src/committed.ts pull-request/open',
      'in_progress demo:src/dirty.ts workspace/uncommitted=true',
    ]);
    expect(result.changes[0].source).toMatchObject({ url: PR, issueId: ISSUE });
    expect(result.changes[1].absolutePath).toBe(join(workspace, 'src', 'dirty.ts'));
  });

  it('marks committed workspace files in progress when there is no PR', async () => {
    const result = await issueChanges({ issueId: ISSUE, repos: [repo('demo', project)], workspacePath: workspace, forge: stubForge({}) });
    expect(summary(result.changes)).toEqual([
      'in_progress demo:src/committed.ts workspace/uncommitted=false',
      'in_progress demo:src/dirty.ts workspace/uncommitted=true',
    ]);
  });

  it('marks a merged PR\'s merge-commit files made', async () => {
    git(project, ['merge', '--quiet', '--squash', BRANCH]);
    git(project, ['commit', '--quiet', '-m', 'squash PAN-1']);
    const sha = git(project, ['rev-parse', 'HEAD']);
    const result = await issueChanges({
      issueId: ISSUE,
      repos: [repo('demo', project)],
      workspacePath: null,
      forge: stubForge({ merged: { url: PR, mergeCommitOid: sha } }),
    });
    expect(result.warnings).toEqual([]);
    expect(summary(result.changes)).toEqual(['made demo:src/committed.ts pull-request/merged']);
  });

  it('falls back to the branch files, with a warning, when the merge commit is not fetched', async () => {
    const missing = '0123456789abcdef0123456789abcdef01234567';
    const result = await issueChanges({
      issueId: ISSUE,
      repos: [repo('demo', project)],
      workspacePath: workspace,
      forge: stubForge({ merged: { url: PR, mergeCommitOid: missing } }),
    });
    expect(result.warnings).toEqual([`merge commit ${missing} of ${PR} is not fetched in demo; listing the branch's files instead`]);
    expect(summary(result.changes)).toEqual([
      'made demo:src/committed.ts pull-request/merged',
      'in_progress demo:src/dirty.ts workspace/uncommitted=true',
    ]);
  });

  it('turns a throwing forge into one warning and keeps local changes', async () => {
    const result = await issueChanges({ issueId: ISSUE, repos: [repo('demo', project)], workspacePath: workspace, forge: stubForge({ fail: true }) });
    expect(result.warnings).toEqual(['demo: PR lookup failed: gh: not authenticated']);
    expect(summary(result.changes)).toEqual([
      'in_progress demo:src/committed.ts workspace/uncommitted=false',
      'in_progress demo:src/dirty.ts workspace/uncommitted=true',
    ]);
  });

  it('produces nothing with no workspace and no PR', async () => {
    const result = await issueChanges({ issueId: ISSUE, repos: [repo('demo', project)], workspacePath: null, forge: stubForge({}) });
    expect(result).toEqual({ changes: [], warnings: [] });
  });
});

describe('issueChanges, polyrepo', () => {
  it('tags each sub-repo\'s changes with its repo key', async () => {
    initRepo(join(project, 'api'), join(workspace, 'api'));
    initRepo(join(project, 'frontend'), join(workspace, 'fe'));
    writeFileSync(join(workspace, 'api', 'A.java'), 'a\n');
    writeFileSync(join(workspace, 'fe', 'b.ts'), 'b\n');
    const result = await issueChanges({
      issueId: ISSUE,
      repos: [repo('api', join(project, 'api')), repo('fe', join(project, 'frontend'))],
      workspacePath: workspace,
      forge: stubForge({}),
    });
    expect(result.warnings).toEqual([]);
    expect(summary(result.changes)).toEqual([
      'in_progress api:A.java workspace/uncommitted=true',
      'in_progress fe:b.ts workspace/uncommitted=true',
    ]);
  });
});
