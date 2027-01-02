/** PAN-8465, PAN-8481: the one writer of `integrations.outgoing`. A real file in a temporary folder. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as load from '../../config-yaml/load.js';
import { saveQuestionsInSharedPlaces, saveShowOutgoingFirst, showsQuestionsInSharedPlaces } from '../outgoing-settings.js';

vi.mock('../../config-yaml/load.js', async (importOriginal) => {
  const original = await importOriginal<typeof load>();
  return { ...original, loadConfigSync: vi.fn(original.loadConfigSync) };
});

let dir: string;
let configPath: string;
const text = (): Promise<string> => readFile(configPath, 'utf8');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'outgoing-settings-'));
  configPath = join(dir, 'config.yaml');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('saveShowOutgoingFirst', () => {
  it('writes the one key and keeps the rest of the file', async () => {
    await writeFile(configPath, '# mine\nintegrations:\n  slack:\n    delegation: true\n');
    await saveShowOutgoingFirst(true, { configPath });
    expect(await text()).toBe('# mine\nintegrations:\n  slack:\n    delegation: true\n  outgoing:\n    show_first: true\n');
    await saveShowOutgoingFirst(false, { configPath });
    expect(await text()).toContain('show_first: false');
  });

  it('leaves a file without the key alone when it is to stay off', async () => {
    await writeFile(configPath, 'integrations:\n  slack:\n    delegation: true\n');
    await saveShowOutgoingFirst(false, { configPath });
    expect(await text()).toBe('integrations:\n  slack:\n    delegation: true\n');
  });
});

describe('saveQuestionsInSharedPlaces (PAN-8481)', () => {
  it('writes its own key beside the other one', async () => {
    await writeFile(configPath, 'integrations:\n  outgoing:\n    show_first: true # mine\n');
    await saveQuestionsInSharedPlaces(true, { configPath });
    expect(await text()).toBe('integrations:\n  outgoing:\n    show_first: true # mine\n    questions_in_shared_places: true\n');
    await saveQuestionsInSharedPlaces(false, { configPath });
    expect(await text()).toContain('questions_in_shared_places: false');
  });

  it('leaves a file without the key alone when it is to stay off', async () => {
    await writeFile(configPath, 'integrations:\n  slack:\n    delegation: true\n');
    await saveQuestionsInSharedPlaces(false, { configPath });
    expect(await text()).toBe('integrations:\n  slack:\n    delegation: true\n');
  });
});

describe('showsQuestionsInSharedPlaces (PAN-8481)', () => {
  it('shows nothing when the file cannot be read', () => {
    vi.mocked(load.loadConfigSync).mockImplementationOnce(() => { throw new Error('config.yaml: integrations.outgoing must be a mapping'); });
    expect(showsQuestionsInSharedPlaces()).toBe(false);
  });
});
