import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkIsolationPrerequisites } from '../report.js';
import { managedSocatPath, sha256Hex, socatPathEntry } from '../socat.js';

const GOOD = new TextEncoder().encode('pretend socat');
const pins = { x86_64: sha256Hex(GOOD), aarch64: 'x' } as const;

async function home(withSocat: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'isolation-report-test-'));
  if (withSocat) {
    await mkdir(socatPathEntry(dir), { recursive: true });
    await writeFile(managedSocatPath(dir), GOOD, { mode: 0o755 });
  }
  return dir;
}

describe('checkIsolationPrerequisites (PAN-6073)', () => {
  it('is null off Linux', async () => {
    expect(await checkIsolationPrerequisites({ platform: 'darwin' })).toBeNull();
  });

  it('gives the exact commands for what is missing: the bubblewrap package command and pan sync for socat', async () => {
    const report = await checkIsolationPrerequisites({
      platform: 'linux',
      which: () => null,
      detectPackageManager: async () => 'zypper',
      socat: { home: await home(false), arch: 'x64', pins },
      isolationInUse: async () => true,
    });
    expect(report).toEqual({
      inUse: true,
      ready: false,
      bubblewrap: { found: false, command: 'sudo zypper install -y bubblewrap' },
      socat: { ready: false, command: 'pan sync' },
    });
  });

  it('is ready with no commands once both are installed, and reports whether isolation will be used', async () => {
    const detectPackageManager = vi.fn(async () => 'apt-get' as const);
    const report = await checkIsolationPrerequisites({
      platform: 'linux',
      which: () => '/usr/bin/bwrap',
      detectPackageManager,
      socat: { home: await home(true), arch: 'x64', pins },
      isolationInUse: async () => false,
    });
    expect(report).toEqual({
      inUse: false,
      ready: true,
      bubblewrap: { found: true, command: null },
      socat: { ready: true, command: null },
    });
    expect(detectPackageManager).not.toHaveBeenCalled();
  });
});
