/**
 * PAN-7868 WI-5: descriptions people see in the composer's / menu hold no
 * issue number, and scripts/generate-slash-commands.mjs refuses one.
 */
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { COMPOSER_COMMAND_MANIFEST, COMPOSER_COMMAND_VARIANTS } from '@overdeck/contracts';
import { issueNumbersIn, readSkillEntries, skillDescription } from '../../scripts/lib/visible-descriptions.mjs';

describe('issueNumbersIn (PAN-7868)', () => {
  it('names each entry with an issue number and the number', () => {
    expect(issueNumbersIn([
      { name: '/pan a', description: 'Pack state (PAN-2444)' },
      { name: 'b', description: 'See #7868 and MIN-12.' },
    ])).toEqual([
      { name: '/pan a', match: 'PAN-2444' },
      { name: 'b', match: '#7868' },
      { name: 'b', match: 'MIN-12' },
    ]);
  });

  it.each(['Fix FIX-1', 'Use GPT-5', 'Take step #42', 'Run pan plan'])('accepts %j', (description) => {
    expect(issueNumbersIn([{ name: 'x', description }])).toEqual([]);
  });
});

describe('skillDescription (PAN-7868)', () => {
  it('reads plain and block descriptions', () => {
    expect(skillDescription('---\nname: a\ndescription: "One: two"\n---\n# A')).toBe('One: two');
    expect(skillDescription('---\ndescription: >\n  One\n  two (PAN-1)\n---\n')).toContain('One two (PAN-1)');
  });

  it('skips a file without front matter or description', () => {
    expect(skillDescription('# A\n\ndescription: x')).toBeNull();
    expect(skillDescription('---\nname: a\n---\n')).toBeNull();
  });
});

describe('the committed descriptions (PAN-7868)', () => {
  it('hold no issue number', async () => {
    const commands = [
      ...COMPOSER_COMMAND_MANIFEST.map(({ display, description }) => ({ name: display, description })),
      ...COMPOSER_COMMAND_VARIANTS.map(({ display, description }) => ({ name: display, description })),
    ];
    expect(issueNumbersIn(commands)).toEqual([]);

    const skills = await readSkillEntries(resolve(__dirname, '../../sync-sources/skills'));
    expect(skills.length).toBeGreaterThan(100);
    expect(issueNumbersIn(skills)).toEqual([]);
  });
});
