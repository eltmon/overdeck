/**
 * PAN-7868: the composer's / menu shows the descriptions of commands and bundled skills, and
 * searches them. An issue number there means nothing to a reader and makes false hits
 * ("/pan-" found every "PAN-…"), so scripts/generate-slash-commands.mjs refuses one.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse } from 'yaml';

/** Overdeck's tracker prefixes, or a # with three or more digits; not `FIX-1`, `GPT-5` or `#42`. */
const ISSUE_NUMBER = /\b(?:PAN|MIN|AUR|KRUX)-\d+\b|#\d{3,}\b/g;

/** Every issue number in the entries' descriptions, as `{ name, match }`. */
export function issueNumbersIn(entries) {
  return entries.flatMap(({ name, description }) => (
    [...description.matchAll(ISSUE_NUMBER)].map(([match]) => ({ name, match }))
  ));
}

/** The front-matter description of a SKILL.md, or null when it has none. YAML blocks (`>`, `|`) are read too. */
export function skillDescription(text) {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (frontMatter === undefined) return null;
  const description = parse(frontMatter)?.description;
  return typeof description === 'string' ? description : null;
}

/** `{ name, description }` of each `<skillsDir>/<name>/SKILL.md` that has a description. */
export async function readSkillEntries(skillsDir) {
  const names = (await readdir(skillsDir)).filter(name => existsSync(join(skillsDir, name, 'SKILL.md'))).sort();
  const entries = await Promise.all(names.map(async name => ({
    name,
    description: skillDescription(await readFile(join(skillsDir, name, 'SKILL.md'), 'utf8')),
  })));
  return entries.filter(entry => entry.description !== null);
}
