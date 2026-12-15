import { describe, expect, it } from 'vitest';

import { mergeConfigs, stripProjectSecurity } from '../../config-yaml.js';

describe('config-yaml integrations block (PAN-6147)', () => {
  it('defaults Linear and GitHub delegation to off', () => {
    const { config } = mergeConfigs(null);
    expect(config.integrations).toEqual({ linear: { delegation: false }, github: { repositories: [], assignee: null } });
  });

  it('turns Linear delegation on from a global layer', () => {
    const { config } = mergeConfigs({ integrations: { linear: { delegation: true } } });
    expect(config.integrations.linear.delegation).toBe(true);
  });

  it('throws on a non-boolean delegation value, naming the key', () => {
    expect(() =>
      // @ts-expect-error — exercising runtime validation of bad input
      mergeConfigs({ integrations: { linear: { delegation: 'yes' } } }),
    ).toThrow(/integrations\.linear\.delegation must be true or false/);
  });

  it('throws when integrations is not a mapping', () => {
    // @ts-expect-error — exercising runtime validation of bad input
    expect(() => mergeConfigs({ integrations: [] })).toThrow(/integrations must be a mapping/);
  });

  it('a project-layer integrations block is stripped by stripProjectSecurity (D-15)', () => {
    const stripped = stripProjectSecurity({ integrations: { linear: { delegation: true } }, jev: {} });
    expect(stripped).toEqual({ jev: {} });

    const { config } = mergeConfigs(stripped);
    expect(config.integrations.linear.delegation).toBe(false);
  });
});

describe('config-yaml integrations.github block (PAN-6507)', () => {
  it('reads github without linear, in lower case and without duplicates', () => {
    const { config } = mergeConfigs({ integrations: { github: { repositories: ['Acme/Web', 'acme/web', 'acme/api.v2'], assignee: 'Acme-Overdeck' } } });
    expect(config.integrations).toEqual({
      linear: { delegation: false },
      github: { repositories: ['acme/web', 'acme/api.v2'], assignee: 'Acme-Overdeck' },
    });
  });

  it('reads linear without github', () => {
    const { config } = mergeConfigs({ integrations: { linear: { delegation: true } } });
    expect(config.integrations).toEqual({ linear: { delegation: true }, github: { repositories: [], assignee: null } });
  });

  it.each([['acme/web'], [['acme']], [['acme/web/x']], [['acme/web', 42]], [null]])('throws on repositories %j, naming the key', (repositories) => {
    expect(() => mergeConfigs({ integrations: { github: { repositories: repositories as string[] } } })).toThrow(
      /integrations\.github\.repositories must be a list of owner\/repo names/,
    );
  });

  it.each(['@acme', 'acme bot', '', 'a'.repeat(40), 42])('throws on assignee %j, naming the key', (assignee) => {
    expect(() => mergeConfigs({ integrations: { github: { assignee: assignee as string } } })).toThrow(
      /integrations\.github\.assignee must be a GitHub login or null/,
    );
  });

  it('throws when github is not a mapping', () => {
    // @ts-expect-error — exercising runtime validation of bad input
    expect(() => mergeConfigs({ integrations: { github: ['acme/web'] } })).toThrow(/integrations\.github must be a mapping/);
  });

  it('drops a github block from a project-layer file', () => {
    const stripped = stripProjectSecurity({ integrations: { github: { repositories: ['acme/web'] } }, jev: {} });
    expect(stripped).toEqual({ jev: {} });
    expect(mergeConfigs(stripped).config.integrations.github.repositories).toEqual([]);
  });
});
