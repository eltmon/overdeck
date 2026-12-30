/** PAN-8090: the agents of a private ticket publish only through Overdeck. Runs the real shim against bare origins. */
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { privateTicketRepo, type PrivateTicketRepo } from '../../../tests/helpers/private-ticket-repo.js';
import { buildGitGuardLines } from '../launcher-git-guard.js';
import { privateTicketShimLines, splitProjectPrefixes } from '../launcher-git-guard-private-tickets.js';

let repo: PrivateTicketRepo;
let member: PrivateTicketRepo;

beforeEach(() => {
  // A member repository of another project, and then the private ticket, whose registry stays.
  member = privateTicketRepo('WEB-1');
  repo = privateTicketRepo('ABC-12');
  for (const one of [repo, member]) one.commit('feat: store');
  vi.stubEnv('OVERDECK_HOME', join(repo.root, 'home'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  member.remove();
  repo.remove();
});

function push(cwd: string, env: Record<string, string>, branch = repo.branch): { status: number | null; stderr: string } {
  execFileSync('bash', ['-ec', buildGitGuardLines('agent-abc-12', repo.workspace, 'default', 'work').join('\n')], { cwd: repo.root, stdio: 'ignore' });
  const shim = join(repo.root, 'home', 'agents', 'agent-abc-12', 'git-guard', 'git');
  const { status, stderr } = spawnSync('sh', [shim, 'push', 'origin', `HEAD:refs/heads/${branch}`], {
    cwd, encoding: 'utf8', env: { ...process.env, OVERDECK_PAN_GIT_OP: '', OVERDECK_ISSUE_ID: '', ...env },
  });
  return { status, stderr };
}

describe('git push', () => {
  it.each(['ABC-12', 'abc-12'])('is refused in the workspace for an agent of %s, which reads what to run', (issue) => {
    const { status, stderr } = push(repo.workspace, { OVERDECK_ISSUE_ID: issue });
    expect(status).toBe(1);
    expect(stderr).toContain(`pan task push ${issue}`);
    expect(stderr).not.toContain('hidden');
    expect(repo.published()).toBeNull();
  });

  it('is refused in a member repository of another project', () => {
    expect(push(member.workspace, { OVERDECK_ISSUE_ID: 'ABC-12' }, member.branch).status).toBe(1);
    expect(member.published()).toBeNull();
  });

  it.each<[string, Record<string, string>]>([
    ['a conversation of the operator', {}],
    ['an agent of another project', { OVERDECK_ISSUE_ID: 'ABCD-12' }],
    ['a push of Overdeck itself', { OVERDECK_ISSUE_ID: 'ABC-12', OVERDECK_PAN_GIT_OP: '1' }],
  ])('works for %s', (_who, env) => {
    expect(push(repo.workspace, env)).toMatchObject({ status: 0 });
    expect(repo.published()).not.toBeNull();
  });
});

describe('the lines', () => {
  it('are not there without a split project', () => {
    expect(splitProjectPrefixes()).toEqual(['ABC']);
    repo.register({ issues_repo: undefined });
    expect(splitProjectPrefixes()).toEqual([]);
    expect(privateTicketShimLines()).toEqual([]);
  });
});
