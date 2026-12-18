/**
 * PAN-6656: the shared jq installer.
 *
 * `pan install`, `pan admin hooks install`, `pan up` and the dashboard's prereq route all need
 * jq, and all of them must stop running `sudo apt-get`/`sudo yum`/`brew install jq` with an
 * inherited terminal that a Herdr-hosted agent has no way to answer. This module is the one
 * place that knows the pinned jq 1.8.1 release assets, how to download and verify one, and how
 * to report what happened, modeled on `../isolation-prereqs/socat.ts`:
 *
 *  - the download is hashed in memory before anything is written;
 *  - bytes are written only when they match the pinned sha256;
 *  - the write lands in an exclusive temporary file in the target directory, which is made
 *    executable and renamed over the target;
 *  - `ensureJqInstalled` never throws.
 *
 * The managed binary goes to `panCliShimDir()` (`<OVERDECK_HOME>/cli-bin`), the directory every
 * local agent and conversation launch already prepends to PATH — never Homebrew's prefix, which
 * an isolated or Herdr-hosted agent's PATH may not include.
 *
 * `scripts/install.sh` keeps its own copy of these pins, because it runs before any Node code
 * exists; `tests/unit/scripts/install-script.test.ts` asserts the two stay equal.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { findExecutableOnPath, panCliShimDir } from '../pan-cli-shim.js';

const execFileAsync = promisify(execFileCb);

export const JQ_VERSION = '1.8.1';

export type JqAssetKey = 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64';

/**
 * sha256 of each jq 1.8.1 release asset at
 * `https://github.com/jqlang/jq/releases/download/jq-1.8.1/<asset>`, identical to the pins in
 * `scripts/install.sh`. Re-checked against the release's `sha256sum.txt` on 2026-12-18.
 */
export const JQ_ASSETS: Readonly<Record<JqAssetKey, { asset: string; sha256: string }>> = {
  'linux-x64': { asset: 'jq-linux-amd64', sha256: '020468de7539ce70ef1bceaf7cde2e8c4f2ca6c3afb84642aabc5c97d9fc2a0d' },
  'linux-arm64': { asset: 'jq-linux-arm64', sha256: '6bc62f25981328edd3cfcfe6fe51b073f2d7e7710d7ef7fcdac28d4e384fc3d4' },
  'darwin-x64': { asset: 'jq-macos-amd64', sha256: 'e80dbe0d2a2597e3c11c404f03337b981d74b4a8504b70586c354b7697a7c27f' },
  'darwin-arm64': { asset: 'jq-macos-arm64', sha256: 'a9fe3ea2f86dfc72f6728417521ec9067b343277152b114f4e98d8cb0e263603' },
};

/** The 60 s timeout leaves plenty of room for a small static binary over a slow link. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** jq's static builds are a few MB; anything far larger is not the asset. */
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;

/** The pinned asset for `platform-arch`, or null when jq 1.8.1 publishes no build for it. */
export function jqAssetFor(
  platform: NodeJS.Platform,
  arch: string,
  pins: Readonly<Record<JqAssetKey, { asset: string; sha256: string }>> = JQ_ASSETS,
): { asset: string; sha256: string } | null {
  const key = `${platform}-${arch}`;
  return (pins as Readonly<Record<string, { asset: string; sha256: string } | undefined>>)[key] ?? null;
}

export function jqAssetUrl(asset: string): string {
  return `https://github.com/jqlang/jq/releases/download/jq-${JQ_VERSION}/${asset}`;
}

/** `<shim dir>/jq`; the shim dir is on PATH for every local agent and conversation launch. */
export function managedJqPath(binDir?: string): string {
  return join(binDir ?? panCliShimDir(), 'jq');
}

export interface JqDeps {
  /** Default `panCliShimDir()`. */
  binDir?: string;
  /** Default `process.env.PATH`. */
  pathEnv?: string;
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default `process.arch`. */
  arch?: string;
  /** Tests only; default `JQ_ASSETS`. */
  pins?: Readonly<Record<JqAssetKey, { asset: string; sha256: string }>>;
  /** Default the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Resolves the stdout of `<binary> --version`. Default `promisify(execFile)` with a 5 s timeout. */
  runVersion?: (binary: string) => Promise<string>;
  /** Passed through to `findExecutableOnPath`, and reused for the managed-path check. */
  isExecutableFile?: (path: string) => boolean;
}

export type JqState =
  | { state: 'on-path'; path: string; version: string | null }
  | { state: 'managed'; path: string; version: string }
  | { state: 'missing' };

function defaultIsExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The absolute path, with a leading home-directory prefix replaced by `~`. */
function displayPath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** The first line of `<binary> --version`'s stdout, trimmed; null when the run throws. */
async function readJqVersion(binary: string, deps: Pick<JqDeps, 'runVersion'> = {}): Promise<string | null> {
  const run = deps.runVersion ?? (async (file: string) => (await execFileAsync(file, ['--version'], { timeout: 5_000 })).stdout);
  try {
    const first = (await run(binary)).split('\n')[0]?.trim();
    return first ? first : null;
  } catch {
    return null;
  }
}

/** What jq is available: on PATH, a managed install that still runs, or missing. Reads the file system; runs `--version`. */
export async function probeJq(deps: JqDeps = {}): Promise<JqState> {
  const isExecutableFile = deps.isExecutableFile ?? defaultIsExecutableFile;
  const onPath = findExecutableOnPath('jq', deps.pathEnv ?? process.env.PATH, { isExecutableFile });
  if (onPath) return { state: 'on-path', path: onPath, version: await readJqVersion(onPath, deps) };

  const managedPath = managedJqPath(deps.binDir);
  if (isExecutableFile(managedPath)) {
    const version = await readJqVersion(managedPath, deps);
    if (version) return { state: 'managed', path: managedPath, version };
  }
  return { state: 'missing' };
}

export function jqAvailable(state: JqState): boolean {
  return state.state !== 'missing';
}

export type JqInstallStatus = 'present' | 'installed' | 'failed' | 'unsupported';

export interface JqInstallOutcome {
  status: JqInstallStatus;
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
    if (declared > MAX_DOWNLOAD_BYTES) throw new Error(`download is ${declared} bytes, larger than any jq build`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new Error(`download is ${bytes.byteLength} bytes, larger than any jq build`);
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Install jq when none is available. An existing jq on PATH, or a working managed jq, is left
 * alone. Otherwise the pinned jq 1.8.1 asset for the platform and architecture is downloaded and
 * hashed in memory; only bytes that match the pin are written. Never runs sudo, Homebrew or a
 * package manager, and never throws.
 */
export async function ensureJqInstalled(deps: JqDeps = {}): Promise<JqInstallOutcome> {
  try {
    const before = await probeJq(deps);
    if (before.state !== 'missing') {
      return {
        status: 'present',
        message: `jq already installed (${before.version ?? 'version unknown'}) at ${displayPath(before.path)}`,
      };
    }

    const platform = deps.platform ?? process.platform;
    const arch = deps.arch ?? process.arch;
    const pin = jqAssetFor(platform, arch, deps.pins ?? JQ_ASSETS);
    if (!pin) {
      const fix =
        platform === 'darwin'
          ? 'brew install jq'
          : platform === 'linux'
            ? 'Install jq with your package manager, for example: sudo apt install jq'
            : 'Install jq from https://jqlang.org/download';
      return { status: 'unsupported', message: `No jq ${JQ_VERSION} build for ${platform}-${arch}`, fix };
    }

    const url = jqAssetUrl(pin.asset);
    let bytes: Uint8Array;
    try {
      bytes = await download(url, deps.fetchImpl ?? fetch);
    } catch (error) {
      return {
        status: 'failed',
        message: `Could not download jq ${JQ_VERSION} from ${url}: ${error instanceof Error ? error.message : String(error)}`,
        fix: 'Check network access to github.com, then run pan install again',
      };
    }

    const actual = sha256Hex(bytes);
    if (actual !== pin.sha256) {
      return {
        status: 'failed',
        message: `Refused jq ${JQ_VERSION}: the download's sha256 ${actual} does not match the pinned ${pin.sha256}; nothing was installed`,
        fix: 'Run pan install again; if it repeats, report it',
      };
    }

    const binDir = deps.binDir ?? panCliShimDir();
    const target = managedJqPath(binDir);
    await mkdir(binDir, { recursive: true, mode: 0o755 });
    const temp = join(binDir, `.jq.download-${process.pid}-${randomBytes(6).toString('hex')}`);
    let created = false;
    try {
      await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
      created = true;
      await chmod(temp, 0o755);
      await rename(temp, target);
    } catch (error) {
      if (created) await unlink(temp).catch(() => undefined);
      throw error;
    }

    const version = await readJqVersion(target, deps);
    if (!version?.startsWith(`jq-${JQ_VERSION}`)) {
      return {
        status: 'failed',
        message: `Installed ${displayPath(target)}, but it did not run (${version ?? 'no output'})`,
        fix: 'Install jq from https://jqlang.org/download',
      };
    }

    return {
      status: 'installed',
      message: `Installed jq ${JQ_VERSION} to ${displayPath(target)} (checksum verified); agent launches put this directory on PATH`,
    };
  } catch (error) {
    return {
      status: 'failed',
      message: `jq install failed: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Run pan install again',
    };
  }
}

export function jqUsable(outcome: JqInstallOutcome): boolean {
  return outcome.status === 'present' || outcome.status === 'installed';
}

/** One spinner line for `pan install`. */
export function formatJqInstallOutcome(o: JqInstallOutcome): { level: 'succeed' | 'info' | 'warn'; text: string } {
  const level = o.status === 'present' ? 'info' : o.status === 'installed' ? 'succeed' : 'warn';
  return { level, text: o.fix ? `${o.message} — ${o.fix}` : o.message };
}

export const JQ_MISSING_FIX = 'Run pan install (it installs jq)';

/** The `pan install` prerequisite line and the `pan doctor` row for a `JqState`; the same wording for both. */
export function describeJqState(state: JqState): { ok: boolean; message: string; fix?: string } {
  switch (state.state) {
    case 'on-path':
      return { ok: true, message: state.version ? `installed (${state.version})` : 'installed' };
    case 'managed':
      return {
        ok: true,
        message: `installed (${state.version}) at ${displayPath(state.path)}; agent launches put this directory on PATH`,
      };
    case 'missing':
      return { ok: false, message: 'not found', fix: JQ_MISSING_FIX };
  }
}
