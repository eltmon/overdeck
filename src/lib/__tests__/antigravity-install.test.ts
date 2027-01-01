/** PAN-8321: Google's program for a Google account, from its release into ~/.local/bin. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installAntigravity, type AntigravityInstallDeps } from '../antigravity-install.js';
import type { ManagedToolAsset } from '../managed-tools/pins.js';

let root: string;
let home: string;
let bin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8321-'));
  home = join(root, 'home');
  bin = join(home, '.local', 'bin');
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const WORKS = '#!/bin/sh\necho 1.6.7\n';

/** A release of Google with one program in it, and what the install needs to take it. */
function release(program = WORKS, name = 'antigravity') {
  const dir = mkdtempSync(join(root, 'pack-'));
  writeFileSync(join(dir, name), program, { mode: 0o755 });
  execFileSync('tar', ['-czf', `${dir}.tar.gz`, '-C', dir, name]);
  const bytes = readFileSync(`${dir}.tar.gz`);
  const asset: ManagedToolAsset = {
    url: 'https://google.invalid/agy.tar.gz', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    archive: 'tar.gz', links: { agy: name },
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(bytes)));
  return { asset, home, platform: 'linux', fetchImpl, findInstalled: async () => null } satisfies AntigravityInstallDeps;
}
const install = (deps: AntigravityInstallDeps, onLine: (line: string) => void = () => {}) => installAntigravity(onLine, deps);

function putAgy(text: string): string {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'agy'), text);
  chmodSync(join(bin, 'agy'), 0o755);
  return join(bin, 'agy');
}

describe('installAntigravity', () => {
  it('puts a checked build in place', async () => {
    const lines: string[] = [];
    const deps = release();
    await expect(install(deps, (line) => lines.push(line))).resolves.toEqual({ binary: join(bin, 'agy') });
    expect(execFileSync(join(bin, 'agy'), ['--version'], { encoding: 'utf8' })).toBe('1.6.7\n');
    expect(statSync(join(bin, 'agy')).mode & 0o777).toBe(0o755);
    expect(readdirSync(bin)).toEqual(['agy']);
    expect(lines).toEqual(['Downloading from Google, 0 MB']);
  });

  it('names the size of the pinned build', async () => {
    const lines: string[] = [];
    const offline = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const deps = { home, platform: 'win32', arch: 'x64', findInstalled: async () => null, fetchImpl: async () => { throw offline; } } as const;
    // The error itself, so that the job waits for a network.
    await expect(install(deps, (line) => lines.push(line))).rejects.toBe(offline);
    expect(lines).toEqual(['Downloading from Google, 114 MB']);
    expect(readdirSync(bin)).toEqual([]);
  });

  it('leaves a working agy alone', async () => {
    const deps = { ...release(), findInstalled: async () => '/opt/google/agy' };
    await expect(install(deps)).resolves.toEqual({ binary: '/opt/google/agy' });
    expect(deps.fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(bin)).toBe(false);
  });

  it('removes the staging after a wrong checksum', async () => {
    const before = putAgy('the agy of before');
    const deps = release();
    await expect(install({ ...deps, asset: { ...deps.asset, sha256: '0'.repeat(64) } })).rejects.toThrow('is not the pinned');
    expect(readdirSync(bin)).toEqual(['agy']);
    expect(readFileSync(before, 'utf8')).toBe('the agy of before');
  });

  it('refuses a build that does not start, and keeps the file of before', async () => {
    const before = putAgy('the agy of before');
    await expect(install(release('#!/bin/sh\nexit 1\n'))).rejects.toThrow('it does not start on this computer');
    expect(readdirSync(bin)).toEqual(['agy']);
    expect(readFileSync(before, 'utf8')).toBe('the agy of before');
  });

  it('replaces a cut-off agy', async () => {
    putAgy('cut off');
    await install(release());
    expect(readFileSync(join(bin, 'agy'), 'utf8')).toBe(WORKS);
  });

  it('says so when Google has no build for the computer', async () => {
    await expect(install({ home, platform: 'freebsd', arch: 'x64', findInstalled: async () => null })).rejects.toThrow('Google has no Antigravity build for freebsd-x64.');
  });

  describe('a file that Defender holds', () => {
    const held = Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    const settled = async (job: Promise<unknown>) => {
      let done = false;
      const answer = job.then((value) => ({ value }), (error: unknown) => ({ error })).finally(() => { done = true; });
      while (!done) {
        await vi.advanceTimersByTimeAsync(500);
        await new Promise((resolve) => setImmediate(resolve));
      }
      return answer;
    };

    it('retries a held file on Windows', async () => {
      const deps = { ...release(WORKS, 'antigravity.exe'), platform: 'win32' as const };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const rename = vi.fn<NonNullable<AntigravityInstallDeps['rename']>>().mockRejectedValueOnce(held).mockRejectedValueOnce(held).mockResolvedValue(undefined);
      expect(await settled(install({ ...deps, rename }))).toEqual({ value: { binary: join(bin, 'agy.exe') } });
      expect(rename).toHaveBeenCalledTimes(3);
      expect(rename.mock.calls[0]).toEqual([expect.stringMatching(/\.agy-[0-9a-f]{12}\/antigravity\.exe$/), join(bin, 'agy.exe')]);
      expect(readdirSync(bin)).toEqual([]);
    });

    it('gives up after ten seconds, and at once on another system', async () => {
      const deps = { ...release(), rename: vi.fn(async () => { throw held; }) };
      await expect(install(deps)).rejects.toBe(held);
      expect(deps.rename).toHaveBeenCalledTimes(1);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect(await settled(install({ ...deps, platform: 'win32' }))).toEqual({ error: held });
      expect(deps.rename).toHaveBeenCalledTimes(1 + 21);
    });
  });
});
