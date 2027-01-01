import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { open, readFile, realpath, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, join, posix as pathPosix, win32 as pathWin32 } from 'node:path';

import { Effect } from 'effect';
import {
  PanRpcError,
  type ReadFileAtPathInput,
  type ReadFileAtPathResult,
  type WriteFileAtPathInput,
  type WriteFileAtPathResult,
} from '@overdeck/contracts';

import { canSave, recognize, validate } from '../../../../packages/xbrief/model.mjs';
import { isInsidePath, resolveHomeRoot, resolveWriteRoots } from './file-roots.js';
import { OutsideFileError, openOutsideFile } from './outside-files.js';
import { languageForPath } from './read-workspace-file.js';

export { isInsidePath } from './file-roots.js';

/**
 * The file-at-path door (PAN-3260): `readFileAtPath` and `writeFileAtPath`
 * read or write one markdown file by absolute path, with no issueId. Reads
 * accept the home root + the write roots and report `writable`; writes
 * accept only the write roots, and creating a file is not built yet (PAN-4583). Containment
 * is always evaluated on the realpath, never the lexical path.
 *
 * A read of any other path needs a person's permission and goes through
 * `openOutsideFile`; it is never writable (PAN-7858).
 *
 * xBRIEF plans use the same door under the same roots (PAN-7058). A `.json`
 * file is answered only when its real name or its content says it is an
 * xBRIEF document; every other `.json` file stays UNSUPPORTED_FILE_TYPE, so
 * the door never returns a settings or credentials file.
 */

// 1 MiB — errors instead of truncating (PAN-3260 NFR-1): the internal
// markdown editor must never save a truncated buffer over a larger file.
const MAX_FILE_AT_PATH_BYTES = 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx', '.markdown']);
const PLAN_EXTENSION = '.json';

function isSupported(ext: string): boolean {
  return MARKDOWN_EXTENSIONS.has(ext) || ext === PLAN_EXTENSION;
}

function isPlanFile(path: string): boolean {
  return extname(path).toLowerCase() === PLAN_EXTENSION;
}

/**
 * PAN-3260 review fix: recognize both POSIX (`/...`) and Windows
 * (`C:\...`, `\\...`) absolute paths regardless of the host platform's
 * ambient `path.isAbsolute`, since the dashboard server also ships as a
 * Windows desktop app. A path this accepts that doesn't actually resolve
 * on the running host still fails the realpath/containment checks below —
 * this only widens what counts as "absolute", not what's allowed.
 */
function isAbsolutePath(candidate: string): boolean {
  return pathWin32.isAbsolute(candidate) || pathPosix.isAbsolute(candidate);
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n').length : normalized.split('\n').length;
}

/**
 * Shared read+write validation: absolute path, markdown or JSON extension, resolves
 * (via realpath, so symlink escapes are caught) inside an allowlisted root,
 * and is an existing regular file. Creating a file
 * is not built for this editor yet — this same existing-file check gates both. Containment
 * depends on `door`: a write must land inside a write root; a read may also
 * land inside the home root (PAN-4583). A read anywhere else is answered with
 * `outside: true`, and only `openAllowedFile` may open it.
 */
async function validateAndResolve(path: string, door: 'read' | 'write'): Promise<{ realPath: string; writable: boolean; outside: boolean }> {
  if (path.length > MAX_PATH_LENGTH) {
    throw new PanRpcError({ message: `Path exceeds ${MAX_PATH_LENGTH} characters`, code: 'PATH_NOT_ALLOWED' });
  }
  if (!isAbsolutePath(path)) {
    throw new PanRpcError({ message: 'Path must be absolute', code: 'PATH_NOT_ALLOWED' });
  }
  const ext = extname(path).toLowerCase();
  if (!isSupported(ext)) {
    throw new PanRpcError({ message: `Unsupported file type: ${ext || '(none)'}`, code: 'UNSUPPORTED_FILE_TYPE' });
  }

  const realPath = await realpath(path).catch(() => {
    throw new PanRpcError({ message: 'File not found', code: 'FILE_NOT_FOUND' });
  });

  // PAN-3260 review fix: re-check the extension on the *resolved* path too.
  // The lexical check above only sees the caller-supplied path — a symlink
  // like `<root>/alias.md -> <root>/package.json` passes it but resolves to
  // a non-markdown file, which would otherwise let a write through.
  const realExt = extname(realPath).toLowerCase();
  if (!isSupported(realExt) || isPlanFile(path) !== isPlanFile(realPath)) {
    throw new PanRpcError({ message: `Unsupported file type: ${realExt || '(none)'}`, code: 'UNSUPPORTED_FILE_TYPE' });
  }

  const writeRoots = await resolveWriteRoots();
  const writable = writeRoots.some((root) => isInsidePath(root, realPath));
  if (door === 'write' && !writable) {
    throw new PanRpcError({ message: 'Path is outside the allowed project roots', code: 'PATH_NOT_ALLOWED' });
  }
  if (door === 'read' && !writable) {
    const homeRoot = await resolveHomeRoot();
    if (homeRoot === null || !isInsidePath(homeRoot, realPath)) return { realPath, writable, outside: true };
  }

  const fileStat = await stat(realPath);
  if (!fileStat.isFile()) {
    throw new PanRpcError({ message: 'Path is not a file', code: 'FILE_NOT_FOUND' });
  }

  return { realPath, writable, outside: false };
}

/** Opens an outside file that a person allowed (PAN-7858); the caller closes the handle. */
async function openAllowedFile(realPath: string): Promise<{ handle: FileHandle; stats: Stats }> {
  const notAllowed = () => new PanRpcError({
    message: 'Path is outside your home directory and the registered project roots',
    code: 'PATH_NOT_ALLOWED',
  });
  const file = await openOutsideFile(realPath).catch((error: unknown) => {
    if (!(error instanceof OutsideFileError)) throw error;
    throw error.reason === 'not-allowed' ? notAllowed() : new PanRpcError({ message: error.message, code: 'FILE_NOT_FOUND' });
  });
  // The type was checked for `realPath`, so a link put there since then is refused.
  if (file.realPath !== realPath) {
    await file.handle.close();
    throw notAllowed();
  }
  return file;
}

function asPanRpcError(error: unknown, fallbackCode: string): PanRpcError {
  if (error instanceof PanRpcError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new PanRpcError({ message: `${fallbackCode}: ${message}`, code: fallbackCode });
}

/** The text of a `.json` file that is, or claims to be, an xBRIEF document. Any other file is refused. */
async function readPlanText(realPath: string, source: string | FileHandle = realPath): Promise<string> {
  const text = await readFile(source, 'utf8');
  // The real path decides, so a link named like a plan cannot expose another file.
  if (!recognize(realPath, text)) {
    throw new PanRpcError({ message: 'Unsupported file type: this .json file is not an xBRIEF plan', code: 'UNSUPPORTED_FILE_TYPE' });
  }
  return text;
}

export async function readFileAtPath(input: ReadFileAtPathInput): Promise<ReadFileAtPathResult> {
  const { realPath, writable, outside } = await validateAndResolve(input.path, 'read');
  const opened = outside ? await openAllowedFile(realPath) : null;
  try {
    const fileStat = opened?.stats ?? await stat(realPath);
    if (fileStat.size > MAX_FILE_AT_PATH_BYTES) {
      throw new PanRpcError({ message: `File exceeds ${MAX_FILE_AT_PATH_BYTES} bytes`, code: 'FILE_TOO_LARGE' });
    }

    const source = opened?.handle ?? realPath;
    const text = isPlanFile(realPath) ? await readPlanText(realPath, source) : await readFile(source, 'utf8');
    return {
      text,
      lang: languageForPath(realPath),
      mtimeMs: fileStat.mtimeMs,
      totalLines: countLines(text),
      writable,
    };
  } finally {
    await opened?.handle.close();
  }
}

export function readFileAtPathEffect(input: ReadFileAtPathInput): Effect.Effect<ReadFileAtPathResult, PanRpcError> {
  return Effect.tryPromise({
    try: () => readFileAtPath(input),
    catch: (error) => asPanRpcError(error, 'READ_FILE_AT_PATH_FAILED'),
  });
}

/** Why `plan` may not replace `current`: an unknown version, or a silent format change. */
function saveProblem(plan: unknown, current: unknown): string | null {
  if (!canSave(plan)) return 'this xBRIEF version is not supported';
  try {
    if (current) validate(plan, current);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Replace a plan with another valid plan, through a temporary file so a
 * crash never leaves half a document. The precondition is required: a plan
 * has no Overwrite action.
 */
async function writePlan(realPath: string, input: WriteFileAtPathInput): Promise<WriteFileAtPathResult> {
  if (input.expectedMtimeMs === undefined) {
    throw new PanRpcError({ message: 'Saving a plan needs the version it was read at', code: 'WRITE_CONFLICT' });
  }
  const { reason, plan } = recognize(realPath, input.content) ?? { reason: 'this is not an xBRIEF plan' };
  const current = recognize(realPath, await readPlanText(realPath))?.plan;
  const problem = plan ? saveProblem(plan, current) : reason;
  if (problem) throw new PanRpcError({ message: `Not saved: ${problem}`, code: 'INVALID_PLAN' });
  const { mode } = await stat(realPath);
  const tmp = join(dirname(realPath), `.${basename(realPath)}.overdeck-tmp-${randomBytes(6).toString('hex')}`);
  try {
    const file = await open(tmp, 'wx', 0o600);
    try {
      await file.writeFile(input.content, 'utf8');
      await file.chmod(mode & 0o7777);
      await file.sync();
    } finally {
      await file.close();
    }
    if ((await stat(realPath)).mtimeMs !== input.expectedMtimeMs) {
      throw new PanRpcError({ message: 'File changed on disk since it was read', code: 'WRITE_CONFLICT' });
    }
    await rename(tmp, realPath);
  } finally {
    await rm(tmp, { force: true });
  }
  return { mtimeMs: (await stat(realPath)).mtimeMs };
}

export async function writeFileAtPath(input: WriteFileAtPathInput): Promise<WriteFileAtPathResult> {
  const { realPath } = await validateAndResolve(input.path, 'write');
  if (isPlanFile(realPath)) return writePlan(realPath, input);

  if (input.expectedMtimeMs !== undefined) {
    const current = await stat(realPath);
    if (current.mtimeMs !== input.expectedMtimeMs) {
      throw new PanRpcError({ message: 'File changed on disk since it was read', code: 'WRITE_CONFLICT' });
    }
  }

  await writeFile(realPath, input.content, 'utf8');
  const updated = await stat(realPath);
  return { mtimeMs: updated.mtimeMs };
}

export function writeFileAtPathEffect(input: WriteFileAtPathInput): Effect.Effect<WriteFileAtPathResult, PanRpcError> {
  return Effect.tryPromise({
    try: () => writeFileAtPath(input),
    catch: (error) => asPanRpcError(error, 'WRITE_FILE_AT_PATH_FAILED'),
  });
}
