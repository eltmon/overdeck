/**
 * Resolves the image URLs of a located Markdown preview (PAN-5430).
 *
 * A relative `src` or `srcset` URL in a previewed file names a file next to
 * that file (`logo/overdeck-light.svg` in README.md); the browser would
 * resolve it against the dashboard's own URL and 404. These pure helpers
 * classify each URL the way PAN-5337 classifies links, so the caller can
 * point it at the explorer download route, keep it (http/https), or drop it.
 */
import { classifyDocHref, docDirOf, resolveDocPath } from './markdownDocLinks';

export type DocAssetTarget =
  | { kind: 'inside'; path: string }
  | { kind: 'external'; url: string }
  | { kind: 'drop' };

const HTTP_URL_PATTERN = /^https?:\/\//i;

/** Classifies an asset URL found in the file at root-relative `docPath`. */
export function resolveDocAsset(docPath: string, url: string | undefined): DocAssetTarget {
  const trimmed = (url ?? '').trim();
  if (trimmed === '') return { kind: 'drop' };
  if (HTTP_URL_PATTERN.test(trimmed)) return { kind: 'external', url: trimmed };
  const classified = classifyDocHref(trimmed);
  if (classified.kind !== 'relative') return { kind: 'drop' };
  const resolved = resolveDocPath(docDirOf(docPath), classified.path);
  if (resolved.kind !== 'inside' || resolved.path === '') return { kind: 'drop' };
  return { kind: 'inside', path: resolved.path };
}

/**
 * Rewrites every candidate of a `srcset` (`a.png 1x, b.png 2x`) with
 * `mapUrl`, keeping descriptors and dropping candidates it maps to
 * undefined. Returns undefined when no candidate survives.
 */
export function rewriteSrcSet(
  srcset: string | undefined,
  mapUrl: (url: string) => string | undefined,
): string | undefined {
  if (!srcset) return undefined;
  const out: string[] = [];
  for (const raw of srcset.split(',')) {
    const candidate = raw.trim();
    if (candidate === '') continue;
    const [url = '', ...descriptor] = candidate.split(/\s+/);
    const mapped = mapUrl(url);
    if (mapped === undefined) continue;
    out.push(descriptor.length > 0 ? `${mapped} ${descriptor.join(' ')}` : mapped);
  }
  return out.length > 0 ? out.join(', ') : undefined;
}
