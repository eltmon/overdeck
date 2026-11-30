import { promises as fs, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  currentDeploymentLink,
  currentSupervisorBundle,
  ensureCurrentDeployment,
  generationRootOf,
  pointCurrentDeployment,
  stableSupervisorBundle,
} from '../../../../src/lib/deploy/current-deployment.js';
import { writeActiveDashboardBundle } from '../../../../src/lib/deploy/active-dashboard-bundle.js';

const originalHome = process.env.OVERDECK_HOME;
let home: string;

function generation(letter: 'a' | 'b'): string {
  return join(home, 'deployments', 'dashboard', `.pan-reload-generation-${letter}`);
}

function buildGeneration(letter: 'a' | 'b'): string {
  const root = generation(letter);
  mkdirSync(join(root, 'dist', 'supervisor'), { recursive: true });
  mkdirSync(join(root, 'dist', 'dashboard'), { recursive: true });
  writeFileSync(join(root, 'dist', 'supervisor', 'server.js'), `// ${letter}\n`);
  writeFileSync(join(root, 'dist', 'dashboard', 'server.js'), `// ${letter}\n`);
  return root;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-5729-current-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('the stable supervisor deployment link (PAN-5729)', () => {
  it('lives beside the generations, under a name the deployment sweep never removes', () => {
    expect(currentDeploymentLink()).toBe(join(home, 'deployments', 'dashboard', 'current'));
  });

  it('finds the generation that contains a path, and nothing outside one', () => {
    expect(generationRootOf(join(generation('b'), 'dist', 'supervisor', 'server.js'))).toBe(generation('b'));
    expect(generationRootOf(generation('a'))).toBe(generation('a'));
    expect(generationRootOf(`${generation('a')}-other/dist`)).toBeNull();
    expect(generationRootOf('/home/someone/Projects/overdeck')).toBeNull();
  });

  it('repoints the link from one generation to the other in place', async () => {
    buildGeneration('a');
    buildGeneration('b');
    mkdirSync(join(home, 'deployments', 'dashboard'), { recursive: true });

    await pointCurrentDeployment(generation('a'));
    expect(realpathSync(currentDeploymentLink())).toBe(realpathSync(generation('a')));

    await pointCurrentDeployment(generation('b'));
    expect(realpathSync(currentDeploymentLink())).toBe(realpathSync(generation('b')));
    // The rename replaced the link; no temp link is left behind.
    const entries = await fs.readdir(join(home, 'deployments', 'dashboard'));
    expect(entries.filter((entry) => entry.includes('.tmp'))).toEqual([]);
  });

  it('gives a deployed build the supervisor bundle through the link, not through its generation', async () => {
    buildGeneration('a');
    buildGeneration('b');
    await pointCurrentDeployment(generation('b'));

    expect(stableSupervisorBundle(generation('a'))).toBe(join(currentDeploymentLink(), 'dist', 'supervisor', 'server.js'));
  });

  it('leaves a source checkout on its own dist/', async () => {
    buildGeneration('a');
    await pointCurrentDeployment(generation('a'));

    expect(stableSupervisorBundle('/home/someone/Projects/overdeck')).toBeNull();
  });

  it('has no stable bundle while the link is missing', () => {
    buildGeneration('a');
    expect(stableSupervisorBundle(generation('a'))).toBeNull();
  });

  it('pan up creates a missing link at the recorded active generation', async () => {
    buildGeneration('a');
    buildGeneration('b');
    await writeActiveDashboardBundle({
      repoRoot: '/repo',
      deployRoot: generation('b'),
      serverPath: join(generation('b'), 'dist', 'dashboard', 'server.js'),
    });

    await expect(ensureCurrentDeployment()).resolves.toBe('created');
    expect(realpathSync(currentDeploymentLink())).toBe(realpathSync(generation('b')));
  });

  it('pan up leaves a resolving link where pan reload put it', async () => {
    buildGeneration('a');
    buildGeneration('b');
    await pointCurrentDeployment(generation('a'));
    await writeActiveDashboardBundle({
      repoRoot: '/repo',
      deployRoot: generation('b'),
      serverPath: join(generation('b'), 'dist', 'dashboard', 'server.js'),
    });

    await expect(ensureCurrentDeployment()).resolves.toBe('exists');
    expect(realpathSync(currentDeploymentLink())).toBe(realpathSync(generation('a')));
  });

  it('pan up creates nothing when no generation is recorded and this is not a deployed build', async () => {
    await expect(ensureCurrentDeployment()).resolves.toBe('not-deployed');
  });

  it('pan up never undoes a promotion that lands between its check and its create', async () => {
    buildGeneration('a');
    buildGeneration('b');
    await writeActiveDashboardBundle({
      repoRoot: '/repo',
      deployRoot: generation('a'),
      serverPath: join(generation('a'), 'dist', 'dashboard', 'server.js'),
    });
    // A reload promotes b after pan up decided the link was missing: simulate
    // it by making the link appear the moment pan up first looks it up.
    const realSymlink = fs.symlink.bind(fs);
    let promoted = false;
    const spy = vi.spyOn(fs, 'symlink').mockImplementation(async (target, path, type) => {
      if (!promoted) {
        promoted = true;
        await realSymlink(generation('b'), currentDeploymentLink(), 'dir');
      }
      return realSymlink(target, path, type);
    });
    try {
      await expect(ensureCurrentDeployment()).resolves.toBe('exists');
    } finally {
      spy.mockRestore();
    }
    expect(realpathSync(currentDeploymentLink())).toBe(realpathSync(generation('b')));
  });

  it('pan up replaces a dangling link', async () => {
    buildGeneration('a');
    symlinkSync(join(home, 'deployments', 'dashboard', '.pan-reload-generation-gone'), currentDeploymentLink(), 'dir');

    await expect(ensureCurrentDeployment()).resolves.toBe('not-deployed');
    await writeActiveDashboardBundle({
      repoRoot: '/repo',
      deployRoot: generation('a'),
      serverPath: join(generation('a'), 'dist', 'dashboard', 'server.js'),
    });
    await expect(ensureCurrentDeployment()).resolves.toBe('created');
    expect(realpathSync(currentDeploymentLink())).toBe(realpathSync(generation('a')));
  });

  it('gives a reload the promoted bundle whatever checkout it runs from', async () => {
    buildGeneration('b');
    expect(currentSupervisorBundle()).toBeNull();
    await pointCurrentDeployment(generation('b'));
    expect(currentSupervisorBundle()).toBe(join(currentDeploymentLink(), 'dist', 'supervisor', 'server.js'));
  });
});
