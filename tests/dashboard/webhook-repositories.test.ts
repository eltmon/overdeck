/**
 * PAN-7792: the repositories of a running dashboard follow projects.yaml. `pan project add` writes the
 * file in the CLI process, so these tests change it with a plain write after the init: no cache
 * invalidation, no second init and no clock. HOME and OVERDECK_HOME point at a temporary folder before
 * any module loads.
 */
import { rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const keys = ['HOME', 'OVERDECK_HOME', 'GITHUB_TOKEN', 'GITHUB_REPOS'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = mkdtempSync(path.join(tmpdir(), 'pan-7792-webhook-repos-'));
  Object.assign(process.env, { HOME: home, OVERDECK_HOME: home });
  delete process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_REPOS;
  return { home, saved };
});

const CONFIG = join(ctx.home, 'projects.yaml');
const ENV_FILE = join(ctx.home, '.overdeck.env');

type Projects = Record<string, Record<string, string>>;
const BASE: Projects = { pan: { issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' } };
const ADDED = { new: { issue_prefix: 'NEW', github_repo: 'Acme/New-App' } };

let writes = 0;

/** A plain write as another process does it, with its own mtime: two writes can share one. */
function writeConfig(text: string): void {
  writeFileSync(CONFIG, text);
  writes += 1;
  const mtime = new Date(Date.UTC(2026, 0, 1, 0, 0, writes));
  utimesSync(CONFIG, mtime, mtime);
}

function writeProjects(projects: Projects): void {
  const lines = ['projects:'];
  for (const [key, fields] of Object.entries(projects)) {
    lines.push(`  ${key}:`, `    name: ${key}`, `    path: /repo/${key}`, ...Object.entries(fields).map(([name, value]) => `    ${name}: ${value}`));
  }
  writeConfig(`${lines.join('\n')}\n`);
}

/** A dashboard process that started with these projects and this `.overdeck.env`. */
async function startDashboard(env = 'GITHUB_TOKEN=test\n', projects: Projects = BASE) {
  writeFileSync(ENV_FILE, env);
  writeProjects(projects);
  const trackerConfig = await import('../../src/dashboard/server/services/tracker-config.js');
  const { isTrackedRepository } = await import('../../src/lib/webhook-handlers.js');
  await trackerConfig.initTrackerConfigCache();
  return { ...trackerConfig, isTrackedRepository };
}

const slugs = (config: { repos: { owner: string; repo: string }[] } | null) =>
  config?.repos.map(({ owner, repo }) => `${owner}/${repo}`);

beforeEach(() => {
  vi.resetModules();
});

afterAll(() => {
  for (const [key, value] of Object.entries(ctx.saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(ctx.home, { recursive: true, force: true });
});

describe('repositories of a running dashboard (PAN-7792)', () => {
  it('accepts the webhooks of a project added after the start, and refuses them after its removal', async () => {
    const { isTrackedRepository } = await startDashboard();
    expect(isTrackedRepository('acme/new-app')).toBe(false);

    writeProjects({ ...BASE, ...ADDED });
    expect(isTrackedRepository('acme/new-app')).toBe(true);
    expect(isTrackedRepository('ACME/NEW-APP')).toBe(true);

    writeProjects(BASE);
    expect(isTrackedRepository('acme/new-app')).toBe(false);
    expect(isTrackedRepository('eltmon/overdeck')).toBe(true);
  });

  it.each([
    ['GITHUB_REPOS is set', 'GITHUB_TOKEN=test\nGITHUB_REPOS=other/listed:OTH\n', ['other/listed']],
    ['no GitHub token exists', '', []],
  ])('accepts every registered github_repo when %s', async (_name, env, listed) => {
    const { isTrackedRepository } = await startDashboard(env);
    writeProjects({
      ...BASE,
      bare: { github_repo: 'acme/bare' },
      board: { issue_prefix: 'JIR', github_repo: 'acme/board', tracker: 'jira' },
    });

    for (const repo of ['eltmon/overdeck', 'acme/bare', 'acme/board', ...listed]) {
      expect(isTrackedRepository(repo), repo).toBe(true);
    }
    expect(isTrackedRepository('acme/unregistered')).toBe(false);
  });

  it('keeps the last good repositories while projects.yaml does not parse', async () => {
    const { getGitHubConfig, isTrackedRepository } = await startDashboard();
    writeProjects({ ...BASE, ...ADDED });
    expect(isTrackedRepository('acme/new-app')).toBe(true);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    writeConfig('projects:\n  pan: [unclosed\n');

    expect(slugs(getGitHubConfig())).toEqual(['eltmon/overdeck', 'Acme/New-App']);
    expect(isTrackedRepository('acme/new-app')).toBe(true);
    vi.restoreAllMocks();
  });

  it('polls a project added after the start, with the narrower list beside GITHUB_REPOS', async () => {
    const { getGitHubConfig } = await startDashboard('GITHUB_TOKEN=test\nGITHUB_REPOS=other/listed:OTH\n');
    writeProjects({
      ...BASE,
      ...ADDED,
      bare: { github_repo: 'acme/bare' },
      board: { issue_prefix: 'JIR', github_repo: 'acme/board', tracker: 'jira' },
    });

    expect(slugs(getGitHubConfig())).toEqual(['other/listed', 'eltmon/overdeck', 'Acme/New-App']);
  });

  it('lists nothing from projects.yaml before the dashboard initialised the cache', async () => {
    writeProjects(BASE);
    const { webhookRepositories } = await import('../../src/dashboard/server/services/tracker-config.js');

    expect([...webhookRepositories()]).toEqual([]);
  });
});
