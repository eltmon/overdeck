/**
 * Tests for initTrackerConfigCache() in src/dashboard/server/services/tracker-config.ts (PAN-446)
 *
 * initTrackerConfigCache() was changed to read .overdeck.env asynchronously
 * via readFile from fs/promises (was previously sync readFileSync). These tests
 * verify cache population and fallback behavior.
 *
 * getLinearApiKey() checks config.yaml first, so we mock config-yaml to throw
 * (simulating no yaml config) so the function falls through to the env-file cache.
 * OVERDECK_HOME is a temp dir, so the file read is the home's own one (PAN-7850).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'tracker-config-test-'));
  vi.stubEnv('OVERDECK_HOME', testDir);
  vi.resetModules();
  // Make loadYamlConfig throw so getLinearApiKey falls through to the env-file cache
  vi.doMock('../../src/lib/config-yaml.js', () => ({
    loadConfigSync: () => { throw new Error('no yaml config in test'); },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(testDir, { recursive: true, force: true });
});

async function importTrackerConfig() {
  return import('../../src/dashboard/server/services/tracker-config.js');
}

describe('initTrackerConfigCache() — async env-file loading (PAN-446 regression)', () => {
  it('populates the cache from .overdeck.env and getLinearApiKey() returns it', async () => {
    writeFileSync(join(testDir, '.overdeck.env'), 'LINEAR_API_KEY=test-key-from-envfile\n');

    const { initTrackerConfigCache, getLinearApiKey } = await importTrackerConfig();

    await initTrackerConfigCache();

    expect(getLinearApiKey()).toBe('test-key-from-envfile');
  });

  it('leaves cache null when .overdeck.env does not exist', async () => {
    // No env file written; no process.env.LINEAR_API_KEY set
    const savedKey = process.env.LINEAR_API_KEY;
    delete process.env.LINEAR_API_KEY;

    try {
      const { initTrackerConfigCache, getLinearApiKey } = await importTrackerConfig();
      await initTrackerConfigCache();
      expect(getLinearApiKey()).toBeNull();
    } finally {
      if (savedKey !== undefined) process.env.LINEAR_API_KEY = savedKey;
    }
  });

  it('returns null for a key not present in the env file', async () => {
    writeFileSync(join(testDir, '.overdeck.env'), 'GITHUB_TOKEN=ghp_test\n');

    const savedKey = process.env.LINEAR_API_KEY;
    delete process.env.LINEAR_API_KEY;

    try {
      const { initTrackerConfigCache, getLinearApiKey } = await importTrackerConfig();
      await initTrackerConfigCache();
      expect(getLinearApiKey()).toBeNull();
    } finally {
      if (savedKey !== undefined) process.env.LINEAR_API_KEY = savedKey;
    }
  });

  it('does not throw when the env file is unreadable — falls back gracefully', async () => {
    // No .overdeck.env written; initTrackerConfigCache should not throw
    const { initTrackerConfigCache } = await importTrackerConfig();
    await expect(initTrackerConfigCache()).resolves.toBeUndefined();
  });
});

describe('getGitHubConfig() — projects.yaml repos beside GITHUB_REPOS (PAN-6887)', () => {
  const savedHome = process.env.OVERDECK_HOME;

  beforeEach(() => { process.env.OVERDECK_HOME = testDir; });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.OVERDECK_HOME; else process.env.OVERDECK_HOME = savedHome;
  });

  const PROJECTS = {
    dfai: { issue_prefix: 'DFAI', github_repo: 'eltmon/dfai' },
    orca: { github_repo: 'stablyai/orca' },
    board: { issue_prefix: 'JIR', github_repo: 'acme/board', tracker: 'jira' },
  };

  function writeProjects(projects: Record<string, Record<string, string>>) {
    const lines = ['projects:'];
    for (const [key, fields] of Object.entries(projects)) {
      lines.push(`  ${key}:`, `    name: ${key}`, `    path: /repo/${key}`, ...Object.entries(fields).map(([name, value]) => `    ${name}: ${value}`));
    }
    writeFileSync(join(testDir, 'projects.yaml'), `${lines.join('\n')}\n`);
  }

  async function reposFor(githubRepos: string | null, projects: Record<string, Record<string, string>> = PROJECTS) {
    writeFileSync(join(testDir, '.overdeck.env'), `GITHUB_TOKEN=test\n${githubRepos === null ? '' : `GITHUB_REPOS=${githubRepos}\n`}`);
    writeProjects(projects);
    const { initTrackerConfigCache, getGitHubConfig } = await importTrackerConfig();
    await initTrackerConfigCache();
    return getGitHubConfig()?.repos;
  }

  it('adds only connected repos with an issue_prefix that are not tracked in Jira', async () => {
    expect(await reposFor('eltmon/overdeck:PAN')).toEqual([
      { owner: 'eltmon', repo: 'overdeck', prefix: 'PAN' },
      { owner: 'eltmon', repo: 'dfai', prefix: 'DFAI' },
    ]);
  });

  it('keeps the GITHUB_REPOS entry when the same repo is listed there under another prefix', async () => {
    expect(await reposFor('Eltmon/DFAI:DF')).toEqual([{ owner: 'Eltmon', repo: 'DFAI', prefix: 'DF' }]);
  });

  it('keeps the GITHUB_REPOS entry when its prefix is already used there', async () => {
    expect(await reposFor('eltmon/other:dfai')).toEqual([{ owner: 'eltmon', repo: 'other', prefix: 'dfai' }]);
  });

  it('shows a project added after the init (PAN-7792)', async () => {
    expect(await reposFor(null, { dfai: PROJECTS.dfai })).toEqual([{ owner: 'eltmon', repo: 'dfai', prefix: 'DFAI' }]);
    const { getGitHubConfig } = await importTrackerConfig();
    writeProjects({ dfai: PROJECTS.dfai, orca: PROJECTS.orca });
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(testDir, 'projects.yaml'), later, later);

    expect(getGitHubConfig()?.repos).toEqual([
      { owner: 'eltmon', repo: 'dfai', prefix: 'DFAI' },
      { owner: 'stablyai', repo: 'orca', prefix: undefined },
    ]);
  });

  it.each([['with', 'eltmon/overdeck:PAN,o/code:ABC'], ['without', null]])('polls the tickets repository and not the code repository, %s GITHUB_REPOS (PAN-8020)', async (_name, env) => {
    const repos = await reposFor(env, {
      split: { issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets' },
      wrong: { issue_prefix: 'BAD', github_repo: 'o/bad', issues_repo: 'nonsense' },
    });
    expect(repos?.filter(({ prefix }) => prefix !== 'PAN')).toEqual([{ owner: 'o', repo: 'tickets', prefix: 'ABC' }]);
  });

  it('does not fall back to every repository when GITHUB_REPOS has only an entry of a split project (PAN-8020)', async () => {
    expect(await reposFor('o/code:ABC', { split: { issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets' }, orca: PROJECTS.orca }))
      .toEqual([{ owner: 'o', repo: 'tickets', prefix: 'ABC' }]);
  });

  it('returns every projects.yaml repo without GITHUB_REPOS, as before', async () => {
    expect(await reposFor(null)).toEqual([
      { owner: 'eltmon', repo: 'dfai', prefix: 'DFAI' },
      { owner: 'stablyai', repo: 'orca', prefix: undefined },
      { owner: 'acme', repo: 'board', prefix: 'JIR' },
    ]);
  });
});
