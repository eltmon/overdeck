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
const sharerIndexes = new WeakMap<object, Map<string, Array<PrefixIndexEntry<unknown>>>>();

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

/**
 * PAN-7807: upper-case issue prefix -> the projects that name it, only for a prefix that two or more
 * name, in insertion order. A prefix derived from a project key does not count.
 */
export function prefixSharers<P extends PrefixIndexable>(
  projects: Record<string, P>,
  singlePrefixOf: (project: P) => string | undefined,
): ReadonlyMap<string, ReadonlyArray<PrefixIndexEntry<P>>> {
  const existing = sharerIndexes.get(projects) as Map<string, Array<PrefixIndexEntry<P>>> | undefined;
  if (existing) return existing;
  const sharers = new Map<string, Array<PrefixIndexEntry<P>>>();
  for (const [key, project] of Object.entries(projects)) {
    const single = singlePrefixOf(project);
    for (const prefix of [...(single ? [single] : []), ...(project.issue_prefixes ?? [])]) {
      const claimants = sharers.get(prefix.toUpperCase()) ?? [];
      if (!claimants.some((entry) => entry.key === key)) claimants.push({ key, project, linearTeam: prefix });
      sharers.set(prefix.toUpperCase(), claimants);
    }
  }
  for (const [prefix, claimants] of sharers) if (claimants.length < 2) sharers.delete(prefix);
  sharerIndexes.set(projects, sharers as Map<string, Array<PrefixIndexEntry<unknown>>>);
  return sharers;
}

/**
 * Stat TTL for `loadProjectsConfigSync()`: within this window a cached config is returned without
 * calling `existsSync` + `statSync` again. Writers in `projects.ts` call
 * `invalidateProjectsConfigCache()`, which resets the window, so only edits made by another process
 * take up to this long to show.
 */
export const PROJECTS_STAT_TTL_MS = 2_000;
let statCheckedAt: number | null = null;
let statTtlOverride: number | null = null;

/** 0 under Vitest unless a test opts in: tests rewrite projects.yaml between reads. */
function projectsStatTtlMs(): number {
  return statTtlOverride ?? (process.env.VITEST ? 0 : PROJECTS_STAT_TTL_MS);
}

export function projectsStatFresh(now: number): boolean {
  const ttl = projectsStatTtlMs();
  return ttl > 0 && statCheckedAt !== null && now - statCheckedAt < ttl;
}

export function markProjectsStatChecked(now: number): void { statCheckedAt = now; }

export function resetProjectsStatCheck(): void { statCheckedAt = null; }

export function _setProjectsStatTtlForTests(ms: number | null): void { statTtlOverride = ms; }
