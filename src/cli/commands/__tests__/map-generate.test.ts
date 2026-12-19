/**
 * PAN-6712 WI-9: `pan map generate` against fixture projects — the default
 * target, a polyrepo, --force, --dry-run, --out and --name.
 *
 * The project registry is mocked; fixture git calls run isolated from the
 * session running the tests (agent git guard stripped from PATH, clean
 * identity) while the code under test runs with process.env.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { validateArchMap } from '../../../lib/arch-map/validate.js';
import { runMapGenerate } from '../map-generate.js';

const projectsMocks = vi.hoisted(() => ({
  getProjectSync: vi.fn(),
  resolveProjectKeyForCwdAsync: vi.fn(),
}));
vi.mock('../../../lib/projects.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/projects.js')>('../../../lib/projects.js');
  return {
    ...actual,
    getProjectSync: projectsMocks.getProjectSync,
    resolveProjectKeyForCwdAsync: projectsMocks.resolveProjectKeyForCwdAsync,
  };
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

let root: string;
let logs: string[];
let errors: string[];

function createRepo(dir: string, contents: Record<string, string>): void {
  execFileSync('git', ['init', '--quiet', '-b', 'main', dir], { env: fixtureEnv, stdio: 'ignore' });
  for (const [path, text] of Object.entries(contents)) {
    const file = join(dir, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  }
  execFileSync('git', ['add', '--all'], { cwd: dir, env: fixtureEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: dir, env: fixtureEnv, stdio: 'ignore' });
}

/** A registered single-repo project `demo` with bun workspaces packages/a and packages/b. */
function bunProject(): string {
  const dir = join(root, 'demo');
  createRepo(dir, {
    'package.json': JSON.stringify({ name: 'demo', workspaces: ['packages/*'] }),
    'packages/a/package.json': JSON.stringify({ name: '@demo/a' }),
    'packages/b/package.json': JSON.stringify({ name: '@demo/b' }),
    'packages/b/src/index.ts': "import { x } from '@demo/a';\n",
  });
  projectsMocks.getProjectSync.mockImplementation((key: string) => (key === 'demo' ? { name: 'Demo', path: dir } : null));
  return dir;
}

function readMap(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6712-map-generate-'));
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
  projectsMocks.getProjectSync.mockReset();
  projectsMocks.resolveProjectKeyForCwdAsync.mockReset();
  projectsMocks.resolveProjectKeyForCwdAsync.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('runMapGenerate', () => {
  it('writes .pan/maps/architecture.map.json in the project when --out is absent', async () => {
    const dir = bunProject();
    const file = join(dir, '.pan', 'maps', 'architecture.map.json');
    expect(existsSync(join(dir, '.pan', 'maps'))).toBe(false);

    expect(await runMapGenerate({ project: 'demo' })).toBe(0);

    const result = validateArchMap(readMap(file), { repoKeys: ['demo'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.map.boxes.filter((box) => box.kind === 'package').map((box) => box.label)).toEqual(['@demo/a', '@demo/b']);
    expect(logs).toContain(`wrote ${file}: 3 boxes, 1 edges (not committed)`);
  });

  it('maps a two-repo project with both repo keys and a group each', async () => {
    const dir = join(root, 'myn');
    createRepo(join(dir, 'frontend'), { 'src/ws.tsx': "subscribe({ topic: '/user/queue/notifications' });\n" });
    createRepo(join(dir, 'api'), {
      'src/main/java/Ws.java': 'messagingTemplate.convertAndSendToUser(userId, "/queue/notifications", message);\n',
    });
    projectsMocks.getProjectSync.mockReturnValue({
      name: 'MYN',
      path: dir,
      workspace: { repos: [{ name: 'fe', path: 'frontend' }, { name: 'api', path: 'api' }] },
    });
    const out = join(root, 'myn.map.json');

    expect(await runMapGenerate({ project: 'myn', out })).toBe(0);

    const map = readMap(out) as { groups: Array<{ id: string }>; boxes: Array<{ paths: Array<{ repo?: string }> }> };
    expect(validateArchMap(map, { repoKeys: ['fe', 'api'] }).ok).toBe(true);
    expect(map.groups.map((group) => group.id)).toEqual(['fe', 'api']);
    expect(map.boxes.flatMap((box) => box.paths.map((set) => set.repo)).sort()).toEqual(['api', 'fe']);
  });

  it('refuses to overwrite without --force and overwrites with it', async () => {
    const dir = bunProject();
    const file = join(dir, '.pan', 'maps', 'architecture.map.json');
    expect(await runMapGenerate({ project: 'demo' })).toBe(0);
    writeFileSync(file, '{"hand":"edited"}\n');

    expect(await runMapGenerate({ project: 'demo' })).toBe(1);
    expect(errors.some((line) => line.includes('exists; pass --force to overwrite it'))).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('{"hand":"edited"}\n');

    expect(await runMapGenerate({ project: 'demo', force: true })).toBe(0);
    expect(validateArchMap(readMap(file), { repoKeys: ['demo'] }).ok).toBe(true);
  });

  it('prints the map and writes nothing with --dry-run', async () => {
    const dir = bunProject();
    expect(await runMapGenerate({ project: 'demo', dryRun: true })).toBe(0);
    expect(existsSync(join(dir, '.pan'))).toBe(false);
    expect(validateArchMap(JSON.parse(logs.join('\n')), { repoKeys: ['demo'] }).ok).toBe(true);
  });

  it('writes to --out and checks --name', async () => {
    bunProject();
    const out = join(root, 'nested', 'm.json');
    expect(await runMapGenerate({ project: 'demo', out })).toBe(0);
    expect(existsSync(out)).toBe(true);

    expect(await runMapGenerate({ project: 'demo', name: 'Bad_Name', out: join(root, 'x.json') })).toBe(1);
    expect(errors).toContain('--name must match ^[a-z0-9][a-z0-9-]{0,63}$');
    expect(existsSync(join(root, 'x.json'))).toBe(false);
  });

  it('needs a project', async () => {
    expect(await runMapGenerate({})).toBe(1);
    expect(errors).toContain('pan map generate needs a project: pass --project <key> or run it inside a project');
    expect(await runMapGenerate({ project: 'nope' })).toBe(1);
    expect(errors).toContain('unknown project "nope"');
  });

  it('skips import and topic edges with --no-imports and --no-topics', async () => {
    bunProject();
    expect(await runMapGenerate({ project: 'demo', dryRun: true, imports: false, topics: false })).toBe(0);
    expect(JSON.parse(logs.join('\n'))).not.toHaveProperty('edges');
  });
});
