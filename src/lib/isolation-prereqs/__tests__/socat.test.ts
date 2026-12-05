import { afterEach, describe, expect, it, vi } from 'vitest';
import { lstat, mkdtemp, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ensureSocatInstalled,
  formatSocatInstallOutcome,
  managedSocatPath,
  readSocatVersion,
  resolveManagedSocat,
  sha256Hex,
  socatAssetArch,
  SOCAT_SHA256,
  socatAssetUrl,
  socatPathEntry,
  SOCAT_RELEASE_TAG,
  SOCAT_VERSION,
  verifyManagedSocat,
  type SocatDeps,
} from '../socat.js';

const GOOD = new TextEncoder().encode('#!/bin/sh\necho pretend-static-socat\n');
const PINS = { x86_64: sha256Hex(GOOD), aarch64: 'b'.repeat(64) } as const;

async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'socat-install-test-'));
}

/** A fetch fake that serves `body` and records every URL; no test reaches the network. */
function fakeFetch(body: Uint8Array, status = 200) {
  const urls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(status === 200 ? body : null, { status });
  }) as typeof fetch;
  return { impl, urls };
}

function deps(home: string, fetchImpl: typeof fetch, extra: Partial<SocatDeps> = {}): SocatDeps {
  return { home, platform: 'linux', arch: 'x64', pins: PINS, fetchImpl, ...extra };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('managed socat (PAN-6073)', () => {
  it('installs a missing socat into ~/.overdeck/bin after verifying its checksum', async () => {
    const home = await makeHome();
    const fetch = fakeFetch(GOOD);

    const outcome = await ensureSocatInstalled(deps(home, fetch.impl));

    expect(outcome.status).toBe('installed');
    expect(fetch.urls).toEqual([socatAssetUrl('x86_64')]);
    expect(fetch.urls[0]).toBe(`https://github.com/eltmon/overdeck/releases/download/${SOCAT_RELEASE_TAG}/socat-linux-x86_64`);
    const path = managedSocatPath(home);
    expect(new Uint8Array(await readFile(path))).toEqual(GOOD);
    expect((await stat(path)).mode & 0o777).toBe(0o755);
    expect(await verifyManagedSocat(deps(home, fetch.impl))).toEqual({ state: 'verified', path, sha256: PINS.x86_64 });
    // The PATH entry holds only socat, so prepending it shadows nothing else.
    expect(await readdir(socatPathEntry(home))).toEqual(['socat']);
  });

  it('refuses a download whose checksum does not match: nothing is installed or put on PATH', async () => {
    const home = await makeHome();
    const tampered = new TextEncoder().encode('not the pinned build');
    const outcome = await ensureSocatInstalled(deps(home, fakeFetch(tampered).impl));

    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain(sha256Hex(tampered));
    expect(outcome.message).toContain(PINS.x86_64);
    expect(outcome.message).toContain('nothing was installed');
    const bin = await readdir(socatPathEntry(home)).catch(() => []);
    expect(bin).toEqual([]);
    expect(await resolveManagedSocat(deps(home, fakeFetch(tampered).impl))).toBeNull();
  });

  it('leaves an existing copy that matches the pin alone, without downloading', async () => {
    const home = await makeHome();
    await mkdir(socatPathEntry(home), { recursive: true });
    await writeFile(managedSocatPath(home), GOOD, { mode: 0o755 });
    const before = await stat(managedSocatPath(home));
    const fetch = fakeFetch(GOOD);

    const outcome = await ensureSocatInstalled(deps(home, fetch.impl));

    expect(outcome.status).toBe('present');
    expect(fetch.urls).toEqual([]);
    expect((await stat(managedSocatPath(home))).mtimeMs).toBe(before.mtimeMs);
  });

  it('replaces a copy that does not match the pin with the verified download', async () => {
    const home = await makeHome();
    await mkdir(socatPathEntry(home), { recursive: true });
    await writeFile(managedSocatPath(home), 'an older or altered socat', { mode: 0o755 });

    const outcome = await ensureSocatInstalled(deps(home, fakeFetch(GOOD).impl));

    expect(outcome.status).toBe('replaced');
    expect(new Uint8Array(await readFile(managedSocatPath(home)))).toEqual(GOOD);
  });

  it('keeps a mismatched existing copy when the download is refused too, and never resolves it', async () => {
    const home = await makeHome();
    await mkdir(socatPathEntry(home), { recursive: true });
    await writeFile(managedSocatPath(home), 'altered', { mode: 0o755 });

    const outcome = await ensureSocatInstalled(deps(home, fakeFetch(new TextEncoder().encode('also wrong')).impl));

    expect(outcome.status).toBe('failed');
    expect(await readFile(managedSocatPath(home), 'utf8')).toBe('altered');
    expect(await resolveManagedSocat(deps(home, fakeFetch(GOOD).impl))).toBeNull();
  });

  it('never trusts a symlink at the managed path, and replaces it with a verified regular file', async () => {
    const home = await makeHome();
    const elsewhere = join(home, 'elsewhere-socat');
    await writeFile(elsewhere, GOOD, { mode: 0o755 });
    await mkdir(socatPathEntry(home), { recursive: true });
    await symlink(elsewhere, managedSocatPath(home));

    expect((await verifyManagedSocat(deps(home, fakeFetch(GOOD).impl))).state).toBe('not-a-file');
    expect(await resolveManagedSocat(deps(home, fakeFetch(GOOD).impl))).toBeNull();

    const outcome = await ensureSocatInstalled(deps(home, fakeFetch(GOOD).impl));
    expect(outcome.status).toBe('replaced');
    expect((await lstat(managedSocatPath(home))).isFile()).toBe(true);
    expect(await resolveManagedSocat(deps(home, fakeFetch(GOOD).impl))).toBe(managedSocatPath(home));
  });

  it('refuses a download whose declared size is larger than any socat build, before reading it', async () => {
    const home = await makeHome();
    const huge = (async () => new Response(GOOD, { headers: { 'content-length': String(64 * 1024 * 1024) } })) as typeof fetch;
    const outcome = await ensureSocatInstalled(deps(home, huge));
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('larger than any socat build');
    expect(await readdir(socatPathEntry(home)).catch(() => [])).toEqual([]);
  });

  it('reports an HTTP failure and writes nothing', async () => {
    const home = await makeHome();
    const outcome = await ensureSocatInstalled(deps(home, fakeFetch(GOOD, 404).impl));
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('HTTP 404');
    expect(outcome.fix).toContain('pan sync');
    expect(await readdir(socatPathEntry(home)).catch(() => [])).toEqual([]);
  });

  it('gives up on a download that hangs after 20 seconds', async () => {
    vi.useFakeTimers();
    const home = await makeHome();
    let fetchCalled!: () => void;
    const called = new Promise<void>((resolve) => { fetchCalled = resolve; });
    const hanging = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      fetchCalled();
    })) as typeof fetch;

    const result = ensureSocatInstalled(deps(home, hanging));
    // The installer reads the file system first; advance the clock only once the download started.
    await called;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(await Promise.race([result.then(() => 'settled'), Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await result;

    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('aborted');
  });

  it('does nothing off Linux and reports an architecture without a build', async () => {
    const home = await makeHome();
    const fetch = fakeFetch(GOOD);
    expect((await ensureSocatInstalled(deps(home, fetch.impl, { platform: 'darwin' }))).status).toBe('not-needed');
    expect((await ensureSocatInstalled(deps(home, fetch.impl, { arch: 'riscv64' }))).status).toBe('unsupported');
    expect(fetch.urls).toEqual([]);
    expect(formatSocatInstallOutcome({ status: 'not-needed', message: '' })).toBeNull();
  });

  it('ships a real sha256 pin for every published architecture', () => {
    expect(Object.keys(SOCAT_SHA256).sort()).toEqual(['aarch64', 'x86_64']);
    for (const digest of Object.values(SOCAT_SHA256)) expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(SOCAT_SHA256.x86_64).not.toBe(SOCAT_SHA256.aarch64);
  });

  it('maps Node architectures to release assets', () => {
    expect(socatAssetArch('x64')).toBe('x86_64');
    expect(socatAssetArch('arm64')).toBe('aarch64');
    expect(socatAssetArch('ia32')).toBeNull();
  });
});

describe('the isolated launcher seam (PAN-6073)', () => {
  it('returns ~/.overdeck/bin as the PATH entry and the managed path once it verifies', async () => {
    const home = await makeHome();
    expect(socatPathEntry(home)).toBe(join(home, 'bin', 'isolation'));
    expect(managedSocatPath(home)).toBe(join(socatPathEntry(home), 'socat'));
    expect(socatPathEntry(home)).not.toContain(join(home, 'tmp'));

    expect(await resolveManagedSocat(deps(home, fakeFetch(GOOD).impl))).toBeNull();
    await ensureSocatInstalled(deps(home, fakeFetch(GOOD).impl));
    expect(await resolveManagedSocat(deps(home, fakeFetch(GOOD).impl))).toBe(managedSocatPath(home));
  });

  it('resolves nothing off Linux', async () => {
    const home = await makeHome();
    expect(await resolveManagedSocat(deps(home, fakeFetch(GOOD).impl, { platform: 'darwin' }))).toBeNull();
  });
});

describe('readSocatVersion', () => {
  it('parses the version from socat -V', async () => {
    const runVersion = async () => `socat by Gerhard Rieger and contributors - see www.dest-unreach.org\nsocat version ${SOCAT_VERSION} on Dec  5 2026 11:04:48\n`;
    expect(await readSocatVersion('/x/socat', { runVersion })).toBe(SOCAT_VERSION);
  });

  it('returns null when the binary cannot run', async () => {
    expect(await readSocatVersion('/x/socat', { runVersion: async () => { throw new Error('ENOENT'); } })).toBeNull();
  });
});
