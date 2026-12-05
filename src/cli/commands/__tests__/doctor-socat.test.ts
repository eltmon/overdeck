import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkManagedSocat } from '../doctor-socat.js';
import { managedSocatPath, sha256Hex, type SocatDeps } from '../../../lib/isolation-prereqs/socat.js';

const GOOD = new TextEncoder().encode('pretend socat');
const PINS = { x86_64: sha256Hex(GOOD), aarch64: 'x' } as const;

async function homeWith(contents?: Uint8Array | string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'doctor-socat-test-'));
  if (contents !== undefined) {
    await mkdir(join(home, 'bin'), { recursive: true });
    await writeFile(managedSocatPath(home), contents, { mode: 0o755 });
  }
  return home;
}

function deps(home: string, extra: Partial<SocatDeps> = {}): SocatDeps {
  return {
    home,
    platform: 'linux',
    arch: 'x64',
    pins: PINS,
    runVersion: async () => 'socat version 1.8.1.3 on Dec  5 2026 11:04:48\n',
    ...extra,
  };
}

describe('pan doctor: managed socat (PAN-6073)', () => {
  it('shows the version and that the checksum matches the pin', async () => {
    const [row] = await checkManagedSocat(deps(await homeWith(GOOD)));
    expect(row).toMatchObject({ status: 'ok' });
    expect(row?.message).toContain('1.8.1.3');
    expect(row?.message).toContain('checksum matches the pin');
    expect(row?.message).toContain(PINS.x86_64.slice(0, 12));
  });

  it('warns when the checksum does not match, naming both digests', async () => {
    const [row] = await checkManagedSocat(deps(await homeWith('altered')));
    expect(row).toMatchObject({ status: 'warn', fix: 'pan sync replaces it with the pinned build' });
    expect(row?.message).toContain(sha256Hex(new TextEncoder().encode('altered')));
    expect(row?.message).toContain(PINS.x86_64);
  });

  it('warns when it is not installed', async () => {
    const [row] = await checkManagedSocat(deps(await homeWith()));
    expect(row).toMatchObject({ status: 'warn', fix: 'pan sync' });
  });

  it('shows no row off Linux', async () => {
    expect(await checkManagedSocat(deps(await homeWith(), { platform: 'darwin' }))).toEqual([]);
  });
});
