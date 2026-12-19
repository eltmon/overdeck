/**
 * JS/TS import edges for the architecture-map generator (PAN-6712 WI-5,
 * D-10, FR-6).
 *
 * Pure functions for one file's text and one specifier; the file loop and
 * the self-edge rule live in `generate.ts`. A relative specifier resolves to
 * the box holding the resolved path; a bare specifier resolves to the
 * workspace package whose `name` it equals or extends with `/`.
 */
import { posix } from 'node:path';

import type { BoxOf } from './types.js';

const IMPORT_PATTERN = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g;

/** Every import, export-from, dynamic import and require specifier, in text order. */
export function findImportSpecifiers(text: string): string[] {
  return Array.from(text.matchAll(IMPORT_PATTERN), (match) => match[2]);
}

export interface PackageNameRef {
  name: string;
  boxId: string;
}

/**
 * The box a specifier in `fromPath` (repo-relative, in `repo`) points at, or
 * null. `names` must be sorted longest name first so `@a/b-extra/x` picks
 * `@a/b-extra` over `@a/b`.
 */
export function importTarget(
  specifier: string,
  fromPath: string,
  repo: string,
  names: readonly PackageNameRef[],
  boxOf: BoxOf,
): string | null {
  if (specifier.startsWith('.')) {
    const resolved = posix.normalize(posix.join(posix.dirname(fromPath), specifier));
    if (resolved === '..' || resolved.startsWith('../')) return null;
    return boxOf(repo, resolved);
  }
  const target = names.find((ref) => specifier === ref.name || specifier.startsWith(`${ref.name}/`));
  return target?.boxId ?? null;
}
