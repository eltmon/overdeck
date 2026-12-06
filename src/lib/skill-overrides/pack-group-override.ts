/**
 * Pack group toggles (PAN-5683): expand a named group (D-11 of PAN-4334/PAN-5464)
 * into its member packs and set each member's pack toggle in order.
 *
 * Server-reachable: async fs only, through `listPacks` and `setSkillOverride`.
 * The CLI keeps its own group-expansion check (`pan skills pack add --group`);
 * this module backs only the HTTP route.
 */
import { listPacks } from '../skill-packs/sources.js';
import { PackGroupError, resolvePackGroup } from '../skill-packs/groups.js';
import type { SkillOverrideLevel } from './resolve.js';
import { parseSkillOverrideUpdate, setSkillOverride, SkillOverrideError, type PackOverrideUpdate, type SkillOverrideWriteResult } from './store.js';

export interface PackGroupOverrideUpdate { level: SkillOverrideLevel; group: string; enabled: boolean | null; projectKey?: string; issueId?: string }
export interface PackGroupOverrideResult { group: string; results: Array<{ pack: string } & SkillOverrideWriteResult> }

/** `{ level, group, enabled, projectKey?, issueId? }`; `skill` or `pack` beside `group` is a bad request. */
export function parsePackGroupOverrideUpdate(body: unknown): PackGroupOverrideUpdate {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SkillOverrideError('bad-request', 'request body must be an object');
  const { group, skill, pack, ...rest } = body as Record<string, unknown>;
  if (skill !== undefined || pack !== undefined) throw new SkillOverrideError('bad-request', 'provide exactly one of skill, pack or group');
  if (typeof group !== 'string' || group.trim() === '') throw new SkillOverrideError('bad-request', 'group must be a pack group name');
  const parsed = parseSkillOverrideUpdate({ ...rest, pack: group }) as PackOverrideUpdate;
  const { pack: name, ...fields } = parsed;
  return { ...fields, group: name };
}

/** Expand the group and set each member's pack toggle; writes nothing unless every member is registered. */
export async function setPackGroupOverride(update: PackGroupOverrideUpdate): Promise<PackGroupOverrideResult> {
  const { group, level, enabled, projectKey, issueId } = update;
  let members: readonly string[];
  try {
    members = await resolvePackGroup(group);
  } catch (error) {
    if (error instanceof PackGroupError) throw new SkillOverrideError('unknown-group', error.message);
    throw error;
  }
  const registered = new Set((await listPacks()).map((entry) => entry.id));
  const missing = members.filter((id) => !registered.has(id));
  if (missing.length > 0) {
    throw new SkillOverrideError(
      'group-not-added',
      `pack group ${group} has packs that are not added: ${missing.join(', ')}; add them first (add_skill_pack, or pan skills pack add --group ${group})`,
    );
  }
  const results: PackGroupOverrideResult['results'] = [];
  const done: string[] = [];
  for (const pack of members) {
    try {
      const result = await setSkillOverride({ level, pack, enabled, ...(projectKey ? { projectKey } : {}), ...(issueId ? { issueId } : {}) } as PackOverrideUpdate);
      results.push({ pack, ...result });
      done.push(pack);
    } catch (error) {
      if (error instanceof SkillOverrideError) {
        if (done.length > 0) throw new SkillOverrideError(error.code, `${error.message} (already set: ${done.join(', ')})`);
        throw error;
      }
      if (done.length > 0 && error instanceof Error) error.message = `${error.message} (already set: ${done.join(', ')})`;
      throw error;
    }
  }
  return { group, results };
}
