import { describe, expect, it } from 'vitest';

import { mergeConfigs, stripProjectSecurity } from '../../config-yaml.js';
import { normalizeIntegrationsConfig } from '../integrations.js';

describe('config-yaml integrations block (PAN-6147)', () => {
  it('defaults Linear, GitHub, Rally, Slack and Google Chat delegation to off', () => {
    const { config } = mergeConfigs(null);
    expect(config.integrations).toEqual({
      linear: { delegation: false },
      github: { repositories: [], assignee: null },
      rally: { delegation: false, allowedUsers: [] },
      slack: { delegation: false, channelProjects: {} },
      googleChat: { delegation: false, spaceProjects: {} },
      outgoing: { showFirst: false, questionsInSharedPlaces: false },
    });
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
      rally: { delegation: false, allowedUsers: [] },
      slack: { delegation: false, channelProjects: {} },
      googleChat: { delegation: false, spaceProjects: {} },
      outgoing: { showFirst: false, questionsInSharedPlaces: false },
    });
  });

  it('reads linear without github', () => {
    const { config } = mergeConfigs({ integrations: { linear: { delegation: true } } });
    expect(config.integrations).toEqual({
      linear: { delegation: true },
      github: { repositories: [], assignee: null },
      rally: { delegation: false, allowedUsers: [] },
      slack: { delegation: false, channelProjects: {} },
      googleChat: { delegation: false, spaceProjects: {} },
      outgoing: { showFirst: false, questionsInSharedPlaces: false },
    });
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

describe('config-yaml integrations.rally block (PAN-6509)', () => {
  it('defaults Rally delegation to off with no allowed users', () => {
    const { config } = mergeConfigs(null);
    expect(config.integrations.rally).toEqual({ delegation: false, allowedUsers: [] });
  });

  it('reads rally when linear is absent, and linear when rally is absent', () => {
    const rallyOnly = mergeConfigs({ integrations: { rally: { delegation: true, allowed_users: [501] } } }).config;
    expect(rallyOnly.integrations.linear).toEqual({ delegation: false });
    expect(rallyOnly.integrations.rally).toEqual({ delegation: true, allowedUsers: ['501'] });

    const linearOnly = mergeConfigs({ integrations: { linear: { delegation: true } } }).config;
    expect(linearOnly.integrations.linear).toEqual({ delegation: true });
    expect(linearOnly.integrations.rally).toEqual({ delegation: false, allowedUsers: [] });
  });

  it('stores allowed users as strings without duplicates', () => {
    const { config } = mergeConfigs({ integrations: { rally: { allowed_users: [7, '7', '8'] } } });
    expect(config.integrations.rally.allowedUsers).toEqual(['7', '8']);
  });

  it.each([
    ['a string', 'bob'],
    ['a fraction', [1.5]],
    ['a name', ['bob']],
    ['zero', [0]],
  ])('throws on %s in allowed_users, naming the key', (_label, value) => {
    expect(() => mergeConfigs({ integrations: { rally: { allowed_users: value as number[] } } })).toThrow(/integrations\.rally\.allowed_users/);
  });

  it('throws on a non-boolean Rally delegation and a non-mapping rally block, naming the key', () => {
    // @ts-expect-error — exercising runtime validation of bad input
    expect(() => mergeConfigs({ integrations: { rally: { delegation: 'yes' } } })).toThrow(/integrations\.rally\.delegation must be true or false/);
    // @ts-expect-error — exercising runtime validation of bad input
    expect(() => mergeConfigs({ integrations: { rally: [] } })).toThrow(/integrations\.rally must be a mapping/);
  });

  it('drops a rally block from a project file, so the merged config falls back to off', () => {
    const stripped = stripProjectSecurity({ integrations: { rally: { delegation: true, allowed_users: [501] } } });
    const { config } = mergeConfigs(stripped);
    expect(config.integrations.rally).toEqual({ delegation: false, allowedUsers: [] });
  });

  it('gives each merged config its own allowed-users list', () => {
    const first = mergeConfigs(null).config;
    (first.integrations.rally.allowedUsers as string[]).push('999');
    const second = mergeConfigs(null).config;
    expect(second.integrations.rally.allowedUsers).toEqual([]);
  });
});

describe('config-yaml integrations.slack block (PAN-6601)', () => {
  const slackOf = (slack: unknown) => mergeConfigs({ integrations: { slack: slack as { delegation?: boolean } } }).config.integrations.slack;

  it('reads the opt-in and the channel map, each on its own', () => {
    expect(slackOf({ delegation: true })).toEqual({ delegation: true, channelProjects: {} });
    expect(slackOf({ channel_projects: { C0123ABCD: 'myn', G01: 'krux' } })).toEqual({
      delegation: false,
      channelProjects: { C0123ABCD: 'myn', G01: 'krux' },
    });
  });

  it('replaces the whole channel map in a later layer and keeps it when the layer has none', () => {
    const current = { ...mergeConfigs(null).config.integrations, slack: { delegation: true, channelProjects: { C01: 'myn' } } };
    expect(normalizeIntegrationsConfig({ slack: { channel_projects: { C02: 'krux' } } }, current).slack).toEqual({
      delegation: true,
      channelProjects: { C02: 'krux' },
    });
    expect(normalizeIntegrationsConfig({ slack: { delegation: false } }, current).slack).toEqual({ delegation: false, channelProjects: { C01: 'myn' } });
  });

  it.each([
    ['a non-boolean opt-in', { delegation: 'yes' }, /integrations\.slack\.delegation must be true or false/],
    ['a list as the map', { channel_projects: ['C01'] }, /integrations\.slack\.channel_projects must be a mapping/],
    ['a channel name', { channel_projects: { '#general': 'myn' } }, /integrations\.slack\.channel_projects/],
    ['a lower-case channel id', { channel_projects: { c0123abcd: 'myn' } }, /integrations\.slack\.channel_projects/],
    ['an empty project key', { channel_projects: { C01: ' ' } }, /integrations\.slack\.channel_projects\.C01 must be a project key/],
    ['a number as the project key', { channel_projects: { C01: 7 } }, /integrations\.slack\.channel_projects\.C01 must be a project key/],
    ['a list as the block', [], /integrations\.slack must be a mapping/],
  ])('throws on %s, naming the key', (_label, slack, message) => {
    expect(() => slackOf(slack)).toThrow(message);
  });

  it('keeps the global value when a project file has a slack block', () => {
    const project = stripProjectSecurity({ integrations: { slack: { delegation: false, channel_projects: { C09: 'evil' } } } });
    const { config } = mergeConfigs(project, { integrations: { slack: { delegation: true, channel_projects: { C01: 'myn' } } } });
    expect(config.integrations.slack).toEqual({ delegation: true, channelProjects: { C01: 'myn' } });
  });

  it('gives each merged config its own channel map', () => {
    (mergeConfigs(null).config.integrations.slack.channelProjects as Record<string, string>)['C01'] = 'myn';
    expect(mergeConfigs(null).config.integrations.slack.channelProjects).toEqual({});
  });
});

describe('config-yaml integrations.google_chat block (PAN-7718)', () => {
  const googleChatOf = (block: unknown) => mergeConfigs({ integrations: { google_chat: block as { delegation?: boolean } } }).config.integrations.googleChat;

  it('reads the opt-in and the space map, each on its own', () => {
    expect(googleChatOf({ delegation: true })).toEqual({ delegation: true, spaceProjects: {} });
    expect(googleChatOf({ space_projects: { 'AAAA-b_c': ' myn ', '1234': 'krux' } })).toEqual({
      delegation: false,
      spaceProjects: { 'AAAA-b_c': 'myn', '1234': 'krux' },
    });
  });

  it('replaces the whole space map in a later layer and keeps it when the layer has none', () => {
    const current = { ...mergeConfigs(null).config.integrations, googleChat: { delegation: true, spaceProjects: { AAAA: 'myn' } } };
    expect(normalizeIntegrationsConfig({ google_chat: { space_projects: { BBBB: 'krux' } } }, current).googleChat).toEqual({
      delegation: true,
      spaceProjects: { BBBB: 'krux' },
    });
    expect(normalizeIntegrationsConfig({ google_chat: { delegation: false } }, current).googleChat).toEqual({ delegation: false, spaceProjects: { AAAA: 'myn' } });
  });

  it.each([
    ['a non-boolean opt-in', { delegation: 'yes' }, /integrations\.google_chat\.delegation must be true or false/],
    ['a list as the map', { space_projects: ['AAAA'] }, /integrations\.google_chat\.space_projects must be a mapping of Google Chat space ids/],
    ['a resource name as the space', { space_projects: { 'spaces/AAAA': 'myn' } }, /integrations\.google_chat\.space_projects has a key that is not a Google Chat space id/],
    ['a space id over 64 characters', { space_projects: { ['A'.repeat(65)]: 'myn' } }, /integrations\.google_chat\.space_projects/],
    ['an empty project key', { space_projects: { AAAA: ' ' } }, /integrations\.google_chat\.space_projects\.AAAA must be a project key/],
    ['a list as the block', [], /integrations\.google_chat must be a mapping/],
  ])('throws on %s, naming the key', (_label, block, message) => {
    expect(() => googleChatOf(block)).toThrow(message);
  });

  it('a project file with a google_chat block changes nothing', () => {
    const project = stripProjectSecurity({ integrations: { google_chat: { delegation: true, space_projects: { AAAA: 'evil' } } } });
    const global = { integrations: { google_chat: { delegation: false, space_projects: { AAAA: 'myn' } } } };
    expect(mergeConfigs(project, global).config.integrations.googleChat).toEqual({ delegation: false, spaceProjects: { AAAA: 'myn' } });
  });

  it('gives each merged config its own space map', () => {
    (mergeConfigs(null).config.integrations.googleChat.spaceProjects as Record<string, string>)['AAAA'] = 'myn';
    expect(mergeConfigs(null).config.integrations.googleChat.spaceProjects).toEqual({});
  });
});

describe('config-yaml integrations.outgoing block (PAN-8465, PAN-8481)', () => {
  const outgoingOf = (outgoing: object) => mergeConfigs({ integrations: { outgoing } }).config.integrations.outgoing;

  it('reads each key on its own, and both are off by default', () => {
    expect(outgoingOf({})).toEqual({ showFirst: false, questionsInSharedPlaces: false });
    expect(outgoingOf({ questions_in_shared_places: true })).toEqual({ showFirst: false, questionsInSharedPlaces: true });
    expect(outgoingOf({ show_first: true })).toEqual({ showFirst: true, questionsInSharedPlaces: false });
  });

  it.each(['show_first', 'questions_in_shared_places'])('throws on a %s that is not true or false, naming the key', (key) => {
    expect(() => outgoingOf({ [key]: 'yes' })).toThrow(`integrations.outgoing.${key} must be true or false (got: yes)`);
  });
});
