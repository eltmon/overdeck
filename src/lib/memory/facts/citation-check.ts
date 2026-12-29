/**
 * Whether the lines that a fact cites are still there (PAN-7923 WI-4). The citation carries a
 * fingerprint of its lines, so this compares files on disk and needs no git, which also works
 * where a squash merge left the cited commit out. "Changed" means that the text is gone from
 * the file: lines that only moved are the same evidence.
 *
 * Runs at every launch: synchronous, file reads only, no git, no network.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { findProjectByPath } from '../../projects.js';
import { fingerprintLines, linesOf, parseCitation, type FileCitation } from './citations.js';
import { isActiveFact, type MemoryFact } from './store.js';

/** Only `changed` and `gone` mean that the fact may be out of date. */
export type EvidenceState = 'same' | 'changed' | 'gone' | 'unknown';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_HASHED_LINES = 200_000;

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** A member repository of a polyrepo project that is not cloned here, so nothing says that its file is gone. */
function isInMissingMember(checkoutRoot: string, path: string): boolean {
  return (findProjectByPath(checkoutRoot)?.workspace?.repos ?? [])
    .flatMap((repo) => [repo.path, repo.name])
    .some((folder) => Boolean(folder) && path.startsWith(`${folder}/`) && !existsSync(join(checkoutRoot, folder)));
}

/** A path that does not exist is `gone` only when a repository in this checkout would hold it. */
function goneOrUnknown(checkoutRoot: string, root: string, path: string): 'gone' | 'unknown' {
  let folder = dirname(join(checkoutRoot, path));
  while (folder !== checkoutRoot && !existsSync(folder)) folder = dirname(folder);
  folder = realpathSync(folder);
  if (!isInside(root, folder)) return 'unknown';
  while (folder !== root && !existsSync(join(folder, '.git'))) folder = dirname(folder);
  return existsSync(join(folder, '.git')) && !isInMissingMember(checkoutRoot, path) ? 'gone' : 'unknown';
}

/** Where a cited file is: its real path inside the checkout, or why there is none. */
export function locateCitedFile(checkoutRoot: string, path: string): { real: string } | 'gone' | 'unknown' {
  try {
    const root = realpathSync(checkoutRoot);
    const file = join(checkoutRoot, path);
    try {
      lstatSync(file);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      return code === 'ENOENT' || code === 'ENOTDIR' ? goneOrUnknown(checkoutRoot, root, path) : 'unknown';
    }
    const real = realpathSync(file);
    // Opening a FIFO would wait for a writer, at every launch.
    return isInside(root, real) && statSync(real).isFile() ? { real } : 'unknown';
  } catch {
    return 'unknown';
  }
}

function readLines(real: string): string[] | null {
  try {
    if (statSync(real).size > MAX_FILE_BYTES) return null;
    return linesOf(readFileSync(real, 'utf8'));
  } catch {
    return null;
  }
}

/** `files` keeps the lines of each file that was read, so that several citations of one file read it once. */
export function checkFileCitation(
  checkoutRoot: string,
  citation: FileCitation,
  files: Map<string, string[] | null> = new Map(),
): EvidenceState {
  const located = locateCitedFile(checkoutRoot, citation.path);
  if (typeof located === 'string') return located;
  const { start, fingerprint } = citation;
  if (start === undefined) return 'same';
  if (fingerprint === undefined) return 'unknown';

  let lines = files.get(located.real);
  if (lines === undefined) {
    lines = readLines(located.real);
    files.set(located.real, lines);
  }
  if (lines === null) return 'unknown';

  const count = (citation.end ?? start) - start + 1;
  const last = lines.length - count;
  if (last < 0) return 'changed';
  const cited = Math.min(start - 1, last);
  let hashed = 0;
  // The cited position first, then further away on both sides: moved lines are mostly near.
  for (let distance = 0; distance <= Math.max(cited, last - cited); distance += 1) {
    for (const from of distance === 0 ? [cited] : [cited - distance, cited + distance]) {
      if (from < 0 || from > last) continue;
      hashed += count;
      if (hashed > MAX_HASHED_LINES) return 'unknown';
      if (fingerprintLines(lines.slice(from, from + count)) === fingerprint) return 'same';
    }
  }
  return 'changed';
}

/** The ids of the active facts with a cited file that changed or is gone. */
export function factsToRecheck(checkoutRoot: string, facts: readonly MemoryFact[]): Set<string> {
  const files = new Map<string, string[] | null>();
  const ids = new Set<string>();
  for (const fact of facts.filter(isActiveFact)) {
    for (const text of fact.citations ?? []) {
      const citation = parseCitation(text);
      if (citation?.kind !== 'file') continue;
      const state = checkFileCitation(checkoutRoot, citation, files);
      if (state === 'changed' || state === 'gone') ids.add(fact.id);
    }
  }
  return ids;
}
