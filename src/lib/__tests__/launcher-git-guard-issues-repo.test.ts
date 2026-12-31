/** PAN-8020: the generated `gh` shims, run in real checkouts, with a fake real `gh` that echoes its arguments and exits 3. */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { resolveSplitCheckouts } from '../launcher-git-guard-issues-repo.js';
import { buildConversationShimLines, buildGitGuardLines } from '../launcher-git-guard.js';
import { OVERDECK_HOME } from '../paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../projects.js';

const REFUSAL = "This checkout's tickets are in acme/private: add --repo acme/private, or --repo acme/web for the code repository's own issues.";
const env = {
  ...process.env, OVERDECK_GH_METERED: '1', OVERDECK_PAN_GIT_OP: '',
  PATH: (process.env.PATH ?? '').split(':').filter((part) => !part.endsWith('/git-guard')).join(':'),
  GIT_AUTHOR_NAME: 'g', GIT_AUTHOR_EMAIL: 'g@example.test', GIT_COMMITTER_NAME: 'g', GIT_COMMITTER_EMAIL: 'g@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};
let home: string;
let web: string;
let webWorkspace: string;
let member: string;
let plain: string;
let agentGh: string;
let conversationGh: string;

function checkout(path: string): string {
  execFileSync('git', ['init', '--quiet', '-b', 'main', path], { env });
  execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: path, env });
  return path;
}
function gh(shim: string, args: string[], cwd: string) {
  const { status, stdout, stderr } = spawnSync('sh', [shim, ...args], { cwd, encoding: 'utf8', env });
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
}
const install = (lines: string[]) => execFileSync('bash', ['-ec', lines.join('\n')], { cwd: home, stdio: 'ignore', env: { ...env, PATH: `${join(home, 'bin')}:${env.PATH}` } });

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gh-issues-repo-')));
  vi.stubEnv('OVERDECK_HOME', home);
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'gh'), '#!/bin/sh\necho "real-gh $*"\nexit 3\n');
  chmodSync(join(home, 'bin', 'gh'), 0o755);
  web = checkout(join(home, "we'b"));
  webWorkspace = join(web, 'workspaces', 'feature-web-12');
  execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'feature/web-12', webWorkspace], { cwd: web, env });
  plain = checkout(join(home, 'plain'));
  mkdirSync(join(home, 'poly'));
  member = checkout(join(home, 'poly', 'api'));
  const split = { issues_repo: 'acme/private', github_repo: 'acme/web' };
  mkdirSync(OVERDECK_HOME, { recursive: true });
  saveProjectsConfig({ projects: {
    web: { name: 'Web', path: web, issue_prefix: 'WEB', ...split },
    poly: { name: 'Poly', path: join(home, 'poly'), issue_prefix: 'POL', ...split, workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }] } } as ProjectConfig,
    plain: { name: 'Plain', path: plain, issue_prefix: 'PLA', github_repo: 'acme/plain' },
  } });
  install(buildGitGuardLines('agent-web-12', webWorkspace, 'default', 'work'));
  install(buildConversationShimLines('conv-8020', true));
  agentGh = join(home, 'agents', 'agent-web-12', 'git-guard', 'gh');
  conversationGh = execFileSync('find', [home, '-path', '*conv-8020*/gh', '-type', 'f'], { encoding: 'utf8' }).trim();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('gh issue in a checkout whose tickets are in another repository', () => {
  it('is refused without a repository, for agents and conversations, in every worktree and member', () => {
    for (const shim of [agentGh, conversationGh]) {
      for (const cwd of [web, webWorkspace, member]) {
        expect(gh(shim, ['issue', 'close', '12'], cwd)).toEqual({ status: 1, stdout: '', stderr: REFUSAL });
      }
      expect(gh(shim, ['issue', 'list'], webWorkspace)).toMatchObject({ status: 1, stderr: REFUSAL });
    }
  });

  it('runs with a repository, and so does every other command', () => {
    for (const shim of [agentGh, conversationGh]) {
      for (const args of [['issue', 'close', '12', '--repo', 'acme/private'], ['issue', 'view', '12', '--repo=acme/web'], ['-R', 'acme/private', 'issue', 'list'], ['issue', 'list', '-Racme/private'], ['issue', '--help'], ['pr', 'view', '44']]) {
        expect(gh(shim, args, webWorkspace)).toMatchObject({ status: 3, stdout: `real-gh ${args.join(' ')}` });
      }
    }
  });

  it('runs unchanged in a checkout that is not split, and outside of any', () => {
    for (const shim of [agentGh, conversationGh]) {
      for (const cwd of [plain, home]) expect(gh(shim, ['issue', 'close', '12'], cwd)).toMatchObject({ status: 3, stdout: 'real-gh issue close 12' });
    }
  });
});

describe('resolveSplitCheckouts', () => {
  const of = (extra: Partial<ProjectConfig>) => resolveSplitCheckouts(() => ({ projects: { web: { name: 'Web', path: web, issue_prefix: 'WEB', github_repo: 'acme/web', ...extra } } }));

  it('has nothing for a project with its tickets beside the code', () => {
    expect(of({})).toEqual([]);
    expect(of({ issues_repo: 'Acme/Web' })).toEqual([]);
  });

  it('refuses for a wrong issues_repo too, and names the setting', () => {
    expect(of({ issues_repo: 'private' })).toEqual([{ path: web, refusal: expect.stringContaining('issues_repo of web in projects.yaml is not owner/repo') }]);
  });
});
