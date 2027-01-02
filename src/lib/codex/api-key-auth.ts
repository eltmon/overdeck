/**
 * The `auth.json` of an agent's own Codex home (PAN-2285, PAN-8322, PAN-8474 D-11).
 *
 * With a ChatGPT sign-in it is a link to the user's `~/.codex/auth.json`, or a copy on Windows. With an
 * OpenAI API key it is a file of its own, because Codex ignores `OPENAI_API_KEY` in the environment.
 * The key goes only into that file: never into the user's file, a log, an error or an argument.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { parseCodexAuthSnapshot, syncCodexAuthCopy } from './auth-sync.js';

/** Writes the key beside `homeAuthPath` and renames it into place: a plain write would go through the link into the user's file. */
function writeApiKeyAuth(homeAuthPath: string, apiKey: string): void {
  const temp = join(dirname(homeAuthPath), `.auth.json.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey })}\n`, { mode: 0o600 });
    renameSync(temp, homeAuthPath);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Codex in this home signs in with an API key. False when there is no file that can be read. */
export function holdsCodexApiKey(authPath: string): boolean {
  try {
    return parseCodexAuthSnapshot(readFileSync(authPath, 'utf8')).mode === 'api-key';
  } catch {
    return false;
  }
}

/** Removes the key file that an earlier launch left. A link belongs to the user's own file and stays. */
function removeApiKeyAuth(homeAuthPath: string): void {
  try {
    if (!lstatSync(homeAuthPath).isSymbolicLink() && holdsCodexApiKey(homeAuthPath)) rmSync(homeAuthPath, { force: true });
  } catch {
    // Not there, or Windows holds it; the next start tries again.
  }
}

/** `apiKey`: this launch signs in with it. Without one the agent shares the user's own sign-in. */
export function seedCodexAuth(homeAuthPath: string, globalAuthPath: string, options: { windows: boolean; apiKey?: string }): void {
  if (options.apiKey) {
    writeApiKeyAuth(homeAuthPath, options.apiKey);
    return;
  }
  removeApiKeyAuth(homeAuthPath);
  if (options.windows) seedCodexAuthCopy(homeAuthPath, globalAuthPath);
  else seedCodexAuthSymlink(homeAuthPath, globalAuthPath);
}

/**
 * Point a per-agent CODEX_HOME/auth.json at the global ~/.codex/auth.json via a
 * symlink so every agent shares one OAuth refresh-token family (PAN-2285).
 *
 * Idempotent and migration-safe:
 *   - global auth.json missing        → do nothing (onboarding prompts, as before)
 *   - home auth.json already the right → nothing
 *     symlink to global
 *   - home auth.json a regular-file    → remove the stale disposable copy and
 *     copy or a wrong symlink            replace it with the symlink (this is the
 *                                        in-place migration for already-deployed
 *                                        homes; removing a per-agent copy loses
 *                                        nothing — the global file is the source
 *                                        of truth)
 *
 * Privacy: a symlink's permissions
 * follow its target (the global file is 0600), so no chmod is needed here.
 */
function seedCodexAuthSymlink(homeAuthPath: string, globalAuthPath: string): void {
  if (!existsSync(globalAuthPath)) return;

  // If the home path is already a symlink pointing at the global file, we're done.
  let currentLink: string | null = null;
  try {
    if (lstatSync(homeAuthPath).isSymbolicLink()) {
      currentLink = readlinkSync(homeAuthPath);
    }
  } catch {
    currentLink = null;
  }
  if (currentLink === globalAuthPath) return;

  // Anything else present at homeAuthPath (a stale copy or a wrong symlink) is a
  // disposable per-agent artifact — remove it so we can install the symlink.
  try {
    if (existsSync(homeAuthPath) || currentLink !== null) {
      unlinkSync(homeAuthPath);
    }
  } catch {
    // If we cannot remove it, fall through: the symlink create below will throw
    // and we swallow it, leaving the existing file in place (no worse than today).
  }

  try {
    symlinkSync(globalAuthPath, homeAuthPath);
  } catch {
    // Best-effort: if the symlink cannot be created (permissions, race), leave the
    // home without auth.json — codex onboarding prompts, which is the safe default.
  }
}

/** Windows: bring the copy in step before Codex starts. Without a global sign-in the copy goes, so a sign-out counts. */
function seedCodexAuthCopy(homeAuthPath: string, globalAuthPath: string): void {
  if (existsSync(globalAuthPath)) {
    syncCodexAuthCopy(homeAuthPath, globalAuthPath);
    return;
  }
  try {
    rmSync(homeAuthPath, { force: true });
  } catch {
    // Windows holds the file; the next start tries again.
  }
}
