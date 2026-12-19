/**
 * PAN-6658 WI-9: the impact engine end to end over a two-repo fixture project,
 * one test per issue acceptance bullet: proposed, then in progress after a
 * workspace edit, then made after a merge.
 *
 * Fixture git calls run isolated from the session running the tests (agent
 * git guard stripped from PATH, clean identity). The forge is a stub;
 * project ownership is mocked.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ArchMap } from '@overdeck/contracts';

import { resolveConfiguredRepos } from '../../project-repos.js';
import type { ProjectConfig } from '../../projects.js';
import { computeImpact } from '../impact.js';
import type { ImpactRequest } from '../impact.js';
import type { ForgeLookup } from '../source-issue.js';

const projectsMocks = vi.hoisted(() => ({ resolveProjectFromIssueSync: vi.fn() }));
vi.mock('../../projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../projects.js')>('../../projects.js');
  return { ...actual, resolveProjectFromIssueSync: projectsMocks.resolveProjectFromIssueSync };
});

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

const MAP: ArchMap = {
  version: 1,
  name: 'architecture',
  title: 'MYN',
  boxes: [
    { id: 'api-core', label: 'API core', paths: [{ repo: 'api', globs: ['src/**'] }] },
    { id: 'web', label: 'Web', paths: [{ repo: 'fe', globs: ['src/**'] }] },
  ],
};

let root: string;
let project: string;
let planHome: string;
let config: ProjectConfig;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: fixtureEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(cwd: string, path: string, content: string): void {
  mkdirSync(join(cwd, path, '..'), { recursive: true });
  writeFileSync(join(cwd, path), content);
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet', '-b', 'main']);
  write(dir, 'README.md', 'init\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '--quiet', '-m', 'init']);
}

function writeSpec(issueId: string, files: string[]): void {
  const spec = {
    xBRIEFInfo: { version: '0.8' },
    plan: { id: issueId.toLowerCase(), title: 'Plan', status: 'running', items: [{ id: 'a', title: 'Item a', status: 'pending', metadata: { files_scope: files } }] },
  };
  write(planHome, `.pan/specs/2026-12-18-${issueId}-demo.xbrief.json`, JSON.stringify(spec));
}

function addWorkspace(issueId: string): string {
  const workspace = join(project, 'workspaces', `feature-${issueId.toLowerCase()}`);
  git(join(project, 'api'), ['worktree', 'add', '--quiet', '-b', `feature/${issueId.toLowerCase()}`, join(workspace, 'api')]);
  git(join(project, 'frontend'), ['worktree', 'add', '--quiet', '-b', `feature/${issueId.toLowerCase()}`, join(workspace, 'fe')]);
  return workspace;
}

const noForge: ForgeLookup = { openArtifact: async () => null, mergedArtifact: async () => null };

function request(overrides: Partial<ImpactRequest>): ImpactRequest {
  return {
    projectKey: 'myn',
    projectPath: project,
    projectConfig: config,
    repos: resolveConfiguredRepos('myn', project, config, 'map-0'),
    map: MAP,
    mapFile: '/maps/architecture.map.json',
    planHome,
    issues: [],
    plans: [],
    ranges: [],
    repo: null,
    since: null,
    forge: noForge,
    now: () => new Date('2026-12-18T12:00:00Z'),
    ...overrides,
  };
}

function states(result: Awaited<ReturnType<typeof computeImpact>>): Record<string, string> {
  return Object.fromEntries(result.boxes.map((box) => [box.boxId, box.state]));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6658-impact-'));
  project = join(root, 'myn');
  planHome = join(root, 'plan-home');
  mkdirSync(planHome, { recursive: true });
  initRepo(join(project, 'api'));
  initRepo(join(project, 'frontend'));
  config = {
    name: 'myn',
    path: project,
    workspace: { default_branch: 'main', repos: [{ name: 'api', path: 'api' }, { name: 'fe', path: 'frontend' }] },
  } as ProjectConfig;
  projectsMocks.resolveProjectFromIssueSync.mockReset();
  projectsMocks.resolveProjectFromIssueSync.mockImplementation((id: string) =>
    id === 'PAN-9' ? { projectKey: 'other', projectName: 'other', projectPath: join(root, 'other') } : { projectKey: 'myn', projectName: 'myn', projectPath: project },
  );
  writeSpec('PAN-5', ['api/src/A.java', 'frontend/src/b.ts']);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('computeImpact', () => {
  it('shows both boxes as proposed from the plan', async () => {
    const result = await computeImpact(request({ issues: ['PAN-5'] }));
    expect(states(result)).toEqual({ 'api-core': 'proposed', web: 'proposed' });
    expect(result.warnings).toEqual([]);
    expect(result).toMatchObject({
      projectKey: 'myn',
      map: { name: 'architecture', title: 'MYN', file: '/maps/architecture.map.json' },
      generatedAt: '2026-12-18T12:00:00.000Z',
      inputs: { issues: ['PAN-5'], plans: [], ranges: [], repo: null, since: null },
      unmapped: [],
    });
    // The planned files do not exist yet, so the existence pass clears absolutePath.
    expect(result.boxes[0].changes[0].absolutePath).toBeNull();
  });

  it('moves the api box to in progress after an uncommitted workspace edit', async () => {
    const workspace = addWorkspace('PAN-5');
    write(join(workspace, 'api'), 'src/A.java', 'class A {}\n');
    const result = await computeImpact(request({ issues: ['PAN-5'] }));
    expect(states(result)).toEqual({ 'api-core': 'in_progress', web: 'proposed' });
    const api = result.boxes.find((box) => box.boxId === 'api-core');
    expect(api?.counts).toEqual({ made: 0, in_progress: 1, proposed: 0 });
    expect(api?.changes[0]).toMatchObject({
      absolutePath: join(workspace, 'api', 'src', 'A.java'),
      source: { kind: 'workspace', uncommitted: true },
    });
  });

  it('moves the api box to made after a merged PR whose merge commit is local', async () => {
    const api = join(project, 'api');
    write(api, 'src/A.java', 'class A {}\n');
    git(api, ['add', 'src/A.java']);
    git(api, ['commit', '--quiet', '-m', 'PAN-5 (#1)']);
    const sha = git(api, ['rev-parse', 'HEAD']);
    const forge: ForgeLookup = {
      openArtifact: async () => null,
      mergedArtifact: async (repo) => (repo.repoKey === 'api' ? { url: 'https://github.com/x/api/pull/1', mergeCommitOid: sha } : null),
    };
    const result = await computeImpact(request({ issues: ['PAN-5'], forge }));
    expect(states(result)).toEqual({ 'api-core': 'made', web: 'proposed' });
    expect(result.boxes[0].changes[0]).toMatchObject({ absolutePath: join(api, 'src', 'A.java'), source: { kind: 'pull-request', state: 'merged' } });
  });

  it('puts a file no box covers in unmapped', async () => {
    writeSpec('PAN-5', ['api/docs/notes.md']);
    const result = await computeImpact(request({ issues: ['PAN-5'] }));
    expect(result.boxes).toEqual([]);
    expect(result.unmapped.map((change) => `${change.repo}:${change.path}`)).toEqual(['api:docs/notes.md']);
  });

  it('reports one box per issue when two issues touch different boxes', async () => {
    writeSpec('PAN-5', ['api/src/A.java']);
    writeSpec('PAN-6', ['frontend/src/b.ts']);
    const result = await computeImpact(request({ issues: ['PAN-5', 'PAN-6'] }));
    expect(result.boxes.map((box) => [box.boxId, box.changes[0].source.kind === 'plan-item' ? box.changes[0].source.issueId : null])).toEqual([
      ['api-core', 'PAN-5'],
      ['web', 'PAN-6'],
    ]);
  });

  it('reads a plan file directly', async () => {
    const file = join(root, 'plan.xbrief.json');
    writeFileSync(file, JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: { id: 'pan-7', title: 'P', status: 'proposed', items: [{ id: 'x', title: 'X', status: 'pending', metadata: { files_scope: ['frontend/src/c.ts'] } }] },
    }));
    const result = await computeImpact(request({ plans: [file] }));
    expect(states(result)).toEqual({ web: 'proposed' });
  });

  it('warns when an issue has no plan', async () => {
    const result = await computeImpact(request({ issues: ['PAN-8'] }));
    expect(result.warnings).toEqual(['PAN-8 has no plan']);
  });

  it('rejects a request with nothing to compute', async () => {
    await expect(computeImpact(request({}))).rejects.toThrow('nothing to compute');
  });

  it('rejects an issue that belongs to another project, naming both projects', async () => {
    await expect(computeImpact(request({ issues: ['PAN-9'] }))).rejects.toThrow('PAN-9 belongs to project other, not myn');
  });
});
