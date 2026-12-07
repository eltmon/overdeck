/**
 * The captures folder (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-2, D-3).
 *
 * User screenshots and recordings are files in `<home>/browser/captures/` (folder 0700, files
 * 0600) named `browser-<kind>-<site>-<UTC yyyymmddThhmmssZ>-<8 hex>.<ext>`. There is no table: the
 * list, kind, size and date are read from the folder (epic D7). A recording is written to a
 * `.recording-<uuid>.part` file first and renamed when it ends.
 *
 * Retention deletes user captures and agent captures (`<home>/tmp/browser-captures/<agent>/`,
 * written by P6 `saveCapture` and P7) older than `browser.capture_retention_days`, and `.part`
 * files older than one hour. It deletes regular files only: it never follows a symlink, never
 * recurses past one agent folder, and never touches a user-folder file outside the name pattern.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  BROWSER_CAPTURE_NAME_PATTERN,
  browserCaptureFailureMessage,
  type BrowserCapture,
  type BrowserCaptureFailureCode,
  type BrowserCaptureKind,
  type BrowserCaptureList,
} from '@overdeck/contracts';
import { Schema } from 'effect';

/** A capture or document operation failed with one of the P16 route codes. */
export class BrowserCaptureError extends Schema.TaggedErrorClass<BrowserCaptureError>()('BrowserCaptureError', {
  code: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }

  static of(code: BrowserCaptureFailureCode, vars?: { readonly reason?: string; readonly title?: string }): BrowserCaptureError {
    return new BrowserCaptureError({ code, detail: browserCaptureFailureMessage(code, vars) });
  }
}

export type BrowserCaptureExtension = 'png' | 'webm' | 'mp4';

const MIME_TYPES: Record<BrowserCaptureExtension, string> = {
  png: 'image/png',
  webm: 'video/webm',
  mp4: 'video/mp4',
};

/** Most captures `listCaptures` returns. */
export const BROWSER_CAPTURE_LIST_LIMIT = 200;
/** A `.part` file older than this belongs to no running recording. */
export const BROWSER_CAPTURE_PART_MAX_AGE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PART_FILE = /^\.recording-[0-9a-f-]{36}\.part$/;

/** `<home>/browser/captures`, created with mode 0700. */
export async function capturesDir(home: string): Promise<string> {
  const dir = join(home, 'browser', 'captures');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  return dir;
}

/** `<home>/tmp/browser-captures`: one folder per agent (P6 `saveCapture`, P7). */
export function agentCapturesRoot(home: string): string {
  return join(home, 'tmp', 'browser-captures');
}

/**
 * The `<site>` part of a capture name (D-2): lower case, `.` and `:` become `-`, other characters
 * outside `[a-z0-9-]` are removed, at most 48 characters, `page` when nothing is left.
 */
export function captureSiteLabel(label: string): string {
  const cleaned = label
    .toLowerCase()
    .replace(/[.:]/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : 'page';
}

/** The label of a page URL: its host (with port), or `page` for a URL without one. */
export function captureLabelForUrl(url: string | null): string {
  if (!url) return 'page';
  try {
    return captureSiteLabel(new URL(url).host);
  } catch {
    return 'page';
  }
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0');

/** `yyyymmddThhmmssZ` in UTC. */
function utcStamp(now: number): string {
  const date = new Date(now);
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** A new capture name (D-2). `label` is cleaned with {@link captureSiteLabel}. */
export function captureName(kind: BrowserCaptureKind, label: string, now: number, ext: BrowserCaptureExtension): string {
  return `browser-${kind}-${captureSiteLabel(label)}-${utcStamp(now)}-${randomBytes(4).toString('hex')}.${ext}`;
}

const extensionOf = (name: string): BrowserCaptureExtension => name.slice(name.lastIndexOf('.') + 1) as BrowserCaptureExtension;
const kindOf = (name: string): BrowserCaptureKind => (name.startsWith('browser-screenshot-') ? 'screenshot' : 'recording');

function toCapture(
  path: string,
  name: string,
  info: { size: number; mtimeMs: number },
  extra: { readonly pageUrl?: string | null; readonly truncated?: boolean } = {},
): BrowserCapture {
  return {
    name,
    kind: kindOf(name),
    path,
    mimeType: MIME_TYPES[extensionOf(name)],
    sizeBytes: info.size,
    createdAt: new Date(info.mtimeMs).toISOString(),
    pageUrl: extra.pageUrl ?? null,
    ...(extra.truncated === undefined ? {} : { truncated: extra.truncated }),
  };
}

/** Writes a new capture (file mode 0600, never overwriting) and returns it. */
export async function writeCapture(
  home: string,
  name: string,
  data: Uint8Array,
  extra: { readonly pageUrl?: string | null } = {},
): Promise<BrowserCapture> {
  if (!BROWSER_CAPTURE_NAME_PATTERN.test(name)) throw BrowserCaptureError.of('capture_failed', { reason: `invalid capture name ${name}` });
  const dir = await capturesDir(home);
  const path = join(dir, name);
  await writeFile(path, data, { mode: 0o600, flag: 'wx' });
  return toCapture(path, name, await stat(path), extra);
}

/** A new `.recording-<uuid>.part` path in the captures folder. */
export async function newCapturePartFile(home: string): Promise<string> {
  return join(await capturesDir(home), `.recording-${randomUUID()}.part`);
}

/** Renames a recording's `.part` file to its capture name and returns the capture. */
export async function commitCapturePartFile(
  home: string,
  partPath: string,
  name: string,
  extra: { readonly pageUrl?: string | null; readonly truncated?: boolean } = {},
): Promise<BrowserCapture> {
  if (!BROWSER_CAPTURE_NAME_PATTERN.test(name)) throw BrowserCaptureError.of('capture_failed', { reason: `invalid capture name ${name}` });
  const dir = await capturesDir(home);
  if (dirname(partPath) !== dir || !PART_FILE.test(partPath.slice(dir.length + 1))) {
    throw BrowserCaptureError.of('capture_failed', { reason: 'the recording file is not in the captures folder' });
  }
  const path = join(dir, name);
  await chmod(partPath, 0o600);
  await rename(partPath, path);
  return toCapture(path, name, await stat(path), extra);
}

/** The captures folder's captures, newest first, at most {@link BROWSER_CAPTURE_LIST_LIMIT}. */
export async function listCaptures(home: string, limit = BROWSER_CAPTURE_LIST_LIMIT): Promise<BrowserCaptureList> {
  const dir = await capturesDir(home);
  const found: BrowserCapture[] = [];
  for (const name of await readdir(dir)) {
    if (!BROWSER_CAPTURE_NAME_PATTERN.test(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile()) continue;
    found.push(toCapture(path, name, info));
  }
  found.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
  return {
    captures: found.slice(0, Math.max(0, limit)),
    count: found.length,
    totalBytes: found.reduce((sum, capture) => sum + capture.sizeBytes, 0),
    directory: dir,
  };
}

/**
 * The path of capture `name`. Throws `capture_not_found` unless the name matches the pattern, the
 * file exists, and its real path is in the captures folder (a symlink pointing out is refused).
 */
export async function capturePath(home: string, name: string): Promise<string> {
  if (!BROWSER_CAPTURE_NAME_PATTERN.test(name)) throw BrowserCaptureError.of('capture_not_found');
  const dir = await realpath(await capturesDir(home));
  const real = await realpath(join(dir, name)).catch(() => null);
  if (real === null || dirname(real) !== dir) throw BrowserCaptureError.of('capture_not_found');
  const info = await stat(real);
  if (!info.isFile()) throw BrowserCaptureError.of('capture_not_found');
  return real;
}

/** The capture `name` as a list row. */
export async function readCapture(home: string, name: string): Promise<BrowserCapture> {
  const path = await capturePath(home, name);
  return toCapture(path, name, await stat(path));
}

/** Deletes capture `name`; `capture_not_found` as {@link capturePath}. */
export async function deleteCapture(home: string, name: string): Promise<void> {
  await unlink(await capturePath(home, name));
}

const listDir = async (dir: string): Promise<string[]> => {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
};

/** Unlinks `path` when it is a regular file (never a symlink) whose mtime is before `cutoff`. */
async function unlinkIfOlder(path: string, cutoff: number): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.mtimeMs >= cutoff) return false;
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Retention (D-3): deletes user captures and agent captures older than `retentionDays`, and
 * `.part` files older than one hour. At dashboard start no recording runs, so `allParts` deletes
 * every `.part` file: a recording running at shutdown is lost (D-8).
 */
export async function pruneCaptures(input: {
  readonly home: string;
  readonly now: number;
  readonly retentionDays: number;
  readonly allParts?: boolean;
}): Promise<{ removed: number }> {
  const cutoff = input.now - input.retentionDays * DAY_MS;
  const partCutoff = input.allParts ? Number.POSITIVE_INFINITY : input.now - BROWSER_CAPTURE_PART_MAX_AGE_MS;
  let removed = 0;

  const dir = await capturesDir(input.home);
  for (const name of await listDir(dir)) {
    const path = join(dir, name);
    if (BROWSER_CAPTURE_NAME_PATTERN.test(name) && (await unlinkIfOlder(path, cutoff))) removed += 1;
    else if (PART_FILE.test(name) && (await unlinkIfOlder(path, partCutoff))) removed += 1;
  }

  const agentRoot = agentCapturesRoot(input.home);
  for (const agent of await listDir(agentRoot)) {
    const agentDir = join(agentRoot, agent);
    const info = await lstat(agentDir).catch(() => null);
    if (!info?.isDirectory()) continue;
    for (const name of await listDir(agentDir)) {
      if (await unlinkIfOlder(join(agentDir, name), cutoff)) removed += 1;
    }
  }
  return { removed };
}
