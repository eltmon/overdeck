/**
 * How a pinned file is unpacked. Windows (PAN-8131): the programs are stand-ins, so this runs on Linux.
 * tar.zst and progress (PAN-8471).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Done = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
const program = vi.hoisted(() => ({ run: vi.fn<(file: string, args: string[], options: Record<string, unknown>) => void>() }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (file: string, args: string[], ...rest: [Record<string, unknown>, Done] | [Done]) => {
    const done = rest.at(-1) as Done;
    const options = rest.length === 2 ? rest[0] : {};
    try {
      program.run(file, args, options);
      done(null, { stdout: '', stderr: '' });
    } catch (error) {
      done(error as Error);
    }
  },
}));

import { fetchPinned } from '../../../../src/lib/managed-tools/download.js';
import { MANAGED_TOOLS, type ManagedToolAsset } from '../../../../src/lib/managed-tools/pins.js';

const BYTES = Buffer.from('a pinned file');
const pinned = (tool: 'node' | 'git'): ManagedToolAsset => ({
  ...MANAGED_TOOLS[tool].assets['win32-x64']!, bytes: BYTES.length, sha256: createHash('sha256').update(BYTES).digest('hex'),
});
const fetchImpl: typeof fetch = async () => new Response(new Uint8Array(BYTES));

let root: string;
let file: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8131-'));
  file = join(root, 'tools', 'tmp', 'tool-1');
  dir = join(root, 'tools', 'tool', '.1');
  program.run.mockReset();
  vi.stubEnv('SystemRoot', '/windows');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const unpackGit = (files: string[]) => program.run.mockImplementation(() => {
  for (const inner of files) {
    mkdirSync(dirname(join(dir, inner)), { recursive: true });
    writeFileSync(join(dir, inner), '');
  }
});
const COMPLETE = ['cmd/git.exe', 'bin/bash.exe', 'usr/bin/msys-2.0.dll', 'LICENSE.txt'];

describe('fetchPinned on Windows', () => {
  it("unpacks a zip with the system's tar, in the folder, by a relative path", async () => {
    await fetchPinned(pinned('node'), { file, dir }, fetchImpl, 'win32');
    expect(program.run.mock.calls).toEqual([
      [join('/windows', 'System32', 'tar.exe'), ['-xf', join('..', '..', 'tmp', 'tool-1')], { cwd: dir, windowsHide: true }],
    ]);
    expect(existsSync(join(dir, 'SOURCE.txt'))).toBe(false);
    expect(readdirSync(dirname(file))).toEqual([]);
  });

  it('runs PortableGit with the folder first and -gm2 last, and adds the offer of its source', async () => {
    unpackGit(COMPLETE);
    await fetchPinned(pinned('git'), { file, dir }, fetchImpl, 'win32');
    expect(program.run.mock.calls).toEqual([
      [`${file}.exe`, [`-o${dir}`, '-y', '-gm2'], { cwd: dirname(file), timeout: 600_000, windowsHide: true }],
    ]);
    expect(readFileSync(join(dir, 'SOURCE.txt'), 'utf8')).toBe(MANAGED_TOOLS.git.assets['win32-x64']!.sourceOffer);
    expect(existsSync(join(dir, 'LICENSE.txt'))).toBe(true);
    expect(readdirSync(dirname(file))).toEqual([]);
  });

  it.each(COMPLETE.slice(0, 3))('refuses a Git without %s', async (missing) => {
    unpackGit(COMPLETE.filter((inner) => inner !== missing));
    await expect(fetchPinned(pinned('git'), { file, dir }, fetchImpl, 'win32')).rejects.toThrow(`${missing} is missing`);
    expect(existsSync(dir)).toBe(false);
  });

  it('refuses a Git that did not finish its set-up', async () => {
    unpackGit([...COMPLETE, 'post-install.bat']);
    await expect(fetchPinned(pinned('git'), { file, dir }, fetchImpl, 'win32')).rejects.toThrow('post-install.bat did not run');
    expect(existsSync(dir)).toBe(false);
  });

  it('leaves the zips of macOS to its own tar', async () => {
    await fetchPinned(pinned('node'), { file, dir }, fetchImpl, 'darwin');
    expect(program.run.mock.calls[0]!.slice(0, 2)).toEqual(['/usr/bin/tar', ['-xf', file, '-C', dir]]);
  });
});

describe('fetchPinned', () => {
  const pin = (bytes: Buffer, over: Partial<ManagedToolAsset>): ManagedToolAsset => ({
    url: 'https://tools.invalid/tool', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    archive: 'none', links: { tool: 'tool' }, ...over,
  });

  it('unpacks a tar.zst', async () => {
    const source = join(root, 'source');
    mkdirSync(join(source, 'bin'), { recursive: true });
    writeFileSync(join(source, 'bin', 'ollama'), 'the program');
    const packed = zstdCompressSync(execFileSync('tar', ['-cf', '-', '-C', source, '.']));
    await fetchPinned(pin(packed, { archive: 'tar.zst' }), { file, dir }, async () => new Response(new Uint8Array(packed)), 'linux');
    expect(readFileSync(join(dir, 'bin', 'ollama'), 'utf8')).toBe('the program');
    expect(readdirSync(dirname(file))).toEqual([]);
  });

  it('leaves no folder of a tar.zst that is broken', async () => {
    const broken = Buffer.from('no archive');
    const work = fetchPinned(pin(broken, { archive: 'tar.zst' }), { file, dir }, async () => new Response(new Uint8Array(broken)), 'linux');
    await expect(work).rejects.toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it('reports progress by whole percent', async () => {
    const bytes = Buffer.alloc(1_000, 1);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // 0.4 %, 0.8 %, 1.2 %, 1.4 %, 50 %, 100 %
        let from = 0;
        for (const to of [4, 8, 12, 14, 500, 1_000]) {
          controller.enqueue(new Uint8Array(bytes.subarray(from, to)));
          from = to;
        }
        controller.close();
      },
    });
    const onProgress = vi.fn();
    await fetchPinned(pin(bytes, {}), { file, dir }, async () => new Response(body), 'linux', onProgress);
    expect(onProgress.mock.calls).toEqual([[12, 1_000], [500, 1_000], [1_000, 1_000]]);
  });
});
