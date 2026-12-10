/**
 * PAN-6386: the path to a background Bash task's output file, built from trusted
 * session parts rather than trusted from the transcript. A transcript's
 * `backgroundOutputPath` is only ever compared against a path this module built —
 * never followed directly — so a crafted or stale transcript record cannot point the
 * reader at another session's output or at an arbitrary file.
 */
import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { getAgentTmpDir } from '../../../../lib/agent-tmpdir.js';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export interface TaskOutputPathOptions {
  roots?: readonly string[];
  uid?: number;
}

/** Allowed tmp roots: <OVERDECK_HOME>/tmp, os.tmpdir() and /tmp, resolved and deduplicated. */
export function defaultTaskOutputRoots(): string[] {
  const roots = [getAgentTmpDir(), tmpdir(), '/tmp'].map((root) => resolve(root));
  return [...new Set(roots)];
}

/**
 * The output path for `taskId` in the session's own task-output directory, or null.
 * `candidate` (from the transcript) is only compared with paths built from trusted
 * parts — it is never used to construct the returned path.
 */
export function resolveTaskOutputPath(
  sessionFile: string,
  candidate: unknown,
  taskId: unknown,
  opts?: TaskOutputPathOptions,
): { path: string; root: string } | null {
  if (typeof candidate !== 'string' || typeof taskId !== 'string') return null;
  if (!SAFE_ID.test(taskId) || !isAbsolute(candidate)) return null;

  const uid = opts?.uid ?? process.getuid?.();
  if (uid === undefined) return null;

  const sessionUuid = basename(sessionFile, '.jsonl');
  const encodedProject = basename(dirname(sessionFile));
  if (!SAFE_ID.test(sessionUuid) || !SAFE_ID.test(encodedProject)) return null;

  const resolvedCandidate = resolve(candidate);
  for (const r of opts?.roots ?? defaultTaskOutputRoots()) {
    const root = resolve(r);
    const expected = join(root, `claude-${uid}`, encodedProject, sessionUuid, 'tasks', `${taskId}.output`);
    if (resolvedCandidate === expected) {
      return { path: expected, root };
    }
  }
  return null;
}

export type OpenedTaskOutput =
  | { kind: 'ok'; handle: FileHandle; size: number; mtimeMs: number }
  | { kind: 'unavailable'; reason: 'outside-session' | 'missing' };

/**
 * Opens a path from resolveTaskOutputPath. Every directory below the root must be
 * real (no symlinks), and the file must be a regular file. Never blocks on a FIFO.
 */
export async function openTaskOutput(path: string, root: string): Promise<OpenedTaskOutput> {
  const dir = dirname(path);
  let realDir: string;
  try {
    realDir = await realpath(dir);
  } catch {
    return { kind: 'unavailable', reason: 'missing' };
  }

  // The root itself may be a symlink (e.g. /tmp on macOS), so it is canonicalized
  // separately from the rest of the path, which is compared lexically against the
  // real directory: any symlink between the root and the file (e.g. a `tasks`
  // directory linked to another session) makes realDir diverge from expectedDir.
  const realRoot = await realpath(root);
  const expectedDir = join(realRoot, relative(root, dir));
  if (realDir !== expectedDir) {
    return { kind: 'unavailable', reason: 'outside-session' };
  }

  let handle: FileHandle;
  try {
    handle = await open(
      join(realDir, basename(path)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'unavailable', reason: 'missing' };
    if (code === 'ELOOP' || code === 'ENXIO' || code === 'EAGAIN') {
      return { kind: 'unavailable', reason: 'outside-session' };
    }
    throw err;
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      await handle.close();
      return { kind: 'unavailable', reason: 'outside-session' };
    }
    return { kind: 'ok', handle, size: st.size, mtimeMs: st.mtimeMs };
  } catch (err) {
    await handle.close();
    throw err;
  }
}
