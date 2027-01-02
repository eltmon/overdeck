/** PAN-8103: every local launch finds the managed tools before the guards look, and no isolated agent can write them. */
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sharedWritableRoots } from '../../../../src/lib/agent-isolation/policy.js';
import { generateLauncherScript, type LauncherConfig } from '../../../../src/lib/launcher-generator.js';
import { managedToolsBinDir, managedToolsLauncherLines, prependManagedToolsPath } from '../../../../src/lib/managed-tools/path.js';
import { getOverdeckHome } from '../../../../src/lib/paths.js';

const config = (over: Partial<LauncherConfig>): LauncherConfig => ({
  role: 'work',
  workingDir: '/tmp/workspace',
  baseCommand: 'claude',
  overdeckEnv: { agentId: 'agent-pan-1', issueId: 'PAN-1', sessionType: 'work' },
  ...over,
} as LauncherConfig);
const [pathLine] = managedToolsLauncherLines();

describe('managed tools on PATH', () => {
  it.each([
    ['a work agent', config({})],
    ['a conversation', config({ spawnMode: 'conversation', ghShim: { id: 'conv-1', denyGrantLabels: false } })],
  ])('come before the guards of %s store the real git and gh', (_name, launch) => {
    const lines = generateLauncherScript(launch).split('\n');
    const at = lines.indexOf(pathLine!);
    expect(at).toBeGreaterThan(0);
    expect(lines.findIndex((line) => line.includes('command -v git'))).toBeGreaterThan(at);
    expect(lines.findIndex((line) => line.includes('command -v gh '))).toBeGreaterThan(at);
  });

  it('are not on a remote machine', () => {
    expect(generateLauncherScript(config({ spawnMode: 'remote' }))).not.toContain(managedToolsBinDir());
  });

  it('lie outside every folder an isolated agent can write', () => {
    const home = getOverdeckHome();
    const bin = managedToolsBinDir();
    expect(bin).toBe(join(home, 'tools', 'bin'));
    for (const root of sharedWritableRoots('/home/user/.overdeck', [])) {
      const target = managedToolsBinDir('/home/user/.overdeck');
      expect(target === root || target.startsWith(root + sep)).toBe(false);
    }
  });

  it('go first on the PATH of the process, once', () => {
    const env = { PATH: `/usr/bin:${managedToolsBinDir()}:/bin` };
    prependManagedToolsPath(env);
    prependManagedToolsPath(env);
    expect(env.PATH).toBe(`${managedToolsBinDir()}:/usr/bin:/bin`);
  });

  it('stay behind the git and gh guards of the agent that runs pan', () => {
    const guard = join(getOverdeckHome(), 'agents', 'agent-pan-1', 'git-guard');
    const launched = { PATH: `${guard}:${managedToolsBinDir()}:/usr/bin` };
    prependManagedToolsPath(launched);
    expect(launched.PATH).toBe(`${guard}:${managedToolsBinDir()}:/usr/bin`);
    // An agent from before the update has no managed folder on its PATH yet.
    const older = { PATH: `/opt/harness:${guard}:/usr/bin` };
    prependManagedToolsPath(older);
    expect(older.PATH).toBe(`/opt/harness:${guard}:${managedToolsBinDir()}:/usr/bin`);
  });
});

describe('managed tools on the PATH of Windows', () => {
  afterEach(() => vi.unstubAllEnvs());
  const folders = ['git/cmd', 'node', 'herdr', 'gh', 'ollama'].map((dir) => join(managedToolsBinDir(), dir)).join(';');

  it('are five folders, in front, once', () => {
    const env = { PATH: `C:\\Windows;${folders};C:\\Program Files\\Git\\cmd` };
    prependManagedToolsPath(env, 'win32');
    prependManagedToolsPath(env, 'win32');
    expect(env.PATH).toBe(`${folders};C:\\Windows;C:\\Program Files\\Git\\cmd`);
  });

  it('stay behind the git guard of the agent that runs pan', () => {
    const guard = 'C:\\Users\\me\\.overdeck\\agents\\agent-pan-1\\git-guard';
    const env = { PATH: `C:\\harness;${guard};C:\\Windows` };
    prependManagedToolsPath(env, 'win32');
    expect(env.PATH).toBe(`C:\\harness;${guard};${folders};C:\\Windows`);
  });

  it('are one launcher line that bash can split', () => {
    vi.stubEnv('OVERDECK_HOME', 'C:\\Users\\Jörg Test\\.overdeck');
    const bin = '/c/Users/Jörg Test/.overdeck/tools/bin';
    expect(managedToolsLauncherLines('win32')).toEqual([
      `export PATH='${bin}/git/cmd':'${bin}/node':'${bin}/herdr':'${bin}/gh':'${bin}/ollama':"$PATH"`,
    ]);
  });

  it('are the one folder on Linux and macOS', () => {
    vi.stubEnv('OVERDECK_HOME', '/home/me/.overdeck');
    for (const platform of ['linux', 'darwin'] as const) {
      expect(managedToolsLauncherLines(platform)).toEqual([`export PATH='/home/me/.overdeck/tools/bin':"$PATH"`]);
    }
  });
});
