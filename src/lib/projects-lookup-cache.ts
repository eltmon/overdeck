/**
 * PAN-6440: lookup caches for `projects.ts`, kept in their own module for two reasons.
 * `projects.ts` sits at its file-size cap, and this module imports nothing from it (not even
 * types: madge counts type-only imports as cycle edges), so its functions are generic over the
 * project shape.
 *
 * The prefix index replaces the per-call linear scan in `resolveProjectFromIssueSync()`, which
 * runs inside per-issue loops on hot dashboard paths.
 */

export interface PrefixIndexEntry<P> {
  readonly key: string;
  readonly project: P;
  readonly linearTeam: string | undefined;
}

interface PrefixIndexable {
  readonly issue_prefixes?: readonly string[];
}

/** Keyed by the parsed `projects` object, so a reloaded config gets a fresh index. */
const prefixIndexes = new WeakMap<object, Map<string, PrefixIndexEntry<unknown>>>();

/**
 * Upper-case issue prefix -> owning project, built once per parsed `projects` object.
 * Precedence matches the old linear scan: projects in insertion order, and per project the
 * single prefix, then `issue_prefixes`, then the key-derived prefix (only when the project has
 * neither). The first project to claim a prefix keeps it.
 */
export function projectsPrefixIndex<P extends PrefixIndexable>(
  projects: Record<string, P>,
  singlePrefixOf: (project: P) => string | undefined,
): ReadonlyMap<string, PrefixIndexEntry<P>> {
  const existing = prefixIndexes.get(projects) as Map<string, PrefixIndexEntry<P>> | undefined;
  if (existing) return existing;
  const index = new Map<string, PrefixIndexEntry<P>>();
  const claim = (prefix: string, entry: PrefixIndexEntry<P>) => {
    const upper = prefix.toUpperCase();
    if (!index.has(upper)) index.set(upper, entry);
  };
  for (const [key, project] of Object.entries(projects)) {
    const single = singlePrefixOf(project);
    if (single) claim(single, { key, project, linearTeam: single });
    for (const prefix of project.issue_prefixes ?? []) claim(prefix, { key, project, linearTeam: prefix });
    if (!single && !project.issue_prefixes) {
      claim(key.toUpperCase().replace(/-/g, ''), { key, project, linearTeam: undefined });
    }
  }
  prefixIndexes.set(projects, index as Map<string, PrefixIndexEntry<unknown>>);
  return index;
}
