/** PAN-8103: a coding agent comes from npm into ~/.local, one after the other. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../tests/helpers/eventually.js';
import { resolveExecutable } from '../harness-binary.js';
import { installCodingAgent, type CodingAgentInstallDeps } from '../coding-agent-install.js';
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

describe('installCodingAgent', () => {
  it('runs npm of the found Node.js for that one package', async () => {
    const run = vi.fn<Run>(async () => {
      mkdirSync(join(home, '.local', 'bin'), { recursive: true });
      writeFileSync(join(home, '.local', 'bin', 'codex'), '', { mode: 0o755 });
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

  describe('on Windows (PAN-8132)', () => {
    const HOME = 'C:\\Users\\me';
    const PREFIX = `${HOME}\\.local`;
    const NODE = 'C:\\Users\\me\\.overdeck\\tools\\node\\node.exe';
    const PROGRAM = `${PREFIX}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const windows = (npmWrites: string[]) => {
      const files = new Set<string>();
      const accessExecutable = async (path: string) => { if (!files.has(path)) throw new Error('ENOENT'); };
      const run = vi.fn<Run>(async () => { npmWrites.forEach((file) => files.add(file)); return 0; });
      const deps: CodingAgentInstallDeps = {
        home: HOME, platform: 'win32', run, accessExecutable,
        ensureNode: async () => ({ status: 'linked', path: NODE, message: '' }),
      };
      return { run, accessExecutable, install: () => installCodingAgent('claude', () => undefined, deps) };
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
