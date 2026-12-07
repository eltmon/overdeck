// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/extensions/installation/browser-extension-archive.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12): unpacks a verified CRX's zip archive without letting
// any entry land outside the target folder. Ported as is: the safe-name rule, the inflate-time size
// and entry limits (a zip bomb never expands) and the exclusive writes. Overdeck adaptations: the
// limits come from `BROWSER_EXTENSION_LIMITS`; failures are `BrowserExtensionError`s
// (`archive_unsafe`, `archive_too_large`, `crx_invalid` for a zip fflate cannot read).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { BROWSER_EXTENSION_LIMITS } from '@overdeck/contracts';
import { unzipSync } from 'fflate';
import { BrowserExtensionError } from './errors.js';
import { isParentDirectorySegment, resolveInsideExtensionDirectory } from './manifest.js';

export interface BrowserExtensionArchiveEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

/** Relative, forward-slash names only: no absolute paths, drive letters, backslashes, empty or `.`
 *  segments, or parent references. */
export function isSafeArchiveEntryName(name: string): boolean {
  if (!name || name.length > 1024 || name.includes('\0') || name.includes('\\')) {
    return false;
  }
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    return false;
  }
  const segments = name.replace(/\/$/, '').split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && !isParentDirectorySegment(segment));
}

const unsafeName = (name: string) => new BrowserExtensionError('archive_unsafe', `Unsafe file name: ${JSON.stringify(name)}.`);

/** Files in the archive, after rejecting any unsafe name or an archive too large to unpack. */
export function readBrowserExtensionArchive(archive: Uint8Array): BrowserExtensionArchiveEntry[] {
  let declaredBytes = 0;
  const seen = new Set<string>();
  let files: Record<string, Uint8Array>;
  try {
    // Why throw inside the filter: it runs before each entry inflates, so a bomb never expands.
    files = unzipSync(archive, {
      filter: (file) => {
        declaredBytes += file.originalSize;
        if (!isSafeArchiveEntryName(file.name) || seen.has(file.name)) {
          throw unsafeName(file.name);
        }
        seen.add(file.name);
        if (seen.size > BROWSER_EXTENSION_LIMITS.maxArchiveEntries || declaredBytes > BROWSER_EXTENSION_LIMITS.maxUnpackedBytes) {
          throw new BrowserExtensionError('archive_too_large');
        }
        return !file.name.endsWith('/');
      },
    });
  } catch (error) {
    if (error instanceof BrowserExtensionError) throw error;
    throw new BrowserExtensionError('crx_invalid', `The archive cannot be read: ${error instanceof Error ? error.message : String(error)}.`);
  }
  const entries = Object.entries(files).map(([path, data]) => ({ path, data }));
  if (entries.reduce((total, entry) => total + entry.data.byteLength, 0) > BROWSER_EXTENSION_LIMITS.maxUnpackedBytes) {
    throw new BrowserExtensionError('archive_too_large');
  }
  return entries;
}

/** Writes entries under `directory`, re-checking each resolved path stays inside it. */
export async function writeBrowserExtensionArchive(entries: readonly BrowserExtensionArchiveEntry[], directory: string): Promise<void> {
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  for (const entry of entries) {
    const target = isSafeArchiveEntryName(entry.path) ? resolveInsideExtensionDirectory(root, entry.path) : null;
    if (!target) {
      throw unsafeName(entry.path);
    }
    await mkdir(dirname(target), { recursive: true });
    // Why 'wx': a duplicate name in the archive must fail rather than overwrite.
    await writeFile(target, entry.data, { flag: 'wx' });
  }
}
