/**
 * PAN-6034 WI-9: Home's / menu leaves out commands that need an open
 * conversation; the conversation composer's list is unchanged.
 */
import { describe, expect, it } from 'vitest';
import { getSlashCommands, SLASH_COMMANDS } from '../slashCommands';

const conversationOnly = (label: string) => /^\/(?:handoff|pan handoff|pan fork)(?:\s|$)/.test(label);

describe('getSlashCommands excludeConversationOnly (PAN-6034)', () => {
  it('returns the same list as before without the option', () => {
    const list = getSlashCommands('claude-code');
    expect(list).toEqual(SLASH_COMMANDS);
    expect(list.some((command) => command.label === '/handoff')).toBe(true);
    expect(list.some((command) => command.label === '/pan fork')).toBe(true);
    expect(list.some((command) => command.label.startsWith('/pan handoff'))).toBe(true);
  });

  it('leaves out /handoff, /pan handoff and /pan fork rows with the option', () => {
    const list = getSlashCommands('claude-code', [], { excludeConversationOnly: true });
    expect(list.filter((command) => conversationOnly(command.label))).toEqual([]);
    expect(list.some((command) => command.label === '/usage-limits')).toBe(false);
  });

  it('keeps /pan and /pan status with the option', () => {
    const labels = getSlashCommands('claude-code', [], { excludeConversationOnly: true }).map((command) => command.label);
    expect(labels).toContain('/pan');
    expect(labels).toContain('/pan status');
  });
});
