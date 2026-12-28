/**
 * PAN-4499: turn `pan handoff --skill/--pack` requests into conversation skill-layer entries.
 * PAN-6152 D-4: a pack name may be a registered pack id, or a known pack's alias or author
 * (`poteto` → `pstack`); stored keys always use the resolved id.
 */
import { resolvePackAlias } from '../skill-packs/pack-metadata.js';
import type { PackCatalogEntry, SkillCatalogEntry } from './catalog.js';
import { listPackCatalog, listSkillCatalog } from './catalog.js';
import { resolveLaunchScope } from './launch-scope.js';
import { isCoreSkill, isPackSkillId } from './resolve.js';

export class ConversationSkillFlagError extends Error {}

const SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const PACK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A request-body list: absent → []; otherwise an array of id-shaped strings, else throws `Invalid <field>`. */
export function parseSkillFlagList(raw: unknown, field: 'skills' | 'packs'): string[] {
  if (raw === undefined) return [];
  const label = field === 'skills' ? 'Invalid skills' : 'Invalid packs';
  if (!Array.isArray(raw)) throw new ConversationSkillFlagError(label);
  const pattern = field === 'skills' ? SKILL_ID_PATTERN : PACK_ID_PATTERN;
  for (const value of raw) {
    if (typeof value !== 'string' || !pattern.test(value)) throw new ConversationSkillFlagError(label);
  }
  return raw as string[];
}

function knownSkillNames(catalog: { skills: readonly SkillCatalogEntry[]; packs: readonly PackCatalogEntry[] }): string[] {
  const native = catalog.skills.map(entry => entry.name);
  const packSkills = catalog.packs
    .filter(pack => pack.manifest !== null)
    .flatMap(pack => pack.manifest!.skills.map(skill => `${pack.id}/${skill.name}`));
  return [...native, ...packSkills].sort();
}

function unknownSkillError(name: string, catalog: { skills: readonly SkillCatalogEntry[]; packs: readonly PackCatalogEntry[] }): ConversationSkillFlagError {
  return new ConversationSkillFlagError(`unknown skill: ${name}. Known skills: ${knownSkillNames(catalog).join(', ')}`);
}

/** D-4: the registered, cached pack a name (id, alias or author) names; throws otherwise. */
function findPack(
  name: string,
  catalog: { packs: readonly PackCatalogEntry[] },
): PackCatalogEntry & { manifest: NonNullable<PackCatalogEntry['manifest']> } {
  const ids = catalog.packs.map(entry => entry.id);
  const resolved = resolvePackAlias(name, ids);
  if (!resolved.ok && resolved.reason === 'ambiguous') {
    throw new ConversationSkillFlagError(`pack name ${name} matches ${resolved.candidates.join(', ')}; pass the pack id`);
  }
  const pack = resolved.ok ? catalog.packs.find(entry => entry.id === resolved.id) : undefined;
  if (!pack) {
    throw new ConversationSkillFlagError(`unknown pack: ${name}. Known packs: ${ids.join(', ') || '(none registered)'}`);
  }
  // PAN-7837: without a confirmation of its own, a project would get the skill names of another project.
  if (pack.confirmed?.length === 0) {
    throw new ConversationSkillFlagError(
      `pack ${pack.id} has no confirmed skills for this project; a person confirms them with pan skills pack add ${pack.id} --project <key>`,
    );
  }
  if (pack.manifest === null) {
    throw new ConversationSkillFlagError(`pack ${pack.id} is not cached; run pan skills pack sync ${pack.id}`);
  }
  return pack as PackCatalogEntry & { manifest: NonNullable<PackCatalogEntry['manifest']> };
}

function addPackSkill(
  entries: Record<string, boolean>,
  packName: string,
  skillName: string,
  catalog: { skills: readonly SkillCatalogEntry[]; packs: readonly PackCatalogEntry[] },
): void {
  const pack = findPack(packName, catalog);
  const skill = pack.manifest.skills.find(entry => entry.name === skillName);
  if (!skill) throw unknownSkillError(`${pack.id}/${skillName}`, catalog);
  entries[`${pack.id}/${skillName}`] = true;
}

/** Pure: the entries the flags add. Throws ConversationSkillFlagError naming the bad value and the known list. */
export function expandConversationSkillFlags(
  flags: { skills: readonly string[]; packs: readonly string[] },
  catalog: { skills: readonly SkillCatalogEntry[]; packs: readonly PackCatalogEntry[] },
): Record<string, boolean> {
  const entries: Record<string, boolean> = {};
  for (const packName of flags.packs) {
    const pack = findPack(packName, catalog);
    for (const skill of pack.manifest.skills) {
      if (!skill.optIn) entries[`${pack.id}/${skill.name}`] = true;
    }
  }
  for (const name of flags.skills) {
    if (isPackSkillId(name)) {
      const slash = name.indexOf('/');
      addPackSkill(entries, name.slice(0, slash), name.slice(slash + 1), catalog);
      continue;
    }
    if (isCoreSkill(name)) continue;
    if (!catalog.skills.some(entry => entry.name === name)) throw unknownSkillError(name, catalog);
    entries[name] = true;
  }
  return entries;
}

/**
 * The skills a conversation in `cwd` can name. The packs are those of the project that contains `cwd`, as at
 * launch: an npm package pack holds other skills in each project (PAN-7837).
 */
export async function loadConversationSkillCatalog(
  opts: { cwd: string; projectRoot?: string },
): Promise<{ skills: SkillCatalogEntry[]; packs: PackCatalogEntry[] }> {
  const { projectKey } = await resolveLaunchScope({ cwd: opts.cwd });
  const [skills, packs] = await Promise.all([listSkillCatalog({ projectRoot: opts.projectRoot }), listPackCatalog({ projectKey })]);
  return { skills, packs };
}

/** Expands the flags for a conversation that runs in `cwd`. */
export async function resolveConversationSkillFlags(
  flags: { skills: readonly string[]; packs: readonly string[] },
  opts: { cwd: string; projectRoot?: string },
): Promise<Record<string, boolean>> {
  return expandConversationSkillFlags(flags, await loadConversationSkillCatalog(opts));
}
