// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/extensions/installation/browser-extension-load-directory.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/main/browser/extensions/installation/browser-extension-worker-shim-injection.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/main/browser/extensions/installation/browser-extension-web-accessible-resources.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12, PRD §5.5): builds the prepared folder Chromium loads
// for one (profile, extension), `prepared/<enc(profileId)>/<id>/`, from the pristine folder, which it
// never changes. Ported: the worker-shim injection (classic wrapper at the declared path, module
// import first after a hashbang), the reserved-name refusal, hiding Overdeck's files from
// `web_accessible_resources`, write-only-when-changed. Overdeck adaptations: files are hard-linked
// from the pristine folder (copied on EXDEV/EPERM), rewritten files go to a temp name and are renamed
// over the link; originals always come from the pristine folder (Orca prepared store folders in place
// and needed its wrapper detection); granted optional permissions are promoted into the manifest
// (D-10); an extension without a worker gets `overdeck-worker.js`; every HTML page gets the page shim
// first in `<head>`; a CRX's `_metadata/` is not copied (Chromium refuses `_` names in unpacked
// folders). Orca's Electron-only parts (static web-accessible URLs, the connect-src CSP edit, the
// worker token, the content script, per-run caches) are not ported.
import { copyFile, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import type { BrowserExtensionGrants } from '@overdeck/contracts';
import { extensionIdFromPublicKey } from './crx.js';
import { BrowserExtensionError } from './errors.js';
import { browserExtensionsDir, preparedProfileDirectory } from './install-store.js';
import { readBrowserExtensionManifest, resolveInsideExtensionDirectory } from './manifest.js';
import { PAGE_SHIM_SOURCE } from './page-shim-source.js';
import { WORKER_SHIM_SOURCE } from './worker-shim-source.js';

export const OVERDECK_WORKER_SHIM_FILE = 'overdeck-worker-shim.js';
export const OVERDECK_PAGE_SHIM_FILE = 'overdeck-page-shim.js';
export const OVERDECK_ORIGINAL_WORKER_FILE = 'overdeck-original-worker.js';
/** The worker of an extension that declares none: the shim only. */
export const OVERDECK_SHIM_ONLY_WORKER_FILE = 'overdeck-worker.js';
/** Starts every classic wrapper. */
export const OVERDECK_WORKER_WRAPPER_HEADER = '// Written by Overdeck:';

const SHIM_URL = JSON.stringify(`/${OVERDECK_WORKER_SHIM_FILE}`);
const MODULE_SHIM_IMPORT = `import ${SHIM_URL};`;
const PAGE_SHIM_TAG = `<script src="/${OVERDECK_PAGE_SHIM_FILE}"></script>`;
const TEMP_SUFFIX = '.overdeck-tmp';
/** Top-level folders of a package Chromium refuses in an unpacked folder. */
const SKIPPED_TOP_LEVEL = new Set(['_metadata']);

type Manifest = Record<string, unknown>;

function asRecord(value: unknown): Manifest | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

/** Chromium's id for a manifest key (base64 SPKI, PEM armour and whitespace allowed). */
export function extensionIdFromManifestKey(key: string): string {
  return extensionIdFromPublicKey(Buffer.from(key.replace(/-----[^-]+-----|\s/g, ''), 'base64'));
}

// ── Manifest rewrites ─────────────────────────────────────────────────────

/** D-10: granted entries join `permissions`/`host_permissions` and leave the `optional_*` lists. */
export function promoteGrantedPermissions(manifest: Manifest, granted: BrowserExtensionGrants): Manifest {
  if (granted.permissions.length === 0 && granted.hostPermissions.length === 0) return manifest;
  const union = (base: unknown, added: readonly string[]) => [...new Set([...stringList(base), ...added])];
  const without = (base: unknown, removed: readonly string[]) => stringList(base).filter((entry) => !removed.includes(entry));
  return {
    ...manifest,
    permissions: union(manifest.permissions, granted.permissions),
    host_permissions: union(manifest.host_permissions, granted.hostPermissions),
    optional_permissions: without(manifest.optional_permissions, granted.permissions),
    optional_host_permissions: without(manifest.optional_host_permissions, granted.hostPermissions),
  };
}

// Chrome matches web-accessible resource paths with `*` and `?` globs, and `*` crosses folders.
function resourcePatternToRegExp(pattern: string): RegExp {
  const body = pattern
    .replace(/^\/+/, '')
    .split('')
    .map((char) => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}$`);
}

/**
 * Keeps Overdeck's files out of reach of web pages: every pattern becomes the package files it
 * matches, and `isPrivate` drops any that is one of Overdeck's files.
 */
export function withPrivateFilesHiddenFromWebAccessibleResources(
  manifest: Manifest,
  packageFiles: readonly string[],
  isPrivate: (resource: string) => boolean,
): Manifest {
  const entries = manifest.web_accessible_resources;
  if (!Array.isArray(entries)) {
    return manifest;
  }
  return {
    ...manifest,
    web_accessible_resources: entries.map((entry: unknown) => {
      const record = asRecord(entry);
      if (record === null || !Array.isArray(record.resources)) {
        return entry;
      }
      const next = new Set<string>();
      for (const resource of record.resources) {
        if (typeof resource !== 'string') {
          continue;
        }
        const pattern = resourcePatternToRegExp(resource);
        const matched = /[*?]/.test(resource) ? packageFiles.filter((file) => pattern.test(file)) : [resource];
        matched.filter((file) => !isPrivate(file)).forEach((file) => next.add(file));
      }
      return { ...record, resources: [...next] };
    }),
  };
}

// ── Worker and pages ──────────────────────────────────────────────────────

/** The classic wrapper written at the worker's declared path (D-7). */
export function classicWorkerWrapper(movedWorkerPath: string): string {
  const movedUrl = JSON.stringify(`/${movedWorkerPath.split('/').map(encodeURIComponent).join('/')}`);
  return `${OVERDECK_WORKER_WRAPPER_HEADER} its chrome.* additions, then this extension's own worker.\nimportScripts(${SHIM_URL});\nimportScripts(${movedUrl});\n`;
}

/**
 * A module worker with the shim import first, or the source unchanged when it is already there.
 * Why after a hashbang: it is only valid as the very first line.
 */
export function withModuleShimImport(source: Buffer): Buffer {
  let at = source.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  let load = MODULE_SHIM_IMPORT;
  if (source.subarray(at, at + 2).toString('latin1') === '#!') {
    const ends = [source.indexOf(0x0a, at), source.indexOf(0x0d, at)].filter((end) => end !== -1);
    if (ends.length === 0) {
      at = source.length;
      load = `\n${MODULE_SHIM_IMPORT}`;
    } else {
      const end = Math.min(...ends);
      at = source[end] === 0x0d && source[end + 1] === 0x0a ? end + 2 : end + 1;
    }
  }
  if (source.subarray(at, at + load.length).toString('latin1') === load) {
    return source;
  }
  return Buffer.concat([source.subarray(0, at), Buffer.from(load), source.subarray(at)]);
}

/** The page with the page shim as the first child of `<head>`; a `<head>` is created when missing. */
export function withPageShim(html: string): string {
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return `${html.slice(0, at)}${PAGE_SHIM_TAG}${html.slice(at)}`;
  }
  const opening = /<html\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const at = opening ? opening.index + opening[0].length : 0;
  return `${html.slice(0, at)}<head>${PAGE_SHIM_TAG}</head>${html.slice(at)}`;
}

// ── Files ─────────────────────────────────────────────────────────────────

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

async function replaceWith(target: string, write: (temp: string) => Promise<void>): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}${TEMP_SUFFIX}`;
  await rm(temp, { force: true });
  await write(temp);
  await rename(temp, target);
}

/** Hard-links `source` at `target` (a copy across devices), unless `target` already holds it. */
async function linkFile(source: string, target: string): Promise<void> {
  const [from, existing] = await Promise.all([stat(source), stat(target).catch(() => null)]);
  if (existing && existing.ino === from.ino && existing.dev === from.dev) return;
  if (existing?.isFile() && existing.size === from.size && (await readFile(target)).equals(await readFile(source))) return;
  await replaceWith(target, async (temp) => {
    try {
      await link(source, temp);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') throw error;
      await copyFile(source, temp);
    }
  });
}

/** Why compare first: rewriting identical files would churn mtimes under a loaded extension. */
async function writeIfChanged(target: string, content: string | Buffer): Promise<void> {
  const bytes = typeof content === 'string' ? Buffer.from(content) : content;
  const current = await readFile(target).catch(() => null);
  if (current?.equals(bytes)) return;
  await replaceWith(target, (temp) => writeFile(temp, bytes));
}

function inside(directory: string, relativePath: string): string {
  const target = resolveInsideExtensionDirectory(directory, relativePath);
  if (target === null) throw new BrowserExtensionError('manifest_invalid', `${relativePath} points outside the extension folder.`);
  return target;
}

// ── Prepare ───────────────────────────────────────────────────────────────

export interface PrepareExtensionInput {
  /** The extension's pristine folder; never modified. */
  readonly pristineDir: string;
  readonly profileId: string;
  readonly extensionId: string;
  /** Optional permissions granted in this profile (D-10). */
  readonly granted: BrowserExtensionGrants;
  /** `~/.overdeck/browser/extensions` unless a test passes its own. */
  readonly root?: string;
}

export interface PreparedExtension {
  readonly directory: string;
  readonly extensionId: string;
  /** The manifest Chromium loads. */
  readonly manifest: Manifest;
}

/** Builds `prepared/<enc(profileId)>/<id>/` for one profile; safe to run again (it writes only changes). */
export async function prepareExtension(input: PrepareExtensionInput): Promise<PreparedExtension> {
  const summary = await readBrowserExtensionManifest(input.pristineDir);
  if (summary.key === null) {
    throw new BrowserExtensionError('manifest_invalid', 'The installed copy has no manifest key; install it again.');
  }
  if (extensionIdFromManifestKey(summary.key) !== input.extensionId) {
    throw new BrowserExtensionError('manifest_invalid', 'The manifest key does not match the extension id.');
  }
  const pristineFiles = (await listFiles(input.pristineDir)).filter((file) => !SKIPPED_TOP_LEVEL.has(file.split('/')[0] ?? ''));
  const pristineLower = new Set(pristineFiles.map((file) => file.toLowerCase()));

  const workerPath = summary.worker === null ? null : posix.normalize(summary.worker.path.trim().replace(/^\/+/, ''));
  const movedWorkerPath =
    workerPath !== null && summary.worker?.module === false ? posix.join(posix.dirname(workerPath), OVERDECK_ORIGINAL_WORKER_FILE) : null;
  const reserved = [OVERDECK_WORKER_SHIM_FILE, OVERDECK_PAGE_SHIM_FILE, OVERDECK_SHIM_ONLY_WORKER_FILE, ...(movedWorkerPath ? [movedWorkerPath] : [])];
  for (const path of reserved) {
    if (pristineLower.has(path.toLowerCase())) {
      throw new BrowserExtensionError('manifest_invalid', `Its file ${path} uses a name Overdeck reserves.`);
    }
  }

  /** prepared path → pristine path, for hard links. */
  const links = new Map<string, string>(pristineFiles.map((file) => [file, file]));
  /** prepared path → content Overdeck writes. */
  const writes = new Map<string, string | Buffer>();

  let manifest: Manifest = { ...summary.manifest };
  const background = asRecord(manifest.background);
  if (background) {
    // Why drop scripts: Firefox's event-page key; Chromium ignores it in MV3 but warns on every load.
    const { scripts: _firefoxScripts, ...chromiumBackground } = background;
    manifest.background = chromiumBackground;
  }
  if (workerPath === null) {
    manifest.background = { service_worker: OVERDECK_SHIM_ONLY_WORKER_FILE };
    writes.set(OVERDECK_SHIM_ONLY_WORKER_FILE, `importScripts(${SHIM_URL});\n`);
  } else if (movedWorkerPath !== null) {
    links.delete(workerPath);
    if (pristineFiles.includes(workerPath)) links.set(movedWorkerPath, workerPath);
    writes.set(workerPath, classicWorkerWrapper(movedWorkerPath));
  } else {
    const source = await readFile(inside(input.pristineDir, workerPath)).catch(() => null);
    if (source !== null) {
      links.delete(workerPath);
      writes.set(workerPath, withModuleShimImport(source));
    }
  }
  writes.set(OVERDECK_WORKER_SHIM_FILE, WORKER_SHIM_SOURCE);
  writes.set(OVERDECK_PAGE_SHIM_FILE, PAGE_SHIM_SOURCE);
  for (const file of pristineFiles) {
    if (!/\.html?$/i.test(file)) continue;
    links.delete(file);
    writes.set(file, withPageShim(await readFile(inside(input.pristineDir, file), 'utf8')));
  }

  const privateFiles = new Set(
    [OVERDECK_WORKER_SHIM_FILE, OVERDECK_PAGE_SHIM_FILE, OVERDECK_SHIM_ONLY_WORKER_FILE, ...(movedWorkerPath ? [movedWorkerPath] : [])].map(
      (file) => file.toLowerCase(),
    ),
  );
  manifest = promoteGrantedPermissions(manifest, input.granted);
  manifest = withPrivateFilesHiddenFromWebAccessibleResources(manifest, pristineFiles, (resource) =>
    privateFiles.has(posix.normalize(resource.replace(/^\/+/, '')).toLowerCase()),
  );
  links.delete('manifest.json');
  writes.set('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);

  const directory = join(preparedProfileDirectory(input.root ?? browserExtensionsDir(), input.profileId), input.extensionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const wanted = new Set([...links.keys(), ...writes.keys()]);
  for (const file of await listFiles(directory)) {
    if (!wanted.has(file)) await rm(join(directory, file), { force: true });
  }
  for (const [preparedPath, pristinePath] of links) {
    await linkFile(inside(input.pristineDir, pristinePath), inside(directory, preparedPath));
  }
  for (const [preparedPath, content] of writes) {
    await writeIfChanged(inside(directory, preparedPath), content);
  }
  return { directory, extensionId: input.extensionId, manifest };
}
