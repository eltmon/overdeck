/**
 * PAN-5754: can an isolated Claude Code agent push a project's branch?
 *
 * The sandbox denies `~/.ssh` (keys) and every Unix socket (the ssh agent, D-Bus for libsecret,
 * the `git credential-cache` daemon), and read-denies Overdeck's own credential files. A push then
 * works only through a credential helper that needs none of those: `gh auth git-credential`, or
 * `store` with a readable file. `judgePushCredential` answers for one remote; `pan doctor` warns
 * for each registered project whose agents could not push.
 *
 * PAN-6131: an ssh remote is never a warning. Agents push with `pan task push`, which the dashboard
 * runs on the host with the operator's ssh key, so the key and the agent socket stay out of the
 * sandbox.
 */
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';
import { HOME_SECRET_ENTRIES, OVERDECK_HOME_SECRET_ENTRIES, OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT } from './policy.js';

const execFileAsync = promisify(execFile);

export type PushCredentialVerdict = { usable: true } | { usable: false; reason: string };

export interface PushCredentialPaths {
  home: string;
  overdeckHome: string;
}

function under(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function deniedRoots(paths: PushCredentialPaths): string[] {
  return [
    ...[...OVERDECK_HOME_SECRET_ENTRIES, ...OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT].map((entry) => join(paths.overdeckHome, entry)),
    ...HOME_SECRET_ENTRIES.filter((entry) => !entry.endsWith('*')).map((entry) => join(paths.home, entry)),
  ];
}

function storeFile(helper: string, home: string): string {
  const match = /--file(?:=|\s+)(\S+)/.exec(helper);
  if (!match) return join(home, '.git-credentials');
  const file = match[1]!.replace(/^["']|["']$/g, '');
  return file.startsWith('~/') ? join(home, file.slice(2)) : resolve(home, file);
}

/** Whether one helper works inside the sandbox; null when unknown (never warned about). */
function helperUsable(helper: string, paths: PushCredentialPaths): boolean | null {
  const name = helper.trim();
  if (/\bgh\b.*\bauth\b.*git-credential/.test(name)) return true;
  if (/^(?:!.*\s)?(?:git-credential-)?store\b/.test(name)) {
    const file = storeFile(name, paths.home);
    return !deniedRoots(paths).some((root) => under(file, root));
  }
  if (/(?:^|[\s/-])(cache|libsecret|gnome-keyring)\b/.test(name)) return false;
  return null;
}

/** `helpers` in git's order; an empty value resets the list, as git does. */
export function judgePushCredential(remoteUrl: string, helpers: readonly string[], paths: PushCredentialPaths): PushCredentialVerdict {
  // An ssh remote (or any non-http one) is pushed by `pan task push` on the host (PAN-6131).
  if (!/^https?:\/\//.test(remoteUrl)) return { usable: true };
  let effective: string[] = [];
  for (const helper of helpers) effective = helper.trim() === '' ? [] : [...effective, helper];
  if (effective.length === 0) return { usable: false, reason: 'no credential helper is configured, so a push would prompt for a password' };
  const verdicts = effective.map((helper) => helperUsable(helper, paths));
  if (verdicts.some((verdict) => verdict !== false)) return { usable: true };
  return { usable: false, reason: `every credential helper (${effective.join(', ')}) needs a socket or file the sandbox denies` };
}

async function gitLines(cwd: string, args: string[]): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, timeout: 10_000 });
    return stdout.split('\n').filter((line, index, all) => index < all.length - 1 || line !== '');
  } catch {
    return [];
  }
}

/** The origin URL of `repo` and the credential helpers git would use for it; null without an origin. */
export async function readPushCredential(repo: string): Promise<{ remoteUrl: string; helpers: string[] } | null> {
  const [remoteUrl] = await gitLines(repo, ['remote', 'get-url', '--push', 'origin']);
  if (!remoteUrl) return null;
  const helpers = await gitLines(repo, ['config', '--get-all', 'credential.helper']);
  const origin = /^https?:\/\/[^/]+/.exec(remoteUrl)?.[0];
  const scoped = origin ? await gitLines(repo, ['config', '--get-urlmatch', 'credential.helper', origin]) : [];
  return { remoteUrl, helpers: [...helpers, ...scoped.filter((helper) => !helpers.includes(helper))] };
}

export function defaultPushCredentialPaths(): PushCredentialPaths {
  return { home: homedir(), overdeckHome: getOverdeckHome() };
}
