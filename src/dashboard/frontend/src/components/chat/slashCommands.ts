import {
  COMPOSER_COMMAND_INSERT_OVERRIDES,
  COMPOSER_COMMAND_MANIFEST,
  COMPOSER_COMMAND_VARIANTS,
  getHarnessBehavior,
  type HarnessName,
} from '@overdeck/contracts';
import type { SlashCommand } from './slashCommandTypes';

/** Dashboard-owned entries that are not pan CLI commands and cannot be generated. */
const STATIC_SLASH_COMMANDS: SlashCommand[] = [
  {
    id: 'handoff',
    label: '/handoff',
    description: 'Open the handoff dialog for this conversation (trailing text becomes focus)',
    insert: '/handoff ',
    category: 'Conversation',
  },
  {
    // PAN-6057: answered by the dashboard (an inline banner), never sent to the agent.
    id: 'usage-limits',
    label: '/usage-limits',
    description: 'Show plan usage limits for this conversation',
    insert: '/usage-limits',
    category: 'Conversation',
  },
];

/** Dashboard-owned `/pan` help entry (PAN-5348): the CLI registry excludes `help`. */
const OVERDECK_HELP_SLASH_COMMAND: SlashCommand = {
  id: 'pan-help',
  label: '/pan',
  description: 'List the available Overdeck commands',
  insert: '/pan',
  category: 'Overdeck',
};

/**
 * A generated row and whether it acts on the conversation it is typed in
 * (PAN-6034): `/pan handoff …` and `/pan fork …`, whose manifest path starts
 * with `handoff` or `fork`. The flag stays out of `SlashCommand`.
 */
type GeneratedRow = readonly [conversationOnly: boolean, command: SlashCommand];

function isConversationOnlyPath(path: readonly string[]): boolean {
  return path[0] === 'handoff' || path[0] === 'fork';
}

const OVERDECK_SLASH_COMMANDS: GeneratedRow[] = COMPOSER_COMMAND_MANIFEST.map(entry => {
  const commandPath = entry.path.join(' ');
  return [isConversationOnlyPath(entry.path), {
    id: entry.id,
    label: entry.display,
    description: entry.description,
    insert: COMPOSER_COMMAND_INSERT_OVERRIDES[commandPath]
      ?? `${entry.display}${entry.args.length > 0 ? ' ' : ''}`,
    category: 'Overdeck',
  }];
});

const CURATED_OVERDECK_VARIANTS: GeneratedRow[] = COMPOSER_COMMAND_VARIANTS.map(variant => [isConversationOnlyPath(variant.path), {
  id: variant.id,
  label: variant.display,
  description: variant.description,
  insert: variant.insert,
  category: 'Overdeck',
}]);

export interface SlashCommandOptions {
  /**
   * Home (PAN-6034 FR-1): leave out what needs an open conversation — the
   * dashboard's own entries (`/handoff`, and `/usage-limits`, which the
   * conversation composer answers) and every `/pan handoff …` and
   * `/pan fork …` row.
   */
  excludeConversationOnly?: boolean;
}

export function getSlashCommands(
  harness: HarnessName,
  skillCommands: readonly SlashCommand[] = [],
  options: SlashCommandOptions = {},
): SlashCommand[] {
  const exclude = options.excludeConversationOnly === true;
  const generated = (rows: readonly GeneratedRow[]) => rows.filter(([conversationOnly]) => !(exclude && conversationOnly)).map(([, command]) => command);
  const behavior = getHarnessBehavior(harness);
  const nativeCommands = (behavior.nativeCommands ?? []).map(command => ({
    id: `native-${harness}-${command.name.slice(1)}`,
    label: command.name,
    description: command.description,
    insert: command.insert,
    category: `${behavior.displayName} native`,
  }));
  return [
    ...nativeCommands,
    ...(exclude ? [] : STATIC_SLASH_COMMANDS),
    OVERDECK_HELP_SLASH_COMMAND,
    ...generated(OVERDECK_SLASH_COMMANDS),
    ...generated(CURATED_OVERDECK_VARIANTS),
    ...(behavior.capabilities.skillInvocation !== null ? skillCommands : []),
  ];
}

/** Backward-compatible default for static imports and Claude Code tests. */
export const SLASH_COMMANDS: SlashCommand[] = getSlashCommands('claude-code');

export type { SlashCommand };
