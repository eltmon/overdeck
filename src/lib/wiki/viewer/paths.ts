/**
 * Path containment for the wiki viewer server (PAN-6403 D10).
 *
 * Another local user can reach a localhost port, so the viewer exposes the wiki
 * and nothing else: no `..`, no absolute path, no dot segment (`.git`, `.env`),
 * and no symlink whose real path leaves the root or enters a dot folder.
 */
import { realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

function hasDotSegment(segments: string[]): boolean {
  return segments.some((segment) => segment.startsWith('.'));
}

/** The real absolute path of `wikiPath` inside `rootReal`, or null when it is refused or does not exist. */
export async function resolveInsideWiki(rootReal: string, wikiPath: string): Promise<string | null> {
  if (!wikiPath || wikiPath.includes('\0') || wikiPath.includes('\\') || wikiPath.startsWith('/')) return null;
  if (hasDotSegment(wikiPath.split('/'))) return null;

  let real: string;
  try {
    real = await realpath(join(rootReal, wikiPath));
  } catch {
    return null;
  }
  if (real !== rootReal && !real.startsWith(rootReal + sep)) return null;
  if (real !== rootReal && hasDotSegment(relative(rootReal, real).split(sep))) return null;
  return real;
}
