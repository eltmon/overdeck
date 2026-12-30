/**
 * The shared cwd-containment check (PAN-4338, PAN-6888): accepts an existing
 * directory under $HOME or inside a registered project's resolved root, and
 * names the folder and the reason for everything else. Real folders and links.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cwdRefusal, isAbsoluteCwd, isInsideFolder, type CwdContainmentDeps } from '../cwd-containment.js';

let base: string;
let home: string;
let disk: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6888-cwd-')));
  home = join(base, 'home');
  disk = join(base, 'disk');
  mkdirSync(home);
  mkdirSync(disk);
  process.env.HOME = home;
});

afterEach(() => {
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  rmSync(base, { recursive: true, force: true });
});

const registry = (projects: Record<string, string>): CwdContainmentDeps => ({
  listProjects: async () => Object.entries(projects).map(([key, path]) => ({ key, config: { path } })),
});

function folder(...segments: string[]): string {
  const path = join(...segments);
  mkdirSync(path, { recursive: true });
  return path;
}

describe('cwdRefusal under $HOME', () => {
  it('accepts $HOME and a directory under it without reading the project registry', async () => {
    const listProjects = vi.fn(async () => []);
    await expect(cwdRefusal(home, { listProjects })).resolves.toBeNull();
    await expect(cwdRefusal(folder(home, 'project'), { listProjects })).resolves.toBeNull();
    expect(listProjects).not.toHaveBeenCalled();
  });

  it('refuses a relative path', async () => {
    await expect(cwdRefusal('project', registry({}))).resolves.toBe('Invalid cwd: project is not an absolute path');
  });

  it("refuses a path containing a '..' segment", async () => {
    folder(home, 'a');
    // `join()` normalizes '..' away, so build the literal segment by hand.
    const dir = `${home}/a/../a`;
    await expect(cwdRefusal(dir, registry({}))).resolves.toBe(`Invalid cwd: ${dir} contains ".."`);
  });

  it('refuses a missing directory and a file', async () => {
    const missing = join(home, 'missing');
    await expect(cwdRefusal(missing, registry({}))).resolves.toBe(`Invalid cwd: ${missing} does not exist or cannot be read`);
    const file = join(home, 'file.txt');
    writeFileSync(file, 'x');
    await expect(cwdRefusal(file, registry({}))).resolves.toBe(`Invalid cwd: ${file} is not a directory`);
  });
});

describe('cwdRefusal outside $HOME (PAN-6888)', () => {
  it('accepts a project registered through a link, by its link path and its resolved path, and its workspace', async () => {
    const real = folder(disk, 'lexerra');
    folder(real, 'workspaces', 'feature-lex-1');
    const link = join(home, 'lexerra');
    symlinkSync(real, link);
    const deps = registry({ lexerra: link });

    await expect(cwdRefusal(link, deps)).resolves.toBeNull();
    await expect(cwdRefusal(real, deps)).resolves.toBeNull();
    await expect(cwdRefusal(join(link, 'workspaces', 'feature-lex-1'), deps)).resolves.toBeNull();
    await expect(cwdRefusal(join(real, 'workspaces', 'feature-lex-1'), deps)).resolves.toBeNull();
  });

  it('accepts a project registered at a path outside the home, and its workspace', async () => {
    const root = folder(disk, 'family-story');
    const workspace = folder(root, 'workspaces', 'feature-fam-1');
    const deps = registry({ 'family-story': root });

    await expect(cwdRefusal(root, deps)).resolves.toBeNull();
    await expect(cwdRefusal(workspace, deps)).resolves.toBeNull();
  });

  it('refuses a link inside a registered project that leaves it, naming where it goes', async () => {
    const root = folder(disk, 'project');
    const elsewhere = folder(disk, 'elsewhere');
    const escape = join(root, 'escape');
    symlinkSync(elsewhere, escape);

    await expect(cwdRefusal(escape, registry({ project: root }))).resolves.toBe(
      `Invalid cwd: ${escape} (resolves to ${elsewhere}) is outside your home directory and every registered project`,
    );
  });

  it('refuses an unregistered folder, a sibling sharing a registered prefix, and a parent of a project', async () => {
    const root = folder(disk, 'project');
    const sibling = folder(disk, 'project-other');
    const deps = registry({ project: root });

    for (const outside of [sibling, disk]) {
      await expect(cwdRefusal(outside, deps)).resolves.toBe(
        `Invalid cwd: ${outside} is outside your home directory and every registered project`,
      );
    }
  });
});

describe('isInsideFolder (PAN-531)', () => {
  const HOME = 'C:\\Users\\me';

  it.each([HOME, `${HOME}\\project`, `${HOME}\\..project`, 'c:\\users\\ME\\project', 'C:/Users/me/a b/c'])('accepts %s on Windows', (path) => {
    expect(isInsideFolder(HOME, path, 'win32')).toBe(true);
  });

  it.each([
    'C:\\Users', 'C:\\Users\\me2', 'C:\\Users\\me\\..\\other', 'D:\\Users\\me', '\\\\server\\share', '\\\\server\\share\\Users\\me',
  ])('refuses %s on Windows', (path) => {
    expect(isInsideFolder(HOME, path, 'win32')).toBe(false);
  });

  it.each(['linux', 'darwin'] as const)('compares with / on %s', (platform) => {
    expect(isInsideFolder('/home/me', '/home/me', platform)).toBe(true);
    expect(isInsideFolder('/home/me', '/home/me/project', platform)).toBe(true);
    expect(isInsideFolder('/home/me', '/home/me2', platform)).toBe(false);
    expect(isInsideFolder('/home/me', '/home/ME/project', platform)).toBe(false);
    expect(isInsideFolder('/home/me', '/home', platform)).toBe(false);
  });
});

describe('isAbsoluteCwd (PAN-531)', () => {
  it('knows a drive on Windows only, and refuses a folder relative to a drive', () => {
    expect(isAbsoluteCwd('C:\\Users\\me', 'win32')).toBe(true);
    expect(isAbsoluteCwd('C:project', 'win32')).toBe(false);
    expect(isAbsoluteCwd('project', 'win32')).toBe(false);
    expect(isAbsoluteCwd('C:\\Users\\me', 'linux')).toBe(false);
    expect(isAbsoluteCwd('/home/me', 'linux')).toBe(true);
  });
});
