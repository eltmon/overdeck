/** PAN-7720 WI-2: the Google Chat settings door edits one leaf of config.yaml and never leaves a file that does not load. */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { saveGoogleChatSpaceProject, turnOnGoogleChatDelegation } from '../google-chat-settings.js';
import { IntegrationsConfigError } from '../settings-door.js';

let dir: string;
let configPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-7720-settings-'));
  configPath = join(dir, 'config.yaml');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const text = () => readFile(configPath, 'utf8');
/** The file as the config loader parses it. */
const loaded = async () => yaml.load(await text()) as { integrations: { google_chat: Record<string, unknown> } };
const save = (space: string, project: string | null) => saveGoogleChatSpaceProject(space, project, { configPath });

describe('turnOnGoogleChatDelegation', () => {
  it('turns a hand-set false into true and keeps every other line', async () => {
    const before = [
      '# my machine',
      'models:',
      '  default: some-model # why',
      `tts: { note: "${'long '.repeat(60)}" }`,
      'integrations:',
      '  slack:',
      '    delegation: false',
      '  google_chat:',
      '    delegation: false # not yet',
      '    space_projects:',
      '      AAAAbcd1234: app # the app space',
      '',
    ].join('\n');
    await writeFile(configPath, before);

    await turnOnGoogleChatDelegation({ configPath });

    const old = before.split('\n');
    expect((await text()).split('\n').filter((line, index) => line !== old[index])).toEqual(['    delegation: true # not yet']);
  });

  it.each([
    ['no file', null],
    ['an empty file', ''],
    ['only comments', '# only this\n'],
    ['no integrations block', '# keep\njev:\n  model: x\n'],
    ['a null integrations block', 'integrations: # keep\njev:\n  model: x\n'],
    ['a null google_chat block', 'integrations:\n  # keep\n  linear: { delegation: true }\n  google_chat: # keep too\n'],
  ])('creates the missing maps: %s', async (_name, before) => {
    if (before !== null) await writeFile(configPath, before);

    await turnOnGoogleChatDelegation({ configPath });

    expect((await loaded()).integrations.google_chat).toEqual({ delegation: true });
    for (const comment of before?.match(/# .*/g) ?? []) expect(await text()).toContain(comment);
    if (before === null) expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  it('writes nothing when it is already on', async () => {
    const before = 'integrations: {google_chat:   {delegation: true}}';
    await writeFile(configPath, before);
    const { mtimeMs, ino } = await stat(configPath);

    await turnOnGoogleChatDelegation({ configPath });

    expect(await text()).toBe(before);
    expect(await stat(configPath)).toMatchObject({ mtimeMs, ino });
  });

  it.each([
    ['a YAML error', 'integrations:\n  google_chat: {\n'],
    ['a bad block of another provider', 'integrations:\n  github:\n    repositories: nope\n'],
    ['a list as the google_chat block', 'integrations:\n  google_chat: []\n'],
    ['a bad value beside an opt-in that is on', 'integrations:\n  google_chat:\n    delegation: true\n    space_projects: []\n'],
    ['a list as the whole file', '- integrations\n'],
    ['a google_chat block that is an alias', 'other: &shared { delegation: false }\nintegrations:\n  google_chat: *shared\n'],
  ])('refuses %s and keeps the bytes', async (_name, before) => {
    await writeFile(configPath, before);
    await expect(turnOnGoogleChatDelegation({ configPath })).rejects.toBeInstanceOf(IntegrationsConfigError);
    expect(await text()).toBe(before);
  });
});

describe('saveGoogleChatSpaceProject', () => {
  it('sets, changes and clears one space, keeps the comments and answers the whole map', async () => {
    await writeFile(configPath, 'integrations:\n  google_chat:\n    delegation: false\n    space_projects:\n      # mine\n      AAAAbcd1234: app # the team\n');

    await expect(save('BBBB', 'site')).resolves.toEqual({ AAAAbcd1234: 'app', BBBB: 'site' });
    await expect(save('AAAAbcd1234', 'docs')).resolves.toEqual({ AAAAbcd1234: 'docs', BBBB: 'site' });
    await expect(save('BBBB', null)).resolves.toEqual({ AAAAbcd1234: 'docs' });

    expect(await text()).toBe('integrations:\n  google_chat:\n    delegation: false\n    space_projects:\n      # mine\n      "AAAAbcd1234": "docs" # the team\n');
    // The space map never changes the opt-in.
    expect((await loaded()).integrations.google_chat).toEqual({ delegation: false, space_projects: { AAAAbcd1234: 'docs' } });
  });

  // To YAML these are numbers and null when they stand bare.
  it.each(['123456', '1e5', '-1', 'null'])('sets, changes and clears the space id %s as a quoted key', async (id) => {
    await writeFile(configPath, '# keep\nintegrations:\n  google_chat:\n    space_projects:\n      AAAA: app\n');

    await expect(save(id, 'site')).resolves.toEqual({ AAAA: 'app', [id]: 'site' });
    expect(await text()).toContain(`      "${id}": "site"\n`);
    await expect(save(id, 'docs')).resolves.toEqual({ AAAA: 'app', [id]: 'docs' });
    expect((await text()).match(new RegExp(`"${id}"`, 'g'))).toHaveLength(1);
    await expect(save(id, null)).resolves.toEqual({ AAAA: 'app' });
    expect(await text()).toBe('# keep\nintegrations:\n  google_chat:\n    space_projects:\n      AAAA: app\n');
  });

  it('finds a bare 123456 that somebody wrote by hand', async () => {
    const before = 'integrations:\n  google_chat:\n    space_projects:\n      123456: app\n';
    await writeFile(configPath, before);
    await expect(save('123456', 'site')).resolves.toEqual({ 123456: 'site' });
    expect(await text()).toBe('integrations:\n  google_chat:\n    space_projects:\n      "123456": "site"\n');

    await writeFile(configPath, before);
    await expect(save('123456', null)).resolves.toEqual({});
  });

  it('writes nothing for a value that is already there or a space that is not set', async () => {
    await expect(save('AAAA', null)).resolves.toEqual({});
    expect(existsSync(configPath)).toBe(false);

    const before = 'integrations: {google_chat:   {space_projects: {AAAA: app}}}';
    await writeFile(configPath, before);
    await expect(save('AAAA', 'app')).resolves.toEqual({ AAAA: 'app' });
    expect(await text()).toBe(before);
  });

  it.each(['2026-01-01', '1_000', 'true', 'null', 'a: b'])('stores the project key %s as text', async (key) => {
    await expect(save('AAAA', key)).resolves.toEqual({ AAAA: key });
  });

  it('refuses a value the loader would refuse, and keeps two edits made at once', async () => {
    await writeFile(configPath, 'jev:\n  model: x\n');
    await expect(save('spaces/AAAA', 'app')).rejects.toBeInstanceOf(IntegrationsConfigError);
    await expect(save('AAAA', '  ')).rejects.toBeInstanceOf(IntegrationsConfigError);
    expect(await text()).toBe('jev:\n  model: x\n');

    await Promise.all([save('AAAA', 'app'), save('BBBB', 'site')]);
    expect((await loaded()).integrations.google_chat).toEqual({ space_projects: { AAAA: 'app', BBBB: 'site' } });
  });
});
