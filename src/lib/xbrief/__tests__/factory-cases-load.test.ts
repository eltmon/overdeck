import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPlanScenarios, loadTrustedScenarioManifest } from '../factory-cases-load.js';
import type { XBriefDocument } from '../types.js';

let root: string;

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
    '-C', repo, ...args,
  ], { encoding: 'utf8' }).trim();
}

function initRepo(name: string, branch = 'main'): string {
  const repo = join(root, name);
  mkdirSync(join(repo, '.pan'), { recursive: true });
  git(repo, 'init', '-q', '-b', branch);
  return repo;
}

function commitAll(repo: string, message: string): string {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

function manifest(criticality: string): string {
  return JSON.stringify({
    version: 1,
    scenarios: [{
      id: 'checkout.guest-pays',
      title: 'Guest checkout pays by card',
      version: '3',
      expected: 'The confirmation page shows an order number',
      owner: '@payments-team',
      criticality,
      environment: 'staging-fixtures',
      runner: { path: 'tests/acceptance/checkout-guest.spec.ts' },
    }],
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-cases-load-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('loadTrustedScenarioManifest', () => {
  it('reads the base branch manifest, not the candidate checkout', async () => {
    const repo = initRepo('repo');
    writeFileSync(join(repo, '.pan', 'scenarios.json'), manifest('critical'));
    const mainCommit = commitAll(repo, 'base manifest');
    git(repo, 'checkout', '-q', '-b', 'feature/x');
    writeFileSync(join(repo, '.pan', 'scenarios.json'), manifest('low'));
    commitAll(repo, 'candidate lowers criticality');

    const result = await loadTrustedScenarioManifest(repo, 'main');
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') return;
    expect(result.baseRef).toBe('main');
    expect(result.baseCommit).toBe(mainCommit);
    expect(result.manifest.entries[0].scenario.criticality).toBe('critical');
  });

  it('returns no-base-ref, absent, invalid and bad-base-branch for the matching repositories', async () => {
    const trunk = initRepo('trunk', 'trunk');
    writeFileSync(join(trunk, '.pan', 'scenarios.json'), manifest('critical'));
    commitAll(trunk, 'no main branch');
    expect(await loadTrustedScenarioManifest(trunk, 'main')).toMatchObject({ status: 'unavailable', reason: 'no-base-ref' });

    const notRepo = join(root, 'plain');
    mkdirSync(notRepo);
    expect(await loadTrustedScenarioManifest(notRepo, 'main')).toMatchObject({ status: 'unavailable', reason: 'no-base-ref' });

    const empty = initRepo('empty');
    writeFileSync(join(empty, 'README.md'), 'no manifest\n');
    const emptyCommit = commitAll(empty, 'no manifest');
    expect(await loadTrustedScenarioManifest(empty, 'main')).toEqual({ status: 'absent', baseRef: 'main', baseCommit: emptyCommit });

    const linked = initRepo('linked');
    writeFileSync(join(linked, 'real.json'), manifest('critical'));
    symlinkSync('../real.json', join(linked, '.pan', 'scenarios.json'));
    commitAll(linked, 'manifest as symlink');
    const symlinkResult = await loadTrustedScenarioManifest(linked, 'main');
    expect(symlinkResult.status).toBe('invalid');

    expect(await loadTrustedScenarioManifest(empty, '-main')).toMatchObject({ status: 'unavailable', reason: 'bad-base-branch' });
    expect(await loadTrustedScenarioManifest(empty, 'a/../b')).toMatchObject({ status: 'unavailable', reason: 'bad-base-branch' });
  });

  it('prefers origin/<base> over the local branch', async () => {
    const repo = initRepo('remote-tracked');
    writeFileSync(join(repo, '.pan', 'scenarios.json'), manifest('high'));
    const originCommit = commitAll(repo, 'origin manifest');
    git(repo, 'update-ref', 'refs/remotes/origin/main', originCommit);
    writeFileSync(join(repo, '.pan', 'scenarios.json'), manifest('low'));
    commitAll(repo, 'local main moved ahead');

    const result = await loadTrustedScenarioManifest(repo, 'main');
    expect(result).toMatchObject({ status: 'loaded', baseRef: 'origin/main', baseCommit: originCommit });
    if (result.status === 'loaded') expect(result.manifest.entries[0].scenario.criticality).toBe('high');
  });
});

describe('checkPlanScenarios', () => {
  it('reports plan-home-unresolved when the planHome dep throws', async () => {
    const doc = {
      xBRIEFInfo: { version: '0.8' },
      plan: {
        id: 'p', title: 'p', status: 'proposed',
        items: [{ id: 'one', title: 'One', status: 'pending', items: [{ id: 'one.ac1', title: 't', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario: 'checkout.guest-pays' } }] }],
      },
    } as XBriefDocument;
    const result = await checkPlanScenarios('/nowhere', doc, {
      planHome: () => { throw new Error('pan_records.repo names a missing repo'); },
      baseBranch: () => 'main',
      git: async () => { throw new Error('git must not run'); },
    });
    expect(result.manifest).toMatchObject({ status: 'unavailable', reason: 'plan-home-unresolved', detail: 'pan_records.repo names a missing repo' });
    expect(result.issues.map((issue) => issue.rule)).toEqual(['scenario-manifest-unavailable']);
    expect(result.doc).toBe(doc);
    expect(result.pins.size).toBe(0);
  });

  it('resolves the base branch for the plan-home repo, not the workspace (CodeRabbit 4907288739)', async () => {
    const repo = initRepo('records', 'trunk');
    writeFileSync(join(repo, '.pan', 'scenarios.json'), manifest('critical'));
    const trunkCommit = commitAll(repo, 'manifest on trunk');
    const doc = {
      xBRIEFInfo: { version: '0.8' },
      plan: {
        id: 'p', title: 'p', status: 'proposed',
        items: [{ id: 'one', title: 'One', status: 'pending', items: [{ id: 'one.ac1', title: 't', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario: 'checkout.guest-pays' } }] }],
      },
    } as XBriefDocument;
    const asked: string[] = [];
    const result = await checkPlanScenarios(join(root, 'workspace'), doc, {
      planHome: () => repo,
      baseBranch: (repoRoot) => { asked.push(repoRoot); return 'trunk'; },
    });
    expect(asked).toEqual([repo]);
    expect(result.manifest).toMatchObject({ status: 'loaded', baseRef: 'trunk', baseCommit: trunkCommit });
    expect(result.issues).toEqual([]);
    expect(result.pins.size).toBe(1);
  });
});
