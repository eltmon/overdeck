/**
 * PAN-6152 FR-11: a skill-overrides PUT answers the whole list for its context, so write it into the
 * level's query instead of refetching (a refetch costs another full listing, which took 5-25 s on a
 * busy dashboard). Other levels and the new-conversation field are only marked stale.
 *
 * Saves can overlap, and their answers can arrive out of order: an older list landing last would
 * overwrite a newer one. So a save goes through `beginSkillOverridesSave`: while another save for the
 * same list is in flight its answer is not written, and once the last overlapping save settles the
 * list is refetched once.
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

interface SaveState {
  inFlight: number;
  overlapped: boolean;
}

const saveStates = new WeakMap<QueryClient, Map<string, SaveState>>();

function saveState(queryClient: QueryClient, key: readonly unknown[]): SaveState {
  let byKey = saveStates.get(queryClient);
  if (!byKey) saveStates.set(queryClient, (byKey = new Map()));
  const id = JSON.stringify(key);
  let state = byKey.get(id);
  if (!state) byKey.set(id, (state = { inFlight: 0, overlapped: false }));
  return state;
}

export interface SkillOverridesSave {
  /** The PUT succeeded with `body`: write it, unless saves overlapped (then refetch once, when the last settles). */
  succeed: (body: unknown) => Promise<void>;
  /** The PUT failed; refetches once if it was the last of overlapping saves. */
  fail: () => Promise<void>;
}

/** Call before a skill-overrides PUT whose answer should update the list at `key`. */
export function beginSkillOverridesSave(queryClient: QueryClient, key: readonly unknown[]): SkillOverridesSave {
  const state = saveState(queryClient, key);
  state.inFlight += 1;
  if (state.inFlight > 1) state.overlapped = true;
  let settled = false;
  const settle = async (body: unknown | undefined) => {
    if (settled) return;
    settled = true;
    state.inFlight -= 1;
    if (state.inFlight > 0) return;
    if (state.overlapped) {
      state.overlapped = false;
      await queryClient.invalidateQueries({ queryKey: SKILL_OVERRIDES_QUERY_KEY });
      return;
    }
    if (body !== undefined) await applySkillOverridesResponse(queryClient, key, body);
  };
  return { succeed: body => settle(body ?? null), fail: () => settle(undefined) };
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

/** A copy of `record` without `key` (written without a computed-key rest pattern, which React Compiler skips). */
export function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}
