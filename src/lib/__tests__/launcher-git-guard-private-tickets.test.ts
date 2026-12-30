/** PAN-8090: the agents of a private ticket publish only through Overdeck. Runs the real shim against bare origins. */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { privateTicketRepo, type PrivateTicketRepo } from '../../../tests/helpers/private-ticket-repo.js';
import { buildGitGuardLines } from '../launcher-git-guard.js';
import { privateTicketGhShimLines, privateTicketShimLines, splitProjectPrefixes, splitProjectTickets } from '../launcher-git-guard-private-tickets.js';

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

describe('gh', () => {
  let shim: string;
  beforeEach(() => {
    // A `gh` that prints its arguments and exits 3.
    const bin = join(repo.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "real-gh $*"\nexit 3\n');
    chmodSync(join(bin, 'gh'), 0o755);
    const PATH = [bin, ...(process.env.PATH ?? '').split(':').filter((part) => !part.endsWith('/git-guard'))].join(':');
    execFileSync('bash', ['-ec', buildGitGuardLines('agent-abc-12', repo.workspace, 'default', 'work').join('\n')], { cwd: repo.root, stdio: 'ignore', env: { ...process.env, PATH } });
    shim = join(repo.root, 'home', 'agents', 'agent-abc-12', 'git-guard', 'gh');
  });

  const gh = (args: string[], env: Record<string, string> = {}, cwd = repo.workspace) => {
    const { status, stdout, stderr } = spawnSync('sh', [shim, ...args], { cwd, encoding: 'utf8', env: { ...process.env, OVERDECK_GH_METERED: '', OVERDECK_ISSUE_ID: 'ABC-12', ...env } });
    return { status, stdout: stdout.trim(), stderr };
  };
  const file = () => {
    const path = join(repo.root, 'query.graphql');
    writeFileSync(path, 'mutation { addComment(input: {}) { clientMutationId } }');
    return path;
  };

  it.each<[string, () => string[]]>([
    ['pr create', () => ['pr', 'create', '--fill']],
    ['pr new', () => ['pr', 'new', '--fill']],
    ['pr edit', () => ['pr', 'edit', '7', '--title', 'x']],
    ['pr comment', () => ['pr', 'comment', '7', '--body', 'x']],
    ['pr review', () => ['--repo', 'o/code', 'pr', 'review', '7', '--comment', '-b', 'x']],
    ['pr close with a comment', () => ['pr', 'close', '7', '-c', 'x']],
    ['a comment on an issue of the code', () => ['issue', 'comment', '12', '--repo', 'o/code', '--body', 'x']],
    ['a comment whose text names the tickets', () => ['issue', 'comment', '12', '-R', 'o/code', '--body', '--repo=o/hidden-tickets']],
    ['a comment by address', () => ['issue', 'comment', 'https://github.com/o/code/issues/12', '--repo', 'o/hidden-tickets', '--body', 'x']],
    ['a new issue of the code', () => ['issue', 'create', '-Ro/code', '--title', 'x']],
    ['api: a comment', () => ['api', 'repos/o/code/issues/7/comments', '-f', 'body=x']],
    ['api: a reply', () => ['api', 'repos/{owner}/{repo}/pulls/7/comments/3/replies', '-f', 'body=x']],
    ['api: the text of the pull request', () => ['api', '-X', 'PATCH', '/repos/O/Code/pulls/7', '-f', 'title=x']],
    ['api: a file', () => ['api', '--method', 'PUT', 'repos/o/code/contents/a.md', '-f', 'content=x']],
    ['api: a branch', () => ['api', 'repos/o/code/git/refs', '-f', 'ref=refs/heads/x']],
    ['api: a mutation', () => ['api', 'graphql', '-f', 'query=mutation { addComment(input: {}) { clientMutationId } }']],
    ['api: a mutation in a file', () => ['api', 'graphql', '-F', `query=@${file()}`]],
  ])('is refused for an agent of a private ticket: %s', (_name, args) => {
    const { status, stdout, stderr } = gh(args());
    expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
    expect(stderr).toContain('pan task push ABC-12');
    expect(stderr).not.toContain('hidden');
  });

  it('is refused in a member repository of another project', () => {
    expect(gh(['issue', 'comment', '12', '--body', 'x'], {}, member.workspace)).toMatchObject({ status: 1, stdout: '' });
    expect(gh(['pr', 'create', '--fill'], {}, member.workspace)).toMatchObject({ status: 1, stdout: '' });
  });

  it.each([
    [['issue', 'comment', '12', '--repo', 'o/hidden-tickets', '--body', 'see https://github.com/o/code/issues/3']],
    [['issue', 'comment', '12', '-R', 'https://github.com/O/Hidden-Tickets', '--body', 'x']],
    [['issue', 'edit', 'https://github.com/o/hidden-tickets/issues/12', '--repo=o/hidden-tickets', '--add-label', 'x']],
    [['issue', 'view', '12', '--repo', 'o/code']],
    [['api', 'repos/o/hidden-tickets/issues/12/comments', '-f', 'body=x']],
    [['api', 'repos/o/code/pulls/7/comments']],
    [['api', '-X', 'POST', 'repos/o/code/actions/runs/1/rerun']],
    [['api', 'graphql', '-f', 'query={ repository(owner: "o", name: "code") { pullRequest(number: 7) { title } } }']],
    [['pr', 'view', '7']],
    [['pr', 'comment', '--help']],
  ])('works: %j', (args) => {
    expect(gh(args)).toMatchObject({ status: 3, stdout: `real-gh ${args.join(' ')}` });
  });

  it.each<[string, Record<string, string>]>([
    ['a call of Overdeck itself', { OVERDECK_GH_METERED: '1' }],
    ['an agent of another project', { OVERDECK_ISSUE_ID: 'WEB-1' }],
    ['a conversation of the operator', { OVERDECK_ISSUE_ID: '' }],
  ])('works for %s', (_who, env) => {
    expect(gh(['pr', 'comment', '7', '--body', 'x'], env)).toMatchObject({ status: 3 });
  });

  it('knows the tickets of every project that shares the prefix, and refuses without a name', () => {
    const project = { name: 'A', path: '/a', issue_prefix: 'ABC', github_repo: 'o/a' };
    expect([...splitProjectTickets(() => ({ projects: { a: { ...project, issues_repo: 'O/one' }, b: { ...project, github_repo: 'o/b', issues_repo: 'o/two' }, c: { ...project, issue_prefix: 'XYZ', issues_repo: 'wrong' } } }))])
      .toEqual([['ABC', ['o/one', 'o/two']], ['XYZ', []]]);
  });
});

describe('the lines', () => {
  it('are not there without a split project', () => {
    expect(splitProjectPrefixes()).toEqual(['ABC']);
    repo.register({ issues_repo: undefined });
    expect(splitProjectPrefixes()).toEqual([]);
    expect(privateTicketShimLines()).toEqual([]);
    expect(privateTicketGhShimLines()).toEqual([]);
  });
});
