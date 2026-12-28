/** PAN-6603 WI-1: the Slack settings door edits one leaf of config.yaml and never leaves a file that does not load. */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { IntegrationsConfigError, saveSlackChannelProject, turnOnSlackDelegation } from '../slack-settings.js';

let dir: string;
let configPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-6603-settings-'));
  configPath = join(dir, 'config.yaml');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const text = () => readFile(configPath, 'utf8');
/** The file as the config loader parses it. */
const loaded = async () => yaml.load(await text()) as { integrations: { slack: Record<string, unknown> } };

describe('turnOnSlackDelegation', () => {
  it('turns a hand-set false into true and keeps every other line', async () => {
    const before = [
      '# my machine',
      'models:',
      '  default: some-model # why',
      `tts: { note: "${'long '.repeat(60)}" }`,
      'integrations:',
      '  # linear first',
      '  linear:',
      '    delegation: true',
      '  slack:',
      '    delegation: false # not yet',
      '    channel_projects:',
      '      C0123ABCD: app # the app channel',
      '',
    ].join('\n');
    await writeFile(configPath, before);

    await turnOnSlackDelegation({ configPath });

    const lines = (await text()).split('\n');
    const old = before.split('\n');
    expect(lines.filter((line, index) => line !== old[index])).toEqual(['    delegation: true # not yet']);
  });

  it.each([
    ['no file', null],
    ['an empty file', ''],
    ['only comments', '# only this\n'],
    ['no integrations block', '# keep\njev:\n  model: x\n'],
    ['a null integrations block', 'integrations: # keep\njev:\n  model: x\n'],
    ['a null slack block', 'integrations:\n  # keep\n  linear: { delegation: true }\n  slack: # keep too\n'],
  ])('creates the missing maps: %s', async (_name, before) => {
    if (before !== null) await writeFile(configPath, before);

    await turnOnSlackDelegation({ configPath });

    expect((await loaded()).integrations.slack).toEqual({ delegation: true });
    for (const comment of before?.match(/# .*/g) ?? []) expect(await text()).toContain(comment);
    if (before === null) expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  it('writes nothing when it is already on', async () => {
    const before = 'integrations: {slack:   {delegation: true}}';
    await writeFile(configPath, before);
    const { mtimeMs, ino } = await stat(configPath);

    await turnOnSlackDelegation({ configPath });

    expect(await text()).toBe(before);
    expect(await stat(configPath)).toMatchObject({ mtimeMs, ino });
  });

  it.each([
    ['a YAML error', 'integrations:\n  slack: {\n'],
    ['a bad block of another provider', 'integrations:\n  github:\n    repositories: nope\n'],
    ['a list as the slack block', 'integrations:\n  slack: []\n'],
    ['a bad value beside an opt-in that is on', 'integrations:\n  slack:\n    delegation: true\n    channel_projects: []\n'],
    ['a project key that the loader reads as a date', 'integrations:\n  slack:\n    channel_projects:\n      C0123ABCD: 2026-01-01\n'],
    ['a list as the whole file', '- integrations\n'],
    ['a slack block that is an alias', 'other: &shared { delegation: false }\nintegrations:\n  slack: *shared\n'],
  ])('refuses %s and keeps the bytes', async (_name, before) => {
    await writeFile(configPath, before);
    await expect(turnOnSlackDelegation({ configPath })).rejects.toBeInstanceOf(IntegrationsConfigError);
    expect(await text()).toBe(before);
  });

  it('does not quote the failing line, which can hold a key', async () => {
    await writeFile(configPath, 'keys:\n  api: "hidden-value\n');
    const error = await turnOnSlackDelegation({ configPath }).catch((caught: unknown) => caught as Error);
    expect((error as Error).message).toContain('YAML syntax error');
    expect((error as Error).message).not.toContain('hidden-value');
  });
});

describe('saveSlackChannelProject', () => {
  it('sets, changes and clears one channel and answers the whole map', async () => {
    await writeFile(configPath, 'integrations:\n  slack:\n    delegation: false\n    channel_projects:\n      # mine\n      C0123ABCD: app\n');

    await expect(saveSlackChannelProject('G0456WXYZ', 'site', { configPath })).resolves.toEqual({ C0123ABCD: 'app', G0456WXYZ: 'site' });
    await expect(saveSlackChannelProject('C0123ABCD', 'docs', { configPath })).resolves.toEqual({ C0123ABCD: 'docs', G0456WXYZ: 'site' });
    await expect(saveSlackChannelProject('G0456WXYZ', null, { configPath })).resolves.toEqual({ C0123ABCD: 'docs' });

    expect(await text()).toContain('# mine');
    // The channel map never changes the opt-in.
    expect((await loaded()).integrations.slack).toEqual({ delegation: false, channel_projects: { C0123ABCD: 'docs' } });
  });

  it('writes nothing for a value that is already there or a channel that is not set', async () => {
    await expect(saveSlackChannelProject('C0123ABCD', null, { configPath })).resolves.toEqual({});
    expect(existsSync(configPath)).toBe(false);

    const before = 'integrations: {slack:   {channel_projects: {C0123ABCD: app}}}';
    await writeFile(configPath, before);
    await expect(saveSlackChannelProject('C0123ABCD', 'app', { configPath })).resolves.toEqual({ C0123ABCD: 'app' });
    expect(await text()).toBe(before);
  });

  it.each(['2026-01-01', '1_000', 'true', 'null', 'a: b'])('stores the project key %s as text', async (key) => {
    await expect(saveSlackChannelProject('C0123ABCD', key, { configPath })).resolves.toEqual({ C0123ABCD: key });
  });

  it('refuses a value the loader would refuse, and keeps two edits made at once', async () => {
    await writeFile(configPath, 'jev:\n  model: x\n');
    await expect(saveSlackChannelProject('#general', 'app', { configPath })).rejects.toBeInstanceOf(IntegrationsConfigError);
    await expect(saveSlackChannelProject('C0123ABCD', '  ', { configPath })).rejects.toBeInstanceOf(IntegrationsConfigError);
    expect(await text()).toBe('jev:\n  model: x\n');

    await Promise.all([saveSlackChannelProject('C0123ABCD', 'app', { configPath }), saveSlackChannelProject('G0456WXYZ', 'site', { configPath })]);
    expect((await loaded()).integrations.slack).toEqual({ channel_projects: { C0123ABCD: 'app', G0456WXYZ: 'site' } });
  });
});
