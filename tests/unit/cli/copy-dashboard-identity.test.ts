/**
 * PAN-7119 D-5: a dashboard run from a dashboard copy has one identity,
 * `repoRoot` = the real path of OVERDECK_HOME, whatever its version. A
 * supervisor evicts a dashboard whose identity differs from its own, so a
 * version in the identity would undo every update.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tmp: string;
let home: string;
let savedHome: string | undefined;

function writeBootableServer(root: string): string {
  const serverPath = join(root, 'dist', 'dashboard', 'server.js');
  mkdirSync(join(root, 'dist', 'dashboard'), { recursive: true });
  writeFileSync(serverPath, "import { createServer } from 'node:http';\nexport { createServer };\n");
  return serverPath;
}

function makeCopy(version: string): string {
  const dir = join(home, 'dashboard-copies', `${version}-abcdef012345`);
  const root = join(dir, 'node_modules', '@overdeck', 'core');
  writeBootableServer(root);
  writeFileSync(join(dir, 'copy.json'), JSON.stringify({
    version,
    fingerprint: 'abcdef012345',
    sourceRoot: '/home/u/.npm/_npx/abc/node_modules/@overdeck/core',
    sourceKind: 'npx',
    createdAt: '2026-12-23T00:00:00.000Z',
  }));
  return root;
}

/** Load restart.ts and supervisor.ts with `packageRoot` set to `root`. */
async function identitiesFor(root: string): Promise<{ dashboard: string; supervisor: string; bundleRoot: string }> {
  vi.resetModules();
  vi.doMock('../../../src/lib/paths.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../../src/lib/paths.js')>(),
    packageRoot: root,
  }));
  const { resolveBundledServerPath, resolvePrimaryDashboardIdentity } = await import('../../../src/cli/commands/restart.js');
  const { resolveSupervisorPrimaryRepoRoot } = await import('../../../src/lib/supervisor.js');
  return {
    dashboard: resolvePrimaryDashboardIdentity().repoRoot,
    supervisor: resolveSupervisorPrimaryRepoRoot(),
    // What the dashboard identity was before copies: the root of the bundle it finds.
    bundleRoot: resolve(resolveBundledServerPath(), '..', '..', '..'),
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'copy-identity-'));
  home = join(tmp, 'home');
  mkdirSync(home, { recursive: true });
  savedHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  vi.doUnmock('../../../src/lib/paths.js');
  vi.resetModules();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

describe('dashboard copy identity (PAN-7119)', () => {
  it('gives copies of two versions the same repoRoot: the real OVERDECK_HOME', async () => {
    const first = await identitiesFor(makeCopy('1.0.0'));
    const second = await identitiesFor(makeCopy('2.0.0'));

    expect(first).toMatchObject({ dashboard: realpathSync(home), supervisor: realpathSync(home) });
    expect(second).toMatchObject({ dashboard: first.dashboard, supervisor: first.supervisor });
  });

  it('keeps a source checkout on its own root', async () => {
    const checkout = join(tmp, 'Projects', 'overdeck');
    writeBootableServer(checkout);

    const identity = await identitiesFor(checkout);

    expect(identity.supervisor).toBe(checkout);
    expect(identity.dashboard).toBe(identity.bundleRoot);
  });

  it('keeps an active reload generation ahead of a copy', async () => {
    const deployRoot = join(home, 'deployments', 'dashboard', '.pan-reload-generation-a');
    const serverPath = writeBootableServer(deployRoot);
    const repoRoot = join(tmp, 'Projects', 'overdeck');
    writeFileSync(join(home, 'active-dashboard-bundle.json'), JSON.stringify({ repoRoot, deployRoot, serverPath }));

    expect(await identitiesFor(makeCopy('1.0.0'))).toMatchObject({ dashboard: repoRoot, supervisor: repoRoot });
  });
});
