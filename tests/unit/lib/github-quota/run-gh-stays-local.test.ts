/** PAN-8021: runGh and the App door ask nothing but tickets of a repository that only stays-local projects name. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-run-gh-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});

const { runGh } = await import('../../../../src/lib/github-quota/run-gh.js');
const { appRestFetch } = await import('../../../../src/lib/github-quota/rest-meter.js');
const { withGitHubCaller } = await import('../../../../src/lib/github-quota/caller-context.js');
const { flushLedgerWrites } = await import('../../../../src/lib/github-quota/ledger.js');

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({
    projects: {
      acme: { name: 'acme', path: `${home}/acme`, issue_prefix: 'ACME', push_policy: 'never', github_repo: 'own/acme' },
      one: { name: 'one', path: `${home}/one`, issue_prefix: 'ONE', push_policy: 'never', github_repo: 'own/shared' },
      two: { name: 'two', path: `${home}/two`, issue_prefix: 'TWO', github_repo: 'own/shared' },
    },
  }));
});

afterAll(async () => {
  await flushLedgerWrites();
  rmSync(home, { recursive: true, force: true });
});

async function call(args: string[], cwd?: string) {
  const exec = vi.fn().mockResolvedValue({ stdout: '{}' });
  const error = await runGh(args, { caller: 'cli', exec, ...(cwd ? { cwd } : {}) }).then(() => null, (reason: Error) => reason.message);
  return { error, calls: exec.mock.calls.length };
}

const PULLS = 'query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(first:1){nodes{number}}}}';
const ISSUE = 'query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issue(number:1){state}}}';

describe('runGh for a stays-local repository (never-policy.ac3)', () => {
  it.each([
    [['pr', 'list', '--repo', 'own/acme']],
    [['pr', 'view', '3', '-R', 'github.com/Own/Acme']],
    [['pr', 'view', 'https://github.com/own/acme/pull/3']],
    [['run', 'list', '--repo=own/acme']],
    [['repo', 'view', 'own/acme']],
    [['api', 'repos/own/acme/commits/abc/check-runs']],
    [['api', '-X', 'POST', '/repos/own/acme/statuses/abc']],
    [['api', 'graphql', '-f', PULLS, '-f', 'owner=own', '-f', 'name=acme']],
    [['api', 'graphql', '-f', 'query={r0:repository(owner:"own",name:"acme"){ref(qualifiedName:"refs/heads/main"){id}}}']],
  ])('rejects gh %j', async (args) => {
    expect(await call(args)).toEqual({ error: expect.stringContaining('push_policy is never for'), calls: 0 });
  });

  it.each([[['pr', 'view', 'feature/acme-1']], [['run', 'list']], [['api', 'repos/{owner}/{repo}/pulls']]])('rejects gh %j that finds the repository by its folder', async (args) => {
    expect(await call(args, `${home}/acme/workspaces/feature-acme-1`)).toEqual({ error: expect.stringContaining('push_policy is never for'), calls: 0 });
    expect(await call(args, `${home}/two`)).toEqual({ error: null, calls: 1 });
  });

  it.each([
    [['issue', 'view', '1', '--repo', 'own/acme']],
    [['label', 'list', '--repo', 'own/acme']],
    [['api', 'repos/own/acme/issues/1/comments']],
    [['api', 'repos/own/acme/labels?per_page=100']],
    [['api', 'graphql', '-f', ISSUE, '-f', 'owner=own', '-f', 'name=acme']],
    [['api', 'user']],
  ])('accepts gh %j: the ticket is not the remote', async (args) => {
    expect(await call(args, `${home}/acme`)).toEqual({ error: null, calls: 1 });
  });

  it('accepts every call for a repository that another project names too', async () => {
    for (const args of [['pr', 'list', '--repo', 'own/shared'], ['run', 'list', '--repo', 'own/shared'], ['api', 'repos/own/shared/commits/abc/status']]) {
      expect(await call(args)).toEqual({ error: null, calls: 1 });
    }
  });

  it('stops the App door in the same way', async () => {
    const send = vi.fn(async () => new Response('{}'));
    const ask = (path: string) => withGitHubCaller('review', () => appRestFetch(path, {}, send as unknown as typeof fetch));
    await expect(ask('/repos/own/acme/check-runs')).rejects.toThrow('push_policy is never for own/acme');
    expect(send).not.toHaveBeenCalled();
    await ask('/repos/own/acme/issues/1/comments');
    expect(send).toHaveBeenCalledOnce();
  });
});
