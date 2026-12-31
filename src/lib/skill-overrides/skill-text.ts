/**
 * PAN-8189: the text of one skill, for a session that has no skills of its own (a managed bot).
 *
 * A name is that of a skill in the catalog, or `pack/name` for a skill of a registered pack. Only text files of the skill's
 * own folder are read: no hidden file, and nothing a link in it leads to outside of it.
 */
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';

import { isWithin } from '../projects/path-containment.js';
import { packExtractDir, packRenderDir } from '../skill-packs/sources.js';
import { listPackCatalog, listSkillCatalog, type SkillOrigin } from './catalog.js';

export interface SkillSource {
  readonly name: string;
  readonly description: string;
  readonly dir: string;
  /** A project skill must lie in the repository. */
  readonly within: string | null;
  /** When set, only these files and folders of `dir` belong to the skill. */
  readonly paths: readonly string[] | null;
  /** Only a person may run it. */
  readonly userInvoked: boolean;
}

const FILE_MAX_BYTES = 200_000;

const rootsOf = (origin: SkillOrigin, projectRoot: string | null): string[] => {
  const home = homedir();
  switch (origin) {
    case 'overdeck': return [join(home, '.overdeck', 'skills')];
    case 'personal': return [join(home, '.claude', 'skills'), join(home, '.agents', 'skills')];
    case 'project': return projectRoot === null ? [] : [join(projectRoot, '.pan', 'skills')];
  }
};

/** The skills with these names that can be read on this computer now, in the order of the names. */
export async function findSkills(names: readonly string[], project: { readonly key: string; readonly root: string } | null): Promise<SkillSource[]> {
  if (names.length === 0) return [];
  const catalog = await listSkillCatalog(project ? { projectRoot: project.root } : {});
  const packs = names.some((name) => name.includes('/')) ? await listPackCatalog(project ? { projectKey: project.key } : {}) : [];
  const found = await Promise.all(names.map(async (name): Promise<SkillSource[]> => {
    for (const source of sourcesOf(name)) if (await readSkillFile(source) !== null) return [source];
    return [];
  }));
  return found.flat();

  function sourcesOf(name: string): SkillSource[] {
    const [packId, skillName] = name.split('/');
    if (skillName !== undefined) {
      const pack = packs.find(({ id }) => id === packId);
      const skill = pack?.manifest?.skills.find((entry) => entry.name === skillName);
      if (!pack || !skill) return [];
      const root = pack.adapter === 'gstack-runtime' ? packRenderDir(pack.id, pack.commit) : packExtractDir(pack.id, pack.commit);
      return [{ name, description: skill.description, dir: join(root, skill.dir), within: root, paths: skill.paths ?? null, userInvoked: skill.userInvoked === true }];
    }
    const entry = catalog.find((known) => known.name === name);
    // Of two personal folders the first with the skill counts, as in the catalog.
    return entry ? rootsOf(entry.origin, project?.root ?? null).map((root) => ({
      name, description: entry.description, dir: join(root, name), within: entry.origin === 'project' ? project!.root : null, paths: null, userInvoked: entry.userInvoked === true,
    })) : [];
  }
}

/** A text file of the skill, `SKILL.md` by default. Null when there is none, or it is no text, too long, or not the skill's. */
export async function readSkillFile(skill: SkillSource, file = 'SKILL.md'): Promise<string | null> {
  const path = posix.normalize(file);
  if (posix.isAbsolute(path) || path.includes('\\') || path.includes('\0') || path.split('/').some((part) => part.startsWith('.'))) return null;
  if (skill.paths && path !== 'SKILL.md' && !skill.paths.some((own) => path === own || path.startsWith(`${own.replace(/\/$/, '')}/`))) return null;
  try {
    const dir = await realpath(skill.dir);
    const target = await realpath(join(dir, path));
    if (!isWithin(dir, target) || (skill.within !== null && !isWithin(await realpath(skill.within), target))) return null;
    const handle = await open(target, 'r');
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > FILE_MAX_BYTES) return null;
      const bytes = await handle.readFile();
      return bytes.includes(0) ? null : bytes.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
