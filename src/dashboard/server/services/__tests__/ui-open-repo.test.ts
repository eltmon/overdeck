/**
 * Tests for resolving a portable code link to a checkout (PAN-6657 WI-5).
 * Real temp directories; origin identities are injected per directory.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkLinkRef, locateRepoLink, parseRepoForm, type RepoLinkDeps } from '../ui-open-repo.js';
import { makeFixtureRepo, type FixtureRepo } from '../explorer/__tests__/fixture-repo.js';

const execFileAsync = promisify(execFile);
const KEY = 'github.com/acme/widget';
let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ui-open-repo-')));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function file(rel: string): string {
  const abs = join(base, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, 'x\n');
  return abs;
}

function dir(rel: string): string {
  const abs = join(base, rel);
  mkdirSync(abs, { recursive: true });
  return abs;
}

type Project = { key: string; path: string; repos?: { name: string; path: string }[] };

function deps(projects: Project[], identities: Record<string, { top: string; repo: string }>): Partial<RepoLinkDeps> {
  return {
    listProjects: async () => projects.map((p) => ({ key: p.key, path: p.path, repos: p.repos ?? [] })),
    readRepoIdentity: async (d) => identities[d] ?? null,
  };
}

describe('locateRepoLink', () => {
  it('prefers the first matching project in registry order', async () => {
    const a = dir('a');
    const b = dir('b');
    file('a/src/x.ts');
    file('b/src/x.ts');
    const result = await locateRepoLink(KEY, 'src/x.ts', deps(
      [{ key: 'pa', path: a }, { key: 'pb', path: b }],
      { [a]: { top: a, repo: KEY }, [b]: { top: b, repo: KEY } },
    ));
    expect(result).toEqual({ kind: 'found', abs: join(a, 'src/x.ts'), checkout: { projectKey: 'pa', dir: a, kind: 'primary' } });
  });

  it('prefers the primary checkout over a workspace that also has the file', async () => {
    const p = dir('p');
    file('p/src/x.ts');
    file('p/workspaces/feature-a/src/x.ts');
    const result = await locateRepoLink(KEY, 'src/x.ts', deps([{ key: 'p', path: p }], { [p]: { top: p, repo: KEY } }));
    expect(result).toMatchObject({ kind: 'found', checkout: { kind: 'primary', dir: p } });
  });

  it('finds the file in the first feature workspace that has it', async () => {
    const p = dir('p');
    dir('p/workspaces/feature-a/src');
    dir('p/workspaces/other/src');
    const abs = file('p/workspaces/feature-b/src/new.ts');
    const result = await locateRepoLink(KEY, 'src/new.ts', deps([{ key: 'p', path: p }], { [p]: { top: p, repo: KEY } }));
    expect(result).toEqual({
      kind: 'found',
      abs,
      checkout: { projectKey: 'p', dir: join(p, 'workspaces', 'feature-b'), kind: 'workspace' },
    });
  });

  it('resolves a polyrepo repo to its primary path and its workspace subfolder', async () => {
    const p = dir('poly');
    const api = dir('poly/api-repo');
    file('poly/api-repo/x.ts');
    const wsFile = file('poly/workspaces/feature-1/api/y.ts');
    const d = deps([{ key: 'poly', path: p, repos: [{ name: 'api', path: 'api-repo' }] }], { [api]: { top: api, repo: KEY } });
    expect(await locateRepoLink(KEY, 'x.ts', d)).toMatchObject({ kind: 'found', checkout: { kind: 'primary', dir: api } });
    expect(await locateRepoLink(KEY, 'y.ts', d)).toEqual({
      kind: 'found',
      abs: wsFile,
      checkout: { projectKey: 'poly', dir: join(p, 'workspaces', 'feature-1', 'api'), kind: 'workspace' },
    });
  });

  it('matches a polyrepo wrapper whose own origin is the link repo', async () => {
    const p = dir('poly');
    dir('poly/api-repo');
    const abs = file('poly/docs/a.md');
    const result = await locateRepoLink(KEY, 'docs/a.md', deps(
      [{ key: 'poly', path: p, repos: [{ name: 'api', path: 'api-repo' }] }],
      { [p]: { top: p, repo: KEY } },
    ));
    expect(result).toEqual({ kind: 'found', abs, checkout: { projectKey: 'poly', dir: p, kind: 'primary' } });
  });

  it('joins the link path to the git top level of a project registered at a subfolder', async () => {
    const repo = dir('repo');
    const sub = dir('repo/sub');
    const abs = file('repo/sub/x.ts');
    const result = await locateRepoLink(KEY, 'sub/x.ts', deps([{ key: 's', path: sub }], { [sub]: { top: repo, repo: KEY } }));
    expect(result).toEqual({ kind: 'found', abs, checkout: { projectKey: 's', dir: repo, kind: 'primary' } });
  });

  it('compares repo keys case-insensitively', async () => {
    const p = dir('p');
    file('p/a.ts');
    const result = await locateRepoLink(KEY, 'a.ts', deps([{ key: 'p', path: p }], { [p]: { top: p, repo: 'github.com/Acme/Widget' } }));
    expect(result).toMatchObject({ kind: 'found' });
  });

  it('does not follow a symlink that points outside the checkout', async () => {
    const p = dir('p');
    const secret = file('outside/secret.txt');
    symlinkSync(secret, join(p, 'leak.txt'));
    const result = await locateRepoLink(KEY, 'leak.txt', deps([{ key: 'p', path: p }], { [p]: { top: p, repo: KEY } }));
    expect(result).toEqual({ kind: 'not-in-checkout', projectKey: 'p' });
  });

  it('answers repo-not-found when no checkout has the origin', async () => {
    const p = dir('p');
    const result = await locateRepoLink(KEY, 'a.ts', deps([{ key: 'p', path: p }], { [p]: { top: p, repo: 'github.com/acme/other' } }));
    expect(result).toEqual({ kind: 'repo-not-found' });
  });
});

describe('parseRepoForm', () => {
  it('normalises the repo and defaults the path to the root', () => {
    expect(parseRepoForm({ repo: 'GitHub.com/acme/widget.git' })).toEqual({ ok: true, form: { repo: KEY, path: '' } });
    expect(parseRepoForm({ repo: KEY, path: 'a.ts', ref: 'main' })).toEqual({ ok: true, form: { repo: KEY, path: 'a.ts', ref: 'main' } });
  });

  it('names the bad field', () => {
    expect(parseRepoForm({ repo: 'not a repo' })).toEqual({ ok: false, field: 'repo' });
    expect(parseRepoForm({ repo: KEY, path: '../x' })).toEqual({ ok: false, field: 'path' });
    expect(parseRepoForm({ repo: KEY, path: 3 })).toEqual({ ok: false, field: 'path' });
    expect(parseRepoForm({ repo: KEY, ref: '-x' })).toEqual({ ok: false, field: 'ref' });
  });
});

describe('checkLinkRef', () => {
  const fixtures: FixtureRepo[] = [];
  afterEach(async () => {
    while (fixtures.length > 0) await fixtures.pop()?.cleanup();
  });

  async function fixture(files: Record<string, string>): Promise<FixtureRepo & { sha: () => Promise<string> }> {
    const repo = await makeFixtureRepo(files);
    fixtures.push(repo);
    return { ...repo, sha: async () => (await repo.git('rev-parse', 'HEAD')).trim() };
  }

  it('gives no notice at the same commit', async () => {
    const repo = await fixture({ 'a.ts': 'x\n' });
    expect(await checkLinkRef(repo.dir, 'a.ts', await repo.sha())).toBeNull();
  });

  it('reports changed when the file differs from the linked commit, with linkCommit the resolved sha', async () => {
    const repo = await fixture({ 'a.ts': 'x\n' });
    const linked = await repo.sha();
    await writeFile(join(repo.dir, 'a.ts'), 'y\n');
    await repo.git('commit', '-q', '-am', 'change');
    expect(await checkLinkRef(repo.dir, 'a.ts', linked)).toEqual({
      linkRef: linked,
      localCommit: await repo.sha(),
      state: 'changed',
      linkCommit: linked,
    });
  });

  it('resolves a branch ref to its full commit id in linkCommit', async () => {
    const repo = await fixture({ 'a.ts': 'x\n' });
    const linked = await repo.sha();
    await repo.git('branch', 'linked', linked);
    await writeFile(join(repo.dir, 'a.ts'), 'y\n');
    await repo.git('commit', '-q', '-am', 'change');
    expect(await checkLinkRef(repo.dir, 'a.ts', 'linked')).toEqual({
      linkRef: 'linked',
      localCommit: await repo.sha(),
      state: 'changed',
      linkCommit: linked,
    });
  });

  it('reports missing for a commit this checkout does not have, with no linkCommit', async () => {
    const repo = await fixture({ 'a.ts': 'x\n' });
    const unknown = 'deadbeef'.repeat(5);
    const notice = await checkLinkRef(repo.dir, 'a.ts', unknown);
    expect(notice).toEqual({ linkRef: unknown, localCommit: await repo.sha(), state: 'missing' });
    expect(notice).not.toHaveProperty('linkCommit');
  });

  it('gives no notice when HEAD moved on but the file is unchanged', async () => {
    const repo = await fixture({ 'a.ts': 'x\n', 'b.ts': 'b\n' });
    const linked = await repo.sha();
    await writeFile(join(repo.dir, 'b.ts'), 'c\n');
    await repo.git('commit', '-q', '-am', 'other file');
    expect(await checkLinkRef(repo.dir, 'a.ts', linked)).toBeNull();
  });

  it('gives no notice when HEAD is unborn', async () => {
    const empty = realpathSync(mkdtempSync(join(tmpdir(), 'ui-open-unborn-')));
    fixtures.push({ dir: empty, git: async () => '', cleanup: async () => rmSync(empty, { recursive: true, force: true }) });
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: empty });
    expect(await checkLinkRef(empty, 'a.ts', 'main')).toBeNull();
  });
});
