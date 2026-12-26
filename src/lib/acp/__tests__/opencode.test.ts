import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getHarnessBehavior, getHarness } from '@overdeck/contracts';
import {
  assertLaunchedOpenCodeVersion,
  buildOpenCodeAcpSpawnInput,
  OPENCODE_PRE_ALLOWED_PERMISSION,
  openCodeRetryFromUpdate,
  resolveOpenCodeAuthMethodId,
  translateOpenCodeAcpModelId,
} from '../opencode.js';
import { resolveAcpProviderSupport, resolveAcpModelId } from '../providers.js';
import { getProviderForModel, getBuiltInDefaultHarness } from '../../providers.js';
import { getModelProvider, isOpenRouterModel } from '../../model-fallback.js';
import { canUseHarness } from '../../harness-policy.js';
import { resolveExecutable } from '../../harness-binary.js';
import { generateLauncherScript } from '../../launcher-generator.js';
import { mergeConfigs } from '../../config-yaml/merge.js';

const routes = ['opencode', 'opencode-go'] as const;

describe('OpenCode Go and Zen', () => {
  it.each(routes)('keeps %s model IDs distinct from other providers', (provider) => {
    const model = `${provider}/kimi-k3`;
    expect(getProviderForModel(model).name).toBe(provider);
    expect(getModelProvider(model)).toBe(provider);
    expect(isOpenRouterModel(model)).toBe(false);
    expect(getBuiltInDefaultHarness(provider)).toBe('opencode');
    expect(resolveAcpModelId(provider, model)).toBe(model);
    expect(resolveAcpProviderSupport(provider).buildSpawnInput).toBe(buildOpenCodeAcpSpawnInput);
    expect(canUseHarness('opencode', model, 'api-key')).toEqual({ allowed: true });
    for (const harness of ['claude-code', 'ohmypi', 'codex', 'acp', 'kimi-code'] as const) {
      expect(canUseHarness(harness, model, 'api-key').allowed).toBe(false);
    }
  });

  it('does not route another provider through OpenCode', () => {
    expect(canUseHarness('opencode', 'k3', 'api-key').allowed).toBe(false);
    expect(() => translateOpenCodeAcpModelId('kimi/k3')).toThrow('Invalid OpenCode model');
  });

  it('starts a persistent ACP process with the selected binary and working directory', () => {
    const password = randomBytes(32).toString('hex');
    const inherited = { OPENCODE_API_KEY: 'test', OPENCODE_SERVER_PASSWORD: 'inherited', OPENCODE_SERVER_USERNAME: 'someone' };
    expect(buildOpenCodeAcpSpawnInput({ binaryPath: '/tools/open code' }, '/workspace', { mode: 'control-server', version: '1.19.6', server: { port: 43123, password } }, inherited)).toEqual({
      command: '/tools/open code',
      args: ['acp', '--hostname', '127.0.0.1', '--port', '43123'],
      cwd: '/workspace',
      env: {
        OPENCODE_API_KEY: 'test',
        OPENCODE_PERMISSION: OPENCODE_PRE_ALLOWED_PERMISSION,
        OPENCODE_SERVER_USERNAME: 'opencode',
        OPENCODE_SERVER_PASSWORD: password,
      },
    });
    expect(resolveOpenCodeAuthMethodId({ protocolVersion: 1, authMethods: [{ id: 'opencode-login', name: 'Login with opencode' }] })).toBe('opencode-login');
    expect(() => resolveOpenCodeAuthMethodId({ protocolVersion: 1, authMethods: [] })).toThrow('opencode auth login');
  });

  it('starts OpenCode 2.x without the 1.x flags and policy, and never with an inherited or repeated password (PAN-7028)', () => {
    const inherited = { OPENCODE_API_KEY: 'test', OPENCODE_SERVER_PASSWORD: 'inherited' };
    const build = () => buildOpenCodeAcpSpawnInput({ binaryPath: '/tools/opencode' }, '/workspace', { mode: 'stdio', version: '2.6.6' }, inherited);
    const input = build();
    expect(input).toEqual({
      command: '/tools/opencode',
      args: ['acp'],
      cwd: '/workspace',
      env: {
        OPENCODE_API_KEY: 'test',
        OPENCODE_SERVER_USERNAME: 'opencode',
        OPENCODE_SERVER_PASSWORD: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect(build().env).not.toEqual(input.env);
  });

  it('refuses an OpenCode of another major version than the one it probed (PAN-7028)', () => {
    const running = (version: string) => ({ protocolVersion: 1 as const, agentInfo: { name: 'OpenCode', version } });
    const launch = { mode: 'stdio', version: '2.6.6' } as const;
    expect(() => assertLaunchedOpenCodeVersion(running('1.19.6'), launch)).toThrow('OpenCode changed from 2.6.6 to 1.19.6');
    expect(() => assertLaunchedOpenCodeVersion(running('2.7.0'), launch)).not.toThrow();
    expect(() => assertLaunchedOpenCodeVersion({ protocolVersion: 1 }, launch)).not.toThrow();
  });

  it('reads the provider retry OpenCode 2.x reports in a session_info_update (PAN-7028)', () => {
    // Recorded from OpenCode 2.6.6 against a provider that answers 429.
    const retry = { attempt: 2, nextRetryAt: '2026-12-22T06:07:41.897Z', error: { type: 'provider.rate-limit', message: 'Rate limit exceeded.' } };
    const update = (meta: Record<string, unknown>) => openCodeRetryFromUpdate({ sessionUpdate: 'session_info_update', _meta: meta });
    expect(update({ 'opencode/retry': retry })).toEqual({ attempt: 2, message: 'Rate limit exceeded.' });
    expect(update({ 'opencode/retry': null })).toBeNull();
    expect(update({})).toBeUndefined();
    expect(openCodeRetryFromUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })).toBeUndefined();
  });

  it('finds the official installer location without relying on the dashboard PATH', async () => {
    expect(await resolveExecutable('opencode', {
      home: '/user', pathValue: '/usr/bin', allowLoginShell: false,
      accessExecutable: async (path) => { if (path !== '/user/.opencode/bin/opencode') throw new Error('missing'); },
    })).toBe('/user/.opencode/bin/opencode');
  });

  it('preserves existing harness behaviors and registers OpenCode with ACP lifecycle capabilities', () => {
    for (const harness of ['claude-code', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode'] as const) {
      expect(getHarness({ runtime: harness })).toBe(harness);
      expect(getHarnessBehavior(harness).displayName).toBeTruthy();
    }
    expect(getHarnessBehavior('opencode')).toMatchObject({
      displayName: 'OpenCode', launchCommandKind: 'acp-host', deliveryKind: 'acp-host-rpc',
      readinessKind: 'acp-host-ready', transcriptKind: 'acp-jsonl', supportsConversationStreaming: true,
    });
  });

  it('keeps OpenCode provider settings and overrides through config normalization', () => {
    const { config } = mergeConfigs({ models: { providers: {
      opencode: { enabled: true, harness: 'opencode' },
      'opencode-go': { enabled: true, harness: 'opencode' },
    } } });
    expect(config.enabledProviders.has('opencode')).toBe(true);
    expect(config.enabledProviders.has('opencode-go')).toBe(true);
    expect(config.providerHarnesses.opencode).toBe('opencode');
  });

  it.each(routes)('launches and resumes %s through the host with model and effort intact', (provider) => {
    const script = generateLauncherScript({
      role: 'work', baseCommand: 'acp-host', workingDir: '/workspace with spaces', harness: 'opencode',
      acpAgentId: 'conv-opencode', acpProvider: provider,
      acpWorkspace: '/workspace with spaces', acpBinaryPath: '/tools/opencode',
      acpContextFile: '/managed/context.md', model: `${provider}/kimi-k3`,
      resumeSessionId: 'ses_saved', acpEffort: 'high',
    });
    expect(script).toContain('acp-host.js');
    expect(script).toContain(`--provider '${provider}'`);
    expect(script).toContain(`--model '${provider}/kimi-k3'`);
    expect(script).toContain("--resume 'ses_saved'");
    expect(script).toContain("--effort 'high'");
    expect(script).not.toContain('opencode run');
  });
});
