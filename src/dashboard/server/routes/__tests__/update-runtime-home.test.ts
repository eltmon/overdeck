import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UpdateManager, type UpdateInstallDeps } from '../../../../lib/update-manager.js';
import { connectRuntimeHome } from '../misc/updates.js';

describe('connectRuntimeHome', () => {
  it('returns the home when the root is its connect runtime', () => {
    expect(connectRuntimeHome('/h/.overdeck/runtime/node_modules/@overdeck/core', '/h/.overdeck')).toBe('/h/.overdeck');
  });

  it('returns null for a global install', () => {
    expect(connectRuntimeHome('/usr/lib/node_modules/@overdeck/core', '/h/.overdeck')).toBeNull();
  });
});

describe('connectRuntimeHome for a dashboard copy (PAN-7119)', () => {
  let home: string;

  function copyOf(kind: 'npx' | 'npm-global'): string {
    const dir = join(home, 'dashboard-copies', '1.2.3-aaaaaaaaaaaa');
    const root = join(dir, 'node_modules', '@overdeck', 'core');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(dir, 'copy.json'), JSON.stringify({
      version: '1.2.3',
      fingerprint: 'aaaaaaaaaaaa',
      sourceRoot: kind === 'npx' ? '/h/.npm/_npx/abc/node_modules/@overdeck/core' : '/usr/lib/node_modules/@overdeck/core',
      sourceKind: kind,
      createdAt: new Date().toISOString(),
    }));
    return root;
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'update-runtime-home-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('installs an npx copy\'s update into the connect runtime, never with --global', async () => {
    const runtimeHome = connectRuntimeHome(copyOf('npx'), home);
    expect(runtimeHome).toBe(home);

    const execFile = vi.fn(async () => undefined);
    const ensureDurableRuntime = vi.fn(async () => ({ root: join(home, 'runtime', 'node_modules', '@overdeck', 'core'), installed: true }));
    const installDeps: Partial<UpdateInstallDeps> = { execFile, ensureDurableRuntime };
    const fetchImpl = vi.fn(async (input: string | URL | Request) => new Response(
      String(input).includes('registry.npmjs.org') ? JSON.stringify({ latest: '1.2.4' }) : '[]',
    )) as typeof fetch;
    const manager = new UpdateManager({ currentVersion: '1.2.3', installMode: 'npm-global', fetchImpl, runtimeHome, installDeps });
    await manager.check();

    manager.install();
    await ensureDurableRuntime.mock.results[0]?.value;

    expect(ensureDurableRuntime).toHaveBeenCalledWith(home, '1.2.4');
    for (const call of execFile.mock.calls as unknown as Array<[string, string[]]>) expect(call[1]).not.toContain('--global');
  });

  it('keeps a global copy on the global prefix', () => {
    expect(connectRuntimeHome(copyOf('npm-global'), home)).toBeNull();
  });
});
