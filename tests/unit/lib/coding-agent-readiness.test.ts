import { describe, expect, it, vi } from 'vitest';
import {
  checkCodingAgents,
  resolveDefaultCodingAgent,
  type CodingAgentDeps,
  type CodingAgentStatus,
} from '../../../src/lib/coding-agent-readiness.js';
import type { PrerequisiteCheck } from '../../../src/lib/system-prerequisites.js';
import { ANTIGRAVITY_AUTH_REQUIRED } from '../../../src/lib/antigravity-auth.js';

const SEEDED_DEFAULT = 'claude-sonnet-5-5';

// A Codex auth file classifyNativeCodexAuth reads as valid: an API key, no OAuth tokens.
const VALID_CODEX_AUTH = JSON.stringify({ OPENAI_API_KEY: 'sk-test' });

function deps(overrides: {
  installed?: string[];
  claudeOk?: boolean;
  codexAuth?: string | null;
  model?: string;
  providerHarnesses?: Record<string, string>;
  apiKeys?: Record<string, string>;
} & Partial<CodingAgentDeps> = {}): Partial<CodingAgentDeps> {
  const installed = new Set(overrides.installed ?? []);
  return {
    loadConfig: () => ({
      defaultConversationModel: (overrides.model ?? SEEDED_DEFAULT) as never,
      providerHarnesses: (overrides.providerHarnesses ?? {}) as never,
      apiKeys: (overrides.apiKeys ?? {}) as never,
    }),
    isInstalled: overrides.isInstalled ?? (async (id) => installed.has(id)),
    claudeLogin: overrides.claudeLogin ?? (async () => (overrides.claudeOk
      ? { ok: true, detail: 'Signed in (max)' }
      : { ok: false, detail: 'Not signed in' })),
    readCodexAuth: overrides.readCodexAuth ?? (async () => overrides.codexAuth ?? null),
    readGrokSignIn: overrides.readGrokSignIn ?? (async () => ({ signedIn: false, reason: 'missing' })),
    readAntigravityAuth: overrides.readAntigravityAuth ?? (async () => ({ ready: false, method: null })),
    piCodexAuth: overrides.piCodexAuth ?? (async () => ({ status: 'missing' })),
    usesOpenAiKey: overrides.usesOpenAiKey ?? (async () => false),
  };
}

function agent(agents: CodingAgentStatus[], prerequisiteId: string): CodingAgentStatus {
  const found = agents.find((entry) => entry.prerequisiteId === prerequisiteId);
  if (!found) throw new Error(`no agent ${prerequisiteId}`);
  return found;
}

describe('checkCodingAgents truth table (PRD §4)', () => {
  it('A: Codex signed in, no Claude, seeded default → ready, no sign-in harness', async () => {
    const report = await checkCodingAgents({}, deps({ installed: ['codex'], codexAuth: VALID_CODEX_AUTH }));
    expect(report.state).toBe('ready');
    expect(report.defaultModel).toBe(SEEDED_DEFAULT);
    expect(report.defaultHarness).toBe('claude-code');
    expect(report.signInHarness).toBeNull();
    expect(agent(report.agents, 'codex').ready).toBe(true);
    expect(agent(report.agents, 'claude').installed).toBe(false);
    expect(agent(report.agents, 'claude').ready).toBe(false);
  });

  it('names ChatGPT only for a sign-in with an access token, not for an API key (PAN-8322)', async () => {
    const access = `h.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString('base64url')}.s`;
    const detail = async (codexAuth: string | null) =>
      agent((await checkCodingAgents({}, deps({ installed: ['codex'], codexAuth }))).agents, 'codex').signInDetail;
    expect(await detail(JSON.stringify({ tokens: { access_token: access } }))).toBe('Signed in with ChatGPT');
    expect(await detail(VALID_CODEX_AUTH)).toBe('Signed in');
    expect(await detail(null)).toBe('Not signed in');
  });

  it('counts an OpenAI API key as signed in for Codex and Pi (PAN-8474)', async () => {
    const usesOpenAiKey = vi.fn(async () => true);
    const { agents } = await checkCodingAgents({}, deps({ installed: ['codex', 'pi'], model: 'gpt-6.2-sol', providerHarnesses: { openai: 'pi' }, usesOpenAiKey }));
    for (const id of ['codex', 'pi']) {
      expect(agent(agents, id)).toMatchObject({ ready: true, signIn: 'ok', signInDetail: 'OpenAI API key set', signInCommands: [] });
    }
    // Only the default agent is asked about the default model.
    expect(usesOpenAiKey.mock.calls).toEqual(expect.arrayContaining([['codex', undefined], ['pi', 'gpt-6.2-sol']]));
  });

  it('B: nothing installed → none-installed and no sign-in probe runs', async () => {
    const claudeLogin = vi.fn(async () => ({ ok: true, detail: 'x' }));
    const readCodexAuth = vi.fn(async () => null);
    const readGrokSignIn = vi.fn(async () => ({ signedIn: true, reason: 'ok' }));
    const readAntigravityAuth = vi.fn(async () => ({ ready: true, method: 'gemini-api-key' as const }));
    const piCodexAuth = vi.fn(async () => ({ status: 'ok' }));
    const report = await checkCodingAgents({}, deps({ claudeLogin, readCodexAuth, readGrokSignIn, readAntigravityAuth, piCodexAuth }));
    expect(report.state).toBe('none-installed');
    expect(report.signInHarness).toBeNull();
    expect(report.agents.every((entry) => !entry.ready)).toBe(true);
    for (const probe of [claudeLogin, readCodexAuth, readGrokSignIn, readAntigravityAuth, piCodexAuth]) {
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it('C: only Claude installed and signed out → needs-sign-in on claude-code', async () => {
    const report = await checkCodingAgents({}, deps({ installed: ['claude'], claudeOk: false }));
    expect(report.state).toBe('needs-sign-in');
    expect(report.signInHarness).toBe('claude-code');
    const claude = agent(report.agents, 'claude');
    expect(claude.signIn).toBe('missing');
    expect(claude.signInCommands).toEqual(['claude', '/login']);
    expect(claude.ready).toBe(false);
  });

  it('D: Codex installed but signed out, no Claude, seeded default → sign-in harness is codex', async () => {
    const report = await checkCodingAgents({}, deps({ installed: ['codex'], codexAuth: null }));
    expect(report.state).toBe('needs-sign-in');
    expect(report.defaultHarness).toBe('claude-code');
    expect(report.signInHarness).toBe('codex');
    const codex = agent(report.agents, 'codex');
    expect(codex.signIn).toBe('missing');
    expect(codex.signInCommands).toEqual(['codex login']);
  });

  it('E: Claude signed out plus Codex signed in → ready, sign-in harness stays claude-code', async () => {
    const report = await checkCodingAgents({}, deps({ installed: ['claude', 'codex'], claudeOk: false, codexAuth: VALID_CODEX_AUTH }));
    expect(report.state).toBe('ready');
    expect(report.signInHarness).toBe('claude-code');
    expect(agent(report.agents, 'claude').ready).toBe(false);
    expect(agent(report.agents, 'codex').ready).toBe(true);
  });

  it('F: Claude signed in → ready on claude-code', async () => {
    const report = await checkCodingAgents({ force: true }, deps({ installed: ['claude'], claudeOk: true }));
    expect(report.state).toBe('ready');
    expect(report.signInHarness).toBe('claude-code');
    const claude = agent(report.agents, 'claude');
    expect(claude.signIn).toBe('ok');
    expect(claude.signInDetail).toBe('Signed in (max)');
    expect(claude.signInCommands).toEqual([]);
    expect(claude.ready).toBe(true);
  });

  it('passes force through to the Claude login probe', async () => {
    const claudeLogin = vi.fn(async () => ({ ok: true, detail: 'Signed in' }));
    await checkCodingAgents({ force: true }, deps({ installed: ['claude'], claudeLogin }));
    expect(claudeLogin).toHaveBeenCalledWith({ force: true });
  });

  it('asks only the agents of `only` (PAN-8316)', async () => {
    const isInstalled = vi.fn(async () => true);
    const readGrokSignIn = vi.fn(async () => ({ signedIn: true, reason: 'ok' }));
    const report = await checkCodingAgents({ only: ['claude-code', 'codex'] }, deps({ isInstalled, readGrokSignIn }));
    expect(report.agents.map(({ harness }) => harness)).toEqual(['claude-code', 'codex']);
    expect(isInstalled).toHaveBeenCalledTimes(2);
    expect(readGrokSignIn).not.toHaveBeenCalled();
  });

  it('lists agents in table order', async () => {
    const report = await checkCodingAgents({}, deps());
    expect(report.agents.map((entry) => entry.prerequisiteId)).toEqual([
      'claude', 'codex', 'pi', 'opencode', 'kimi', 'grok', 'agy', 'prime-agent',
    ]);
  });
});

describe('Pi sign-in', () => {
  it('Pi as default for a google model with no google key → missing with a Settings hint', async () => {
    const report = await checkCodingAgents({}, deps({
      installed: ['pi'],
      model: 'gemini-4-carbon',
      providerHarnesses: { google: 'pi' },
      apiKeys: { google: '' },
    }));
    expect(report.defaultHarness).toBe('pi');
    const pi = agent(report.agents, 'pi');
    expect(pi.signIn).toBe('missing');
    expect(pi.signInHint).toContain('API key in Settings → Providers');
    expect(pi.ready).toBe(false);
    expect(report.state).toBe('needs-sign-in');
    expect(report.signInHarness).toBe('pi');
  });

  it('Pi as default with a google key set → ok', async () => {
    const report = await checkCodingAgents({}, deps({
      installed: ['pi'],
      model: 'gemini-4-carbon',
      providerHarnesses: { google: 'pi' },
      apiKeys: { google: 'key' },
    }));
    expect(agent(report.agents, 'pi').signIn).toBe('ok');
    expect(report.state).toBe('ready');
  });

  it('Pi not the default harness → unchecked and ready', async () => {
    const report = await checkCodingAgents({}, deps({ installed: ['pi'] }));
    const pi = agent(report.agents, 'pi');
    expect(pi.signIn).toBe('unchecked');
    expect(pi.ready).toBe(true);
  });

  it('Pi as default for an OpenAI model uses the Pi Codex auth and offers the login of Pi', async () => {
    const report = await checkCodingAgents({}, deps({
      installed: ['pi'],
      model: 'gpt-5.5',
      providerHarnesses: { openai: 'pi' },
      piCodexAuth: async () => ({ status: 'expired' }),
    }));
    const pi = agent(report.agents, 'pi');
    expect(pi.signIn).toBe('missing');
    expect(pi.signInCommands).toEqual(['pi auth login openai-codex']);
  });
});

describe('probe failures and supplied checks', () => {
  it('a rejecting sign-in probe yields unchecked and the agent stays ready', async () => {
    const report = await checkCodingAgents({}, deps({
      installed: ['claude'],
      claudeLogin: async () => { throw new Error('boom'); },
    }));
    const claude = agent(report.agents, 'claude');
    expect(claude.signIn).toBe('unchecked');
    expect(claude.signInDetail).toBe('Sign-in could not be checked');
    expect(claude.ready).toBe(true);
    expect(report.state).toBe('ready');
  });

  it('uses options.checks for installed state and never calls isInstalled for those ids', async () => {
    const isInstalled = vi.fn(async () => false);
    const checks = [
      { id: 'claude', found: false },
      { id: 'codex', found: true },
    ] as unknown as PrerequisiteCheck[];
    const report = await checkCodingAgents({ checks }, deps({ isInstalled, codexAuth: VALID_CODEX_AUTH }));
    const calledIds = isInstalled.mock.calls.map((call) => (call as unknown[])[0]);
    expect(calledIds).not.toContain('claude');
    expect(calledIds).not.toContain('codex');
    expect(calledIds).toContain('pi');
    expect(agent(report.agents, 'codex').installed).toBe(true);
    expect(report.state).toBe('ready');
  });
});

describe('resolveDefaultCodingAgent', () => {
  it('returns all null when no default model is set', () => {
    expect(resolveDefaultCodingAgent({ defaultConversationModel: undefined, providerHarnesses: {} }))
      .toEqual({ defaultModel: null, defaultHarness: null, defaultProvider: null });
  });

  it('honors a per-provider harness override', () => {
    const resolved = resolveDefaultCodingAgent({ defaultConversationModel: SEEDED_DEFAULT as never, providerHarnesses: { anthropic: 'pi' } });
    expect(resolved.defaultHarness).toBe('pi');
    expect(resolved.defaultProvider).toBe('anthropic');
  });

  it('falls back to the built-in default harness', () => {
    expect(resolveDefaultCodingAgent({ defaultConversationModel: SEEDED_DEFAULT as never, providerHarnesses: {} }).defaultHarness)
      .toBe('claude-code');
  });
});

describe('Antigravity readiness row (PAN-6434 FR-4)', () => {
  it('names Google sign-in when agy is signed in', async () => {
    const report = await checkCodingAgents({}, deps({
      installed: ['agy'],
      readAntigravityAuth: async () => ({ ready: true, method: 'google-sign-in' }),
    }));
    const row = agent(report.agents, 'agy');
    expect(row.ready).toBe(true);
    expect(row.signIn).toBe('ok');
    expect(row.signInDetail).toBe('Signed in with Google');
  });

  it.each([
    ['gemini-api-key', 'Gemini API key'],
    ['agent-platform', 'Agent Platform credentials'],
  ] as const)('names the %s method', async (method, detail) => {
    const report = await checkCodingAgents({}, deps({
      installed: ['agy'],
      readAntigravityAuth: async () => ({ ready: true, method }),
    }));
    expect(agent(report.agents, 'agy').signInDetail).toBe(detail);
  });

  it('is not ready, offers agy login and hints the credential setup when nothing is ready', async () => {
    const report = await checkCodingAgents({}, deps({
      installed: ['agy'],
      readAntigravityAuth: async () => ({ ready: false, method: null }),
    }));
    const row = agent(report.agents, 'agy');
    expect(row.ready).toBe(false);
    expect(row.signInDetail).toBe('No credentials');
    expect(row.signInCommands).toEqual(['agy login']);
    expect(row.signInHint).toBe(ANTIGRAVITY_AUTH_REQUIRED);
  });
});
