/** PAN-7324: which plan homes drift, and the repair. Real git against a local bare remote, so nothing leaves the machine. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { feedDecisions } from '@overdeck/contracts';

const ctx = vi.hoisted(() => {
  const { mkdtempSync: makeDir } = require('node:fs') as typeof import('node:fs');
  const { tmpdir: tmp } = require('node:os') as typeof import('node:os');
  const { join: path } = require('node:path') as typeof import('node:path');
  const saved = process.env.OVERDECK_HOME;
  const overdeckHome = makeDir(path(tmp(), 'plan-home-drift-config-'));
  process.env.OVERDECK_HOME = overdeckHome;
  return { overdeckHome, saved, started: [] as string[][], looks: 0, afterLog: null as null | ((args: readonly string[]) => Promise<void>) };
});
vi.mock('../../../../lib/spawn-helper/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/spawn-helper/client.js')>();
  return {
    ...actual,
    execFileRead: async (...call: Parameters<typeof actual.execFileRead>) => {
      ctx.started.push([call[0], ...call[1]]);
      const result = await actual.execFileRead(...call);
      if (call[1][0] === 'log') await ctx.afterLog?.(call[1]);
      return result;
    },
  };
});
vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return { ...actual, listProjectsSync: () => { ctx.looks += 1; return actual.listProjectsSync(); } };
});

import { pushPlanArtifacts } from '../../../../lib/overdeck/plan-artifact-commit.js';
import { invalidateProjectsConfigCache } from '../../../../lib/projects.js';
import {
  lookAtPlanHomes,
  PLAN_HOME_FIRST_LOOK_MS,
  PLAN_HOME_LOOK_EVERY_MS,
  planHomeDriftSnapshot,
  repairPlanHome,
  startPlanHomeDriftService,
  stopPlanHomeDriftService,
} from '../plan-home-drift-service.js';

const BOOK = '.pan/orders/intake.json';
let root: string;
let home: string;
let other: string;

const at = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function put(cwd: string, file: string, text: string, date = new Date()): void {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), text);
  at(cwd, 'add', '--', file);
  const iso = date.toISOString();
  execFileSync('git', ['commit', '-qm', `change ${file}`], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } });
}

/** An order book in which `issues` are listed. */
const book = (...issues: string[]): string => `${JSON.stringify({
  id: 'intake', name: 'Intake', status: 'ready', settings: { laneAConcurrency: 8, posture: 'open' },
  items: issues.map((issue, index) => ({ issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: '2026-12-20T00:00:00.000Z', addedBy: 'test' })),
  createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
}, null, 2)}\n`;

function clone(name: string): string {
  const dir = join(root, name);
  at(root, 'clone', '-q', join(root, 'origin.git'), dir);
  for (const [key, value] of [['user.email', 'test@overdeck.local'], ['user.name', 'Test'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) at(dir, 'config', key!, value!);
  return dir;
}

function register(projects: Record<string, string[]>): void {
  writeFileSync(join(ctx.overdeckHome, 'projects.yaml'), ['projects:', ...Object.entries(projects).flatMap(([key, lines]) => [`  ${key}:`, ...lines.map((line) => `    ${line}`)]), ''].join('\n'));
  invalidateProjectsConfigCache();
}

const decisions = () => feedDecisions({ planHomeDrift: planHomeDriftSnapshot() }, new Map());

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'plan-home-drift-'));
  at(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  other = clone('other');
  put(other, BOOK, book('PAN-1'));
  at(other, 'push', '-q', 'origin', 'HEAD:main');
  home = clone('home');
  register({ demo: ['name: Demo', `path: ${home}`] });
  ctx.started.length = 0;
  ctx.afterLog = null;
});
afterEach(() => {
  stopPlanHomeDriftService();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (ctx.saved === undefined) delete process.env.OVERDECK_HOME; else process.env.OVERDECK_HOME = ctx.saved;
  rmSync(ctx.overdeckHome, { recursive: true, force: true });
});

describe('the look at the plan homes', () => {
  it('names the project, the number and the oldest date of 21 commits that the upstream lacks, and asks no forge', async () => {
    const oldest = new Date(Date.now() - 60 * 60_000);
    for (let i = 0; i < 21; i += 1) put(home, '.pan/notes/a.md', `${i}\n`, i === 0 ? oldest : new Date());

    // Every program this process starts, however it is started.
    const programs: string[][] = [];
    const seen = (message: unknown): void => { programs.push([...(message as { process: { spawnargs?: string[] } }).process.spawnargs ?? []]); };
    const execs = ctx.started;
    subscribe('child_process', seen);
    await lookAtPlanHomes();
    unsubscribe('child_process', seen);

    const since = `${oldest.toISOString().slice(0, 19)}.000Z`;
    expect(decisions()).toEqual([expect.objectContaining({
      id: 'plan-home-drift:demo', blocking: false, since, label: 'Demo: Planning files are only saved on this computer',
      planHomeDrift: { project: 'demo', name: 'Demo', branch: 'main', upstream: 'origin/main', place: 'the shared repository', commits: 21, since, onlyOrder: false, why: null, details: null },
    })]);
    expect(execs.length).toBeGreaterThan(0);
    expect(programs).toHaveLength(execs.length);
    for (const [program, command] of execs) {
      expect(program).toBe('git');
      expect(['config', 'log', 'ls-tree', 'merge-base', 'rev-parse', 'symbolic-ref']).toContain(command);
    }
  });

  it('finds no drift in 20 fresh commits, and one in a single commit older than a day', async () => {
    for (let i = 0; i < 20; i += 1) put(home, '.pan/notes/a.md', `${i}\n`);
    await lookAtPlanHomes();
    expect(decisions()).toEqual([]);

    at(home, 'reset', '-q', '--hard', 'origin/main');
    put(home, '.pan/notes/a.md', 'old\n', new Date(Date.now() - 25 * 60 * 60_000));
    await lookAtPlanHomes();
    expect(decisions()).toMatchObject([{ planHomeDrift: { commits: 1 } }]);
  });

  it('finds no drift in a home that is 300 commits behind and none ahead', async () => {
    const commits = Array.from({ length: 300 }, (_, i) => `commit refs/heads/main\ncommitter T <t@t> ${1_700_000_000 + i} +0000\ndata 1\nx\n${i === 0 ? 'from refs/remotes/origin/main^0\n' : ''}M 100644 inline .pan/notes/b.md\ndata ${String(i).length}\n${i}\n`);
    execFileSync('git', ['fast-import', '--quiet', '--force'], { cwd: other, input: commits.join('') });
    at(other, 'push', '-q', 'origin', 'main:main');
    at(home, 'fetch', '-q');
    expect(at(home, 'rev-list', '--count', 'main..origin/main')).toBe('300');

    await lookAtPlanHomes();

    expect(decisions()).toEqual([]);
  });

  it('leaves out work without planning files, and what the upstream has under another sha', async () => {
    const old = new Date(Date.now() - 48 * 60 * 60_000);
    put(home, 'src/app.ts', 'export {};\n', old);
    await lookAtPlanHomes();
    expect(decisions()).toEqual([]);

    put(home, '.pan/notes/a.md', 'a\n', old);
    await lookAtPlanHomes();
    expect(decisions()).toHaveLength(1);

    put(other, 'README.md', 'moved\n');
    at(other, 'fetch', '-q', home, 'main');
    at(other, 'cherry-pick', 'FETCH_HEAD');
    at(other, 'push', '-q', 'origin', 'HEAD:main');
    at(home, 'fetch', '-q');
    await lookAtPlanHomes();
    expect(decisions()).toEqual([]);
  });

  it('leaves alone a project whose planning files stay uncommitted', async () => {
    put(home, '.pan/notes/a.md', 'a\n', new Date(Date.now() - 48 * 60 * 60_000));
    register({ demo: ['name: Demo', `path: ${home}`, 'commit_project_artifacts: false'] });
    await lookAtPlanHomes();
    expect(decisions()).toEqual([]);
  });

  it('keeps what it found while a look fails', async () => {
    put(home, '.pan/notes/a.md', 'a\n', new Date(Date.now() - 48 * 60 * 60_000));
    await lookAtPlanHomes();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ctx.afterLog = () => Promise.reject(new Error('git is busy'));
    await lookAtPlanHomes();
    expect(decisions()).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('git is busy'));
  });

  it('starts 3 minutes after the server, and again 10 minutes after a look ended', async () => {
    vi.useFakeTimers();
    register({});
    ctx.looks = 0;
    startPlanHomeDriftService();
    startPlanHomeDriftService();
    await vi.advanceTimersByTimeAsync(PLAN_HOME_FIRST_LOOK_MS - 1);
    expect(ctx.looks).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.looks).toBe(1);
    await vi.advanceTimersByTimeAsync(PLAN_HOME_LOOK_EVERY_MS - 1);
    expect(ctx.looks).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.looks).toBe(2);
    stopPlanHomeDriftService();
    await vi.advanceTimersByTimeAsync(PLAN_HOME_LOOK_EVERY_MS * 2);
    expect(ctx.looks).toBe(2);
  });
});

describe('the repair', () => {
  /** Both sides added an entry to the same book, and the local side is older than a day. */
  function drift(): void {
    put(home, BOOK, book('PAN-1', 'PAN-2'), new Date(Date.now() - 48 * 60 * 60_000));
    put(other, BOOK, book('PAN-1', 'PAN-3'));
    at(other, 'push', '-q', 'origin', 'HEAD:main');
  }

  it('combines and pushes both sides, and the item is gone', async () => {
    drift();
    expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: false, held: true });
    await lookAtPlanHomes();
    expect(decisions()).toMatchObject([{ label: 'Demo: Backlog order and order books are only saved on this computer', planHomeDrift: { commits: 1, onlyOrder: true, why: 'the same list was changed in two places', details: expect.stringContaining('a person must repair main') } }]);

    const [result, same] = await Promise.all([repairPlanHome('demo'), repairPlanHome('demo')]);

    const tip = at(join(root, 'origin.git'), 'rev-parse', 'main');
    expect(result).toEqual({ repaired: true, why: null, details: null });
    expect(same).toBe(result);
    const items = (JSON.parse(at(join(root, 'origin.git'), 'show', `main:${BOOK}`)) as { items: Array<{ issue: string }> }).items;
    expect(items.map(({ issue }) => issue).sort()).toEqual(['PAN-1', 'PAN-2', 'PAN-3']);
    expect(at(home, 'rev-parse', 'HEAD')).toBe(tip);
    expect(decisions()).toEqual([]);
  });

  it('does not let a look that began before the repair bring the item back', async () => {
    drift();
    let goOn = () => {};
    let reached = () => {};
    const atLog = new Promise<void>((resolve) => { reached = resolve; });
    // Its last look at git is done, so it holds the drift that the repair is about to end.
    ctx.afterLog = (args) => {
      if (!args.includes('--cherry-pick')) return Promise.resolve();
      ctx.afterLog = null;
      reached();
      return new Promise<void>((resolve) => { goOn = resolve; });
    };
    const early = lookAtPlanHomes();
    await atLog;
    expect(await repairPlanHome('demo')).toMatchObject({ repaired: true });
    goOn();
    await early;
    expect(decisions()).toEqual([]);
  });

  it('says why it was refused, and the item stays with that reason', async () => {
    drift();
    put(home, 'src/app.ts', 'export {};\n');

    const result = await repairPlanHome('demo');

    expect(result).toMatchObject({ repaired: false, why: 'this computer also has other work that the shared repository does not have yet', details: expect.stringContaining('unpushed commits outside .pan/ (src/app.ts)') });
    expect(decisions()).toMatchObject([{ planHomeDrift: { why: result!.why, details: result!.details } }]);
  });

  it('names in plain words what was changed differently, and changes nothing', async () => {
    drift();
    put(home, BOOK, book('PAN-1', 'PAN-2').replace('"laneAConcurrency": 8', '"laneAConcurrency": 2'));
    put(other, BOOK, book('PAN-1', 'PAN-3').replace('"laneAConcurrency": 8', '"laneAConcurrency": 4'));
    at(other, 'push', '-q', 'origin', 'HEAD:main');
    const [before, head] = [at(join(root, 'origin.git'), 'rev-parse', 'main'), at(home, 'rev-parse', 'HEAD')];
    expect(await repairPlanHome('demo')).toMatchObject({ repaired: false, why: 'the settings of the order book intake were changed differently in two places' });
    expect([at(join(root, 'origin.git'), 'rev-parse', 'main'), at(home, 'rev-parse', 'HEAD')]).toEqual([before, head]);
  });

  it('keeps a backup also when nothing has to be joined', async () => {
    put(home, '.pan/notes/a.md', 'a\n', new Date(Date.now() - 48 * 60 * 60_000));
    const head = at(home, 'rev-parse', 'HEAD');
    expect(await repairPlanHome('demo')).toMatchObject({ repaired: true });
    expect(at(home, 'for-each-ref', '--format=%(objectname)', 'refs/overdeck/plan-backup/')).toBe(head);
  });

  it('finds no drift after a push that the local branch could not follow', async () => {
    drift();
    // An uncommitted change to a file that the move would touch.
    writeFileSync(join(home, BOOK), 'not saved yet\n');
    expect(await repairPlanHome('demo')).toMatchObject({ repaired: true, why: null, details: expect.stringContaining('could not move main') });
    expect(at(home, 'rev-list', '--count', 'origin/main..main')).toBe('1');
    expect(decisions()).toEqual([]);
  });

  it('knows no project that nobody registered, and pushes nothing for one that keeps its files', async () => {
    expect(await repairPlanHome('nope')).toBeNull();
    drift();
    register({ demo: ['name: Demo', `path: ${home}`, 'commit_project_artifacts: false'] });
    const before = at(join(root, 'origin.git'), 'rev-parse', 'main');
    expect(await repairPlanHome('demo')).toMatchObject({ repaired: false, why: 'this project keeps its planning files on this computer', details: expect.stringContaining('commit_project_artifacts is false') });
    expect(at(join(root, 'origin.git'), 'rev-parse', 'main')).toBe(before);
  });
});
