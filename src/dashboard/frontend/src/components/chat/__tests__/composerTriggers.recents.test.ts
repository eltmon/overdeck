/**
 * PAN-6034 WI-11: recent skills first in Home's menus, and the bare name of a skill row.
 */
import { describe, expect, it } from 'vitest';
import {
  groupMentionSkillsByRecency,
  orderSlashSkillsByRecency,
  skillNameOfRow,
  toSkillMentionItems,
} from '../composerTriggers';
import type { SlashCommand } from '../slashCommandTypes';

const skill = (name: string, tag?: string): SlashCommand => ({
  id: `skill-${name}`, label: `/${name}`, description: name, insert: `/${name} `, category: 'Skills', ...(tag ? { tag } : {}),
});

describe('recent skills (PAN-6034)', () => {
  it('groups $ rows into Recently used, in recency order, then All skills', () => {
    const rows = toSkillMentionItems([skill('docx'), skill('pan-plan'), skill('bug-fix')], 'dollar', '');
    const grouped = groupMentionSkillsByRecency(rows, ['bug-fix', 'pan-plan']);
    expect(grouped.map((row) => [row.label, row.category])).toEqual([
      ['$bug-fix', 'Recently used'],
      ['$pan-plan', 'Recently used'],
      ['$docx', 'All skills'],
    ]);
  });

  it('puts recent skills first inside the / menu Skills group, after every command', () => {
    const command: SlashCommand = { id: 'pan-status', label: '/pan status', description: '', insert: '/pan status', category: 'Overdeck' };
    const ordered = orderSlashSkillsByRecency([command, skill('docx'), skill('pan-plan')], ['pan-plan']);
    expect(ordered.map((row) => row.id)).toEqual(['pan-status', 'skill-pan-plan', 'skill-docx']);
    expect(ordered.every((row) => row.category !== 'Recently used')).toBe(true);
  });

  it('keeps the tag on $ rows and reads the bare name from either menu', () => {
    const [row] = toSkillMentionItems([skill('bug-fix', 'yours')], 'slash', '');
    expect(row?.tag).toBe('yours');
    expect(skillNameOfRow(row!)).toBe('bug-fix');
    expect(skillNameOfRow(skill('docx'))).toBe('docx');
    expect(skillNameOfRow({ id: 'pan-status', label: '', description: '', insert: '' })).toBeNull();
  });
});
