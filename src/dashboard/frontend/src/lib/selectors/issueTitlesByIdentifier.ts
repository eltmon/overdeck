import type { Issue } from '../../types';

/**
 * Upper-case issue identifier (PAN-6038, MIN-663) → title, cached per `issuesRaw`
 * identity. Keyed by `identifier`, never the tracker-internal `id`
 * (github-<owner>-<repo>-<n>), because agents carry the identifier (PAN-6118).
 */
const cache = new WeakMap<object, Record<string, string | undefined>>();
export function issueTitlesByIdentifier(issuesRaw: unknown[]): Record<string, string | undefined> {
  let map = cache.get(issuesRaw);
  if (!map) {
    map = {};
    for (const issue of issuesRaw as Issue[]) {
      const key = typeof issue?.identifier === 'string' ? issue.identifier.toUpperCase() : null;
      if (key && !(key in map)) map[key] = issue.title;
    }
    cache.set(issuesRaw, map);
  }
  return map;
}
