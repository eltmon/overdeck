/**
 * "Skills you can load" (PAN-6211): the per-launch block that names the skills of added packs this
 * launch does not mount, so an agent finds a pack skill by name instead of saying it does not exist.
 *
 * Pure leaf module: no Overdeck imports. The launch step (`pan skills launch-settings`) renders the
 * block from `resolveLaunchPackSelection`'s `unloaded` list and writes it to the available-skills file.
 *
 * Pack names and descriptions come from third-party repos and reach the system prompt, so every one
 * goes through `sanitizePackText`: one line, no control characters, no backticks, length-capped. The
 * whole block is capped at UNLOADED_BLOCK_LIMIT characters.
 */

export interface UnloadedPack {
  id: string;
  /** Non-opt-in skills of the pack that this launch does not mount, sorted by name. */
  skills: Array<{ name: string; description: string }>;
}

/** A pack with more unloaded skills than this lists none by name. */
export const UNLOADED_PACK_SKILL_LIMIT = 12;
/** Characters per skill description, after sanitizing. */
export const UNLOADED_DESCRIPTION_LIMIT = 120;
/** Characters per skill name, after sanitizing. */
export const UNLOADED_NAME_LIMIT = 64;
/** Characters in the whole block. */
export const UNLOADED_BLOCK_LIMIT = 4000;

/** Room kept below UNLOADED_BLOCK_LIMIT for the final "More packs not listed" line. */
const MORE_LINE_RESERVE = 200;

const HEADING = '## Skills you can load';
const INTRO =
  'These skill packs are added on this machine but were not loaded when this session started. ' +
  'A skill named below is available, not missing: load it before you tell the operator it is unavailable.';
const CONVERSATION_HOW =
  'Load a pack with the `add_skills` tool (`packs: ["<pack>"]`) or one skill with `skills: ["<pack>/<skill>"]`; ' +
  'without the overdeck MCP server run `pan skills add self --pack <pack>`.';
const AGENT_HOW =
  'To use one, tell the operator which pack you need; it loads at your next launch once it is turned on for this issue.';

// C0 and C1 control characters plus the Unicode line and paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * NFR-2: the first line of `text`, with control characters replaced by spaces, backticks by `'`,
 * whitespace runs collapsed and trimmed; longer than `limit` is cut to `limit - 1` characters plus `…`.
 */
export function sanitizePackText(text: string, limit: number): string {
  const firstLine = text.split(/[\n\r]/, 1)[0] ?? '';
  const clean = firstLine.replace(CONTROL_CHARACTERS, ' ').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function packSection(pack: UnloadedPack): string {
  const count = pack.skills.length;
  if (count > UNLOADED_PACK_SKILL_LIMIT) {
    return `- ${pack.id} (${count} skills; too many to list: call \`list_skill_packs\` with a query, or run \`pan skills list\`)\n`;
  }
  const lines = [`- ${pack.id} (${count} ${count === 1 ? 'skill' : 'skills'})`];
  const skills = pack.skills
    .map((skill) => ({
      name: sanitizePackText(skill.name, UNLOADED_NAME_LIMIT),
      description: sanitizePackText(skill.description, UNLOADED_DESCRIPTION_LIMIT),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const skill of skills) lines.push(skill.description ? `  - ${skill.name}: ${skill.description}` : `  - ${skill.name}`);
  return `${lines.join('\n')}\n`;
}

/** The final line for the packs that did not fit; lists as many ids as `room` allows, then `…`. */
function moreLine(ids: readonly string[], room: number): string {
  const prefix = '- More packs not listed: ';
  const suffix = '; call `list_skill_packs`.\n';
  const full = `${prefix}${ids.join(', ')}${suffix}`;
  if (full.length <= room) return full;
  const listed: string[] = [];
  for (const id of ids) {
    const next = `${prefix}${[...listed, id].join(', ')}, …${suffix}`;
    if (next.length > room) break;
    listed.push(id);
  }
  return `${prefix}${[...listed, '…'].join(', ')}${suffix}`;
}

/**
 * FR-9: the "Skills you can load" block for the packs a launch does not fully mount, or '' when
 * there are none. `conversation` launches can load a pack with `add_skills`; other agents are told
 * to ask the operator (D-5).
 */
export function renderUnloadedSkillsBlock(packs: readonly UnloadedPack[], opts: { conversation: boolean }): string {
  if (packs.length === 0) return '';
  const sorted = [...packs].sort((a, b) => a.id.localeCompare(b.id));
  const how = opts.conversation ? CONVERSATION_HOW : AGENT_HOW;
  let out = `${HEADING}\n\n${INTRO} ${how}\n\n`;
  const budget = UNLOADED_BLOCK_LIMIT - MORE_LINE_RESERVE;
  for (const [index, pack] of sorted.entries()) {
    const section = packSection(pack);
    if (out.length + section.length > budget) {
      return out + moreLine(sorted.slice(index).map((rest) => rest.id), UNLOADED_BLOCK_LIMIT - out.length);
    }
    out += section;
  }
  return out;
}
