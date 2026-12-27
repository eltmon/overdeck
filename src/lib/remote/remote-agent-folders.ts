/**
 * Which agent folders have a `remote-state.json` (PAN-7379). A list looks only into new folders and those with a note
 * (`agent-state-changes.ts`); the full look of the dashboard finds a file that appeared without one.
 *
 * The first look into thousands of folders held the main thread for too long (PAN-7188). A long-running process therefore
 * calls `primeRemoteAgentFolders()` before anyone lists. A list without it looks into every folder itself, so it is
 * complete either way.
 */
import { existsSync, readdirSync, statSync } from 'fs';
import { access, readdir, stat } from 'fs/promises';
import { join } from 'path';

import { createAgentStateChangeReader } from '../agents/agent-state-changes.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { getOverdeckHome } from '../paths.js';

/** How many folders an asynchronous look asks about at a time. Without a limit the answers hold the main thread. */
const LOOKS_AT_A_TIME = 16;

/** At each call, so that the files lie in the same home as the notes about them (PAN-7379). */
const agentsDir = (): string => join(getOverdeckHome(), 'agents');

export function getRemoteAgentStateFile(agentId: string): string {
  return join(agentsDir(), agentId, 'remote-state.json');
}

interface RemoteFolders { dir: string; mtimeMs: number; looked: Set<string>; remote: Set<string> }

let remoteFolders: RemoteFolders | null = null;
let readChanges = createAgentStateChangeReader();
/** Folders that the full look found different; the next list looks into them itself, so that a late answer decides nothing. */
const differentFolders = new Set<string>();

/** Test seam. */
export function _resetRemoteAgentFoldersForTests(): void {
  remoteFolders = null;
  differentFolders.clear();
  readChanges = createAgentStateChangeReader();
}

const hasRemoteStateFile = (name: string): Promise<boolean> =>
  access(getRemoteAgentStateFile(name)).then(() => true, () => false);

/**
 * The first look, asynchronous. A list that runs meanwhile looks for itself, and then its set stays. Never rejects:
 * without an agents folder that can be read nothing is kept.
 */
export async function primeRemoteAgentFolders(): Promise<void> {
  const dir = agentsDir();
  if (remoteFolders?.dir === dir) return;
  readChanges(); // From here on the next list is told what was written.
  try {
    // Before the names, so that a folder made in between changes the time and the next list reads the names again.
    const { mtimeMs } = await stat(dir);
    const names = await readdir(dir);
    const remote = new Set<string>();
    await withConcurrencyLimit(names.map((name) => async (): Promise<void> => {
      if (await hasRemoteStateFile(name)) remote.add(name);
    }), LOOKS_AT_A_TIME);
    if (remoteFolders?.dir !== dir) remoteFolders = { dir, mtimeMs, looked: new Set(names), remote };
  } catch { /* the next list looks for itself */ }
}

export function foldersWithRemoteState(): string[] {
  const dir = agentsDir();
  const noted = readChanges();
  const info = statSync(dir, { throwIfNoEntry: false });
  if (!info) {
    remoteFolders = null;
    return [];
  }
  // The notes were replaced: what was written around that is not known. The kept set stays, and all folders are looked at
  // again asynchronously.
  const replaced = noted === 'all' && remoteFolders?.dir === dir;
  if (remoteFolders?.dir !== dir) remoteFolders = { dir, mtimeMs: NaN, looked: new Set(), remote: new Set() };
  const folders = remoteFolders;
  if (replaced) folders.mtimeMs = NaN;
  const look = new Set([...(noted === 'all' ? [] : noted), ...differentFolders]);
  differentFolders.clear();
  if (folders.mtimeMs !== info.mtimeMs) {
    const names = new Set(readdirSync(dir));
    for (const name of names) if (!folders.looked.has(name)) look.add(name);
    for (const name of folders.remote) if (!names.has(name)) folders.remote.delete(name);
    folders.looked = names;
    folders.mtimeMs = info.mtimeMs;
  }
  for (const name of look) {
    if (existsSync(getRemoteAgentStateFile(name))) folders.remote.add(name);
    else folders.remote.delete(name);
  }
  if (replaced) void recheckRemoteStateFiles([...folders.looked]);
  return [...folders.remote];
}

/** The agents that have a `remote-state.json`, running or not. For readers that would otherwise open it for every agent there ever was. */
export function agentsWithRemoteState(): ReadonlySet<string> {
  return new Set(foldersWithRemoteState());
}

/** For the full look: finds a remote state file that appeared or went away without a note. */
export async function recheckRemoteStateFiles(names: readonly string[]): Promise<void> {
  await withConcurrencyLimit(names.map((name) => async (): Promise<void> => {
    const exists = await hasRemoteStateFile(name);
    if (remoteFolders && exists !== remoteFolders.remote.has(name)) differentFolders.add(name);
  }), LOOKS_AT_A_TIME);
}
