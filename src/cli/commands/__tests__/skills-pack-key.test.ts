/** PAN-7837: `pan skills pack key` takes the key only from a hidden prompt and never prints it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class PackApiKeyError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return { PackApiKeyError, prompt: vi.fn(), packApiKeyState: vi.fn(), savePackApiKey: vi.fn() };
});

vi.mock('inquirer', () => ({ default: { prompt: mocks.prompt } }));
vi.mock('../../../lib/skill-packs/pack-api-key.js', () => ({
  PackApiKeyError: mocks.PackApiKeyError,
  packApiKeyState: mocks.packApiKeyState,
  savePackApiKey: mocks.savePackApiKey,
}));

import { offerPackKey, skillsPackKeyCommand } from '../skills-pack-key.js';

const KEY = 'typed-test-key';
const state = (saved: boolean) => ({ label: 'Stitch API key', getKeyUrl: 'https://stitch.withgoogle.com', saved });
let output: string[];
let isTTY: boolean | undefined;
const setTTY = (value: boolean | undefined) => Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });

beforeEach(() => {
  output = [];
  isTTY = process.stdin.isTTY;
  setTTY(true);
  vi.clearAllMocks();
  for (const method of ['log', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...a: unknown[]) => { output.push(a.join(' ')); });
  }
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  mocks.savePackApiKey.mockImplementation(async (_id: string, key: string) => state(key !== ''));
});

afterEach(() => {
  setTTY(isTTY);
  vi.restoreAllMocks();
});

describe('pan skills pack key', () => {
  it('saves the typed key from a hidden prompt without printing it', async () => {
    mocks.packApiKeyState.mockResolvedValue(state(false));
    mocks.prompt.mockResolvedValue({ key: ` ${KEY} ` });
    await skillsPackKeyCommand('stitch');
    expect(mocks.prompt.mock.calls[0]![0][0]).toMatchObject({ type: 'password', toggleMask: false });
    expect(mocks.prompt.mock.calls[0]![0][0]).not.toHaveProperty('mask');
    expect(mocks.savePackApiKey).toHaveBeenCalledWith('stitch', KEY);
    expect(output.join('\n')).toContain('Key saved for stitch.');
    expect(output.join('\n')).not.toContain(KEY);
  });

  it('deletes a saved key only after a yes', async () => {
    mocks.packApiKeyState.mockResolvedValue(state(true));
    mocks.prompt.mockResolvedValueOnce({ key: '' }).mockResolvedValueOnce({ remove: false });
    await skillsPackKeyCommand('stitch');
    expect(mocks.savePackApiKey).not.toHaveBeenCalled();
    mocks.prompt.mockResolvedValueOnce({ key: '' }).mockResolvedValueOnce({ remove: true });
    await skillsPackKeyCommand('stitch');
    expect(mocks.savePackApiKey).toHaveBeenCalledWith('stitch', '');
    expect(output.at(-1)).toBe('Key deleted for stitch.');
  });

  it('exits 1 without a terminal, for a pack without a key, and for a refused key', async () => {
    mocks.packApiKeyState.mockResolvedValue(state(false));
    setTTY(false);
    await expect(skillsPackKeyCommand('stitch')).rejects.toThrow('exit 1');
    expect(mocks.prompt).not.toHaveBeenCalled();
    setTTY(true);
    mocks.prompt.mockResolvedValue({ key: 'two words' });
    mocks.savePackApiKey.mockRejectedValueOnce(new mocks.PackApiKeyError('bad-key', 'the key must be one word'));
    await expect(skillsPackKeyCommand('stitch')).rejects.toThrow('exit 1');
    mocks.packApiKeyState.mockResolvedValue(null);
    await expect(skillsPackKeyCommand('vite')).rejects.toThrow('exit 1');
    expect(output.at(-1)).toContain('pack vite needs no API key');
  });
});

describe('offerPackKey after pack add', () => {
  it('asks when a key is needed and none is saved', async () => {
    mocks.packApiKeyState.mockResolvedValue(state(false));
    mocks.prompt.mockResolvedValue({ key: KEY });
    await offerPackKey('stitch');
    expect(mocks.savePackApiKey).toHaveBeenCalledWith('stitch', KEY);
  });

  it('does not ask for a saved key, for a pack without one, or without a terminal', async () => {
    mocks.packApiKeyState.mockResolvedValueOnce(state(true)).mockResolvedValueOnce(null).mockResolvedValue(state(false));
    await offerPackKey('stitch');
    await offerPackKey('vite');
    setTTY(false);
    await offerPackKey('stitch');
    expect(mocks.prompt).not.toHaveBeenCalled();
  });

  it('accepts an empty answer as later, and a refused key does not fail the add', async () => {
    mocks.packApiKeyState.mockResolvedValue(state(false));
    mocks.prompt.mockResolvedValueOnce({ key: '' });
    await offerPackKey('stitch');
    expect(mocks.savePackApiKey).not.toHaveBeenCalled();
    mocks.prompt.mockResolvedValueOnce({ key: 'two words' });
    mocks.savePackApiKey.mockRejectedValueOnce(new mocks.PackApiKeyError('bad-key', 'the key must be one word'));
    await offerPackKey('stitch');
    expect(output.at(-1)).toContain('try again with pan skills pack key stitch');
  });
});
