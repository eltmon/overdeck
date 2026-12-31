/** Opens the backend of a setup or a join, and creates what it needs on this computer (PAN-4297 WI-6). */
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { DIR_BACKEND_PREFIX } from './open.js';
import { DirVaultStore } from './store/dir.js';
import { GitVaultStore, gitVaultCloneDir, initGitVault } from './store/git.js';
import { HostedVaultStore, hostedMirrorExists, hostedVaultDir, isHostedBackend } from './store/hosted.js';
import { VaultRefusedError, type VaultStore } from './store/types.js';

const execFileAsync = promisify(execFile);

export interface InitializedBackend {
  store: VaultStore;
  /** False for a git clone that was here before: it shows the vault as of its last fetch. */
  current: boolean;
  /** Removes what this call made on this computer, for a setup or join that fails later. */
  discard(): Promise<void>;
}

const nothingMade = async (): Promise<void> => undefined;

async function initHosted(): Promise<InitializedBackend> {
  const discard = (await hostedMirrorExists()) ? nothingMade : () => rm(hostedVaultDir(), { recursive: true, force: true });
  try {
    const store = await HostedVaultStore.open();
    await store.refresh().catch((error: unknown) => {
      // The caller looks for the header itself.
      if (!(error instanceof VaultRefusedError && error.code === 'vault-gone')) throw error;
    });
    return { store, current: true, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}

async function initGit(url: string, sameAddress: boolean): Promise<InitializedBackend> {
  const cloneDir = gitVaultCloneDir();
  let existing: GitVaultStore;
  try {
    existing = await GitVaultStore.open(cloneDir);
  } catch {
    return { store: await initGitVault(url, cloneDir), current: true, discard: () => rm(cloneDir, { recursive: true, force: true }) };
  }
  if (sameAddress) {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: cloneDir, encoding: 'utf8' });
    if (stdout.trim() !== url) {
      throw new Error(`The vault clone at ${cloneDir} tracks ${stdout.trim()}, not ${url}. Remove it or run pan vault setup with that URL.`);
    }
  }
  return { store: existing, current: false, discard: nothingMade };
}

/**
 * `sameAddress` refuses a git clone that is here already when Git reports another address for it. A setup
 * wants that. A join does not: Git can rewrite an address (url.*.insteadOf), and the key decides there.
 */
export async function openOrInitBackend(url: string, { sameAddress }: { sameAddress: boolean }): Promise<InitializedBackend> {
  if (url.startsWith(DIR_BACKEND_PREFIX)) {
    return { store: await DirVaultStore.open(url.slice(DIR_BACKEND_PREFIX.length)), current: true, discard: nothingMade };
  }
  return isHostedBackend(url) ? initHosted() : initGit(url, sameAddress);
}
