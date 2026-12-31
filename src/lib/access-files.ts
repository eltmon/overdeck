/**
 * PAN-7858: which files can hold a key, a password or a sign-in.
 *
 * A file outside of the home folder and the projects can be opened after a person allowed it
 * (`src/dashboard/server/services/outside-files.ts`). A file named here is never opened that way,
 * neither by a yes for the file nor by an allowed folder. The check is made from the read-deny list
 * of agent isolation, so a copy of a home folder on another disk is covered too, and from names.
 * Reads of a person inside the home folder and the projects do not ask it. The files that a conversation
 * attaches to a chat answer do, wherever they are (`src/dashboard/server/services/chat-answer-files.ts`).
 */
import { basename, dirname, join, sep } from 'node:path';

import { HOME_SECRET_ENTRIES, isOverdeckHomeSecret } from './agent-isolation/policy.js';

/** Names (lower case) of key and secret files. */
export const KEY_FILE_NAMES: readonly RegExp[] = [
  /.\.(pem|key|p12|pfx|jks|keystore|kdbx)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /^(.*[._-])?(secrets?|credentials?|service[._-]?account)([._-].*)?\.(json|ya?ml|toml|ini|txt)$/,
];

/** The sandbox list leaves the first two out on purpose: agents push with them. */
const HOME_ENTRIES: readonly string[] = [
  ...HOME_SECRET_ENTRIES, join('.config', 'gh'), '.git-credentials', '.claude.json',
].map((entry) => entry.toLowerCase());

const SIGN_IN_NAMES = new Set(['auth.json', 'oauth_creds.json', '.envrc', '.env']);

function isAtOrBelow(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);
}

/** Whether `path` is, or is inside, `entry` of `folder`. A trailing `*` matches names by prefix. */
function matchesEntry(path: string, folder: string, entry: string): boolean {
  return entry.endsWith('*') ? path.startsWith(join(folder, entry.slice(0, -1))) : isAtOrBelow(path, join(folder, entry));
}

function ancestors(path: string): string[] {
  const folders: string[] = [];
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    folders.push(folder);
    if (dirname(folder) === folder) return folders;
  }
}

/** Compares in lower case: a disk can ignore the case of names, and a refusal too many costs little. */
export function isAccessFile(realPath: string, { overdeckHomes }: { overdeckHomes: readonly string[] }): boolean {
  const path = realPath.toLowerCase();
  const name = basename(path);
  if (SIGN_IN_NAMES.has(name) || (name.startsWith('.env.') && name !== '.env.example')) return true;
  if (KEY_FILE_NAMES.some((pattern) => pattern.test(name))) return true;
  // The kernel's folders: /proc/self/environ is a regular file for stat.
  if (['/proc', '/sys', '/dev'].some((folder) => isAtOrBelow(path, folder)) && !isAtOrBelow(path, '/dev/shm')) return true;

  const folders = ancestors(path);
  if (folders.some((folder) => HOME_ENTRIES.some((entry) => matchesEntry(path, folder, entry)))) return true;
  return [...overdeckHomes.map((home) => home.toLowerCase()), ...folders.filter((folder) => basename(folder) === '.overdeck')]
    .some((home) => isOverdeckHomeSecret(path, home) || isAtOrBelow(path, join(home, 'gh')));
}
