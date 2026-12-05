/**
 * PAN-6073: the managed `socat` that Claude Code's Linux sandbox needs for its network bridge
 * under agent isolation (PAN-5754).
 *
 * `pan install` and `pan sync` download a static build that Overdeck's own CI published
 * (`.github/workflows/socat-build.yml`, release `socat-v<SOCAT_VERSION>`) into
 * `~/.overdeck/bin/isolation/socat`. No sudo is needed. The bytes must match the sha256 pinned
 * below before anything is written, so a mismatch installs nothing. `~/.overdeck/bin` is
 * read-only to isolated agents, so a sandboxed agent cannot replace the binary; never move it
 * under `~/.overdeck/tmp`, which they can write.
 *
 * Nothing records the install: the pinned sha256 is the record, and `verifyManagedSocat`
 * derives the state from the file every time.
 *
 * The seam for the isolated launcher: call `resolveManagedSocat()` first; only when it returns a
 * path (the file is a regular file matching the pin), PREPEND `socatPathEntry()` to the isolated
 * launch's PATH. socat runs outside the sandbox, and isolated agents can write some directories
 * that are often on PATH (pnpm and yarn bin dirs), so the managed directory must come first. It
 * holds only `socat`, so prepending it shadows nothing else.
 */
import { createHash } from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';

const execFileAsync = promisify(execFileCb);

export const SOCAT_VERSION = '1.8.1.3';
export const SOCAT_RELEASE_TAG = `socat-v${SOCAT_VERSION}`;

export type SocatArch = 'x86_64' | 'aarch64';

/**
 * sha256 of each asset of release `SOCAT_RELEASE_TAG`, as socat-build.yml published it at
 * b70111df023ae1b4e0e99d96de8d70957feabd04 (run 47515588782). Both match the release's
 * SHA256SUMS and pass `gh attestation verify --signer-workflow
 * eltmon/overdeck/.github/workflows/socat-build.yml --source-digest b70111df…`.
 */
export const SOCAT_SHA256: Readonly<Record<SocatArch, string>> = {
  x86_64: '15f79af48a37ece9e039fa6f4b7aa58cd48470fd21b79c64db034d3cea462e81',
  aarch64: '849b787bde2cab428a90b421208159061e09359728da22e46215035c20413914',
};

/**
 * The dashboard's own `pan sync` callers (OVERDECK_HERDR_SYNC_LIGHT) kill it after 30 s or more.
 * The step still runs there on purpose: that automatic sync is how an existing machine gets the
 * managed socat. 20 s is ample for a 0.6 MB file and leaves the rest of the sync its time; a kill
 * mid-install leaves the previous file in place, because only a verified copy is renamed over it.
 */
const DOWNLOAD_TIMEOUT_MS = 20_000;
/** The static builds are about 0.6 MB; anything far larger is not the asset. */
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;

/** The release asset architecture for a Node `process.arch`, or null when none is published. */
export function socatAssetArch(arch: string = process.arch): SocatArch | null {
  if (arch === 'x64') return 'x86_64';
  if (arch === 'arm64') return 'aarch64';
  return null;
}

export function socatAssetUrl(arch: SocatArch): string {
  return `https://github.com/eltmon/overdeck/releases/download/${SOCAT_RELEASE_TAG}/socat-linux-${arch}`;
}

/**
 * `~/.overdeck/bin/isolation`: a directory that holds only the managed socat, so it can be
 * prepended to the isolated launch's PATH without shadowing anything else.
 */
export function socatPathEntry(home: string = getOverdeckHome()): string {
  return join(home, 'bin', 'isolation');
}

/** `~/.overdeck/bin/isolation/socat`. */
export function managedSocatPath(home: string = getOverdeckHome()): string {
  return join(socatPathEntry(home), 'socat');
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface SocatDeps {
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** The pinned digests; tests inject their own. */
  pins?: Readonly<Record<SocatArch, string>>;
  fetchImpl?: typeof fetch;
  /** Runs `<binary> -V`; resolves stdout. */
  runVersion?: (binary: string) => Promise<string>;
}

export type ManagedSocatState =
  | { state: 'not-needed'; platform: NodeJS.Platform }
  | { state: 'unsupported-arch'; arch: string }
  | { state: 'missing'; path: string; expected: string }
  /** Something other than a regular file (a symlink, a directory) is at the path. */
  | { state: 'not-a-file'; path: string; expected: string }
  | { state: 'mismatch'; path: string; expected: string; actual: string }
  | { state: 'verified'; path: string; sha256: string };

/** What is at `~/.overdeck/bin/isolation/socat` compared with the pin. Reads the file; runs nothing. */
export async function verifyManagedSocat(deps: SocatDeps = {}): Promise<ManagedSocatState> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return { state: 'not-needed', platform };
  const rawArch = deps.arch ?? process.arch;
  const arch = socatAssetArch(rawArch);
  if (!arch) return { state: 'unsupported-arch', arch: rawArch };
  const path = managedSocatPath(deps.home);
  const expected = (deps.pins ?? SOCAT_SHA256)[arch];
  try {
    if (!(await lstat(path)).isFile()) return { state: 'not-a-file', path, expected };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing', path, expected };
    throw error;
  }
  const bytes = await readFile(path);
  const actual = sha256Hex(bytes);
  return actual === expected ? { state: 'verified', path, sha256: actual } : { state: 'mismatch', path, expected, actual };
}

/** The managed socat's path when it matches the pin, else null. The isolated launcher's seam. */
export async function resolveManagedSocat(deps: SocatDeps = {}): Promise<string | null> {
  const verdict = await verifyManagedSocat(deps).catch(() => null);
  return verdict?.state === 'verified' ? verdict.path : null;
}

export type SocatInstallStatus = 'not-needed' | 'present' | 'installed' | 'replaced' | 'failed' | 'unsupported';

export interface SocatInstallOutcome {
  status: SocatInstallStatus;
  message: string;
  fix?: string;
}

async function download(url: string, fetchImpl: typeof fetch): Promise<Uint8Array> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? '');
    if (declared > MAX_DOWNLOAD_BYTES) throw new Error(`download is ${declared} bytes, larger than any socat build`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new Error(`download is ${bytes.byteLength} bytes, larger than any socat build`);
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Install or repair `~/.overdeck/bin/isolation/socat`. A copy that matches the pin is left alone.
 * Otherwise the asset is downloaded and hashed in memory; only bytes that match the pin are
 * written, to a non-executable temporary file in the same directory, then made executable and
 * renamed over the target. Never throws.
 */
export async function ensureSocatInstalled(deps: SocatDeps = {}): Promise<SocatInstallOutcome> {
  try {
    const before = await verifyManagedSocat(deps);
    switch (before.state) {
      case 'not-needed':
        return { status: 'not-needed', message: `socat is not needed on ${before.platform}` };
      case 'unsupported-arch':
        return {
          status: 'unsupported',
          message: `No Overdeck socat build for ${before.arch}; agent isolation needs socat on PATH`,
          fix: "Install socat with your distribution's package manager",
        };
      case 'verified':
        return { status: 'present', message: `socat ${SOCAT_VERSION} already installed (checksum verified)` };
      case 'missing':
      case 'mismatch':
      case 'not-a-file':
        break;
    }

    const arch = socatAssetArch(deps.arch ?? process.arch) as SocatArch;
    const url = socatAssetUrl(arch);
    let bytes: Uint8Array;
    try {
      bytes = await download(url, deps.fetchImpl ?? fetch);
    } catch (error) {
      return {
        status: 'failed',
        message: `Could not download socat ${SOCAT_VERSION} from ${url}: ${error instanceof Error ? error.message : String(error)}`,
        fix: 'Check network access to github.com, then run pan sync',
      };
    }
    const actual = sha256Hex(bytes);
    if (actual !== before.expected) {
      return {
        status: 'failed',
        message: `Refused socat ${SOCAT_VERSION}: the download's sha256 ${actual} does not match the pinned ${before.expected}; nothing was installed`,
        fix: 'Run pan sync again; if it repeats, report it, because the published asset differs from the one Overdeck pins',
      };
    }

    const dir = socatPathEntry(deps.home);
    await mkdir(dir, { recursive: true, mode: 0o755 });
    // A fresh name, created exclusively: never write through a file or link someone placed here.
    const temp = join(dir, `.socat.download-${process.pid}-${randomBytes(6).toString('hex')}`);
    let created = false;
    try {
      await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
      created = true;
      await chmod(temp, 0o755);
      await rename(temp, before.path);
    } catch (error) {
      if (created) await unlink(temp).catch(() => undefined);
      throw error;
    }
    return before.state === 'missing'
      ? { status: 'installed', message: `Installed socat ${SOCAT_VERSION} to ~/.overdeck/bin/isolation/socat (checksum verified)` }
      : { status: 'replaced', message: `Replaced ~/.overdeck/bin/isolation/socat with the pinned socat ${SOCAT_VERSION} (the old one ${before.state === 'not-a-file' ? 'was not a regular file' : 'did not match its checksum'})` };
  } catch (error) {
    return {
      status: 'failed',
      message: `socat install failed: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Run pan sync again',
    };
  }
}

/** One spinner line for `pan install` and `pan sync`; null when there is nothing to say. */
export function formatSocatInstallOutcome(
  outcome: SocatInstallOutcome,
): { level: 'succeed' | 'info' | 'warn'; text: string } | null {
  switch (outcome.status) {
    case 'not-needed':
      return null;
    case 'present':
      return { level: 'info', text: outcome.message };
    case 'installed':
    case 'replaced':
      return { level: 'succeed', text: outcome.message };
    case 'failed':
    case 'unsupported':
      return { level: 'warn', text: outcome.fix ? `${outcome.message} — ${outcome.fix}` : outcome.message };
  }
}

/** `socat -V` → `"1.8.1.3"`; null when the binary cannot answer. */
export async function readSocatVersion(binary: string, deps: Pick<SocatDeps, 'runVersion'> = {}): Promise<string | null> {
  const run = deps.runVersion ?? (async (file: string) => (await execFileAsync(file, ['-V'], { timeout: 5_000 })).stdout);
  try {
    return /socat version (\d+(?:\.\d+)+)/.exec(await run(binary))?.[1] ?? null;
  } catch {
    return null;
  }
}
