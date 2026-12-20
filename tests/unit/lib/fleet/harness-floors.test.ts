import { describe, expect, it, vi } from 'vitest';

import { type BlockedModelDeps, findBlockedModel } from '../../../../src/lib/fleet/harness-floors.js';

const CODEX_PATH = '/home/u/.local/bin/codex';
const CLAUDE_PATH = '/home/u/.local/bin/claude';

function deps(overrides: BlockedModelDeps): Required<BlockedModelDeps> {
  return {
    configuredModels: () => [],
    isChatGptSignIn: async () => true,
    listInstalls: async () => [],
    readVersion: async () => null,
    ...overrides,
  };
}

describe('findBlockedModel (PAN-6906 D-4)', () => {
  it('names a configured model a below-floor Codex install blocks', async () => {
    const result = await findBlockedModel(
      { harnesses: ['codex'], binaryPath: CODEX_PATH },
      deps({
        configuredModels: () => [{ model: 'gpt-6.3-astra' }],
        readVersion: async (path) => (path === CODEX_PATH ? '0.157.1' : null),
      }),
    );

    expect(result).toEqual({ model: 'gpt-6.3-astra', minimum: '0.177.1', installed: '0.157.1' });
  });

  it('returns null when a second install meets the floor', async () => {
    const SECOND = '/opt/npm/bin/codex';
    const result = await findBlockedModel(
      { harnesses: ['codex'], binaryPath: CODEX_PATH },
      deps({
        configuredModels: () => [{ model: 'gpt-6.3-astra' }],
        listInstalls: async () => [SECOND],
        readVersion: async (path) => (path === CODEX_PATH ? '0.157.1' : '0.179.0'),
      }),
    );

    expect(result).toBeNull();
  });

  it('returns null for an API-key Codex sign-in', async () => {
    const result = await findBlockedModel(
      { harnesses: ['codex'], binaryPath: CODEX_PATH },
      deps({
        configuredModels: () => [{ model: 'gpt-6.3-astra' }],
        isChatGptSignIn: async () => false,
        readVersion: async () => '0.157.1',
      }),
    );

    expect(result).toBeNull();
  });

  it('returns null when the only floored model is not configured', async () => {
    const result = await findBlockedModel(
      { harnesses: ['codex'], binaryPath: CODEX_PATH },
      deps({
        configuredModels: () => [{ model: 'some-model-with-no-floor' }],
        readVersion: async () => '0.1.0',
      }),
    );

    expect(result).toBeNull();
  });

  it('names a configured model a below-floor Claude Code install blocks', async () => {
    const result = await findBlockedModel(
      { harnesses: ['claude-code'], binaryPath: CLAUDE_PATH },
      deps({
        configuredModels: () => [{ model: 'claude-sonnet-5-5' }],
        readVersion: async (path) => (path === CLAUDE_PATH ? '2.0.0' : null),
      }),
    );

    expect(result).toEqual({ model: 'claude-sonnet-5-5', minimum: '2.1.284', installed: '2.0.0' });
  });

  it('returns null and reads no version for a harness with no launch preflight', async () => {
    const readVersion = vi.fn(async () => '0.1.0');

    const result = await findBlockedModel({ harnesses: ['opencode'], binaryPath: '/usr/bin/opencode' }, deps({ readVersion }));

    expect(result).toBeNull();
    expect(readVersion).not.toHaveBeenCalled();
  });

  it('picks the model with the higher floor when two configured models are floored', async () => {
    const result = await findBlockedModel(
      { harnesses: ['codex'], binaryPath: CODEX_PATH },
      deps({
        configuredModels: () => [{ model: 'gpt-6.2-astra' }, { model: 'gpt-6.3-astra' }],
        readVersion: async () => '0.160.0',
      }),
    );

    expect(result).toEqual({ model: 'gpt-6.3-astra', minimum: '0.177.1', installed: '0.160.0' });
  });
});
