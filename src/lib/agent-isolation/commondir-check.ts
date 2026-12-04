/**
 * PAN-5754: a `commondir` file at the top of a repository's shared git dir tells git where that
 * repository's config, hooks and objects live. The isolation launcher creates it holding exactly
 * `.` (the git dir itself) and denies it to the sandbox. Any other `commondir` there (a link, a
 * directory, or other content) is not Overdeck's, so isolated launches are refused until the operator
 * has looked at it, and `pan doctor` reports it.
 */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Why `<commonDir>/commondir` blocks isolated launches, or null when it is missing or exactly `.`. */
export async function commondirProblem(commonDir: string): Promise<string | null> {
  const path = join(commonDir, 'commondir');
  let isFile: boolean;
  try {
    isFile = (await lstat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `${path} cannot be checked: ${(error as Error).message}`;
  }
  if (!isFile) return `${path} is not a regular file`;
  const content = await readFile(path, 'utf8').catch(() => null);
  return content === '.' ? null : `${path} does not hold exactly "." (the placeholder Overdeck creates)`;
}

export function commondirRefusalMessage(problem: string): string {
  return `agent isolation: launch refused: ${problem}. A repository's git dir should have no commondir file, or the one Overdeck creates. Inspect it, then remove it or replace its content with "."; pan doctor reports it too.`;
}
