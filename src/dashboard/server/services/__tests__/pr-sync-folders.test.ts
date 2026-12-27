import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let config: { projects: Record<string, { name: string; path: string; github_repo?: string }> };
const findProjectByPath = vi.fn((cwd: string) => Object.values(config.projects).find((project) => cwd.startsWith(project.path)) ?? null);
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  loadProjectsConfigSync: () => config,
  findProjectByPath: (cwd: string) => findProjectByPath(cwd),
}));
vi.mock('../../../../lib/overdeck/derived-issue-state.js', () => ({
  forgeForProject: (path: string) => (path.endsWith('lab') ? 'gitlab' : 'github'),
}));

const { FOLDER_CHECK_INTERVAL_MS, readSweepFolders, resetSweepFolders } = await import('../pr-sync-folders.js');

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pr-sync-folders-'));
  config = { projects: { web: { name: 'web', path: join(root, 'web') }, lab: { name: 'lab', path: join(root, 'lab') } } };
  findProjectByPath.mockClear();
  resetSweepFolders();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const folders = (n: number): Set<string> => new Set(Array.from({ length: n }, (_, i) => join(root, 'web', `wt-${i}`)));

describe('readSweepFolders', () => {
  it('finds the project of a folder once, and again only for a new folder or a changed project list', async () => {
    const first = await readSweepFolders(folders(300), 0);
    expect(findProjectByPath).toHaveBeenCalledTimes(300);
    expect(first.githubProjectOf(join(root, 'web', 'wt-7'))?.name).toBe('web');

    await readSweepFolders(folders(300), 60_000);
    expect(findProjectByPath).toHaveBeenCalledTimes(300);

    await readSweepFolders(folders(301), 120_000);
    expect(findProjectByPath).toHaveBeenCalledTimes(301);

    config = { projects: { other: { name: 'other', path: join(root, 'web') } } };
    const changed = await readSweepFolders(folders(301), 180_000);
    expect(findProjectByPath).toHaveBeenCalledTimes(602);
    expect(changed.githubProjectOf(join(root, 'web', 'wt-7'))?.name).toBe('other');
  });

  it('knows no GitHub project for a GitLab folder or a folder outside every project', async () => {
    const inLab = join(root, 'lab', 'x');
    const outside = join(root, 'elsewhere');
    const read = await readSweepFolders(new Set([inLab, outside]), 0);
    expect(read.githubProjectOf(inLab)).toBeNull();
    expect(read.githubProjectOf(outside)).toBeNull();
  });

  it('checks every 15 minutes whether a folder is gone', async () => {
    const cwd = join(root, 'web', 'wt-0');
    const goneAt = async (now: number): Promise<boolean> => (await readSweepFolders(new Set([cwd]), now)).isGone(cwd);
    expect(await goneAt(0)).toBe(true);
    mkdirSync(cwd, { recursive: true });
    expect(await goneAt(FOLDER_CHECK_INTERVAL_MS - 1)).toBe(true);
    expect(await goneAt(FOLDER_CHECK_INTERVAL_MS)).toBe(false);
  });

  it('lets other work run after every 50 new folders', async () => {
    let turn = 0;
    let watching = true;
    const nextTurn = (): void => { turn += 1; if (watching) setImmediate(nextTurn); };
    setImmediate(nextTurn);
    const byTurn = new Map<number, number>();
    findProjectByPath.mockImplementation(() => { byTurn.set(turn, (byTurn.get(turn) ?? 0) + 1); return null; });
    try {
      await readSweepFolders(folders(220), 0);
    } finally {
      watching = false;
    }
    expect([...byTurn.values()].reduce((sum, n) => sum + n, 0)).toBe(220);
    expect(Math.max(...byTurn.values())).toBeLessThanOrEqual(50);
  });
});
