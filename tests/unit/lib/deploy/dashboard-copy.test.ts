/**
 * PAN-7119: a later npx run replaced the running dashboard's files, so its
 * lazy chunks vanished and conversation starts answered HTTP 500. These lock
 * the dashboard copy that keeps a running server on its own files.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  dashboardCopiesDir,
  dashboardCopyWorkingDirectory,
  ensureDashboardCopy,
  installKindOf,
  readDashboardCopy,
  updatedPackageRoot,
  updateRuntimeHome,
} from '../../../../src/lib/deploy/dashboard-copy.js';

let tmp: string;
let home: string;
let npxRoot: string;
const children: ChildProcess[] = [];

const SERVER_JS = (chunk: string) => `import { createServer } from 'node:http';
const server = createServer(async (req, res) => {
  if (req.url === '/health') { res.end('ok'); return; }
  if (req.url === '/lazy') {
    try {
      const mod = await import('./${chunk}');
      res.end(mod.version);
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err && err.code));
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, '127.0.0.1', () => { process.stdout.write('PORT ' + server.address().port + '\\n'); });
`;

/** Write version `v` of the fixture package (and a sibling dependency) at `root`. */
function writeFixturePackage(root: string, v: number): void {
  mkdirSync(join(root, 'dist', 'cli'), { recursive: true });
  mkdirSync(join(root, 'dist', 'dashboard'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@overdeck/core', version: `${v}.0.0`, type: 'module' }));
  writeFileSync(join(root, 'dist', 'cli', 'index.js'), `console.log('cli ${v}');\n`);
  writeFileSync(join(root, 'dist', 'dashboard', 'server.js'), SERVER_JS(`chunk-${v}.js`));
  writeFileSync(join(root, 'dist', 'dashboard', `chunk-${v}.js`), `export const version = 'v${v}';\n`);
  const dep = join(root, '..', '..', 'dep');
  mkdirSync(dep, { recursive: true });
  writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'dep', version: `${v}.0.0` }));
}

function makeNpxFolder(name: string): string {
  const root = join(tmp, '_npx', name, 'node_modules', '@overdeck', 'core');
  writeFixturePackage(root, 1);
  const bin = join(tmp, '_npx', name, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync('../@overdeck/core/dist/cli/index.js', join(bin, 'overdeck'));
  return root;
}

/** Every regular file under `dir` with its inode and mtime. */
function snapshot(dir: string): Record<string, { ino: number; mtimeMs: number }> {
  const out: Record<string, { ino: number; mtimeMs: number }> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const st = statSync(path);
        out[relative(dir, path)] = { ino: st.ino, mtimeMs: st.mtimeMs };
      }
    }
  };
  walk(dir);
  return out;
}

function codeError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

async function startServer(serverPath: string): Promise<number> {
  const child = spawn(process.execPath, [serverPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  return new Promise((resolvePort, reject) => {
    let out = '';
    child.stdout?.on('data', (data: Buffer) => {
      out += data.toString();
      const match = /PORT (\d+)/.exec(out);
      if (match) resolvePort(Number(match[1]));
    });
    child.once('exit', (code) => reject(new Error(`fixture server exited with ${code}`)));
  });
}

async function get(port: number, path: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.text() };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dashboard-copy-'));
  home = join(tmp, 'home');
  mkdirSync(home, { recursive: true });
  npxRoot = makeNpxFolder('abc123');
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(tmp, { recursive: true, force: true });
});

describe('installKindOf', () => {
  it('classifies each package root shape', () => {
    const runtimeRoot = join(home, 'runtime', 'node_modules', '@overdeck', 'core');
    mkdirSync(runtimeRoot, { recursive: true });
    const copyRoot = join(dashboardCopiesDir(home), '1.0.0-abcdef012345', 'node_modules', '@overdeck', 'core');
    mkdirSync(copyRoot, { recursive: true });

    expect(installKindOf(npxRoot, home)).toBe('npx');
    expect(installKindOf(runtimeRoot, home)).toBe('runtime');
    expect(installKindOf(join(tmp, 'usr', 'lib', 'node_modules', '@overdeck', 'core'), home)).toBe('npm-global');
    expect(installKindOf(join(tmp, 'Projects', 'overdeck'), home)).toBeNull();
    expect(installKindOf(join(home, 'deployments', 'dashboard', '.pan-reload-generation-a'), home)).toBeNull();
    expect(installKindOf(copyRoot, home)).toBeNull();
  });

  it('leaves project-local installs alone', () => {
    expect(installKindOf(join(tmp, 'app', 'node_modules', '@overdeck', 'core'), home)).toBeNull();
  });
});

describe('ensureDashboardCopy', () => {
  it('hard-links the package and its dependencies into a finished copy', async () => {
    const result = await ensureDashboardCopy({ root: npxRoot, kind: 'npx', home });

    expect(result.created).toBe(true);
    expect(result.root.startsWith(dashboardCopiesDir(home))).toBe(true);
    expect(statSync(join(result.root, 'dist', 'dashboard', 'server.js')).ino)
      .toBe(statSync(join(npxRoot, 'dist', 'dashboard', 'server.js')).ino);
    expect(existsSync(join(result.root, '..', '..', 'dep', 'package.json'))).toBe(true);
    expect(existsSync(join(result.root, '..', '..', '.bin', 'overdeck'))).toBe(true);

    const copy = readDashboardCopy(result.root, home);
    expect(copy?.record).toMatchObject({ version: '1.0.0', sourceKind: 'npx', sourceRoot: npxRoot });
    expect(copy?.record.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(dashboardCopyWorkingDirectory(result.root, home)).toBe(home);
    expect(dashboardCopyWorkingDirectory(npxRoot, home)).toBeNull();
    expect(readdirSync(dashboardCopiesDir(home))).toEqual([`1.0.0-${copy?.record.fingerprint}`]);
  });

  it('makes a copy whose server lazily imports a package the install lacks (PAN-7119 review)', async () => {
    // Published installs lack the dev-only `playwright` the built server imports lazily.
    const serverPath = join(npxRoot, 'dist', 'dashboard', 'server.js');
    writeFileSync(serverPath, `${SERVER_JS('chunk-1.js')}export const thumbnails = () => import('playwright-not-installed-7119');\n`);

    const result = await ensureDashboardCopy({ root: npxRoot, kind: 'npx', home });

    expect(result.created).toBe(true);
    expect(readDashboardCopy(result.root, home)).not.toBeNull();
  });

  it.each([
    ['npx then global', ['npx', 'npm-global']],
    ['global then npx', ['npm-global', 'npx']],
  ] as const)('gives two installs of one version their own copies (%s)', async (_label, order) => {
    const globalRoot = join(tmp, 'usr', 'lib', 'node_modules', '@overdeck', 'core');
    writeFixturePackage(globalRoot, 1);
    const rootOf = { npx: npxRoot, 'npm-global': globalRoot } as const;

    const copies = [];
    for (const kind of order) copies.push({ kind, copy: await ensureDashboardCopy({ root: rootOf[kind], kind, home }) });

    expect(copies.map(({ copy }) => copy.created)).toEqual([true, true]);
    expect(copies[0]!.copy.root).not.toBe(copies[1]!.copy.root);
    for (const { kind, copy } of copies) {
      expect(readDashboardCopy(copy.root, home)?.record).toMatchObject({ sourceKind: kind, sourceRoot: rootOf[kind] });
    }
    const byKind = Object.fromEntries(copies.map(({ kind, copy }) => [kind, copy.root]));
    expect(updateRuntimeHome(byKind.npx, home)).toBe(home);
    expect(updateRuntimeHome(byKind['npm-global'], home)).toBeNull();
    expect(updatedPackageRoot(byKind['npm-global'], home)).toBe(globalRoot);
  });

  it('copies only the package folder for a global install', async () => {
    const globalRoot = join(tmp, 'usr', 'lib', 'node_modules', '@overdeck', 'core');
    writeFixturePackage(globalRoot, 1);

    const result = await ensureDashboardCopy({ root: globalRoot, kind: 'npm-global', home });

    expect(existsSync(join(result.root, 'dist', 'dashboard', 'chunk-1.js'))).toBe(true);
    expect(existsSync(join(result.root, '..', '..', 'dep'))).toBe(false);
  });

  it('reuses a finished copy without touching any file', async () => {
    const first = await ensureDashboardCopy({ root: npxRoot, kind: 'npx', home });
    const before = snapshot(dashboardCopiesDir(home));

    const second = await ensureDashboardCopy({ root: npxRoot, kind: 'npx', home });

    expect(second).toEqual({ root: first.root, created: false });
    expect(snapshot(dashboardCopiesDir(home))).toEqual(before);
  });

  it('copies the files when the first hard link fails with EXDEV', async () => {
    const result = await ensureDashboardCopy(
      { root: npxRoot, kind: 'npx', home },
      { link: async () => { throw codeError('EXDEV'); }, freeBytes: async () => 10 * 1024 ** 3 },
    );

    const copied = join(result.root, 'dist', 'dashboard', 'chunk-1.js');
    expect(result.created).toBe(true);
    expect(statSync(copied).ino).not.toBe(statSync(join(npxRoot, 'dist', 'dashboard', 'chunk-1.js')).ino);
    expect(existsSync(join(result.root, '..', '..', 'dep', 'package.json'))).toBe(true);
  });

  it('refuses to copy without twice the space and leaves no folder', async () => {
    await expect(ensureDashboardCopy(
      { root: npxRoot, kind: 'npx', home },
      { link: async () => { throw codeError('EXDEV'); }, freeBytes: async () => 100 },
    )).rejects.toThrow(/^Not enough free disk space for a dashboard copy \(.+ needed, .+ free\)$/);

    expect(readdirSync(dashboardCopiesDir(home))).toEqual([]);
  });

  it('throws the run-again error when the package changes during the walk', async () => {
    let calls = 0;
    const replaceCliOnce = async (existing: string, created: string) => {
      calls += 1;
      if (calls === 2) {
        // npm unlinks and extracts: give the source a new file, not new bytes in the old inode.
        const cli = join(npxRoot, 'dist', 'cli', 'index.js');
        rmSync(cli);
        writeFileSync(cli, "console.log('cli 2');\n");
      }
      const { link } = await import('node:fs/promises');
      await link(existing, created);
    };

    await expect(ensureDashboardCopy({ root: npxRoot, kind: 'npx', home }, { link: replaceCliOnce }))
      .rejects.toThrow('The npm package changed while it was being copied; run the command again');

    expect(readdirSync(dashboardCopiesDir(home))).toEqual([]);
  });

  it('keeps a server run from the copy on its own chunks when npx replaces the source', async () => {
    const copy = await ensureDashboardCopy({ root: npxRoot, kind: 'npx', home });
    const copyPort = await startServer(join(copy.root, 'dist', 'dashboard', 'server.js'));
    const inPlacePort = await startServer(join(npxRoot, 'dist', 'dashboard', 'server.js'));
    expect((await get(copyPort, '/health')).body).toBe('ok');
    expect((await get(inPlacePort, '/health')).body).toBe('ok');

    // What npx does on an upgrade: the old package goes away, new files arrive.
    const npxFolder = join(tmp, '_npx', 'abc123');
    renameSync(join(npxFolder, 'node_modules'), join(tmp, 'old-node_modules'));
    rmSync(join(tmp, 'old-node_modules'), { recursive: true, force: true });
    writeFixturePackage(npxRoot, 2);

    expect(await get(copyPort, '/lazy')).toEqual({ status: 200, body: 'v1' });
    expect(await get(inPlacePort, '/lazy')).toEqual({ status: 500, body: 'ERR_MODULE_NOT_FOUND' });
  });
});

describe('update roots of a copy (PAN-7119 D-12)', () => {
  function recordedCopy(kind: 'npx' | 'runtime' | 'npm-global', sourceRoot: string): string {
    const dir = join(dashboardCopiesDir(home), `1.0.0-${kind === 'npm-global' ? 'cccccccccccc' : 'aaaaaaaaaaaa'}`);
    const root = join(dir, 'node_modules', '@overdeck', 'core');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(dir, 'copy.json'), JSON.stringify({
      version: '1.0.0', fingerprint: 'aaaaaaaaaaaa', sourceRoot, sourceKind: kind, createdAt: new Date().toISOString(),
    }));
    return root;
  }

  it.each(['npx', 'runtime'] as const)('updates a %s copy into the connect runtime', (kind) => {
    const root = recordedCopy(kind, npxRoot);

    expect(updateRuntimeHome(root, home)).toBe(home);
    expect(updatedPackageRoot(root, home)).toBe(join(home, 'runtime', 'node_modules', '@overdeck', 'core'));
  });

  it('updates an npm-global copy into the global install it came from', () => {
    const globalRoot = join(tmp, 'usr', 'lib', 'node_modules', '@overdeck', 'core');
    const root = recordedCopy('npm-global', globalRoot);

    expect(updateRuntimeHome(root, home)).toBeNull();
    expect(updatedPackageRoot(root, home)).toBe(globalRoot);
  });

  it('keeps a root that is not a copy', () => {
    const globalRoot = join(tmp, 'usr', 'lib', 'node_modules', '@overdeck', 'core');

    expect(updateRuntimeHome(globalRoot, home)).toBeNull();
    expect(updatedPackageRoot(globalRoot, home)).toBe(globalRoot);
    expect(updatedPackageRoot(npxRoot, home)).toBe(npxRoot);
  });

  it('updates the connect runtime itself in place', () => {
    const runtimeRoot = join(home, 'runtime', 'node_modules', '@overdeck', 'core');
    mkdirSync(runtimeRoot, { recursive: true });

    expect(updateRuntimeHome(runtimeRoot, home)).toBe(home);
    expect(updatedPackageRoot(runtimeRoot, home)).toBe(runtimeRoot);
  });
});
