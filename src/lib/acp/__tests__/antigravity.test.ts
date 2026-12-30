import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as NodeServices from '@effect/platform-node/NodeServices';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { ChildProcessSpawner } from 'effect/process';
import { describe, expect, it, vi } from 'vitest';
import type * as EffectAcpSchema from 'effect-acp/schema';

import { ANTIGRAVITY_AUTH_REQUIRED, antigravityGeminiDir, type AntigravityCredential } from '../../antigravity-auth.js';
import {
  ANTIGRAVITY_EFFORT_CONFIG_ID,
  AntigravityModelNotServedError,
  antigravityCheckedSetModel,
  antigravityModelNotServedMessage,
  antigravityOfferedModels,
  buildAntigravityAcpSpawnInput,
  clampAntigravityThoughtLevel,
  extractAntigravityTurnUsage,
  makeAntigravityAcpRuntime,
  resolveAntigravityAuthMethodId,
} from '../antigravity.js';
import { resolveAcpModelId, resolveAcpProviderSupport } from '../providers.js';

const initializeWith = (ids: readonly string[]): EffectAcpSchema.InitializeResponse =>
  ({ protocolVersion: 1, authMethods: ids.map((id) => ({ id, name: id })) }) as unknown as EffectAcpSchema.InitializeResponse;

/** The authMethods `agy acp` 1.5.14 advertised during planning (PRD finding 2). */
const AGY_AUTH_METHODS = ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'];

const API_KEY_CREDENTIAL: AntigravityCredential = {
  method: 'gemini-api-key',
  env: { GEMINI_API_KEY: 'test-gemini-key' },
  source: 'settings',
};

const SIGN_IN_CREDENTIAL: AntigravityCredential = { method: 'google-sign-in', env: {}, source: 'google-sign-in' };

const AGENT_PLATFORM_CREDENTIAL: AntigravityCredential = {
  method: 'agent-platform',
  env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' },
  source: 'agent-platform',
};

describe('Antigravity ACP spawn input (PAN-5587 D7)', () => {
  it('starts a persistent agy acp server in the isolated gemini dir', () => {
    const spawn = buildAntigravityAcpSpawnInput(
      { binaryPath: '/tools/agy', geminiDir: '/tmp-free/abs/dir' },
      '/workspace',
      { PATH: '/usr/bin' },
      API_KEY_CREDENTIAL,
    );
    expect(spawn.command).toBe('/tools/agy');
    expect(spawn.args).toEqual(['acp', '--gemini-dir', '/tmp-free/abs/dir']);
    expect(spawn.cwd).toBe('/workspace');
  });

  it('keeps the isolated gemini dir and passes no API key for a Google sign-in credential (PAN-6434)', () => {
    const spawn = buildAntigravityAcpSpawnInput(
      null,
      '/workspace',
      { PATH: '/usr/bin', GOOGLE_API_KEY: 'inherited-google', GEMINI_API_KEY: 'inherited-gemini' },
      SIGN_IN_CREDENTIAL,
    );
    expect(spawn.args).toEqual(['acp', '--gemini-dir', antigravityGeminiDir()]);
    expect(spawn.env).not.toHaveProperty('GEMINI_API_KEY');
    expect(spawn.env).not.toHaveProperty('GOOGLE_API_KEY');
  });

  it('falls back to agy on PATH when no binary path is configured', () => {
    expect(buildAntigravityAcpSpawnInput(null, '/workspace', {}, API_KEY_CREDENTIAL).command).toBe('agy');
  });

  it('drops inherited Google credentials and carries only the resolved key', () => {
    const spawn = buildAntigravityAcpSpawnInput(
      { geminiDir: '/tmp-free/abs/dir' },
      '/workspace',
      { PATH: '/usr/bin', GOOGLE_API_KEY: 'inherited-google', GEMINI_API_KEY: 'inherited-gemini' },
      API_KEY_CREDENTIAL,
    );
    expect(spawn.env).toEqual({ PATH: '/usr/bin', GEMINI_API_KEY: 'test-gemini-key' });
  });

  it('leaves no GEMINI_API_KEY for an Agent Platform credential', () => {
    const spawn = buildAntigravityAcpSpawnInput(
      { geminiDir: '/tmp-free/abs/dir' },
      '/workspace',
      { PATH: '/usr/bin', GEMINI_API_KEY: 'inherited-gemini', GOOGLE_CLOUD_PROJECT: 'inherited-project' },
      AGENT_PLATFORM_CREDENTIAL,
    );
    expect(spawn.env).toEqual({ PATH: '/usr/bin', GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'us-central1' });
    expect(spawn.env).not.toHaveProperty('GEMINI_API_KEY');
  });
});

describe('makeAntigravityAcpRuntime (PAN-5587 D5, D6)', () => {
  const runFactory = (geminiDir: string, credential: AntigravityCredential | undefined, onSpawn: () => void) =>
    Effect.runPromiseExit(
      makeAntigravityAcpRuntime({
        childProcessSpawner: ChildProcessSpawner.make(() =>
          Effect.sync(onSpawn).pipe(Effect.andThen(Effect.die(new Error('spawn stopped by test'))))),
        binaryPath: '/tools/agy',
        geminiDir,
        environment: {},
        cwd: '/workspace',
        clientInfo: { name: 'overdeck-test', version: '0.0.0' },
        ...(credential ? { credential } : {}),
      }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, SecureRandom.layerWebCrypto])),
    );

  it('creates the isolated gemini dir before agy is spawned', async () => {
    const root = await mkdtemp(join(tmpdir(), 'antigravity-runtime-'));
    const geminiDir = join(root, 'nested', 'antigravity');
    const existedAtSpawn: boolean[] = [];
    try {
      await runFactory(geminiDir, API_KEY_CREDENTIAL, () => existedAtSpawn.push(existsSync(geminiDir)));
      expect(existsSync(geminiDir)).toBe(true);
      expect(existedAtSpawn).toEqual([true]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('dies with ANTIGRAVITY_AUTH_REQUIRED and spawns nothing without a credential', async () => {
    let spawned = false;
    const exit = await runFactory(join(tmpdir(), 'antigravity-never-created'), undefined, () => { spawned = true; });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '').toContain(ANTIGRAVITY_AUTH_REQUIRED);
    expect(spawned).toBe(false);
  });
});

describe('Antigravity ACP auth method (PAN-5587 D3)', () => {
  it('selects gemini-api-key from the advertised methods', () => {
    expect(resolveAntigravityAuthMethodId(initializeWith(AGY_AUTH_METHODS), 'gemini-api-key')).toBe('gemini-api-key');
  });

  it('selects agent-platform when the credential asks for it', () => {
    expect(resolveAntigravityAuthMethodId(initializeWith(AGY_AUTH_METHODS), 'agent-platform')).toBe('agent-platform');
  });

  it('maps google-sign-in to the advertised oauth-personal method (PAN-6434 D1)', () => {
    expect(resolveAntigravityAuthMethodId(initializeWith(AGY_AUTH_METHODS), 'google-sign-in')).toBe('oauth-personal');
  });

  it('throws with ANTIGRAVITY_AUTH_REQUIRED when oauth-personal is not advertised', () => {
    expect(() => resolveAntigravityAuthMethodId(initializeWith(['gemini-api-key', 'agent-platform']), 'google-sign-in'))
      .toThrow(`Antigravity CLI does not offer google-sign-in auth. ${ANTIGRAVITY_AUTH_REQUIRED}`);
  });

  it('does not substitute another method for the API key', () => {
    expect(() => resolveAntigravityAuthMethodId(initializeWith(['oauth-personal', 'oauth-business']), 'gemini-api-key'))
      .toThrow('Antigravity CLI does not offer gemini-api-key auth.');
  });

  it('never returns an id outside the three methods', () => {
    expect(() => resolveAntigravityAuthMethodId(initializeWith(AGY_AUTH_METHODS), 'oauth-business' as never))
      .toThrow('Antigravity CLI does not offer oauth-business auth.');
  });
});

describe('clampAntigravityThoughtLevel (PAN-5587 D11)', () => {
  it('steps down to the highest offered level below the request', () => {
    expect(clampAntigravityThoughtLevel('medium', ['low', 'high'])).toBe('low');
    expect(clampAntigravityThoughtLevel('xhigh', ['low', 'medium', 'high'])).toBe('high');
  });

  it('keeps an offered level', () => {
    expect(clampAntigravityThoughtLevel('high', ['low', 'medium', 'high'])).toBe('high');
  });

  it('uses the lowest offered level when nothing ranks below the request', () => {
    expect(clampAntigravityThoughtLevel('low', ['medium', 'high'])).toBe('medium');
  });

  it('throws when no known level is offered', () => {
    expect(() => clampAntigravityThoughtLevel('high', ['turbo'])).toThrow('Antigravity offered no thought levels.');
  });
});

describe('extractAntigravityTurnUsage (PAN-5587 D12)', () => {
  it('maps ACP-standard usage onto the Overdeck model id', () => {
    const response = {
      stopReason: 'end_turn',
      usage: { inputTokens: 12101, outputTokens: 117, cachedReadTokens: 7739, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 19957 },
    } as unknown as EffectAcpSchema.PromptResponse;
    expect(extractAntigravityTurnUsage(response, 'gemini-4-argon')).toEqual({
      model: 'gemini-4-argon',
      source: 'antigravity',
      inputTokens: 12101,
      outputTokens: 117,
      cacheReadTokens: 7739,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    });
  });

  it('returns undefined for a turn without usage', () => {
    expect(extractAntigravityTurnUsage({ stopReason: 'end_turn' } as EffectAcpSchema.PromptResponse, 'gemini-4-argon')).toBeUndefined();
  });
});

/** PRD finding 1: the ACP `model` config option values agy's own Google sign-in offers. */
const FINDING_1_MODEL_VALUES = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-argon',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
];

function modelConfigOption(values: readonly string[]): EffectAcpSchema.SessionConfigOption {
  return {
    type: 'select',
    id: 'model',
    name: 'Model',
    currentValue: values[0] ?? '',
    options: values.map((value) => ({ name: value, value })),
  } as unknown as EffectAcpSchema.SessionConfigOption;
}

function groupedModelConfigOption(groups: ReadonlyArray<{ group: string; values: readonly string[] }>): EffectAcpSchema.SessionConfigOption {
  return {
    type: 'select',
    id: 'model',
    name: 'Model',
    currentValue: groups[0]?.values[0] ?? '',
    options: groups.map(({ group, values }) => ({ group, name: group, options: values.map((value) => ({ name: value, value })) })),
  } as unknown as EffectAcpSchema.SessionConfigOption;
}

describe('antigravityOfferedModels (PAN-6468 D6)', () => {
  it('returns the flat option values for an ungrouped model option', () => {
    expect(antigravityOfferedModels([modelConfigOption(FINDING_1_MODEL_VALUES)])).toEqual(FINDING_1_MODEL_VALUES);
  });

  it('flattens a grouped model option', () => {
    const grouped = groupedModelConfigOption([
      { group: 'Gemini', values: ['gemini-4-neon', 'gemini-4-carbon'] },
      { group: 'Claude', values: ['claude-opus-5-5'] },
    ]);
    expect(antigravityOfferedModels([grouped])).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5']);
  });

  it('is null when there is no model option', () => {
    expect(antigravityOfferedModels([])).toBeNull();
    expect(antigravityOfferedModels([{ type: 'boolean', id: 'other', name: 'Other', currentValue: true } as unknown as EffectAcpSchema.SessionConfigOption])).toBeNull();
  });
});

describe('antigravityModelNotServedMessage (PAN-6468 D6)', () => {
  it('names the model, the method label and the served list', () => {
    const message = antigravityModelNotServedMessage('gemini-4-argon', 'google-sign-in', FINDING_1_MODEL_VALUES);
    expect(message).toContain('"gemini-4-argon"');
    expect(message).toContain('Google sign-in');
    expect(message).toContain('claude-opus-5-5');
  });

  it('uses the Gemini API key and Agent Platform labels', () => {
    expect(antigravityModelNotServedMessage('x', 'gemini-api-key', [])).toContain('the Gemini API key');
    expect(antigravityModelNotServedMessage('x', 'agent-platform', [])).toContain('Agent Platform');
  });

  it('omits the orchestrator ids, which have no Overdeck id the operator can pick', () => {
    const message = antigravityModelNotServedMessage('gemini-4-argon', 'google-sign-in', FINDING_1_MODEL_VALUES);
    expect(message).not.toContain('orchestrator');
    expect(message).toContain('gemini-4-neon');
    expect(message).toContain('claude-sonnet-5-5');
  });
});

describe('antigravityCheckedSetModel (PAN-6468 D6)', () => {
  function fakeRuntime(options: readonly EffectAcpSchema.SessionConfigOption[]) {
    const setModel = vi.fn((_model: string) => Effect.void);
    return { runtime: { getConfigOptions: Effect.succeed(options), setModel }, setModel };
  }

  it('rejects a model agy does not offer and never calls the inner setModel (ac1)', async () => {
    const { runtime, setModel } = fakeRuntime([modelConfigOption(FINDING_1_MODEL_VALUES)]);
    const checked = antigravityCheckedSetModel(runtime, 'google-sign-in');
    const exit = await Effect.runPromiseExit(checked('gemini-4-argon'));
    expect(Exit.isFailure(exit)).toBe(true);
    const message = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '';
    expect(message).toContain('gemini-4-argon');
    expect(message).toContain('Google sign-in');
    expect(message).toContain('claude-opus-5-5');
    expect(setModel).not.toHaveBeenCalled();
    // A dedicated class (PAN-6468 D6), not a plain Error: the host's isAuthenticationFailure
    // check (which the D6 text's "credential" word would otherwise match) tests for it by
    // class, not message, so it never masks this error as a generic sign-in failure.
    const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect(defect).toBeInstanceOf(AntigravityModelNotServedError);
  });

  it('calls the inner setModel once for an offered model (ac2)', async () => {
    const { runtime, setModel } = fakeRuntime([modelConfigOption(FINDING_1_MODEL_VALUES)]);
    const checked = antigravityCheckedSetModel(runtime, 'google-sign-in');
    await Effect.runPromise(checked('gemini-4-neon'));
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith('gemini-4-neon');
  });

  it('runs the inner setModel without a check when there is no model option (ac3)', async () => {
    const { runtime, setModel } = fakeRuntime([]);
    const checked = antigravityCheckedSetModel(runtime, 'google-sign-in');
    await Effect.runPromise(checked('anything'));
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith('anything');
  });
});

describe('antigravity ACP provider support', () => {
  it('translates the Overdeck model id to the agy value', () => {
    expect(resolveAcpModelId('antigravity', 'gemini-3.1-pro-preview')).toBe('gemini-3.1-pro');
  });

  it('records the antigravity harness and its thought_level effort option', () => {
    const support = resolveAcpProviderSupport('antigravity');
    expect(support.harness).toBe('antigravity');
    expect(support.effortConfigId).toBe(ANTIGRAVITY_EFFORT_CONFIG_ID);
    expect(support.displayName).toBe('Antigravity');
    expect(typeof support.resolveCredential).toBe('function');
    expect(resolveAcpProviderSupport('grok').displayName).toBe('Grok Build');
  });
});
