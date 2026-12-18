import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  describeJqState,
  ensureJqInstalled,
  jqAssetFor,
  jqAssetUrl,
  JQ_ASSETS,
  JQ_MISSING_FIX,
  managedJqPath,
  type JqDeps,
} from '../../../../src/lib/prereqs/jq.js';

const GOOD = new TextEncoder().encode('#!/bin/sh\necho jq-1.8.1\n');

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const PINS = {
  'linux-x64': { asset: 'jq-linux-amd64', sha256: sha256(GOOD) },
  'linux-arm64': { asset: 'jq-linux-arm64', sha256: sha256(GOOD) },
  'darwin-x64': { asset: 'jq-macos-amd64', sha256: sha256(GOOD) },
  'darwin-arm64': { asset: 'jq-macos-arm64', sha256: sha256(GOOD) },
} as const;

const dirsToClean: string[] = [];

async function makeBinDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pan-jq-test-'));
  dirsToClean.push(dir);
  return dir;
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

function runVersionOk() {
  return async () => 'jq-1.8.1\n';
}

function deps(binDir: string, extra: Partial<JqDeps> = {}): JqDeps {
  return {
    binDir,
    pathEnv: '',
    platform: 'linux',
    arch: 'x64',
    pins: PINS,
    fetchImpl: fakeFetch(GOOD).impl,
    runVersion: runVersionOk(),
    ...extra,
  };
}

afterEach(async () => {
  while (dirsToClean.length) {
    const dir = dirsToClean.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('ensureJqInstalled (PAN-6656)', () => {
  it('case 1: jq on PATH is present; fetch is never called', async () => {
    const binDir = await makeBinDir();
    const onPathDir = await makeBinDir();
    await writeFile(join(onPathDir, 'jq'), GOOD, { mode: 0o755 });
    const fetch = fakeFetch(GOOD);

    const outcome = await ensureJqInstalled(deps(binDir, { pathEnv: onPathDir, fetchImpl: fetch.impl }));

    expect(outcome.status).toBe('present');
    expect(fetch.urls).toEqual([]);
  });

  it('case 2: a managed jq that answers --version is present when PATH lacks it; fetch is never called', async () => {
    const binDir = await makeBinDir();
    await writeFile(managedJqPath(binDir), GOOD, { mode: 0o755 });
    const fetch = fakeFetch(GOOD);

    const outcome = await ensureJqInstalled(deps(binDir, { pathEnv: '', fetchImpl: fetch.impl }));

    expect(outcome.status).toBe('present');
    expect(fetch.urls).toEqual([]);
  });

  it('case 3: missing on linux-x64 installs the pinned asset with mode 0o755', async () => {
    const binDir = await makeBinDir();
    const fetch = fakeFetch(GOOD);

    const outcome = await ensureJqInstalled(deps(binDir, { platform: 'linux', arch: 'x64', fetchImpl: fetch.impl }));

    expect(outcome.status).toBe('installed');
    expect(fetch.urls).toEqual([jqAssetUrl('jq-linux-amd64')]);
    const target = managedJqPath(binDir);
    expect(new Uint8Array(await readFile(target))).toEqual(GOOD);
    expect((await stat(target)).mode & 0o777).toBe(0o755);
  });

  it('case 4: missing on darwin-arm64 fetches the macos-arm64 asset', async () => {
    const binDir = await makeBinDir();
    const fetch = fakeFetch(GOOD);

    const outcome = await ensureJqInstalled(deps(binDir, { platform: 'darwin', arch: 'arm64', fetchImpl: fetch.impl }));

    expect(outcome.status).toBe('installed');
    expect(fetch.urls).toEqual([jqAssetUrl('jq-macos-arm64')]);
  });

  it('case 5: a sha mismatch is refused, leaving no jq file and no temp file', async () => {
    const binDir = await makeBinDir();
    const tampered = new TextEncoder().encode('not the pinned build');

    const outcome = await ensureJqInstalled(deps(binDir, { fetchImpl: fakeFetch(tampered).impl }));

    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('does not match the pinned');
    const entries = await readdir(binDir).catch(() => []);
    expect(entries).toEqual([]);
  });

  it('case 6: a rejected fetch fails with the download error', async () => {
    const binDir = await makeBinDir();
    const rejecting = (async () => { throw new Error('ECONNRESET'); }) as typeof fetch;

    const outcome = await ensureJqInstalled(deps(binDir, { fetchImpl: rejecting }));

    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('Could not download jq 1.8.1');
  });

  it('case 7: a managed file that cannot run is treated as missing and replaced', async () => {
    const binDir = await makeBinDir();
    await writeFile(managedJqPath(binDir), 'not actually jq', { mode: 0o755 });
    const fetch = fakeFetch(GOOD);
    let calls = 0;
    const runVersion = async (binary: string) => {
      calls += 1;
      if (calls === 1 && binary === managedJqPath(binDir)) throw new Error('not executable');
      return 'jq-1.8.1\n';
    };

    const outcome = await ensureJqInstalled(deps(binDir, { fetchImpl: fetch.impl, runVersion }));

    expect(outcome.status).toBe('installed');
    expect(new Uint8Array(await readFile(managedJqPath(binDir)))).toEqual(GOOD);
  });

  it('case 8: an unsupported architecture reports a package-manager fix', async () => {
    const binDir = await makeBinDir();
    const fetch = fakeFetch(GOOD);

    const outcome = await ensureJqInstalled(deps(binDir, { platform: 'linux', arch: 'ia32', fetchImpl: fetch.impl }));

    expect(outcome.status).toBe('unsupported');
    expect(outcome.fix).toContain('package manager');
    expect(fetch.urls).toEqual([]);
  });

  it('case 9: describeJqState returns the three exact shapes', () => {
    expect(describeJqState({ state: 'on-path', path: '/usr/bin/jq', version: 'jq-1.7' })).toEqual({
      ok: true,
      message: 'installed (jq-1.7)',
    });
    expect(describeJqState({ state: 'on-path', path: '/usr/bin/jq', version: null })).toEqual({
      ok: true,
      message: 'installed',
    });
    expect(describeJqState({ state: 'managed', path: '/home/x/.overdeck/cli-bin/jq', version: 'jq-1.8.1' })).toEqual({
      ok: true,
      message: 'installed (jq-1.8.1) at /home/x/.overdeck/cli-bin/jq; agent launches put this directory on PATH',
    });
    expect(describeJqState({ state: 'missing' })).toEqual({
      ok: false,
      message: 'not found',
      fix: JQ_MISSING_FIX,
    });
  });
});

describe('jqAssetFor', () => {
  it('maps platform-arch to the pinned asset, and returns null for an unknown combination', () => {
    expect(jqAssetFor('linux', 'x64')).toEqual(JQ_ASSETS['linux-x64']);
    expect(jqAssetFor('darwin', 'arm64')).toEqual(JQ_ASSETS['darwin-arm64']);
    expect(jqAssetFor('linux', 'ia32')).toBeNull();
    expect(jqAssetFor('win32', 'x64')).toBeNull();
  });
});
