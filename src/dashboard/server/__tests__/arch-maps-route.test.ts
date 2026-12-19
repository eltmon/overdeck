/**
 * PAN-6711: the architecture map routes. List and show run over a temp plan
 * home with `.pan/maps/`; project lookups are injected through the route deps.
 * The impact cases also run `pan map impact` through registerMapCommands over
 * a two-repo git fixture, to check the route and the CLI agree (FR-9).
 *
 * Fixture git calls run isolated from the session running the tests (agent
 * git guard stripped from PATH, clean identity).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchMapListResponse, ArchMapShowResponse, ImpactResult, MapImpactResponse } from '@overdeck/contracts';

import type { ProjectConfig } from '../../../lib/projects.js';
import { requiredScopeFor } from '../route-scopes.js';
import {
  handleArchMapList,
  handleArchMapShow,
  handleMapImpact,
  type ArchMapsRouteDeps,
  type MapImpactRouteDeps,
} from '../routes/arch-maps.js';

const projectsMocks = vi.hoisted(() => ({
  getProjectSync: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  resolveProjectKeyForCwdAsync: vi.fn(),
}));
vi.mock('../../../lib/projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/projects.js')>('../../../lib/projects.js');
  return { ...actual, ...projectsMocks };
});

const exitMocks = vi.hoisted(() => ({ exitCli: vi.fn(async () => undefined as never) }));
vi.mock('../../../cli/exit.js', () => exitMocks);

const MAP = {
  version: 1,
  name: 'architecture',
  title: 'Demo',
  boxes: [
    { id: 'cli', label: 'CLI', paths: [{ globs: ['src/cli/**'] }] },
    { id: 'lib', label: 'Library', paths: [{ globs: ['src/lib/**'] }] },
  ],
};

let root: string;
let project: string;

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: unknown }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

function writeMap(name: string, body: unknown): void {
  const dir = join(project, '.pan', 'maps');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.map.json`), JSON.stringify(body));
}

function deps(overrides: Partial<ArchMapsRouteDeps> = {}): Partial<ArchMapsRouteDeps> {
  return {
    authorize: vi.fn(() => null),
    project: vi.fn((key: string) => (key === 'demo' ? { path: project, config: { name: 'demo', path: project } as ProjectConfig } : null)),
    planHome: vi.fn((path: string) => path),
    repoKeys: vi.fn(() => ['demo']),
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6711-arch-maps-route-'));
  project = join(root, 'demo');
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('GET /api/projects/:projectKey/maps', () => {
  it('lists the maps sorted by name with architecture as the default', async () => {
    writeMap('services', { ...MAP, name: 'services', title: 'Services' });
    writeMap('architecture', MAP);
    const { status, json } = await read(await handleArchMapList('demo', deps()));
    expect(status).toBe(200);
    const body = json as ArchMapListResponse;
    expect(body.projectKey).toBe('demo');
    expect(body.maps.map((map) => map.name)).toEqual(['architecture', 'services']);
    expect(body.maps[0]).toMatchObject({ title: 'Demo', boxes: 2, errors: [] });
    expect(body.defaultMap).toBe('architecture');
  });

  it('answers no maps and no default when .pan/maps is absent', async () => {
    const { status, json } = await read(await handleArchMapList('demo', deps()));
    expect(status).toBe(200);
    expect(json).toEqual({ projectKey: 'demo', maps: [], defaultMap: null });
  });

  it('answers 404 unknown-project for an unregistered key', async () => {
    const { status, json } = await read(await handleArchMapList('nope', deps()));
    expect(status).toBe(404);
    expect(json).toEqual({ error: 'unknown-project' });
  });

  it('returns the guard response before any read', async () => {
    const refused = HttpServerResponse.text('no', { status: 401 });
    const injected = deps({ authorize: vi.fn(() => refused) });
    expect(await handleArchMapList('demo', injected)).toBe(refused);
    expect(await handleArchMapShow('demo', 'architecture', injected)).toBe(refused);
    expect(injected.project).not.toHaveBeenCalled();
    expect(injected.planHome).not.toHaveBeenCalled();
  });

  it('answers 500 maps-list-failed and logs only the project key when a read throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const injected = deps({ planHome: vi.fn(() => { throw new Error('secret cause'); }) });
    const { status, json } = await read(await handleArchMapList('demo', injected));
    expect(status).toBe(500);
    expect(json).toEqual({ error: 'maps-list-failed' });
    expect(error).toHaveBeenCalledWith('[arch-maps] maps-list failed for demo');
  });
});

describe('GET /api/projects/:projectKey/maps/:mapName', () => {
  it('answers a valid map with its boxes and file', async () => {
    writeMap('architecture', MAP);
    const { status, json } = await read(await handleArchMapShow('demo', 'architecture', deps()));
    expect(status).toBe(200);
    const body = json as ArchMapShowResponse;
    expect(body.file).toBe(join(project, '.pan', 'maps', 'architecture.map.json'));
    expect(body.map.boxes.map((box) => box.id)).toEqual(['cli', 'lib']);
    expect(body.map.boxes[0].paths[0].repo).toBe('demo');
  });

  it('answers 404 map-unavailable for a name that is not a map name', async () => {
    const { status, json } = await read(await handleArchMapShow('demo', '../x', deps()));
    expect(status).toBe(404);
    expect(json).toMatchObject({ error: 'map-unavailable', errors: [expect.stringContaining('must match')] });
  });

  it('answers 404 unknown-project for an unregistered key', async () => {
    const { status, json } = await read(await handleArchMapShow('nope', 'architecture', deps()));
    expect(status).toBe(404);
    expect(json).toEqual({ error: 'unknown-project' });
  });
});

describe('route scopes', () => {
  it('needs read:state for both map routes', () => {
    expect(requiredScopeFor('GET', '/api/projects/demo/maps')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/projects/demo/maps/architecture')).toBe('read:state');
  });
});

describe('GET /api/projects/:projectKey/map-impact', () => {
  function impactDeps(overrides: Partial<MapImpactRouteDeps> = {}): Partial<MapImpactRouteDeps> {
    return { ...deps(), rootDir: vi.fn(async () => null), ...overrides };
  }

  function search(entries: [string, string][]): URLSearchParams {
    return new URLSearchParams(entries);
  }

  beforeEach(() => {
    projectsMocks.getProjectSync.mockReset();
    projectsMocks.getProjectSync.mockImplementation((key: string) => (key === 'demo' ? { name: 'demo', path: project } : null));
    projectsMocks.resolveProjectFromIssueSync.mockReset();
    projectsMocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'demo', projectName: 'demo', projectPath: project });
  });

  it('refuses a plan outside the project directory', async () => {
    const { status, json } = await read(await handleMapImpact('demo', search([['plan', '../../etc/passwd']]), impactDeps()));
    expect(status).toBe(400);
    expect(json).toEqual({ error: 'invalid-input', errors: [expect.stringContaining('outside the project directory')] });
  });

  it('refuses a symlink inside the project that points outside it', async () => {
    const outside = join(root, 'outside.xbrief.json');
    writeFileSync(outside, '{}');
    symlinkSync(outside, join(project, 'link.xbrief.json'));
    const { status, json } = await read(await handleMapImpact('demo', search([['plan', 'link.xbrief.json']]), impactDeps()));
    expect(status).toBe(400);
    expect(json).toEqual({ error: 'invalid-input', errors: ['plan "link.xbrief.json" is outside the project directory'] });
  });

  it('refuses more than 10 issue values', async () => {
    const issues = Array.from({ length: 11 }, (_, i): [string, string] => ['issue', `PAN-${i + 1}`]);
    const { status, json } = await read(await handleMapImpact('demo', search(issues), impactDeps()));
    expect(status).toBe(400);
    expect(json).toEqual({ error: 'invalid-input', errors: ['issue takes at most 10 values'] });
  });

  it('refuses a since more than 90 days back with the builder error', async () => {
    writeMap('architecture', MAP);
    const { status, json } = await read(await handleMapImpact('demo', search([['since', '400d']]), impactDeps()));
    expect(status).toBe(400);
    expect(json).toEqual({ error: 'invalid-input', errors: ['since takes <n>d, <n>h or a date at most 90 days back'] });
  });

  it('answers 404 map-unavailable for map=../x', async () => {
    const { status, json } = await read(await handleMapImpact('demo', search([['map', '../x'], ['range', 'main..HEAD']]), impactDeps()));
    expect(status).toBe(404);
    expect(json).toMatchObject({ error: 'map-unavailable', errors: [expect.stringContaining('must match')] });
  });

  it('answers 404 unknown-project for an unregistered key', async () => {
    const { status, json } = await read(await handleMapImpact('nope', search([['range', 'main..HEAD']]), impactDeps()));
    expect(status).toBe(404);
    expect(json).toEqual({ error: 'unknown-project' });
  });

  it('answers 500 map-impact-failed and logs the project key, not the cause, when compute throws', async () => {
    writeMap('architecture', MAP);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const compute = vi.fn(async () => { throw new Error('secret cause'); });
    const { status, json } = await read(await handleMapImpact('demo', search([['range', 'main..HEAD']]), impactDeps({ compute })));
    expect(status).toBe(500);
    expect(json).toEqual({ error: 'map-impact-failed' });
    const lines = error.mock.calls.map((call) => String(call[0]));
    expect(lines).toEqual(['[arch-maps] map-impact failed for demo']);
    expect(lines.join('\n')).not.toContain('secret cause');
  });

  it('opens a workspace file from its issue root', async () => {
    writeMap('architecture', MAP);
    const workspace = join(project, 'workspaces', 'feature-pan-3');
    mkdirSync(join(workspace, 'src', 'cli'), { recursive: true });
    writeFileSync(join(workspace, 'src', 'cli', 'a.ts'), 'x');
    const realProject = realpathSync(project);
    const realWorkspace = realpathSync(workspace);
    const compute = vi.fn(async (): Promise<ImpactResult> => ({
      projectKey: 'demo',
      map: { name: 'architecture', title: 'Demo', file: 'f' },
      generatedAt: '2026-12-18T00:00:00.000Z',
      inputs: { issues: ['PAN-3'], plans: [], ranges: [], repo: null, since: null },
      boxes: [{
        boxId: 'cli', label: 'CLI', state: 'in_progress', counts: { made: 0, in_progress: 1, proposed: 0 },
        changes: [{
          state: 'in_progress', repo: 'demo', path: 'src/cli/a.ts', absolutePath: join(workspace, 'src', 'cli', 'a.ts'),
          source: { kind: 'workspace', issueId: 'PAN-3', repo: 'demo', workspace, uncommitted: true },
        }],
      }],
      unmapped: [],
      warnings: [],
    }));
    const rootDir = vi.fn(async (id: string) => (id === 'issue:PAN-3' ? realWorkspace : id === 'project:demo' ? realProject : null));
    const { status, json } = await read(await handleMapImpact('demo', search([['issue', 'pan-3']]), impactDeps({ compute, rootDir })));
    expect(status).toBe(200);
    expect((json as MapImpactResponse).boxes[0].changes[0].open).toEqual({ rootId: 'issue:PAN-3', path: 'src/cli/a.ts' });
  });
});

describe('map-impact parity with pan map impact (FR-9)', () => {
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

  const TWO_REPO_MAP = {
    version: 1,
    name: 'architecture',
    title: 'Two repos',
    boxes: [
      { id: 'api-core', label: 'API core', paths: [{ repo: 'api', globs: ['src/**'] }] },
      { id: 'web', label: 'Web', paths: [{ repo: 'fe', globs: ['src/**'] }] },
    ],
  };

  let myn: string;
  let config: ProjectConfig;

  function git(cwd: string, args: string[]): void {
    execFileSync('git', args, { cwd, env: fixtureEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function commit(dir: string, path: string, message: string): void {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), `${message}\n`);
    git(dir, ['add', path]);
    git(dir, ['commit', '--quiet', '-m', message]);
  }

  function initRepo(dir: string, files: string[]): void {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '--quiet', '-b', 'main']);
    commit(dir, 'README.md', 'init');
    files.forEach((file, i) => commit(dir, file, `change ${i}`));
  }

  beforeEach(() => {
    myn = join(realpathSync(root), 'myn');
    initRepo(join(myn, 'api'), ['src/C.java', 'docs/y.md']);
    initRepo(join(myn, 'frontend'), ['src/d.ts', 'src/e.ts']);
    mkdirSync(join(myn, '.pan', 'maps'), { recursive: true });
    writeFileSync(join(myn, '.pan', 'maps', 'architecture.map.json'), JSON.stringify(TWO_REPO_MAP));
    writeFileSync(join(myn, 'plan.xbrief.json'), JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: {
        id: 'plan-1', title: 'Plan', status: 'proposed',
        items: [{ id: 'a', title: 'A', status: 'pending', metadata: { files_scope: ['api/src/A.java', 'frontend/src/b.ts', 'api/notes/z.md'] } }],
      },
    }));
    config = {
      name: 'myn',
      path: myn,
      workspace: { default_branch: 'main', repos: [{ name: 'api', path: 'api' }, { name: 'fe', path: 'frontend' }] },
    } as ProjectConfig;
    projectsMocks.getProjectSync.mockReset();
    projectsMocks.getProjectSync.mockImplementation((key: string) => (key === 'myn' ? config : null));
    projectsMocks.resolveProjectKeyForCwdAsync.mockReset();
    projectsMocks.resolveProjectKeyForCwdAsync.mockResolvedValue(null);
    exitMocks.exitCli.mockClear();
  });

  async function runCli(args: string[]): Promise<ImpactResult> {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    // A cwd outside the project, so PAN-6658 D-3 reads maps from resolvePlanHome(project.path).
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { registerMapCommands } = await import('../../../cli/commands/map.js');
    const program = new Command();
    program.exitOverride();
    registerMapCommands(program);
    await program.parseAsync(args, { from: 'user' });
    vi.mocked(console.log).mockRestore();
    vi.mocked(process.cwd).mockRestore();
    expect(exitMocks.exitCli).not.toHaveBeenCalled();
    return JSON.parse(logs.join('\n')) as ImpactResult;
  }

  function projection(result: Pick<ImpactResult, 'boxes' | 'unmapped'>) {
    return {
      boxes: result.boxes.map((box) => [box.boxId, box.state, box.counts]),
      unmapped: result.unmapped.map((change) => change.path).sort(),
    };
  }

  it('answers the same boxes, states, counts and unmapped paths as the CLI', async () => {
    const cli = await runCli(['map', 'impact', join(myn, 'plan.xbrief.json'), 'main~2..main', '--project', 'myn']);
    const { status, json } = await read(await handleMapImpact(
      'myn',
      new URLSearchParams([['plan', 'plan.xbrief.json'], ['range', 'main~2..main']]),
      { authorize: () => null, rootDir: async (id) => (id === 'project:myn' ? myn : null) },
    ));
    expect(status).toBe(200);
    const route = json as MapImpactResponse;
    expect(projection(cli).boxes.length).toBe(2);
    expect(projection(route)).toEqual(projection(cli));
    expect(route.unmapped.length).toBeGreaterThan(0);
  });
});
