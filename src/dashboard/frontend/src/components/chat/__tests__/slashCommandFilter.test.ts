/**
 * PAN-7868 WI-3: the `/` menu's search ranks name hits before description
 * hits over all groups, and reads `-` and a space as the same character.
 */
import { describe, expect, it } from 'vitest';
import { DESCRIPTION_HITS_CATEGORY, filterCommands } from '../slashCommandFilter';
import { toSkillSlashCommands } from '../skillSlashCommands';
import { getSlashCommands } from '../slashCommands';
import type { SlashCommand } from '../slashCommandTypes';

const SKILLS = toSkillSlashCommands({
  skills: ['bug-fix', 'pan-consolidate-conversations', 'pan-plan', 'pan-start'].map((name) => ({
    name, description: `About ${name}.`, enabled: true,
  })),
}, 'slash');
const COMMANDS = getSlashCommands('claude-code', SKILLS);

const labels = (filter: string, commands: SlashCommand[] = COMMANDS) => filterCommands(commands, filter).map((command) => command.label);
const row = (label: string, description = ''): SlashCommand => ({ id: label, label, description, insert: label, category: 'Overdeck' });

describe('filterCommands ranks (PAN-7868)', () => {
  it('orders whole name, start, inside, description, each in the typed spelling first', () => {
    const rows = [
      row('/x', 'has a-b in it'),
      row('/z a b'),
      row('/z a-b'),
      row('/a b c'),
      row('/a-b-c'),
      row('/a-b'),
      row('/none'),
    ];
    expect(labels('a-b', rows)).toEqual(['/a-b', '/a-b-c', '/a b c', '/z a-b', '/z a b', '/x']);
  });

  it('puts description hits last, under their own heading', () => {
    const [first, second] = filterCommands([row('/x', 'Model helper'), row('/model')], 'model');
    expect(first).toMatchObject({ label: '/model', category: 'Overdeck' });
    expect(second).toMatchObject({ label: '/x', category: DESCRIPTION_HITS_CATEGORY });
  });

  it('keeps the full list and its order for an empty filter', () => {
    expect(filterCommands(COMMANDS, '')).toEqual(COMMANDS);
  });

  it('finds /pan with a trailing space, and nothing by description for spaces alone', () => {
    expect(labels('pan ', [row('/pan'), row('/pan start'), row('/x', 'the pan')])).toEqual(['/pan', '/pan start', '/x']);
    expect(filterCommands(COMMANDS, ' ').some((command) => command.category === DESCRIPTION_HITS_CATEGORY)).toBe(false);
  });
});

describe('filterCommands greyed rows (PAN-7868)', () => {
  const greyed = (label: string, description = '') => ({ ...row(label, description), category: 'Skills', disabledReason: 'No.' });
  const rows = [greyed('/docx-late'), greyed('/docx', 'Word files'), row('/my docx'), row('/x', 'docx helper')];

  it('come after every row that can be picked, best name match first', () => {
    expect(labels('docx', rows)).toEqual(['/my docx', '/x', '/docx', '/docx-late']);
  });

  it('do not match by description, an empty filter or spaces', () => {
    expect(labels('word', rows)).toEqual([]);
    expect(labels('', rows)).toEqual(['/my docx', '/x']);
    expect(labels(' ', rows)).not.toContain('/docx');
  });
});

describe('filterCommands with the real commands (PAN-7868)', () => {
  it('pan-: the pan-… skills, then the /pan commands, then description hits', () => {
    const rows = filterCommands(COMMANDS, 'pan-');
    expect(rows.slice(0, 3).map((command) => command.label)).toEqual(['/pan-consolidate-conversations', '/pan-plan', '/pan-start']);
    const kinds = rows.map((command) => (
      command.category === DESCRIPTION_HITS_CATEGORY ? 'description' : command.category === 'Skills' ? 'skill' : 'command'
    ));
    expect(kinds.lastIndexOf('skill')).toBe(2);
    expect(rows[3]?.label.startsWith('/pan')).toBe(true);
    const firstDescription = kinds.indexOf('description');
    if (firstDescription >= 0) expect(kinds.slice(firstDescription).every((kind) => kind === 'description')).toBe(true);
  });

  it('pan-: finds nothing through an issue number in a description', () => {
    const hits = filterCommands(COMMANDS, 'pan-').filter((command) => command.category === DESCRIPTION_HITS_CATEGORY);
    expect(hits.filter((command) => /PAN-\d/.test(command.description))).toEqual([]);
    expect(labels('pan-2444')).toEqual([]);
  });

  it('consol: the command, then the skill', () => {
    expect(labels('consol').slice(0, 2)).toEqual(['/pan browser console', '/pan-consolidate-conversations']);
  });

  it('consolidate: only that skill by name', () => {
    const byName = filterCommands(COMMANDS, 'consolidate').filter((command) => command.category !== DESCRIPTION_HITS_CATEGORY);
    expect(byName.map((command) => command.label)).toEqual(['/pan-consolidate-conversations']);
  });

  it('pan-plan: the skill, then the command', () => {
    expect(labels('pan-plan').slice(0, 2)).toEqual(['/pan-plan', '/pan plan']);
  });

  it('pan plan: the command and its subcommand, then the skill', () => {
    const rows = labels('pan plan');
    expect(rows.slice(0, 2)).toEqual(['/pan plan', '/pan plan finalize']);
    expect(rows).toContain('/pan-plan');
  });

  it.each(['ovr sync', 'overdeck sync'])('%s finds /pan sync first', (filter) => {
    expect(labels(filter)[0]).toBe('/pan sync');
  });
});
