/**
 * PAN-6658 WI-8: made changes from a commit range and from a since time.
 *
 * Fixture git calls run isolated from the session running the tests (agent
 * git guard stripped from PATH, clean identity). Commit dates come from
 * GIT_AUTHOR_DATE / GIT_COMMITTER_DATE; no timers are involved.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ResolvedProjectRepo } from '../../project-repos.js';
import { isValidRange, rangeChanges, sinceChanges } from '../source-history.js';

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

let root: string;

function git(cwd: string, args: string[], date?: string): string {
  const env = date ? { ...fixtureEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : fixtureEnv;
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(cwd: string, files: string[], message: string, date?: string): string {
  for (const file of files) {
    mkdirSync(join(cwd, file, '..'), { recursive: true });
    writeFileSync(join(cwd, file), `${message}\n`);
  }
  git(cwd, ['add', '--', ...files]);
  git(cwd, ['commit', '--quiet', '-m', message], date);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function makeRepo(name: string): ResolvedProjectRepo {
  const repoPath = join(root, name);
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init', '--quiet', '-b', 'main']);
  commit(repoPath, ['README.md'], 'init', '2026-01-01T00:00:00Z');
  return {
    projectKey: 'demo',
    projectPath: root,
    repoKey: name,
    repoPath,
    forge: 'github',
    sourceBranch: 'feature/pan-1',
    targetBranch: 'main',
    mergeOrder: 0,
    required: true,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6658-source-history-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('isValidRange', () => {
  it('accepts plain two-dot ranges', () => {
    expect(isValidRange('main..feature/x')).toBe(true);
    expect(isValidRange('v1.2.0..HEAD~3')).toBe(true);
    expect(isValidRange('abc123..HEAD^')).toBe(true);
  });

  it('rejects options, three dots, open ends and single refs', () => {
    for (const bad of ['-x..y', 'a...b', 'a', 'a..', '..b', 'a..b..c', 'a..--output=x']) {
      expect(isValidRange(bad), bad).toBe(false);
    }
  });
});

describe('rangeChanges', () => {
  it('yields one made change per (commit, file)', async () => {
    const api = makeRepo('api');
    const from = git(api.repoPath, ['rev-parse', 'HEAD']);
    const first = commit(api.repoPath, ['src/a.ts', 'src/b.ts'], 'first');
    const second = commit(api.repoPath, ['src/a.ts', '.pan/specs/x.json'], 'second');
    const { changes, warnings } = await rangeChanges(`${from}..HEAD`, null, [api]);
    expect(warnings).toEqual([]);
    expect(changes.map((c) => [c.state, c.path, c.source.kind === 'commit' ? c.source.sha : ''])).toEqual([
      ['made', 'src/a.ts', second],
      ['made', 'src/a.ts', first],
      ['made', 'src/b.ts', first],
    ]);
    expect(changes[0].source).toMatchObject({ kind: 'commit', repo: 'api', subject: 'second' });
    expect(changes[0].absolutePath).toBe(join(api.repoPath, 'src', 'a.ts'));
  });

  it('rejects when an explicit repo cannot resolve the range', async () => {
    const api = makeRepo('api');
    await expect(rangeChanges('main..nope', 'api', [api])).rejects.toThrow('range main..nope does not resolve in api');
  });

  it('reads only the repos where the range resolves', async () => {
    const api = makeRepo('api');
    const fe = makeRepo('fe');
    git(api.repoPath, ['branch', 'feature/x']);
    git(api.repoPath, ['switch', '--quiet', 'feature/x']);
    commit(api.repoPath, ['src/a.ts'], 'api change');
    const { changes, warnings } = await rangeChanges('main..feature/x', null, [api, fe]);
    expect(warnings).toEqual([]);
    expect(changes.map((c) => `${c.repo}:${c.path}`)).toEqual(['api:src/a.ts']);
  });

  it('warns when the range resolves in no repo', async () => {
    const api = makeRepo('api');
    const { changes, warnings } = await rangeChanges('main..nope', null, [api]);
    expect(changes).toEqual([]);
    expect(warnings).toEqual(['range main..nope resolves in no repo of demo']);
  });
});

describe('sinceChanges', () => {
  it('returns commits after the cut-off and none before it', async () => {
    const api = makeRepo('api');
    commit(api.repoPath, ['src/old.ts'], 'old', '2026-03-01T00:00:00Z');
    commit(api.repoPath, ['src/new.ts'], 'new', '2026-03-10T00:00:00Z');
    const { changes, warnings } = await sinceChanges('2026-03-05T00:00:00Z', [api]);
    expect(warnings).toEqual([]);
    expect(changes.map((c) => c.path)).toEqual(['src/new.ts']);
  });

  it('warns when the target branch is missing', async () => {
    const api = { ...makeRepo('api'), targetBranch: 'develop' };
    const { changes, warnings } = await sinceChanges('2026-03-05T00:00:00Z', [api]);
    expect(changes).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('api: target branch develop is not available')]);
  });
});
