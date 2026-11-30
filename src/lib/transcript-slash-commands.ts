/**
 * PAN-5690: harnesses record a typed slash command as something other than the
 * typed text. These helpers turn the record back into `/name args` so the
 * timeline, composer echo matching and the landing probe can see it.
 *
 * Two Claude Code record shapes exist:
 * - Skill/plugin form: `<command-message>X</command-message>\n<command-name>/X</command-name>\n<command-args>ARGS</command-args>`
 *   (args tag omitted when there are no args).
 * - Built-in form: `<command-name>/X</command-name>\n            <command-message>X</command-message>\n            <command-args>ARGS</command-args>`
 *   (name first, indented, args tag always present, often empty).
 */

const COMMAND_NAME = /<command-name>([^<]*)<\/command-name>/;
const COMMAND_MESSAGE = /<command-message>[^<]*<\/command-message>/;
const ARGS_OPEN = '<command-args>';
const ARGS_CLOSE = '</command-args>';

/** `/name args` for a Claude Code slash-command record; null for any other text. */
export function claudeSlashCommandText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('<command-message>') && !trimmed.startsWith('<command-name>')) return null;
  let rest = trimmed;
  let args = '';
  const open = rest.indexOf(ARGS_OPEN);
  if (open !== -1) {
    const close = rest.lastIndexOf(ARGS_CLOSE);
    if (close < open || rest.slice(close + ARGS_CLOSE.length).trim() !== '') return null;
    args = rest.slice(open + ARGS_OPEN.length, close).trim();
    rest = rest.slice(0, open);
  }
  const name = rest.match(COMMAND_NAME)?.[1]?.trim();
  if (!name || !name.startsWith('/')) return null;
  if (!COMMAND_MESSAGE.test(rest)) return null; // both real shapes carry it; a bare <command-name> stays hidden
  const leftover = rest.replace(COMMAND_NAME, '').replace(COMMAND_MESSAGE, '').trim();
  if (leftover !== '') return null;
  return args ? `${name} ${args}` : name;
}

/**
 * True when `text` is a well-formed Claude Code slash-command record in the
 * built-in (name-first) shape — `/model`, `/effort`, `/login`, `/config`,
 * `/mcp`, `/clear`, `/reload-plugins`, etc. Claude Code follows one of these
 * only with `<local-command-stdout>`/`<local-command-stderr>` (or nothing, for
 * a fresh `/clear`) — never a model turn — unlike a skill/plugin command
 * (message-first shape), which runs the skill as a real conversation turn.
 * Rendering it still counts as a completed local command, not an open prompt
 * (PAN-5690 review: D4 amendment).
 */
export function isBuiltInSlashCommandRecord(text: string): boolean {
  return claudeSlashCommandText(text) !== null && text.trim().startsWith('<command-name>');
}

const PI_SKILL_BLOCK =
  /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/;

/** `/skill:name args` for a pi skill block (pi 1.7.0 parseSkillBlock); null otherwise. */
export function piSkillCommandText(text: string): string | null {
  const match = text.match(PI_SKILL_BLOCK);
  if (!match) return null;
  const args = match[4]?.trim();
  return args ? `/skill:${match[1]} ${args}` : `/skill:${match[1]}`;
}
