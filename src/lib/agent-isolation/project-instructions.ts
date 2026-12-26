/**
 * PAN-6284: the project's `CLAUDE.md` files for an isolated launch, which loads no project settings
 * source and so no project `CLAUDE.md`. Overdeck copies their text into the agent's isolation
 * directory and the launcher appends that copy to the system prompt.
 *
 * Overdeck reads them outside the sandbox, from a directory an agent can write, so a file counts only
 * when its real location is inside the repository: a `CLAUDE.md` that links to a file elsewhere is
 * skipped. The location is taken from the open file, so a path swapped after the check changes nothing.
 * `@path` imports are not expanded; the agent can read those files itself.
 */
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isWithin } from '../projects/path-containment.js';
import { writeAtomic } from './claude-settings.js';

/** A larger file is skipped with a warning. */
export const PROJECT_INSTRUCTIONS_MAX_BYTES = 256 * 1024;

const INSTRUCTION_FILES: readonly string[] = ['CLAUDE.md', join('.claude', 'CLAUDE.md')];

/** The repository's top directory down to `cwd`; `cwd` alone outside a repository. */
async function instructionDirs(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.unshift(dir);
    if (await lstat(join(dir, '.git')).then(() => true, () => false)) return dirs;
    if (dirname(dir) === dir) return [cwd];
  }
}

/** The text of `path`, or null when it is missing, leaves `root`, is no regular file or is too large. */
async function readInside(root: string, path: string): Promise<string | null> {
  const real = await realpath(path).catch(() => null);
  if (real === null) return null;
  const skip = (reason: string): null => {
    console.warn(`[agent-isolation] project instructions ${path} skipped: ${reason}`);
    return null;
  };
  if (!isWithin(root, real)) return skip('it links outside the repository');
  // O_NONBLOCK: opening a FIFO returns at once, and it is then refused as no regular file.
  const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (handle === null) return skip('it cannot be read');
  try {
    // The kernel's own name for the open file; macOS has no /proc, so its path is resolved again.
    const location = await (process.platform === 'linux' ? readlink(`/proc/self/fd/${handle.fd}`) : realpath(real)).catch(() => null);
    if (location !== real) return skip('it moved while it was read');
    const info = await handle.stat();
    if (!info.isFile()) return skip('it is not a regular file');
    if (info.size > PROJECT_INSTRUCTIONS_MAX_BYTES) return skip(`it is larger than ${PROJECT_INSTRUCTIONS_MAX_BYTES} bytes`);
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/** Write `<ownerDir>/project-instructions.md` and return its path, or undefined when the project has none. */
export async function writeProjectInstructions(cwd: string, ownerDir: string): Promise<string | undefined> {
  const dirs = await instructionDirs(await realpath(cwd).catch(() => cwd));
  const sections: string[] = [];
  for (const path of dirs.flatMap((dir) => INSTRUCTION_FILES.map((name) => join(dir, name)))) {
    const text = await readInside(dirs[0]!, path);
    if (text?.trim()) sections.push(`Contents of ${path} (project instructions, checked into the codebase):\n\n${text.trim()}`);
  }
  if (sections.length === 0) return undefined;
  const file = join(ownerDir, 'project-instructions.md');
  await writeAtomic(file, `${sections.join('\n\n')}\n`);
  return file;
}
