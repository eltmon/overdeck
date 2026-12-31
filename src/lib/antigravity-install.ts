/**
 * Installs `agy`, Google's program for a Google account, with one button (PAN-8321).
 *
 * The pinned release of `managed-tools/pins.ts` comes from Google at that moment and lands at
 * `~/.local/bin/agy`, not in `tools/`: agy replaces its own file when it updates itself, as Herdr
 * does. Google's install script never runs, and PATH, shell profiles and the registry stay as they are.
 */
import { randomBytes } from 'node:crypto';
import { chmod, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { installedHarnessProgram } from './coding-agent-install.js';
import { fetchPinned } from './managed-tools/download.js';
import { HELD_FOLDER } from './managed-tools/install.js';
import { MANAGED_TOOLS, managedToolAsset, type ManagedToolAsset } from './managed-tools/pins.js';
import { programStarts } from './program-starts.js';

export interface AntigravityInstallDeps {
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  asset?: ManagedToolAsset;
  fetchImpl?: typeof fetch;
  /** An agy that is there and starts. */
  findInstalled?: () => Promise<string | null>;
  starts?: (path: string) => Promise<boolean>;
  rename?: (from: string, to: string) => Promise<void>;
}

/** On Windows Defender can hold a program that was just written, so its rename is tried again. */
async function moveIntoPlace(from: string, to: string, platform: NodeJS.Platform, move: (from: string, to: string) => Promise<void>): Promise<void> {
  for (let retries = 0; ; retries += 1) {
    try {
      return await move(from, to);
    } catch (error) {
      const held = platform === 'win32' && HELD_FOLDER.codes.includes((error as NodeJS.ErrnoException).code ?? '');
      if (!held || retries === HELD_FOLDER.retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, HELD_FOLDER.waitMs));
    }
  }
}

/** Answers the path of a working agy; a download error is thrown as it is, so the job waits for a network. */
export async function installAntigravity(
  onLine: (line: string) => void,
  deps: AntigravityInstallDeps = {},
): Promise<{ binary: string }> {
  const found = await (deps.findInstalled ?? (() => installedHarnessProgram('antigravity')))();
  if (found) return { binary: found };

  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const asset = deps.asset ?? managedToolAsset(MANAGED_TOOLS.agy, platform, arch);
  if (!asset) throw new Error(`Google has no Antigravity build for ${platform}-${arch}.`);

  onLine(`Downloading from Google, ${Math.round(asset.bytes / 1_000_000)} MB`);
  const folder = join(deps.home ?? homedir(), '.local', 'bin');
  const binary = join(folder, platform === 'win32' ? 'agy.exe' : 'agy');
  const staging = join(folder, `.agy-${randomBytes(6).toString('hex')}`);
  try {
    await fetchPinned(asset, { file: `${staging}.download`, dir: staging }, deps.fetchImpl, platform);
    const staged = join(staging, asset.links.agy!);
    await chmod(staged, 0o755);
    if (!await (deps.starts ?? programStarts)(staged)) throw new Error('Antigravity was downloaded, but it does not start on this computer.');
    await moveIntoPlace(staged, binary, platform, deps.rename ?? rename);
  } finally {
    // Defender may still hold the file that just ran; what stays behind harms nothing.
    await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
  return { binary };
}
