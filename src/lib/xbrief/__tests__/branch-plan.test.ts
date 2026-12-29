/** PAN-8011: an issue's plan as its feature branch holds it. Real git repositories in a temporary folder. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetBranchPlansForTests, readBranchPlan } from '../branch-plan.js';

const SPEC = '.pan/specs/2026-12-29-PAN-1-title.xbrief.json';
const spec = (title: string) => JSON.stringify({
  xBRIEFInfo: { version: '0.8' }, plan: { id: 'pan-1', title, status: 'proposed', items: [{ id: 'x', title: 'X', status: 'pending' }] },
});

let root: string;
let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

/** A commit with these files on main's tip, that no branch names yet. */
function commit(files: Record<string, string>): string {
  git('switch', '-q', '--detach', 'main');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), content, 'utf8');
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'plan');
  const sha = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  return sha;
}
const setLocal = (sha: string) => git('update-ref', 'refs/heads/feature/pan-1', sha);
const setRemote = (sha: string) => git('update-ref', 'refs/remotes/origin/feature/pan-1', sha);

beforeEach(() => {
  _resetBranchPlansForTests();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'branch-plan-')));
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  repo = join(root, 'repo');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@overdeck.local');
  git('config', 'user.name', 'Overdeck Test');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-q', '--allow-empty', '-m', 'init');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('readBranchPlan', () => {
  it('takes the local branch before the remote one, and the remote one when the local has no plan', async () => {
    setRemote(commit({ [SPEC]: spec('remote'), '.pan/continues/PAN-1.xbrief.json': JSON.stringify({ items: { x: { status: 'completed' } } }) }));
    expect(await readBranchPlan(repo, 'PAN-1')).toMatchObject({
      kind: 'found', plan: { doc: { plan: { title: 'remote' } }, statuses: { x: 'completed' }, path: `origin/feature/pan-1:${SPEC}` },
    });

    setLocal(git('rev-parse', 'main'));
    expect(await readBranchPlan(repo, 'PAN-1')).toMatchObject({ kind: 'found', plan: { doc: { plan: { title: 'remote' } } } });

    setLocal(commit({ [SPEC]: spec('local') }));
    expect(await readBranchPlan(repo, 'pan-1')).toMatchObject({
      kind: 'found', plan: { doc: { plan: { title: 'local' } }, statuses: {}, path: `feature/pan-1:${SPEC}` },
    });
  });

  it('answers none without a branch, and for a branch with only another issue\'s plan', async () => {
    expect(await readBranchPlan(repo, 'PAN-1')).toEqual({ kind: 'none' });
    setLocal(commit({ [SPEC.replace('PAN-1', 'PAN-11')]: spec('other') }));
    expect(await readBranchPlan(repo, 'PAN-1')).toEqual({ kind: 'none' });
  });

  it('answers unknown for a file that is not a plan, and outside a repository', async () => {
    setLocal(commit({ [SPEC]: '{' }));
    setRemote(commit({ [SPEC]: spec('remote') }));
    expect(await readBranchPlan(repo, 'PAN-1')).toEqual({ kind: 'unknown' });
    expect(await readBranchPlan(root, 'PAN-1')).toEqual({ kind: 'unknown' });
  });

  it('reads again when the tip moves', async () => {
    setLocal(commit({ [SPEC]: spec('first') }));
    const first = await readBranchPlan(repo, 'PAN-1');
    expect(await readBranchPlan(repo, 'PAN-1')).toBe(first);
    setLocal(commit({ [SPEC]: spec('second') }));
    expect(await readBranchPlan(repo, 'PAN-1')).toMatchObject({ kind: 'found', plan: { doc: { plan: { title: 'second' } } } });
  });
});
