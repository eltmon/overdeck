/**
 * Downloads one pinned asset and unpacks it, with no `curl` and no shell pipe (PAN-8103). Bytes that do not match
 * the size and sha256 of `pins.ts` never leave the temporary file.
 *
 * On Windows (PAN-8131) the system's own `tar.exe` unpacks a zip, PortableGit unpacks itself, and no program
 * opens a window.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip, createZstdDecompress } from 'node:zlib';

import { RequestTimeLimitError, settleWithin } from '../time-limit.js';
import type { ManagedToolAsset } from './pins.js';

const execFileAsync = promisify(execFile);

/** A download is given up when the server sends nothing for this long; a slow one may take its time. */
const SILENCE_LIMIT_MS = 60_000;
const PORTABLE_GIT_LIMIT_MS = 10 * 60_000;

/** `1.8 GB`, or `199 MB` for a smaller file. */
export function downloadSizeText(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

/** Called at most once for each whole percent of the pinned size. */
export type DownloadProgress = (received: number, total: number) => void;

/** Download `asset` to the new file `file`; throws unless its size and sha256 are the pinned ones. */
async function downloadVerified(
  asset: ManagedToolAsset,
  file: string,
  fetchImpl: typeof fetch,
  onProgress?: DownloadProgress,
): Promise<void> {
  const controller = new AbortController();
  const answered = <T>(work: Promise<T>): Promise<T> =>
    settleWithin(work, SILENCE_LIMIT_MS, () => new RequestTimeLimitError(`The download from ${new URL(asset.url).host}`, SILENCE_LIMIT_MS));
  const handle = await open(file, 'wx', 0o600);
  try {
    const response = await answered(fetchImpl(asset.url, { signal: controller.signal, redirect: 'follow' }));
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} from ${asset.url}`);
    const hash = createHash('sha256');
    const reader = response.body.getReader();
    let bytes = 0;
    let percent = 0;
    for (;;) {
      const { done, value } = await answered(reader.read());
      if (done) break;
      bytes += value.byteLength;
      if (bytes > asset.bytes) break;
      hash.update(value);
      await handle.appendFile(value);
      const reached = Math.floor((bytes / asset.bytes) * 100);
      if (reached > percent) {
        percent = reached;
        onProgress?.(bytes, asset.bytes);
      }
    }
    if (bytes !== asset.bytes) {
      throw new Error(`the download has ${bytes > asset.bytes ? 'more' : 'fewer'} bytes than the pinned ${asset.bytes}; nothing was installed`);
    }
    const actual = hash.digest('hex');
    if (actual !== asset.sha256) throw new Error(`the download's sha256 ${actual} is not the pinned ${asset.sha256}; nothing was installed`);
  } finally {
    controller.abort();
    await handle.close();
  }
}

/** Node unpacks the compression, because the `tar` of a small system knows no zstd. */
async function unpackTar(file: string, dir: string, decompress: Transform): Promise<void> {
  const tar = spawn('tar', ['-xf', '-', '--no-same-owner', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  tar.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-500); });
  const exited = new Promise<void>((resolve, reject) => {
    tar.once('error', reject);
    tar.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${stderr.trim()}`))));
  });
  // tar may stop reading after the last file, so a closed pipe is no failure; its exit code decides.
  const fed = pipeline(createReadStream(file), decompress, tar.stdin).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
  });
  await Promise.all([exited, fed]);
}

async function unpackZip(file: string, dir: string, platform: NodeJS.Platform): Promise<void> {
  if (platform !== 'win32') {
    // Only macOS and Windows assets are zips, and the tar of both reads them.
    await execFileAsync('/usr/bin/tar', ['-xf', file, '-C', dir]);
    return;
  }
  // A relative path: this tar cannot open an absolute one with letters outside the system's code page.
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  await execFileAsync(tar, ['-xf', relative(dir, file)], { cwd: dir, windowsHide: true });
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** Run PortableGit, which unpacks itself and then runs and deletes its `post-install.bat`. */
async function unpackPortableGit(program: string, dir: string): Promise<void> {
  await chmod(program, 0o700);
  // Exactly this order: PortableGit ignores every argument after `-gm2` (no window).
  await execFileAsync(program, [`-o${dir}`, '-y', '-gm2'], { cwd: dirname(program), timeout: PORTABLE_GIT_LIMIT_MS, windowsHide: true });
  for (const inner of ['cmd/git.exe', 'bin/bash.exe', 'usr/bin/msys-2.0.dll']) {
    if (!(await exists(join(dir, inner)))) throw new Error(`Git for Windows was not unpacked completely: ${inner} is missing`);
  }
  if (await exists(join(dir, 'post-install.bat'))) throw new Error('Git for Windows was not set up completely: its post-install.bat did not run');
}

/**
 * Download `asset` to `file` (removed again), check it, and only then create the folder `dir` with
 * its content. A plain binary lands in `dir` under its link name. Throws, and leaves no `dir`, on any failure.
 */
export async function fetchPinned(
  asset: ManagedToolAsset,
  target: { file: string; dir: string },
  fetchImpl: typeof fetch = fetch,
  platform: NodeJS.Platform = process.platform,
  onProgress?: DownloadProgress,
): Promise<void> {
  const { file, dir } = target;
  const program = `${file}.exe`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await downloadVerified(asset, file, fetchImpl, onProgress);
    await mkdir(dir, { recursive: true });
    if (asset.archive === 'none') {
      const binary = join(dir, Object.values(asset.links)[0]!);
      await rename(file, binary);
      await chmod(binary, 0o755);
    } else if (asset.archive === 'zip') {
      await unpackZip(file, dir, platform);
    } else if (asset.archive === '7z-exe') {
      await rename(file, program);
      await unpackPortableGit(program, dir);
    } else {
      await unpackTar(file, dir, asset.archive === 'tar.zst' ? createZstdDecompress() : createGunzip());
    }
    if (asset.sourceOffer) await writeFile(join(dir, 'SOURCE.txt'), asset.sourceOffer);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(file, { force: true });
    // Defender may still hold a program that just ran; what stays behind harms nothing.
    if (asset.archive === '7z-exe') await rm(program, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
