import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HERDR_MANIFEST_URL,
  ensureStableChannel,
  fetchLatestStableVersion,
  herdrInstallDir,
  installHerdrBinary,
  isManagedHerdr,
  readHerdrVersion,
  updateHerdrBinary,
} from '../../../../src/lib/herdr-setup/binary.js';
import { compareSemver, extractSemver } from '../../../../src/lib/semver-text.js';
import { MANAGED_TOOLS } from '../../../../src/lib/managed-tools/pins.js';
import { parseHerdrStatus, type HerdrExec } from '../../../../src/lib/herdr-setup/status.js';
import { STATUS_RUNNING_JSON } from './fixtures.js';

const HOME = '/home/op';
const LOCAL_HERDR = '/home/op/.local/bin/herdr';

function ok(stdout = ''): Awaited<ReturnType<HerdrExec>> {
  return { stdout, stderr: '', exitCode: 0 };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('version helpers', () => {
  it('reads the semver out of `herdr --version`', async () => {
    const exec = vi.fn<HerdrExec>(async () => ok('herdr 0.9.1\n'));
    await expect(readHerdrVersion(LOCAL_HERDR, exec)).resolves.toBe('0.9.1');
    expect(exec).toHaveBeenCalledWith(LOCAL_HERDR, ['--version']);
  });

  it('is null when the binary cannot answer', async () => {
    const exec: HerdrExec = async () => { throw new Error('ENOENT'); };
    await expect(readHerdrVersion(LOCAL_HERDR, exec)).resolves.toBeNull();
  });

  it('compares versions numerically', () => {
    expect(compareSemver('0.10.0', '0.9.1')).toBeGreaterThan(0);
    expect(compareSemver('0.9.1', '0.9.1')).toBe(0);
    expect(compareSemver('0.13.9', '0.14.0')).toBeLessThan(0);
    expect(extractSemver('kimi, version 2.0.1')).toBe('2.0.1');
  });

  it('installs into ~/.local/bin', () => {
    expect(herdrInstallDir(HOME)).toBe('/home/op/.local/bin');
  });
});

describe('fetchLatestStableVersion (D5)', () => {
  it('reads `version` from the manifest', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"version":"0.9.1","protocol":22,"endpoint_generation":1}'));
    await expect(fetchLatestStableVersion(fetchImpl as unknown as typeof fetch)).resolves.toBe('0.9.1');
    expect(fetchImpl).toHaveBeenCalledWith(HERDR_MANIFEST_URL, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('returns null after the 10 s timeout and aborts the request', async () => {
    vi.useFakeTimers();
    let aborted = false;
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    }));
    const pending = fetchLatestStableVersion(fetchImpl as unknown as typeof fetch);
    let settled: string | null | undefined;
    void pending.then((value) => { settled = value; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(aborted).toBe(true);
  });

  it('returns null on a network error or a non-OK response', async () => {
    await expect(fetchLatestStableVersion((async () => { throw new Error('offline'); }) as unknown as typeof fetch))
      .resolves.toBeNull();
    await expect(fetchLatestStableVersion((async () => new Response('nope', { status: 503 })) as unknown as typeof fetch))
      .resolves.toBeNull();
  });
});

describe('installHerdrBinary / updateHerdrBinary (D4)', () => {
  const bytes = Buffer.from('#!/bin/sh\necho herdr 0.9.5\n');
  const asset = { url: 'https://herdr.invalid/herdr', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), archive: 'none' as const, links: { herdr: 'herdr' } };
  const fetchImpl: typeof fetch = async () => new Response(new Uint8Array(bytes));

  it('puts the pinned binary at ~/.local/bin/herdr and starts no program for it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-8103-herdr-'));
    try {
      const { binary } = await installHerdrBinary(home, { asset, fetchImpl });
      expect(binary).toBe(join(home, '.local', 'bin', 'herdr'));
      expect(createHash('sha256').update(readFileSync(binary)).digest('hex')).toBe(asset.sha256);
      expect(statSync(binary).mode & 0o111).toBe(0o111);
      // Not the pinned bytes: the installed binary stays, and nothing else is left behind.
      await expect(installHerdrBinary(home, { asset, fetchImpl: async () => new Response('#!/bin/sh\necho something else') })).rejects.toThrow(/nothing was installed/);
      expect(readFileSync(binary)).toEqual(bytes);
      expect(readdirSync(join(home, '.local', 'bin'))).toEqual(['herdr']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('is a managed tool on Windows, and a failure keeps its cause (PAN-8131)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-8131-herdr-'));
    try {
      const managed = { home, pathEnv: '', platform: 'win32' as const, arch: 'x64', findOwn: async () => null };
      const specs = { ...MANAGED_TOOLS, herdr: { ...MANAGED_TOOLS.herdr, assets: { 'win32-x64': { ...asset, links: { herdr: 'herdr.exe' } } } } };
      const { binary } = await installHerdrBinary(home, { managed: { ...managed, specs, fetchImpl } });
      expect(binary).toBe(join(home, 'tools', 'bin', 'herdr', 'herdr.exe'));
      expect(await isManagedHerdr(binary, home)).toBe(true);

      const own = join(home, 'own');
      mkdirSync(own);
      writeFileSync(join(own, 'herdr.exe'), '');
      rmSync(join(home, 'tools', 'bin', 'herdr'));
      symlinkSync(own, join(home, 'tools', 'bin', 'herdr'));
      expect(await isManagedHerdr(binary, home)).toBe(false);

      const offline = new TypeError('fetch failed');
      await expect(installHerdrBinary(home, { managed: { ...managed, home: join(home, 'other'), fetchImpl: async () => { throw offline; } } })).rejects.toBe(offline);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('updates with `herdr update` and never --handoff', async () => {
    const exec = vi.fn<HerdrExec>(async () => ok());
    await updateHerdrBinary(LOCAL_HERDR, exec);
    expect(exec).toHaveBeenCalledWith(LOCAL_HERDR, ['update'], expect.any(Object));
  });
});

describe('ensureStableChannel (D4)', () => {
  const stable = parseHerdrStatus(STATUS_RUNNING_JSON);
  const preview = parseHerdrStatus(STATUS_RUNNING_JSON.replace('"channel":"stable"', '"channel":"preview"'));

  it('is unmanaged for a brew binary and runs nothing', async () => {
    const exec = vi.fn<HerdrExec>(async () => ok());
    await expect(ensureStableChannel('/opt/homebrew/bin/herdr', preview, exec, HOME)).resolves.toBe('unmanaged');
    expect(exec).not.toHaveBeenCalled();
  });

  it('leaves a stable installer binary alone', async () => {
    const exec = vi.fn<HerdrExec>(async () => ok());
    await expect(ensureStableChannel(LOCAL_HERDR, stable, exec, HOME)).resolves.toBe('stable');
    expect(exec).not.toHaveBeenCalled();
  });

  it('sets the channel to stable only when it is not stable', async () => {
    const exec = vi.fn<HerdrExec>(async () => ok());
    await expect(ensureStableChannel(LOCAL_HERDR, preview, exec, HOME)).resolves.toBe('changed');
    expect(exec).toHaveBeenCalledWith(LOCAL_HERDR, ['channel', 'set', 'stable']);
  });

  it('asks `channel show` when no status is available', async () => {
    const exec = vi.fn<HerdrExec>(async () => ok('stable\n'));
    await expect(ensureStableChannel(LOCAL_HERDR, null, exec, HOME)).resolves.toBe('stable');
    expect(exec).toHaveBeenCalledWith(LOCAL_HERDR, ['channel', 'show']);
  });
});
