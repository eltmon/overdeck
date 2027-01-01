/** PAN-8316 WI-3: the default model is one leaf of config.yaml, and its provider is on afterwards. */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { clearConfigCache, getGlobalConfigPath, loadConfigSync } from '../config-yaml.js';
import { writeDefaultConversationModel } from '../conversation-default-write.js';

/** The config.yaml of this test file's own home (`tests/setup/overdeck-home.ts`). */
const path = getGlobalConfigPath();
const text = () => readFileSync(path, 'utf8');
const reset = () => {
  rmSync(path, { force: true });
  clearConfigCache();
};
beforeEach(reset);
afterEach(reset);

/** Writes the default model of Google into this config and returns what stands under `models`. */
async function write(config: string | null, provider: 'google' | 'anthropic' = 'google', model = 'gemini-4-carbon') {
  if (config !== null) writeFileSync(path, config);
  await writeDefaultConversationModel(model, provider);
  return (parse(text()) as { models: { default_conversation_model: string; providers?: Record<string, unknown> } }).models;
}

describe('writeDefaultConversationModel', () => {
  it('keeps comments and every other key', async () => {
    const models = await write([
      '# my machine', 'dashboard:', '  port: 4010 # not the usual one', 'models:', '  # the cheap one',
      '  default_conversation_model: claude-sonnet-5-5', '  title_model: claude-haiku-5-5', '  providers:', '    openai: true', '',
    ].join('\n'));
    expect(models).toEqual({ default_conversation_model: 'gemini-4-carbon', title_model: 'claude-haiku-5-5', providers: { openai: true, google: true } });
    for (const kept of ['# my machine', 'port: 4010 # not the usual one', '# the cheap one']) expect(text()).toContain(kept);
    const { config } = loadConfigSync();
    expect(config.defaultConversationModel).toBe('gemini-4-carbon');
    expect([...config.enabledProviders]).toEqual(expect.arrayContaining(['google', 'openai', 'anthropic']));
  });

  it.each<[string, string, unknown]>([
    ['true', 'google: true', true],
    ['false', 'google: false', true],
    ['empty', 'google:', true],
    ['a map that is off', 'google: { enabled: false, harness: antigravity }', { enabled: true, harness: 'antigravity' }],
    ['a map without the switch', 'google: { antigravity_auth: google-sign-in }', { antigravity_auth: 'google-sign-in', enabled: true }],
    ['a map that is on', 'google: { enabled: true, plan: pro }', { enabled: true, plan: 'pro' }],
  ])('turns on a provider whose entry is %s', async (_case, entry, expected) => {
    expect((await write(`models:\n  providers:\n    ${entry}\n`)).providers).toEqual({ google: expected });
  });

  it.each([['no file', null], ['an empty file', ''], ['an empty models key', 'models:\n'], ['an empty providers key', 'models:\n  providers:\n']])('works with %s', async (_case, config) => {
    expect(await write(config)).toEqual({ default_conversation_model: 'gemini-4-carbon', providers: { google: true } });
  });

  it('adds no entry for Anthropic, which is on without one, and turns it on when it is off', async () => {
    expect(await write(null, 'anthropic', 'claude-opus-5-5')).toEqual({ default_conversation_model: 'claude-opus-5-5' });
    expect((await write('models: { providers: { anthropic: false } }\n', 'anthropic', 'claude-opus-5-5')).providers).toEqual({ anthropic: true });
  });

  it('keeps a default model that is there when only an unset one may be written', async () => {
    const config = 'models:\n  default_conversation_model: claude-sonnet-5-5\n';
    writeFileSync(path, config);
    expect(await writeDefaultConversationModel('gpt-6-luna', 'openai', { onlyIfUnset: true })).toBe(false);
    expect(text()).toBe(config);
    writeFileSync(path, 'models:\n  title_model: claude-haiku-5-5\n');
    expect(await writeDefaultConversationModel('gpt-6-luna', 'openai', { onlyIfUnset: true })).toBe(true);
    expect(parse(text())).toMatchObject({ models: { default_conversation_model: 'gpt-6-luna', title_model: 'claude-haiku-5-5' } });
  });

  it('leaves a file that does not parse as it is', async () => {
    const broken = 'models:\n  providers: { google: [\n';
    await expect(write(broken)).rejects.toThrow();
    expect(text()).toBe(broken);
  });
});
