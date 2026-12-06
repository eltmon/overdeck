/**
 * PAN-6152 FR-11: a skill-overrides PUT answers the whole list for its context, so write it into the
 * level's query instead of refetching (a refetch costs another full listing, which took 5-25 s on a
 * busy dashboard). Other levels and the new-conversation field are only marked stale.
 */
import type { QueryClient } from '@tanstack/react-query';

export const SKILL_OVERRIDES_QUERY_KEY = ['skill-overrides'] as const;

export type SkillOverridesQueryLevel = 'global' | 'project' | 'issue';

/** The query key SkillOverridesPanel reads for a level and context. */
export function skillOverridesKey(level: SkillOverridesQueryLevel, projectKey?: string, issueId?: string) {
  return [...SKILL_OVERRIDES_QUERY_KEY, level, projectKey ?? null, issueId ?? null] as const;
}

const sameKey = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((part, index) => part === b[index]);

interface ListBody {
  project?: unknown;
  issue?: unknown;
  skills?: unknown;
  packs?: unknown;
  overriddenBelow?: unknown;
  packOverriddenBelow?: unknown;
}

/**
 * Writes a PUT response holding `skills` and `packs` arrays into `key`, then marks every other
 * skill-overrides query and the new-conversation skills stale without refetching them. A body
 * without the arrays falls back to invalidating (and so refetching) every skill-overrides query.
 */
export async function applySkillOverridesResponse(queryClient: QueryClient, key: readonly unknown[], body: unknown): Promise<void> {
  const list = (body && typeof body === 'object' ? body : {}) as ListBody;
  if (!Array.isArray(list.skills) || !Array.isArray(list.packs)) {
    await queryClient.invalidateQueries({ queryKey: SKILL_OVERRIDES_QUERY_KEY });
    return;
  }
  queryClient.setQueryData(key, (old: Record<string, unknown> | undefined) => ({
    ...old,
    project: list.project ?? null,
    issue: list.issue ?? null,
    skills: list.skills,
    packs: list.packs,
    ...(list.overriddenBelow ? { overriddenBelow: list.overriddenBelow, packOverriddenBelow: list.packOverriddenBelow } : {}),
  }));
  await Promise.all([
    queryClient.invalidateQueries({
      predicate: query => query.queryKey[0] === SKILL_OVERRIDES_QUERY_KEY[0] && !sameKey(query.queryKey, key),
      refetchType: 'none',
    }),
    queryClient.invalidateQueries({ queryKey: ['new-conversation-skills'], refetchType: 'none' }),
  ]);
}
