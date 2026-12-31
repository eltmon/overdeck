/**
 * PAN-7629: the Flywheel's "shipped today" and the project page's "Landed this
 * week" read one real repository whose tip is a merge of main into another
 * branch, and agree.
 *
 * Fixture git calls run isolated from the session running the tests.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { shippedIssueCount } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectsMocks = vi.hoisted(() => ({ getProjectSync: vi.fn() }));
vi.mock('../../../../src/lib/projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/lib/projects.js')>('../../../../src/lib/projects.js');
  return { ...actual, getProjectSync: projectsMocks.getProjectSync };
});

import { deriveFlywheelHealth, resetFlywheelHealthMemo } from '../../../../src/lib/flywheel/health.js';
import { getProjectChanges } from '../../../../src/lib/overdeck/project-changes.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'landed', GIT_AUTHOR_EMAIL: 'landed@example.test',
    GIT_COMMITTER_NAME: 'landed', GIT_COMMITTER_EMAIL: 'landed@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

// 14:00 local on 2026-11-14, whatever the host timezone.
const NOW = new Date(2026, 10, 14, 14, 0, 0).getTime();
const at = (day: number, hours: number) => new Date(2026, 10, day, hours).toISOString();

let root: string;
let repo: string;

function git(args: string[], date = at(14, 8), author = 'landed'): string {
  return execFileSync('git', args, {
    cwd: repo,
    env: { ...fixtureEnv, GIT_AUTHOR_NAME: author, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(subject: string, date: string, author?: string): void {
  git(['commit', '--quiet', '--allow-empty', '-m', subject], date, author);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7629-shipped-'));
  repo = join(root, 'repo');
  const home = join(root, 'overdeck-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo);
  process.env.OVERDECK_HOME = home;
  projectsMocks.getProjectSync.mockReturnValue({ name: 'Repo', path: repo });
  resetFlywheelHealthMemo();
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(root, { recursive: true, force: true });
});

describe('shipped today and landed this week (PAN-7629)', () => {
  it('count the same pull requests behind a merge of main into another branch', async () => {
    git(['init', '--quiet', '-b', 'main']);
    commit('PAN-1: yesterday (#1)', at(13, 23));
    git(['switch', '--quiet', '-c', 'ops/notes']);
    commit('chore: notes', at(14, 1));
    git(['switch', '--quiet', 'main']);
    commit('PAN-2: by a bot (#2)', at(14, 2), 'overdeck-agent[bot]');
    commit('PAN-3: by a person (#3)', at(14, 3), 'A Person');
    git(['switch', '--quiet', '-c', 'feature/pan-4']);
    commit('wip: inner', at(14, 4));
    git(['switch', '--quiet', 'main']);
    git(['merge', '--quiet', '--no-ff', '-m', 'Merge pull request #4 from owner/feature/pan-4', 'feature/pan-4'], at(14, 5));
    commit('PAN-5: first half (#5)', at(14, 6));
    commit('PAN-5: second half (#6)', at(14, 7));
    git(['switch', '--quiet', 'ops/notes']);
    git(['merge', '--quiet', '--no-ff', '-m', "Merge remote-tracking branch 'origin/main' into ops/notes", 'main'], at(14, 11));
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

    const { shipped } = await deriveFlywheelHealth({
      projectRoot: repo,
      deps: {
        git: async (args) => git([...args]),
        readMainCi: () => ({ verdict: null, record: null }),
        githubRepo: () => 'o/r',
        defaultBranch: () => 'main',
        buildCommit: () => null,
        readGateQueue: async () => ({ slots: 2, owners: [], waiters: [] }),
        nextBatch: () => null,
        batchingPausedUntil: () => null,
        restartEvents: () => [],
        trackerTitle: () => null,
        now: () => NOW,
      },
    });
    const changes = await getProjectChanges('repo', { sinceIso: at(7, 14) });

    expect(shipped.merges.map((merge) => merge.prNumber)).toEqual([6, 5, 4, 3, 2]);
    // PAN-2, PAN-3, PAN-4 and PAN-5; PAN-1 landed before midnight.
    expect(shippedIssueCount({ shipped })).toBe(4);
    expect(changes.status).toBe(200);
    if (changes.status !== 200) return;
    const landed = changes.body.commits.map((entry) => entry.sha);
    for (const merge of shipped.merges) expect(landed).toContain(merge.sha);
    expect(changes.body.commits.map((entry) => entry.subject)).not.toContain('wip: inner');
  });
});
