import { existsSync } from 'fs';
import { dirname, join } from 'path';

export type WorkspacePackageManager = 'bun' | 'npm' | 'pnpm';

/** True when `dir` holds a package.json. A package manager must never run without one:
 * npm walks up to the nearest ancestor with node_modules and writes a lockfile there (PAN-4929). */
export function hasPackageJson(dir: string): boolean {
  return existsSync(join(dir, 'package.json'));
}

interface InstallForms {
  /** The manager's own lock files. */
  lockFiles: string[];
  /** Installs without writing a lock file. It ignores one that exists, so only use it when none does. */
  writesNone: string;
  /** Added to the install of an existing lock file that must stay as it is. */
  keepFlag: string;
}

const INSTALL_FORMS: Record<WorkspacePackageManager, InstallForms> = {
  npm: {
    lockFiles: ['package-lock.json', 'npm-shrinkwrap.json'],
    writesNone: 'npm install --no-package-lock',
    keepFlag: '--no-save',
  },
  pnpm: {
    lockFiles: ['pnpm-lock.yaml'],
    writesNone: 'pnpm install --no-lockfile',
    keepFlag: '--frozen-lockfile',
  },
  bun: {
    lockFiles: ['bun.lock', 'bun.lockb'],
    // Bun turns another manager's lock file into a new bun.lock under every flag.
    writesNone: 'bun install --no-save; code=$?; rm -f bun.lock bun.lockb; exit $code',
    keepFlag: '--frozen-lockfile',
  },
};

/** Overdeck installs a Yarn project with npm. This keeps the versions of yarn.lock and puts the file back. */
const NPM_IN_YARN_PROJECT =
  'before=$(mktemp) && cp yarn.lock "$before" || exit 1; npm install --no-save; code=$?; cat "$before" > yarn.lock; rm -f "$before"; exit $code';

/**
 * The shell command for an install that Overdeck runs in `dir`. PAN-8058: it writes no lock file
 * that was not there before, because an untracked one counts as somebody's uncommitted work at the
 * start gate, in `pan done` and at the merge. Call it directly before the command runs.
 * `keepLockfile` (PAN-7003): an existing lock file may not change either.
 */
export function installCommandFor(
  pkgManager: WorkspacePackageManager,
  dir: string,
  options: { keepLockfile?: boolean } = {},
): string {
  // projects.yaml can hold a manager outside the type.
  const forms = INSTALL_FORMS[pkgManager] as InstallForms | undefined;
  if (forms && !forms.lockFiles.some((name) => existsSync(join(dir, name)))) {
    const command = pkgManager === 'npm' && existsSync(join(dir, 'yarn.lock')) ? NPM_IN_YARN_PROJECT : forms.writesNone;
    // Windows runs installs through cmd.exe, which cannot run a script: there the install stays as below.
    if (process.platform !== 'win32' || !command.includes(';')) return command;
  }
  const keep = options.keepLockfile ? ` ${forms?.keepFlag ?? '--frozen-lockfile'}` : '';
  return `${pkgManager} install${keep}`;
}

const ANY_LOCK_FILE = [...Object.values(INSTALL_FORMS).flatMap((forms) => forms.lockFiles), 'yarn.lock'];

const holdsLockFile = (dir: string): boolean => ANY_LOCK_FILE.some((name) => existsSync(join(dir, name)));

/** True when a folder above `dir`, up to the repository root, holds a lock file. */
function lockFileAbove(dir: string): boolean {
  for (let folder = dir; !existsSync(join(folder, '.git')) && dirname(folder) !== folder;) {
    folder = dirname(folder);
    if (holdsLockFile(folder)) return true;
  }
  return false;
}

/**
 * `command` as a gate runs it in `dir`: a plain install becomes the one that writes no new lock file
 * (PAN-8058). Any other text runs as written, because Overdeck does not rewrite shell text that it
 * cannot read safely. A gate `path` can also sit below a lock file that applies to it (a workspace
 * package): without its own lock file, such a gate runs as written too. Overdeck does not work out
 * which packages a manager counts as members, so a separate package without a lock file below one
 * can still get a new lock file.
 */
export function gateInstallCommand(command: string, dir: string): string {
  const manager = /^(npm|pnpm|bun)\s+(?:install|i)$/.exec(command.trim())?.[1] as WorkspacePackageManager | undefined;
  if (!manager || (!holdsLockFile(dir) && lockFileAbove(dir))) return command;
  return installCommandFor(manager, dir);
}
