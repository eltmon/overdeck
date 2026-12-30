/** PAN-8103: a tool arrives checked and complete, or not at all, and a good tool of the user always wins. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderGitWrapper } from '../../../../src/lib/managed-tools/git-wrapper.js';
import { ensureManagedTool, planManagedTools, repairToolLinks, type ManagedToolDeps } from '../../../../src/lib/managed-tools/install.js';
import { MANAGED_TOOLS, type ManagedTool, type ManagedToolAsset } from '../../../../src/lib/managed-tools/pins.js';
import { isConnectionFailure } from '../../../../src/lib/network/failure.js';

let root: string;
let home: string;
let userBin: string;

const script = (path: string, body: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

/** A tar.gz with one script for each link, and the pin that matches it. */
function packed(links: Record<string, string>, body: string): { bytes: Buffer; asset: ManagedToolAsset } {
  const dir = mkdtempSync(join(root, 'pack-'));
  for (const inner of Object.values(links)) script(join(dir, inner), body);
  const file = `${dir}.tar.gz`;
  execFileSync('tar', ['-czf', file, '-C', dir, '.']);
  const bytes = readFileSync(file);
  return { bytes, asset: { url: 'https://tools.invalid/tool.tar.gz', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), archive: 'tar.gz', links } };
}

function setup(tool: ManagedTool, links: Record<string, string>, body: string, over: ManagedToolDeps = {}) {
  const { bytes, asset } = packed(links, body);
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(bytes)));
  const specs = { ...MANAGED_TOOLS, [tool]: { ...MANAGED_TOOLS[tool], assets: { 'linux-x64': asset, 'darwin-arm64': asset } } };
  const deps: ManagedToolDeps = { home, userHome: join(root, 'user'), pathEnv: userBin, shell: script(join(root, 'no-shell'), 'exit 1'), platform: 'linux', arch: 'x64', fetchImpl, specs, ...over };
  return { deps, fetchImpl, asset };
}
const gh = (over?: ManagedToolDeps) => setup('gh', { gh: 'pkg/bin/gh' }, 'echo "gh version 2.108.0"', { pathEnv: userBin, ...over });
const git = (over?: ManagedToolDeps) => setup('git', { git: 'bin/git' }, 'echo "git version 2.56.1"; echo "$GIT_SSL_CAINFO"', { pathEnv: userBin, ...over });
const link = (name: string) => join(home, 'tools', 'bin', name);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8103-')));
  home = join(root, 'overdeck');
  userBin = join(root, 'user-bin');
  mkdirSync(userBin);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('ensureManagedTool', () => {
  it('downloads, checks, unpacks and links a missing tool, and downloads nothing the second time', async () => {
    const { deps, fetchImpl } = gh();
    expect(await ensureManagedTool('gh', deps)).toMatchObject({ status: 'installed', path: link('gh') });
    expect(execFileSync(link('gh'), { encoding: 'utf8' })).toContain('2.108.0');
    expect(realpathSync(link('gh'))).toBe(join(home, 'tools', 'gh', '2.108.0', 'pkg', 'bin', 'gh'));
    expect(readdirSync(join(home, 'tools', 'tmp'))).toEqual([]);
    expect(await ensureManagedTool('gh', deps)).toMatchObject({ status: 'installed' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['sha256', (asset: ManagedToolAsset) => ({ ...asset, sha256: '0'.repeat(64) })],
    ['size, too large', (asset: ManagedToolAsset) => ({ ...asset, bytes: asset.bytes - 1 })],
    ['size, too small', (asset: ManagedToolAsset) => ({ ...asset, bytes: asset.bytes + 1 })],
  ])('refuses a download with another %s and writes nothing', async (_name, change) => {
    const { deps, asset } = gh();
    const specs = { ...MANAGED_TOOLS, gh: { ...MANAGED_TOOLS.gh, assets: { 'linux-x64': change(asset) } } };
    const result = await ensureManagedTool('gh', { ...deps, specs });
    expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('nothing was installed') });
    expect(result.status === 'failed' && isConnectionFailure(result.error)).toBe(false);
    expect(existsSync(join(home, 'tools', 'gh'))).toBe(false);
    expect(existsSync(link('gh'))).toBe(false);
    expect(readdirSync(join(home, 'tools', 'tmp'))).toEqual([]);
  });

  it('uses a good tool on the PATH and downloads nothing', async () => {
    const own = script(join(userBin, 'gh'), 'echo "gh version 2.0.0"');
    const { deps, fetchImpl } = gh();
    expect(await ensureManagedTool('gh', deps)).toMatchObject({ status: 'system', path: own });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(link('gh'))).toBe(false);
  });

  it('links a good tool that only the login shell finds, for node with its npm', async () => {
    const node = script(join(root, 'nvm', 'node'), 'echo v22.20.0');
    script(join(root, 'nvm', 'npm'), 'echo 11');
    const shell = script(join(root, 'shell'), `echo ${node}`);
    const { deps, fetchImpl } = setup('node', { node: 'bin/node', npm: 'bin/npm', npx: 'bin/npx' }, 'echo v24.24.0', { pathEnv: userBin, shell });
    expect(await ensureManagedTool('node', deps)).toMatchObject({ status: 'linked', path: node });
    expect(realpathSync(link('node'))).toBe(node);
    expect(realpathSync(link('npm'))).toBe(join(root, 'nvm', 'npm'));
    expect(existsSync(link('npx'))).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('replaces a node that is too old or has no npm', async () => {
    script(join(userBin, 'node'), 'echo v24.0.0');
    const links = { node: 'bin/node', npm: 'bin/npm', npx: 'bin/npx' };
    expect(await ensureManagedTool('node', setup('node', links, 'echo v24.24.0', { pathEnv: userBin }).deps)).toMatchObject({ status: 'installed' });
    expect(readdirSync(join(home, 'tools', 'bin')).sort()).toEqual(['node', 'npm', 'npx']);
    script(join(userBin, 'npm'), 'echo 11');
    expect(await ensureManagedTool('node', setup('node', links, 'echo v24.24.0', { pathEnv: userBin }).deps)).toMatchObject({ status: 'system' });
    // Running agents hold the path of the link, so it now leads to the user's tool.
    expect(realpathSync(link('node'))).toBe(join(userBin, 'node'));
    script(join(userBin, 'node'), 'echo v20.1.0');
    expect(await ensureManagedTool('node', setup('node', links, 'echo v24.24.0', { pathEnv: userBin }).deps)).toMatchObject({ status: 'installed' });
  });

  it('replaces git 2.30 with the managed Git, which gets a CA bundle unless the user names one', async () => {
    script(join(userBin, 'git'), 'echo "git version 2.30.2"');
    expect(await ensureManagedTool('git', git().deps)).toMatchObject({ status: 'installed', path: link('git') });
    expect(readFileSync(join(home, 'tools', 'ca.pem'), 'utf8')).toContain('BEGIN CERTIFICATE');
    const run = (env: Record<string, string>) => execFileSync(link('git'), { encoding: 'utf8', env }).trim().split('\n');
    expect(run({})[0]).toBe('git version 2.56.1');
    expect(run({})[1]).toMatch(/\.(?:crt|pem)$/);
    expect(run({ GIT_SSL_CAINFO: '/own.pem' })[1]).toBe('/own.pem');
  });

  it('never runs the git stub of Apple without the Command Line Tools', async () => {
    const spawned: string[] = [];
    const run = async (file: string, args: string[]) => {
      spawned.push(file);
      if (file === '/usr/bin/xcode-select') throw new Error('unable to get active developer directory');
      return execFileSync(file, args, { encoding: 'utf8' });
    };
    const { deps } = git({ platform: 'darwin', arch: 'arm64', pathEnv: '/usr/bin', run });
    expect(await ensureManagedTool('git', deps)).toMatchObject({ status: 'installed' });
    expect(spawned).toContain('/usr/bin/xcode-select');
    expect(spawned).not.toContain('/usr/bin/git');
    expect(readFileSync(link('git'), 'utf8')).toBe(renderGitWrapper('darwin', join(home, 'tools/git/2.56.1'), join(home, 'tools/git/2.56.1/bin/git'), ''));
  });

  it('takes the jq that pan install put in cli-bin', async () => {
    const own = script(join(home, 'cli-bin', 'jq'), 'echo jq-1.8.1');
    const { deps, fetchImpl } = setup('jq', { jq: 'jq' }, 'echo jq-1.8.1', { pathEnv: userBin });
    expect(await ensureManagedTool('jq', deps)).toMatchObject({ status: 'linked', path: own });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('answers failed with the cause when there is no network, and unsupported without a build', async () => {
    const offline = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
    const result = await ensureManagedTool('gh', gh({ fetchImpl: async () => { throw offline; } }).deps);
    expect(result.status === 'failed' && isConnectionFailure(result.error)).toBe(true);
    expect(await ensureManagedTool('gh', gh({ arch: 'riscv64' }).deps)).toMatchObject({ status: 'unsupported' });
  });

  it('does not link a build that cannot run here', async () => {
    const { deps } = setup('gh', { gh: 'gh' }, 'exit 1', { pathEnv: userBin });
    expect(await ensureManagedTool('gh', deps)).toMatchObject({ status: 'failed' });
    expect(existsSync(link('gh'))).toBe(false);
  });

  it('lets a second caller join the running install', async () => {
    const { deps, fetchImpl } = gh();
    const [first, second] = await Promise.all([ensureManagedTool('gh', deps), ensureManagedTool('gh', deps)]);
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('repairToolLinks', () => {
  it('points a managed tool at the one the user installed later, and downloads and adds nothing', async () => {
    const { deps, fetchImpl } = gh();
    await ensureManagedTool('gh', deps);
    fetchImpl.mockClear();
    await repairToolLinks(['gh', 'glab'], deps);
    expect(realpathSync(link('gh'))).toContain(join('tools', 'gh', '2.108.0'));

    const own = script(join(userBin, 'gh'), 'echo "gh version 2.90.0"');
    script(join(userBin, 'glab'), 'echo "glab 1.60.0"');
    await repairToolLinks(['gh', 'glab'], deps);
    expect(realpathSync(link('gh'))).toBe(own);
    expect(existsSync(link('glab'))).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('planManagedTools', () => {
  it('counts only what must be downloaded', async () => {
    script(join(userBin, 'jq'), 'echo jq-1.6');
    const { deps, asset } = gh();
    symlinkSync(join(root, 'gone'), join(userBin, 'gh'));
    expect(await planManagedTools(['gh', 'jq'], deps)).toEqual({ missing: ['gh'], bytes: asset.bytes });
    await ensureManagedTool('gh', deps);
    expect(await planManagedTools(['gh', 'jq'], deps)).toEqual({ missing: [], bytes: 0 });
  });
});
