import { afterEach, describe, expect, it, vi } from 'vitest';

import { guardFirstPathLines } from '../../launcher-git-guard.js';
import { panCliShimLauncherLines } from '../../pan-cli-shim.js';
import { bashPathEntry, claudeProgramEnv, findGitBash } from '../git-bash.js';

const install = (root: string): string[] => ['bin\\bash.exe', 'cmd\\git.exe', 'usr\\bin\\msys-2.0.dll', 'mingw64\\bin\\git.exe'].map((file) => `${root}\\${file}`);
const find = (env: Record<string, string>, files: string[]) => findGitBash({ env, isFile: async (path) => files.includes(path) });

const SYSTEM = 'C:\\Windows\\System32';
const WSL = [`${SYSTEM}\\bash.exe`, 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe'];
const ENV = { PATH: `${SYSTEM};C:\\tools`, ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };

describe('findGitBash', () => {
  it("never returns WSL's bash.exe, also when it comes first on PATH", async () => {
    expect(await find(ENV, [...WSL, ...install('C:\\Program Files\\Git')])).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(await find(ENV, WSL)).toBeNull();
    expect(await find({ ...ENV, CLAUDE_CODE_GIT_BASH_PATH: `${SYSTEM}\\bash.exe` }, WSL)).toBeNull();
  });

  it('looks at CLAUDE_CODE_GIT_BASH_PATH, then git.exe on PATH, then the two install folders', async () => {
    const roots = ['D:\\env', 'D:\\path', 'C:\\Program Files\\Git', 'C:\\Users\\me\\AppData\\Local\\Programs\\Git'];
    const env = { ...ENV, CLAUDE_CODE_GIT_BASH_PATH: 'D:\\env\\usr\\bin\\bash.exe', PATH: `${SYSTEM};D:\\path\\cmd` };
    for (let first = 0; first < roots.length; first += 1) {
      expect(await find(env, [...WSL, ...roots.slice(first).flatMap(install)])).toBe(`${roots[first]}\\bin\\bash.exe`);
    }
  });

  it.each(['cmd', 'bin', 'mingw64\\bin', 'ucrt64\\bin'])('finds the root from a PATH with <root>\\%s', async (folder) => {
    expect(await find({ Path: `D:\\Git\\${folder}` }, install('D:\\Git'))).toBe('D:\\Git\\bin\\bash.exe');
  });

  it('refuses a folder that Herdr would not take for Git for Windows', async () => {
    const files = install('D:\\Git');
    for (const missing of files.slice(0, 3)) {
      expect(await find({ PATH: 'D:\\Git\\cmd' }, files.filter((file) => file !== missing))).toBeNull();
    }
  });
});

describe('claudeProgramEnv', () => {
  const files = install('D:\\Git');
  const env = (platform: NodeJS.Platform, present: string[]) =>
    claudeProgramEnv({ platform, env: { PATH: 'D:\\Git\\cmd' }, isFile: async (path) => present.includes(path) });

  it('names the Git Bash that Overdeck found, and nothing when there is none', async () => {
    expect(await env('win32', files)).toEqual({ CLAUDE_CODE_GIT_BASH_PATH: 'D:\\Git\\bin\\bash.exe' });
    expect(await env('win32', [])).toEqual({});
  });

  it.each(['linux', 'darwin'] as const)('is empty on %s', async (platform) => {
    expect(await env(platform, files)).toEqual({});
  });
});

describe('bashPathEntry', () => {
  it.each([
    ['C:\\a b\\c', '/c/a b/c'],
    ['d:/tools', '/d/tools'],
    ['C:\\', '/c/'],
    ['/usr/bin', '/usr/bin'],
    ['\\\\server\\share\\bin', '\\\\server\\share\\bin'],
    ['relative\\bin', 'relative\\bin'],
  ])('writes %s as %s on Windows, and leaves it as it is elsewhere', (dir, entry) => {
    expect(bashPathEntry(dir, 'win32')).toBe(entry);
    expect(bashPathEntry(dir, 'linux')).toBe(dir);
    expect(bashPathEntry(dir, 'darwin')).toBe(dir);
  });
});

describe('the PATH lines of a launcher on Windows', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it('holds no drive letter with a colon', () => {
    vi.stubEnv('OVERDECK_HOME', 'C:\\Users\\a b\\.overdeck');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const lines = [
      ...guardFirstPathLines({ conversationId: 'conv-1' }),
      ...panCliShimLauncherLines({ dir: 'C:\\Users\\a b\\.overdeck\\bin' }),
    ].map((line) => line.trim()).filter((line) => line.startsWith('export PATH='));
    expect(lines).toEqual([
      'export PATH="/c/Users/a b/.overdeck/conversations/conv-1/git-guard:$PATH"',
      `export PATH='/c/Users/a b/.overdeck/bin':"$PATH"`,
    ]);
  });
});
