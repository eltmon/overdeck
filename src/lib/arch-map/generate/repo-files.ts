/**
 * Tracked-file reads for the architecture-map generator (PAN-6712 WI-1).
 *
 * The generator reads only files git tracks, so ignored directories
 * (`node_modules/`, `workspaces/`, `dist/`) never produce packages. Every git
 * call is an async `execFile` with an argument array: the dashboard will
 * import this module, so nothing here may block the event loop. Nothing
 * fetches and nothing writes.
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

import { MAX_SOURCE_BYTES, type ReadText } from './types.js';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

export const JS_SOURCE_EXTENSIONS: readonly string[] = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
export const JVM_SOURCE_EXTENSIONS: readonly string[] = ['.java', '.kt'];

const TEST_DIR_SEGMENTS = new Set(['__tests__', '__mocks__', 'test', 'tests']);
const TEST_FILE_PATTERN = /\.(test|spec)\.[cm]?[jt]sx?$/;

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', dir, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  return stdout;
}

/**
 * The repo's tracked files (index), sorted; null when `dir` is missing, is
 * not a git checkout, or is only a subdirectory of some other checkout (a
 * polyrepo wrapper repo must not stand in for an uncloned member repo).
 */
export async function listTrackedFiles(dir: string): Promise<string[] | null> {
  try {
    const prefix = await git(dir, ['rev-parse', '--show-prefix']);
    if (prefix.trim() !== '') return null;
    const output = await git(dir, ['ls-files', '-z', '--cached']);
    return output
      .split('\0')
      .filter((entry) => entry.length > 0)
      .sort();
  } catch {
    return null;
  }
}

/**
 * A reader for repo-relative paths under `dir`. It answers null for a path
 * that escapes the repo, a missing path, a non-file and a file larger than
 * `MAX_SOURCE_BYTES`.
 */
export function makeReadText(dir: string): ReadText {
  return async (path: string) => {
    if (path.startsWith('/') || isAbsolute(path)) return null;
    if (path.split(/[\\/]/).includes('..')) return null;
    const file = join(dir, path);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return null;
      return await readFile(file, 'utf8');
    } catch {
      return null;
    }
  };
}

/**
 * A test path has a directory segment `__tests__`, `__mocks__`, `test` or
 * `tests`, or a basename like `a.test.ts` / `b.spec.mjs`. The generator never
 * scans test paths for imports or topics.
 */
export function isTestPath(path: string): boolean {
  const segments = path.split('/');
  const base = segments.pop() ?? '';
  if (segments.some((segment) => TEST_DIR_SEGMENTS.has(segment))) return true;
  return TEST_FILE_PATTERN.test(base);
}
