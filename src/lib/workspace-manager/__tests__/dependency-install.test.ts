/**
 * PAN-8058: an install that Overdeck runs writes no new lock file. The command
 * table is checked as text, and the forms with shell logic run for real: with the
 * real npm, and with stub `npm`/`bun` scripts that fail.
 */
import { exec, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gateInstallCommand, installCommandFor, type WorkspacePackageManager } from '../dependency-install.js';

const execAsync = promisify(exec);

const YARN_FORM = 'before=$(mktemp) && cp yarn.lock "$before" || exit 1; npm install --no-save; code=$?; cat "$before" > yarn.lock; rm -f "$before"; exit $code';
const BUN_FORM = 'bun install --no-save; code=$?; rm -f bun.lock bun.lockb; exit $code';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dependency-install-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const touch = (...names: string[]) => names.forEach((name) => writeFileSync(join(dir, name), ''));

function offlineNpm(): void {
  const env = { npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

describe('installCommandFor', () => {
  it.each<[WorkspacePackageManager, string]>([
    ['npm', 'npm install --no-package-lock'],
    ['pnpm', 'pnpm install --no-lockfile'],
    ['bun', BUN_FORM],
  ])('writes no lock file for %s when none is on disk, with and without keepLockfile', (manager, command) => {
    expect(installCommandFor(manager, dir)).toBe(command);
    expect(installCommandFor(manager, dir, { keepLockfile: true })).toBe(command);
  });

  it.each<[WorkspacePackageManager, string, string, string]>([
    ['npm', 'package-lock.json', 'npm install', 'npm install --no-save'],
    ['npm', 'npm-shrinkwrap.json', 'npm install', 'npm install --no-save'],
    ['pnpm', 'pnpm-lock.yaml', 'pnpm install', 'pnpm install --frozen-lockfile'],
    ['bun', 'bun.lock', 'bun install', 'bun install --frozen-lockfile'],
    ['bun', 'bun.lockb', 'bun install', 'bun install --frozen-lockfile'],
  ])('keeps the command for %s when %s is on disk', (manager, lockFile, plain, kept) => {
    touch(lockFile);
    expect(installCommandFor(manager, dir)).toBe(plain);
    expect(installCommandFor(manager, dir, { keepLockfile: true })).toBe(kept);
  });

  it('does not count another manager lock file as its own', () => {
    touch('package-lock.json', 'yarn.lock');
    expect(installCommandFor('pnpm', dir)).toBe('pnpm install --no-lockfile');
  });

  it('keeps yarn.lock for npm when npm has no lock file of its own', () => {
    touch('yarn.lock');
    expect(installCommandFor('npm', dir)).toBe(YARN_FORM);
    expect(installCommandFor('npm', dir, { keepLockfile: true })).toBe(YARN_FORM);
  });

  it('keeps the npm command when an npm lock file sits beside yarn.lock', () => {
    touch('yarn.lock', 'package-lock.json');
    expect(installCommandFor('npm', dir)).toBe('npm install');
  });

  it('returns no POSIX shell script on Windows, where the shell is cmd.exe', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      expect(installCommandFor('bun', dir)).toBe('bun install');
      expect(installCommandFor('npm', dir)).toBe('npm install --no-package-lock');
      touch('yarn.lock');
      expect(installCommandFor('npm', dir)).toBe('npm install');
      expect(installCommandFor('npm', dir, { keepLockfile: true })).toBe('npm install --no-save');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('returns the plain command for a manager outside the type', () => {
    const uv = 'uv' as WorkspacePackageManager;
    expect(installCommandFor(uv, dir)).toBe('uv install');
    expect(installCommandFor(uv, dir, { keepLockfile: true })).toBe('uv install --frozen-lockfile');
  });
});

describe('gateInstallCommand', () => {
  it.each([
    ['npm install', 'npm install --no-package-lock'],
    ['  npm i \n', 'npm install --no-package-lock'],
    ['pnpm i', 'pnpm install --no-lockfile'],
    ['bun install', BUN_FORM],
  ])('turns the plain install %j into the one that writes no lock file', (command, expected) => {
    expect(gateInstallCommand(command, dir)).toBe(expected);
  });

  it.each(['npm ci', 'npm install --no-audit', 'cd web && npm install', 'npm install && true', 'yarn install', 'npm init'])(
    'leaves %j as written',
    (command) => {
      expect(gateInstallCommand(command, dir)).toBe(command);
    },
  );
});

describe('installCommandFor, run for real', () => {
  it('leaves git status empty after a real npm install', async () => {
    offlineNpm();
    const globalConfig = join(dir, 'gitconfig');
    writeFileSync(globalConfig, '[user]\n\tname = Overdeck Test\n\temail = test@overdeck.local\n[commit]\n\tgpgsign = false\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', private: true }));
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'seed');

    await execAsync(installCommandFor('npm', repo), { cwd: repo });

    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');
  }, 60_000);

  /** A stub manager, first on PATH, that changes a lock file and exits 7. */
  function failingStub(name: 'npm' | 'bun', body: string): void {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\nexit 7\n`);
    chmodSync(join(bin, name), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  }

  it('exits with the install code of a failed Bun install and removes the lock file it wrote', async () => {
    failingStub('bun', 'echo new > bun.lock; echo new > bun.lockb');

    await expect(execAsync(installCommandFor('bun', dir), { cwd: dir })).rejects.toMatchObject({ code: 7 });

    expect(existsSync(join(dir, 'bun.lock'))).toBe(false);
    expect(existsSync(join(dir, 'bun.lockb'))).toBe(false);
  });

  it('exits with the install code of a failed Yarn-project install and restores yarn.lock', async () => {
    writeFileSync(join(dir, 'yarn.lock'), 'pinned\n');
    failingStub('npm', 'echo rewritten > yarn.lock');

    await expect(execAsync(installCommandFor('npm', dir), { cwd: dir })).rejects.toMatchObject({ code: 7 });

    expect(readFileSync(join(dir, 'yarn.lock'), 'utf8')).toBe('pinned\n');
  });
});

/** A local registry that serves pinned-dep 1.0.0 and 1.1.0, both made with `npm pack`. */
async function startRegistry() {
  const tarballs = new Map<string, Buffer>();
  for (const version of ['1.0.0', '1.1.0']) {
    const source = join(dir, 'packs', version);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'pinned-dep', version }));
    await execAsync('npm pack', { cwd: source });
    tarballs.set(version, readFileSync(join(source, `pinned-dep-${version}.tgz`)));
  }
  const integrity = (version: string) => `sha512-${createHash('sha512').update(tarballs.get(version)!).digest('base64')}`;
  let url = '';
  const tarballUrl = (version: string) => `${url}/pinned-dep/-/pinned-dep-${version}.tgz`;
  const server: Server = createServer((request, response) => {
    const tarball = /pinned-dep-([\d.]+)\.tgz$/.exec(request.url ?? '')?.[1];
    if (tarball) return void response.end(tarballs.get(tarball));
    if (request.url !== '/pinned-dep') return void response.writeHead(404).end();
    const versions = Object.fromEntries([...tarballs.keys()].map((version) => [
      version,
      { name: 'pinned-dep', version, dist: { tarball: tarballUrl(version), integrity: integrity(version) } },
    ]));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ name: 'pinned-dep', 'dist-tags': { latest: '1.1.0' }, versions }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  offlineNpm();
  vi.stubEnv('npm_config_offline', 'false');
  vi.stubEnv('npm_config_registry', url);
  vi.stubEnv('npm_config_cache', join(dir, 'npm-cache'));
  vi.stubEnv('npm_config_noproxy', '127.0.0.1');

  const yarnLock = [
    '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.',
    '# yarn lockfile v1',
    '',
    '',
    'pinned-dep@^1.0.0:',
    '  version "1.0.0"',
    `  resolved "${tarballUrl('1.0.0')}"`,
    `  integrity ${integrity('1.0.0')}`,
    '',
  ].join('\n');
  return { server, yarnLock };
}

const installedVersion = (folder: string): string =>
  JSON.parse(readFileSync(join(folder, 'node_modules', 'pinned-dep', 'package.json'), 'utf8')).version;

function writeJson(folder: string, value: unknown): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify(value));
}

describe('installCommandFor in a Yarn project', () => {
  let server: Server | undefined;

  afterEach(() => {
    server?.close();
  });

  it('installs the version that yarn.lock pins and leaves both lock files as they were', async () => {
    const registry = await startRegistry();
    server = registry.server;
    const app = join(dir, 'app');
    writeJson(app, { name: 'app', version: '1.0.0', private: true, dependencies: { 'pinned-dep': '^1.0.0' } });
    writeFileSync(join(app, 'yarn.lock'), registry.yarnLock);

    await execAsync(installCommandFor('npm', app), { cwd: app });

    expect(installedVersion(app)).toBe('1.0.0');
    expect(readFileSync(join(app, 'yarn.lock'), 'utf8')).toBe(registry.yarnLock);
    expect(existsSync(join(app, 'package-lock.json'))).toBe(false);
  }, 60_000);
});

// A gate `path` can point into a workspace package, whose lock file is at the workspace root.
describe('gateInstallCommand in a workspace package', () => {
  let server: Server | undefined;
  let root: string;
  let web: string;

  beforeEach(() => {
    root = join(dir, 'app');
    web = join(root, 'packages', 'web');
    mkdirSync(join(root, '.git'), { recursive: true });
    writeJson(root, { name: 'app', version: '1.0.0', private: true, workspaces: ['packages/*'] });
    writeJson(web, { name: 'web', version: '1.0.0', private: true });
  });

  afterEach(() => {
    server?.close();
  });

  const lockFiles = (folder: string) => ['package-lock.json', 'yarn.lock', 'bun.lock'].filter((name) => existsSync(join(folder, name)));

  it('keeps the version of the root package-lock.json', async () => {
    const registry = await startRegistry();
    server = registry.server;
    await execAsync('npm install pinned-dep@1.0.0 -w packages/web', { cwd: root });
    const lock = readFileSync(join(root, 'package-lock.json'), 'utf8');

    await execAsync(gateInstallCommand('npm install', web), { cwd: web });

    expect(installedVersion(root)).toBe('1.0.0');
    expect(readFileSync(join(root, 'package-lock.json'), 'utf8')).toBe(lock);
    expect(lockFiles(web)).toEqual([]);
  }, 60_000);

  // Runs as written, so npm also writes a root package-lock.json, as before PAN-8058.
  it('keeps the version of the root yarn.lock', async () => {
    const registry = await startRegistry();
    server = registry.server;
    writeJson(web, { name: 'web', version: '1.0.0', private: true, dependencies: { 'pinned-dep': '^1.0.0' } });
    writeFileSync(join(root, 'yarn.lock'), registry.yarnLock);

    await execAsync(gateInstallCommand('npm install', web), { cwd: web });

    expect(installedVersion(root)).toBe('1.0.0');
  }, 60_000);

  it('writes no lock file when the workspace has none', async () => {
    offlineNpm();

    await execAsync(gateInstallCommand('npm install', web), { cwd: web });

    expect(lockFiles(root)).toEqual([]);
    expect(lockFiles(web)).toEqual([]);
  }, 60_000);

  // `site/` is outside `packages/*`, so npm treats it as its own project.
  const standalone = () => {
    const site = join(root, 'site');
    writeJson(site, { name: 'site', version: '1.0.0', private: true, dependencies: { 'pinned-dep': '^1.0.0' } });
    return site;
  };

  it('installs a package outside the workspaces in its own folder, from its own lock file', async () => {
    const registry = await startRegistry();
    server = registry.server;
    const site = standalone();
    await execAsync('npm install pinned-dep@1.0.0', { cwd: site });
    rmSync(join(site, 'node_modules'), { recursive: true });

    await execAsync(gateInstallCommand('npm install', site), { cwd: site });

    expect(installedVersion(site)).toBe('1.0.0');
    expect(lockFiles(root)).toEqual([]);
  }, 60_000);

  it('installs a package outside the workspaces in its own folder when nothing has a lock file', async () => {
    const registry = await startRegistry();
    server = registry.server;
    const site = standalone();

    await execAsync(gateInstallCommand('npm install', site), { cwd: site });

    expect(installedVersion(site)).toBe('1.1.0');
    expect(lockFiles(site)).toEqual([]);
    expect(lockFiles(root)).toEqual([]);
  }, 60_000);

  it.each([
    ['npm', 'npm install --no-package-lock'],
    ['pnpm', 'pnpm install --no-lockfile'],
    ['bun', BUN_FORM],
  ])('writes no lock file in place for %s when no folder up to the repository root has one', (manager, writesNone) => {
    expect(gateInstallCommand(`${manager} install`, web)).toBe(writesNone);
  });

  it.each(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'yarn.lock'])(
    'runs the gate as written below a %s',
    (lockFile) => {
      writeFileSync(join(root, lockFile), '');

      expect(gateInstallCommand('npm i', web)).toBe('npm i');
    },
  );

  it('keeps the Yarn form in a folder with its own yarn.lock', () => {
    writeFileSync(join(web, 'yarn.lock'), '');
    writeFileSync(join(root, 'package-lock.json'), '{}');

    expect(gateInstallCommand('npm install', web)).toBe(YARN_FORM);
  });

  it('does not look above the repository root', () => {
    mkdirSync(join(web, '.git'));
    writeFileSync(join(root, 'package-lock.json'), '{}');

    expect(gateInstallCommand('npm install', web)).toBe('npm install --no-package-lock');
  });
});
