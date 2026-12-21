/**
 * PAN-6944 (item layout-roots-workspace): workspace discovery, disk measuring
 * and the uncommitted-work check see a spanning issue's member worktree in
 * `<workspaces>/.members/<key>/feature-<issue>` as part of the home issue's
 * workspace, never as an issue of its own. Real git repositories in a temp
 * home; only the project registry is mocked.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';

type Project = { name: string; path: string; issue_prefix: string; github_repo: string; workspace?: { default_branch?: string } };

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

// Real git and du under a loaded host can pass the 5 s default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const { listFeatureWorkspaces } = await import('../../../src/lib/cloister/deacon-workspaces.js');
const { createDiskMeasurer, defaultMeasureDeps } = await import('../../../src/lib/disk-breakdown/measure.js');
const { checkWorkspaceUncommittedWork } = await import('../../../src/lib/workspaces/uncommitted-work.js');
const { collectClosedIssueWorkspaces } = await import('../../../src/lib/workspaces/closed-issue-workspaces.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');

let odb: OverdeckTestDb;
let root: string;
let home: string;
let member: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

/** A registered checkout on `branch` with one commit and an origin on GitHub. */
function checkout(key: string, branch: string): string {
  const dir = join(root, key);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'remote', 'add', 'origin', `https://github.com/acme/${key}.git`);
  writeFileSync(join(dir, '.gitignore'), '.swarm/\n');
  writeFileSync(join(dir, 'README.md'), `${key}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

beforeEach(() => {
  odb = setupOverdeckTestDb();
  root = join(odb.home, 'projects');
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'development' } },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  const service = checkout('service', 'development');
  const deploy = checkout('deploy', 'main');
  home = join(service, 'workspaces', 'feature-svc-42');
  member = join(service, 'workspaces', '.members', 'deploy', 'feature-svc-42');
  git(service, 'worktree', 'add', '-q', '-b', 'feature/svc-42', home);
  mkdirSync(join(service, 'workspaces', '.members', 'deploy'), { recursive: true });
  git(deploy, 'worktree', 'add', '-q', '-b', 'feature/svc-42', member);
  writeFileSync(join(member, 'deploy.yaml'), 'staging: true\n'.repeat(4096));
  git(member, 'add', 'deploy.yaml');
  git(member, 'commit', '-q', '-m', 'feat: enable for staging');

  mkdirSync(join(odb.home, 'issue-members'), { recursive: true });
  const base = (dir: string) => git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(issueMembersPath('SVC-42'), JSON.stringify({
    version: 1,
    issue: 'SVC-42',
    home: 'service',
    members: [
      { key: 'service', repository: 'github:acme/service', defaultBranch: 'development', baseSha: base(service), targetBranch: 'development', state: 'ready' },
      { key: 'deploy', repository: 'github:acme/deploy', defaultBranch: 'main', baseSha: base(deploy), targetBranch: 'main', state: 'ready' },
    ],
  }));
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
});

describe('workspace member layout discovery', () => {
  it('lists one issue SVC-42 for the home workspace and never an issue named .members', () => {
    const listed = listFeatureWorkspaces();
    expect(listed).toEqual([{ issueId: 'SVC-42', workspacePath: home, projectPath: join(root, 'service') }]);
    expect(listed.map((workspace) => workspace.issueId)).not.toContain('.MEMBERS');
  });

  it('attributes the member worktree bytes to SVC-42 exactly once, from the home project', async () => {
    const measurer = createDiskMeasurer(defaultMeasureDeps);
    const overdeckHome = join(odb.home, 'overdeck-home');
    const byProject = {
      service: await measurer.listWorktrees({ path: join(root, 'service') }, overdeckHome),
      deploy: await measurer.listWorktrees({ path: join(root, 'deploy') }, overdeckHome),
    };
    // The member project's own listing leaves the worktree to the home project's workspaces dir.
    expect(byProject.deploy.map((record) => record.path)).not.toContain(member);
    expect(byProject.service).toEqual([
      { path: home, branch: null, issueId: 'SVC-42' },
      { path: member, branch: null, issueId: 'SVC-42' },
    ]);

    // The collector measures each listed path once (disk-breakdown-service refreshListing).
    const seen = new Set<string>();
    const records = [...byProject.service, ...byProject.deploy].filter((record) => !seen.has(record.path) && seen.add(record.path));
    const memberRecords = records.filter((record) => record.path === member);
    expect(memberRecords).toEqual([{ path: member, branch: null, issueId: 'SVC-42' }]);
    expect(records.some((record) => record.issueId === '.MEMBERS' || record.path.endsWith('.members'))).toBe(false);

    const memberBytes = (await measurer.measureDir(member)).bytes;
    const homeBytes = (await measurer.measureDir(home)).bytes;
    let svcBytes = 0;
    for (const record of records.filter((entry) => entry.issueId === 'SVC-42')) svcBytes += (await measurer.measureWorktree(record.path)).bytes;
    expect(memberBytes).toBeGreaterThan(0);
    expect(svcBytes).toBe(homeBytes + memberBytes);
  });

  it('reports an uncommitted file in a member worktree under key deploy', async () => {
    writeFileSync(join(member, 'staging.env.yaml'), 'flag: on\n');
    const verdict = await checkWorkspaceUncommittedWork(home, 'SVC-42');
    expect(verdict).toEqual({ clean: false, reason: `uncommitted changes in member deploy (${member}): staging.env.yaml` });
  });

  it('counts the member worktree in the closed-issue report of the home issue', async () => {
    const sizes = new Map([[home, 100], [member, 40]]);
    const report = await collectClosedIssueWorkspaces({
      isClosed: async (issueId) => issueId === 'SVC-42',
      dirSize: async (path) => sizes.get(path) ?? null,
      isTrackerPaused: () => false,
      now: () => new Date('2026-12-20T00:00:00.000Z'),
    });
    expect(report.rows.map((row) => row.issueId)).toEqual(['SVC-42']);
    expect(report.rows[0]).toMatchObject({ paths: [home, member], sizeBytes: 140, members: [{ key: 'deploy', dir: member, projectPath: join(root, 'deploy') }] });
  });
});
