/** PAN-8103: a coding agent comes from npm into ~/.local, one after the other. */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../tests/helpers/eventually.js';
import { resolveExecutable } from '../harness-binary.js';
import { installCodingAgent, installedHarnessProgram, type CodingAgentInstallDeps } from '../coding-agent-install.js';
import { isConnectionFailure } from '../network/failure.js';

type Run = NonNullable<CodingAgentInstallDeps['run']>;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-8103-agent-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const ensureNode = async () => ({ status: 'linked' as const, path: '/opt/node/bin/node', message: '' });
const failWith = (lines: string[]): Run => async (_file, _args, { onLine }) => {
  lines.forEach(onLine);
  return 1;
};
const install = (run: Run) => installCodingAgent('codex', () => undefined, { home, ensureNode, run });

describe('installedHarnessProgram of Antigravity (PAN-8321)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('a cut-off agy counts as missing', async () => {
    const agy = join(home, 'agy');
    vi.stubEnv('PATH', `${home}:${process.env.PATH}`);
    writeFileSync(agy, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await expect(installedHarnessProgram('antigravity')).resolves.toBeNull();
    writeFileSync(agy, '#!/bin/sh\necho 1.6.7\n', { mode: 0o755 });
    await expect(installedHarnessProgram('antigravity')).resolves.toBe(agy);
  });

  it("finds agy where Google's installer puts it on Windows", async () => {
    const program = 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe';
    vi.stubEnv('LOCALAPPDATA', undefined);
    await expect(resolveExecutable('agy', {
      platform: 'win32', home: 'C:\\Users\\me', cwd: 'C:\\Users\\me', pathValue: '', allowLoginShell: false,
      accessExecutable: async (path) => { if (path !== program) throw new Error('ENOENT'); }, resolveRealPath: async (path) => path,
    })).resolves.toBe(program);
  });
});

describe('installCodingAgent', () => {
  it('runs npm of the found Node.js for that one package', async () => {
    const run = vi.fn<Run>(async () => {
      mkdirSync(join(home, '.local', 'bin'), { recursive: true });
      writeFileSync(join(home, '.local', 'bin', 'codex'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
      return 0;
    });
    await install(run);
    const [file, args, options] = run.mock.calls[0]!;
    expect(file).toBe('/opt/node/bin/npm');
    expect(args).toEqual(['install', '-g', '--prefix', join(home, '.local'), '--no-fund', '--no-audit', '@openai/codex@latest']);
    expect(options.env?.PATH?.startsWith('/opt/node/bin:')).toBe(true);
  });

  it('says what npm says, and a lost network counts as one', async () => {
    const offline = await install(failWith([
      'npm error code ENOTFOUND', 'npm error syscall getaddrinfo', 'npm error network request to https://registry.npmjs.org failed',
      'npm error A complete log of this run can be found in: /home/op/.npm/_logs/x.log',
    ])).catch((error: Error) => error);
    expect(offline).toMatchObject({ message: 'network request to https://registry.npmjs.org failed' });
    expect(isConnectionFailure(offline)).toBe(true);

    const refused = await install(failWith(['npm error code EACCES', 'npm error path /home/op/.local/lib'])).catch((error: Error) => error);
    expect(refused).toMatchObject({ message: 'path /home/op/.local/lib' });
    expect(isConnectionFailure(refused)).toBe(false);
  });

  it('fails when npm ends well but the command is not there', async () => {
    await expect(install(async () => 0)).rejects.toThrow(`npm finished, but ${join(home, '.local', 'bin', 'codex')} is not there.`);
  });

  it('fails when npm ends well but the command does not start, and can be started again (PAN-8238)', async () => {
    const binary = join(home, '.local', 'bin', 'codex');
    const writes = (body: string): Run => async () => {
      mkdirSync(join(home, '.local', 'bin'), { recursive: true });
      writeFileSync(binary, body, { mode: 0o755 });
      return 0;
    };
    await expect(install(writes('#!/bin/sh\nexit 1\n'))).rejects.toThrow(`npm finished, but ${binary} does not start. Try again.`);
    await expect(install(writes('#!/bin/sh\necho 1.0.0\n'))).resolves.toBeUndefined();
  });

  it.each([
    ['claude', '@anthropic-ai', 'claude-code'],
    ['opencode', '', 'opencode-ai'],
  ] as const)('removes what a cut-off install of %s left, before npm runs, and nothing else (PAN-8238)', async (agent, scope, name) => {
    const folder = join(home, '.local', 'lib', 'node_modules', scope);
    const kept = [name, `.${name}-abc`, `.${name}-Ab3dEf9hX`, `.${name}-extra-Ab3dEf9h`, '.other-Ab3dEf9h'];
    for (const entry of [...kept, `.${name}-Ab3dEf9h`]) mkdirSync(join(folder, entry, 'bin'), { recursive: true });
    let seen: string[] = [];
    const run: Run = async () => { seen = readdirSync(folder); return 0; };
    await installCodingAgent(agent, () => undefined, { home, ensureNode, run, accessExecutable: async () => undefined, starts: async () => true });
    expect(seen.sort()).toEqual([...kept].sort());
  });

  describe('on Windows (PAN-8132)', () => {
    const HOME = 'C:\\Users\\me';
    const PREFIX = `${HOME}\\.local`;
    const NODE = 'C:\\Users\\me\\.overdeck\\tools\\node\\node.exe';
    const PROGRAM = `${PREFIX}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const windows = (npmWrites: string[], agent: 'claude' | 'codex' = 'claude', starts = true) => {
      const files = new Set<string>();
      const accessExecutable = async (path: string) => { if (!files.has(path)) throw new Error('ENOENT'); };
      const run = vi.fn<Run>(async () => { npmWrites.forEach((file) => files.add(file)); return 0; });
      const deps: CodingAgentInstallDeps = {
        home: HOME, platform: 'win32', arch: 'x64', run, accessExecutable, starts: async () => starts,
        ensureNode: async () => ({ status: 'linked', path: NODE, message: '' }),
      };
      return { run, accessExecutable, install: () => installCodingAgent(agent, () => undefined, deps) };
    };

    it('runs the script of npm with node.exe, and the search finds the installed program', async () => {
      const npm = windows([`${PREFIX}\\claude`, `${PREFIX}\\claude.cmd`, `${PREFIX}\\claude.ps1`, PROGRAM]);
      await npm.install();
      const [file, args, options] = npm.run.mock.calls[0]!;
      expect(file).toBe(NODE);
      expect(args).toEqual([
        'C:\\Users\\me\\.overdeck\\tools\\node\\node_modules\\npm\\bin\\npm-cli.js',
        'install', '-g', '--prefix', PREFIX, '--no-fund', '--no-audit', '@anthropic-ai/claude-code@latest',
      ]);
      expect(options.env?.PATH?.startsWith('C:\\Users\\me\\.overdeck\\tools\\node;')).toBe(true);
      await expect(resolveExecutable('claude', {
        platform: 'win32', home: HOME, cwd: HOME, pathValue: '', allowLoginShell: false,
        accessExecutable: npm.accessExecutable, resolveRealPath: async (path) => path,
      })).resolves.toBe(PROGRAM);
    });

    it('names the missing program when npm ends well without it', async () => {
      await expect(windows([`${PREFIX}\\claude.cmd`]).install()).rejects.toThrow(`npm finished, but ${PROGRAM} is not there.`);
    });

    it('installs Codex on Windows with npm (PAN-8322)', async () => {
      const program = 'node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
      const nested = `${PREFIX}\\node_modules\\@openai\\codex\\${program}`;
      const npm = windows([`${PREFIX}\\codex.cmd`, nested], 'codex');
      await npm.install();
      expect(npm.run.mock.calls[0]![1].slice(1)).toEqual(
        ['install', '-g', '--prefix', PREFIX, '--no-fund', '--no-audit', '@openai/codex@latest'],
      );
      await expect(windows([`${PREFIX}\\${program}`], 'codex').install()).resolves.toBeUndefined();
      await expect(windows([`${PREFIX}\\codex.cmd`], 'codex').install()).rejects.toThrow(`npm finished, but ${nested} is not there.`);
      await expect(windows([nested], 'codex', false).install()).rejects.toThrow(`npm finished, but ${nested} does not start. Try again.`);
    });
  });

  it('runs one install at a time and goes on after a failure', async () => {
    const ends: ((code: number) => void)[] = [];
    const run: Run = () => new Promise((resolve) => ends.push(resolve));
    const lines: string[] = [];
    const first = installCodingAgent('codex', () => undefined, { home, ensureNode, run }).catch(() => 'failed');
    const second = installCodingAgent('pi', (line) => lines.push(line), { home, ensureNode, run }).catch(() => 'failed');
    await eventually(() => expect(ends).toHaveLength(1));
    expect(lines).toEqual(['Waiting for another install to finish']);
    ends[0]!(1);
    await eventually(() => expect(ends).toHaveLength(2));
    ends[1]!(1);
    expect(await Promise.all([first, second])).toEqual(['failed', 'failed']);
  });
});
