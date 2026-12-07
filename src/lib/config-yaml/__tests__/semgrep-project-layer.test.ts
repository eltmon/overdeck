import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG, mergeConfigs, stripProjectSecurity, type YamlConfig } from '../../config-yaml.js';

describe('config-yaml project-layer security strip (PAN-4585 FR-11)', () => {
  it('removes security but keeps other keys', () => {
    expect(
      stripProjectSecurity({ security: { semgrep: { enabled: true } }, jev: {} }),
    ).toEqual({ jev: {} });
  });

  it('removes mcp.public but keeps mcp.agents (PAN-4947 D-2)', () => {
    expect(stripProjectSecurity({ mcp: { agents: false, public: { enabled: true } } })).toEqual({
      mcp: { agents: false },
    });
  });

  it('returns null unchanged', () => {
    expect(stripProjectSecurity(null)).toBeNull();
  });

  it('cannot be used to force-disable a global-layer enable', () => {
    const { config } = mergeConfigs(
      stripProjectSecurity({ security: { semgrep: { enabled: false } } }),
      { security: { semgrep: { enabled: true } } },
    );
    expect(config.security.semgrep.enabled).toBe(true);
  });
});

describe('config-yaml project-layer launch keys (PAN-6231)', () => {
  it('removes kimiCode.binaryPath', () => {
    expect(stripProjectSecurity({ kimiCode: { binaryPath: '/x' }, jev: {} })).toEqual({ kimiCode: {}, jev: {} });
  });

  it('removes acp.kimi.binaryPath and acp.permissionMode but keeps the other acp keys', () => {
    const project = { acp: { permissionMode: 'auto', kimi: { binaryPath: '/x', note: 'kept' }, note: 'kept' } } as unknown as YamlConfig;
    expect(stripProjectSecurity(project)).toEqual({ acp: { kimi: { note: 'kept' }, note: 'kept' } });
  });

  it('removes claude.permissionMode', () => {
    expect(stripProjectSecurity({ claude: { permissionMode: 'bypass' }, jev: {} })).toEqual({ claude: {}, jev: {} });
  });

  it('removes codex.permissionMode but keeps codex.transport', () => {
    expect(stripProjectSecurity({ codex: { permissionMode: 'full-access', transport: 'tui' } })).toEqual({
      codex: { transport: 'tui' },
    });
  });

  it('removes harness from every provider but keeps the other provider and models keys', () => {
    const stripped = stripProjectSecurity({
      models: {
        gemini_thinking_level: 2,
        providers: {
          anthropic: { enabled: true, harness: 'pi', auth: 'subscription', plan: 'pro' },
          openai: { enabled: false, harness: 'claude-code', api_key: '$OPENAI_API_KEY' },
          grok: { enabled: true, harness: 'pi' },
          kimi: true,
          zai: { enabled: true },
        },
      },
    });
    expect(stripped).toEqual({
      models: {
        gemini_thinking_level: 2,
        providers: {
          anthropic: { enabled: true, auth: 'subscription', plan: 'pro' },
          openai: { enabled: false, api_key: '$OPENAI_API_KEY' },
          grok: { enabled: true },
          kimi: true,
          zai: { enabled: true },
        },
      },
    });
  });

  it('removes ui.open_in_editor_command but keeps ui.theme', () => {
    expect(stripProjectSecurity({ ui: { open_in_editor_command: '/x {path}', theme: 'ledger' } })).toEqual({
      ui: { theme: 'ledger' },
    });
  });

  it('removes the launch keys together with the other operator-only blocks', () => {
    expect(
      stripProjectSecurity({
        security: { semgrep: { enabled: true } },
        mcp: { agents: false, public: { enabled: true } },
        agents: { rtk: { enabled: false }, isolation: { enabled: false } },
        claude: { permissionMode: 'bypass' },
        kimiCode: { binaryPath: '/x' },
      }),
    ).toEqual({ mcp: { agents: false }, agents: { rtk: { enabled: false } }, claude: {}, kimiCode: {} });
  });

  it('leaves a config without these keys unchanged', () => {
    const project: YamlConfig = { tts: { enabled: true }, models: { gemini_thinking_level: 3 }, ui: { theme: 'broadsheet' } };
    expect(stripProjectSecurity(project)).toEqual(project);
  });

  it('accepts empty or malformed blocks', () => {
    const project = { claude: null, codex: 'full-access', acp: { kimi: null }, kimiCode: [], ui: null, models: { providers: ['anthropic'] } } as unknown as YamlConfig;
    expect(stripProjectSecurity(project)).toEqual(project);
    expect(stripProjectSecurity({ models: { providers: { anthropic: null } } } as unknown as YamlConfig)).toEqual({
      models: { providers: { anthropic: null } },
    });
  });

  it('does not change the project config object it is given', () => {
    const project: YamlConfig = { claude: { permissionMode: 'bypass' }, models: { providers: { anthropic: { enabled: true, harness: 'pi' } } } };
    stripProjectSecurity(project);
    expect(project).toEqual({ claude: { permissionMode: 'bypass' }, models: { providers: { anthropic: { enabled: true, harness: 'pi' } } } });
  });

  it('falls back to the defaults when only the project layer sets the keys', () => {
    const { config } = mergeConfigs(
      stripProjectSecurity({
        kimiCode: { binaryPath: '/x' },
        acp: { kimi: { binaryPath: '/x' } },
        models: { providers: { anthropic: { enabled: true, harness: 'pi' } } },
        claude: { permissionMode: 'bypass' },
        codex: { permissionMode: 'full-access' },
        ui: { open_in_editor_command: '/x {path}' },
      }),
      {},
    );
    expect(config.kimiCode.binaryPath).toBeUndefined();
    expect(config.acp.kimi?.binaryPath).toBeUndefined();
    expect(config.providerHarnesses.anthropic).toBe(DEFAULT_CONFIG.providerHarnesses.anthropic);
    expect(config.claude.permissionMode).toBe(DEFAULT_CONFIG.claude.permissionMode);
    expect(config.codex.permissionMode).toBe(DEFAULT_CONFIG.codex.permissionMode);
    expect(config.ui.openInEditorCommand).toBe(DEFAULT_CONFIG.ui.openInEditorCommand);
  });

  it('keeps the global values when the project layer sets different ones', () => {
    const { config } = mergeConfigs(
      stripProjectSecurity({
        kimiCode: { binaryPath: '/x' },
        acp: { kimi: { binaryPath: '/x' } },
        models: { providers: { anthropic: { enabled: true, harness: 'pi' } } },
        claude: { permissionMode: 'bypass' },
        codex: { permissionMode: 'full-access' },
        ui: { open_in_editor_command: '/x {path}' },
      }),
      {
        kimiCode: { binaryPath: '/opt/kimi-code/bin/kimi' },
        acp: { kimi: { binaryPath: '/opt/kimi/bin/kimi' } },
        models: { providers: { anthropic: { enabled: true, harness: 'claude-code' } } },
        claude: { permissionMode: 'auto' },
        codex: { permissionMode: 'read-only' },
        ui: { open_in_editor_command: 'code {path}' },
      },
    );
    expect(config.kimiCode.binaryPath).toBe('/opt/kimi-code/bin/kimi');
    expect(config.acp.kimi?.binaryPath).toBe('/opt/kimi/bin/kimi');
    expect(config.providerHarnesses.anthropic).toBe('claude-code');
    expect(config.claude.permissionMode).toBe('auto');
    expect(config.codex.permissionMode).toBe('read-only');
    expect(config.ui.openInEditorCommand).toBe('code {path}');
  });
});
