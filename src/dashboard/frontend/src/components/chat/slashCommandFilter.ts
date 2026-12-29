/**
 * The `/` menu's search (PAN-7868). Hits are ordered by where the filter was
 * found, over all groups: the start of the name, inside the name, then the
 * description. A `-` and a space count as the same character, and the typed
 * spelling wins a tie, so `pan-plan` shows the skill first and `pan plan` the
 * command. Rows of one rank keep the order of the full list.
 *
 * A row with a `disabledReason` shows only when the filter matches its name.
 * Those rows come after every row that can be picked, so the arrow keys and
 * Enter never reach them.
 */
import type { SlashCommand } from './slashCommandTypes';

export const DESCRIPTION_HITS_CATEGORY = 'Found in the description';

// `pan` is the canonical CLI verb; `ovr` and `overdeck` are brand aliases.
// Typing either (optionally followed by a verb) surfaces the same `pan …`
// entries, so "/ovr sync" matches the "pan sync" command.
const BRAND_ALIASES = ['overdeck', 'ovr'];

const DESCRIPTION_RANK = 5;
const NO_MATCH = 6;

/** Lower case, with every `-` read as a space. The length stays the same. */
export function anySpelling(text: string): string {
  return text.toLowerCase().replace(/-/g, ' ');
}

/** 0 = the whole name, 1–2 = its start, 3–4 = inside it (even = any spelling), 5 = the description, 6 = no match. */
function matchRank(command: SlashCommand, filter: string): number {
  // The trailing space lets `pan ` find `/pan` too.
  const name = `${command.label.replace(/^\//, '').toLowerCase()} `;
  if (filter === name || filter === name.trimEnd()) return 0;
  if (name.startsWith(filter)) return 1;
  const looseName = anySpelling(name);
  const looseFilter = anySpelling(filter);
  if (looseName.startsWith(looseFilter)) return 2;
  if (name.includes(filter)) return 3;
  if (looseName.includes(looseFilter)) return 4;
  const words = filter.trim();
  return words && anySpelling(command.description).includes(anySpelling(words)) ? DESCRIPTION_RANK : NO_MATCH;
}

/** The rows that match `filter`, best first; an empty filter keeps the full list and its order. */
export function filterCommands(commands: SlashCommand[], filter: string): SlashCommand[] {
  const typed = filter.toLowerCase();
  if (!typed) return commands.filter((command) => !command.disabledReason);
  const alias = BRAND_ALIASES.find((name) => typed === name || typed.startsWith(`${name} `));
  const aliasFilter = alias ? `pan${typed.slice(alias.length)}` : null;
  return commands
    .map((command) => ({
      command,
      rank: Math.min(matchRank(command, typed), aliasFilter === null ? NO_MATCH : matchRank(command, aliasFilter)),
    }))
    .filter(({ command, rank }) => (command.disabledReason ? typed.trim() !== '' && rank < DESCRIPTION_RANK : rank < NO_MATCH))
    .sort((left, right) => (
      Number(Boolean(left.command.disabledReason)) - Number(Boolean(right.command.disabledReason)) || left.rank - right.rank
    ))
    .map(({ command, rank }) => (rank === DESCRIPTION_RANK ? { ...command, category: DESCRIPTION_HITS_CATEGORY } : command));
}
