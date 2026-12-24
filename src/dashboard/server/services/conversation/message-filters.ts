import { hasPastedContentWrapper, stripPastedContentWrappers } from '../../../../lib/pasted-content.js';
import type { JsonlEntry } from './types.js';
import { claudeSlashCommandText } from '../../../../lib/transcript-slash-commands.js';

/**
 * Returns true for Claude Code internal injections that should not appear as user messages:
 *   - XML-tagged system context (<system-reminder>, etc.) — a `<command-name>`/
 *     `<command-message>` record is handled separately by renderableUserText()
 *     before this check runs (PAN-5690), so it no longer always matches here.
 *   - Skill file content injections ("Base directory for this skill: ...")
 *   - Compaction summary injections ("This session is being continued...")
 *   - Memory/hook injections ("Human:" prefix blocks, etc.)
 */
export function isSystemInjection(text: string): boolean {
  if (text.startsWith('<')) return true;
  if (text.startsWith('Base directory for this skill:')) return true;
  if (text.startsWith('This session is being continued from a previous conversation')) return true;
  if (text.startsWith('Human:') && text.includes('\n\nAssistant:')) return true;
  return false;
}

export function unwrapChannelMessage(text: string): string | null {
  const match = text.match(/^<channel\b[^>]*>\n?([\s\S]*?)\n?<\/channel>$/);
  return match ? match[1] : null;
}

/** The size note that Claude Code writes itself after a tool result with a scaled picture (PAN-7375). */
const IMAGE_NOTE = /^(?:\[Image: original \d+x\d+[^\]]*\]\s*)+$/;

/**
 * Claude Code wraps a long composer paste in <pasted_content> (PAN-4305), so the
 * operator's own text can start with '<' or hide a real injection inside a quote.
 * Unwrap before the plain isSystemInjection() check; the stripped text itself is
 * never re-checked, since an operator paste may legitimately start with '<'.
 *
 * `isMeta` is the record's own flag: the same image note typed by a person stays a message.
 */
export function renderableUserText(text: string, options: { slashCommands?: boolean; isMeta?: boolean } = {}): string | null {
  if (options.isMeta === true && IMAGE_NOTE.test(text)) return null;
  const channelText = unwrapChannelMessage(text);
  if (channelText !== null) return channelText;
  if (options.slashCommands !== false) {
    const slashText = claudeSlashCommandText(text);
    if (slashText !== null) return slashText;
  }
  if (hasPastedContentWrapper(text)) {
    const leading = text.trimStart();
    if (!leading.startsWith('<pasted_content') && isSystemInjection(leading)) return null;
    const pasted = stripPastedContentWrappers(text);
    return pasted ? pasted : null;
  }
  return isSystemInjection(text) ? null : text;
}

/** One paste is the whole record: nothing was typed before or after it. */
const ONE_PASTED_BLOCK = /^\s*<pasted_content\b[^>]*>(?:(?!<pasted_content\b)[\s\S])*<\/pasted_content\b[^>]*>\s*$/;

/**
 * What a Claude record alone says about who wrote it (PAN-7204 FR-3 rules 2 and
 * 7): `system` when it was not typed, `agent` when it is one pasted block, which
 * is how a delivered message arrives. A stored origin record overrides both.
 */
export function provisionalKind(
  entry: Pick<JsonlEntry, 'isMeta' | 'isSidechain' | 'scheduledTaskId' | 'origin' | 'promptSource'>,
  rawText: string,
): 'system' | 'agent' | undefined {
  const originKind = (entry.origin as { kind?: unknown } | null | undefined)?.kind;
  if (
    entry.isMeta === true
    || entry.isSidechain === true
    || entry.scheduledTaskId !== undefined
    || (typeof originKind === 'string' && originKind !== 'human')
    || entry.promptSource === 'system'
  ) return 'system';
  return ONE_PASTED_BLOCK.test(rawText) ? 'agent' : undefined;
}
