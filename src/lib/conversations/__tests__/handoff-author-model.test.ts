/** PAN-7121 WI-1: the order request, setting, source conversation, and the source-model refusals. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const state = vi.hoisted(() => ({
  handoffAuthorModel: undefined as string | undefined,
  enabledProviders: new Set<string>(['anthropic', 'openai', 'google']),
  apiKeys: {} as Record<string, string | undefined>,
  claudeLoggedIn: true,
  openaiLoggedIn: true,
}));

vi.mock('../../config-yaml.js', () => ({
  loadConfigSync: () => ({
    config: {
      conversations: { handoffAuthorModel: state.handoffAuthorModel },
      enabledProviders: state.enabledProviders,
      apiKeys: state.apiKeys,
    },
  }),
}));
vi.mock('../../claude-auth.js', () => ({
  getClaudeAuthStatus: vi.fn(() => Effect.succeed({ loggedIn: state.claudeLoggedIn, hasAnthropicApiKey: false })),
}));
vi.mock('../../openai-auth.js', () => ({
  getOpenAIAuthStatus: vi.fn(async () => ({ loggedIn: state.openaiLoggedIn })),
}));

const { HandoffAuthorModelError, resolveHandoffAuthorModel } = await import('../handoff-author-model.js');
const { getClaudeAuthStatus } = await import('../../claude-auth.js');
const { getOpenAIAuthStatus } = await import('../../openai-auth.js');

function fromSource(model: string | null) {
  return resolveHandoffAuthorModel({ sourceModel: async () => model });
}

beforeEach(() => {
  state.handoffAuthorModel = undefined;
  state.enabledProviders = new Set(['anthropic', 'openai', 'google']);
  state.apiKeys = {};
  state.claudeLoggedIn = true;
  state.openaiLoggedIn = true;
  vi.mocked(getClaudeAuthStatus).mockClear();
  vi.mocked(getOpenAIAuthStatus).mockClear();
});

describe('resolveHandoffAuthorModel order', () => {
  it('a requested model wins over the setting and the source, with no sign-in check', async () => {
    state.handoffAuthorModel = 'claude-sonnet-5-5';
    const sourceModel = vi.fn(async () => 'claude-opus-5-5');
    await expect(resolveHandoffAuthorModel({ requested: 'claude-haiku-5-5', sourceModel })).resolves.toEqual({ model: 'claude-haiku-5-5', from: 'request' });
    expect(sourceModel).not.toHaveBeenCalled();
    expect(getClaudeAuthStatus).not.toHaveBeenCalled();
  });

  it('the setting wins over the source, with no sign-in check', async () => {
    state.handoffAuthorModel = 'claude-sonnet-5-5';
    state.claudeLoggedIn = false;
    const sourceModel = vi.fn(async () => 'claude-opus-5-5');
    await expect(resolveHandoffAuthorModel({ sourceModel })).resolves.toEqual({ model: 'claude-sonnet-5-5', from: 'setting' });
    expect(sourceModel).not.toHaveBeenCalled();
    expect(getClaudeAuthStatus).not.toHaveBeenCalled();
  });

  it('falls back to the source conversation model', async () => {
    await expect(fromSource('claude-opus-5-5')).resolves.toEqual({ model: 'claude-opus-5-5', from: 'source-conversation' });
  });

  it('maps a retired source model to its replacement', async () => {
    await expect(fromSource('gpt-5.5')).resolves.toEqual({ model: 'gpt-6.2-sol', from: 'source-conversation' });
  });

  it('accepts a provider with an API key', async () => {
    state.enabledProviders.add('zai');
    state.apiKeys = { zai: 'key' };
    await expect(fromSource('glm-5.3')).resolves.toEqual({ model: 'glm-5.3', from: 'source-conversation' });
  });
});

describe('resolveHandoffAuthorModel refusals', () => {
  async function refusal(model: string | null): Promise<string> {
    const error = await fromSource(model).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(HandoffAuthorModelError);
    const message = (error as Error).message;
    expect(message).toContain('--author-model');
    expect(message).toContain('conversations.handoff_author_model');
    return message;
  }

  it('refuses an opencode/* source model, which Claude Code cannot run', async () => {
    state.enabledProviders.add('opencode');
    expect(await refusal('opencode/claude-opus-5-5')).toMatch(/opencode\/claude-opus-5-5.*Claude Code writes the document and cannot run this model/);
  });

  it('refuses a source model whose provider is off', async () => {
    state.enabledProviders = new Set(['anthropic']);
    expect(await refusal('gpt-6.2-sol')).toMatch(/gpt-6\.2-sol.*turned off in Settings → Providers/);
  });

  it('refuses a Claude source model when Claude Code is signed out', async () => {
    state.claudeLoggedIn = false;
    expect(await refusal('claude-opus-5-5')).toMatch(/claude-opus-5-5.*Claude Code is not signed in/);
  });

  it('refuses an OpenAI source model when OpenAI is signed out', async () => {
    state.openaiLoggedIn = false;
    expect(await refusal('gpt-6.2-sol')).toMatch(/OpenAI is not signed in with a ChatGPT subscription/);
  });

  it('refuses a source model whose provider has no API key', async () => {
    state.enabledProviders.add('zai');
    expect(await refusal('glm-5.3')).toMatch(/glm-5\.3.*has no API key/);
  });

  it('refuses a Gemini source model, also with a Google API key (PAN-7431)', async () => {
    state.apiKeys = { google: 'key' };
    expect(await refusal('gemini-3.8-flash')).toMatch(/gemini-3\.8-flash.*Claude Code writes the document and cannot run this model/);
  });

  it('refuses an unknown source model', async () => {
    expect(await refusal('not-a-real-model-xyz')).toMatch(/not-a-real-model-xyz/);
  });

  it('refuses when the source conversation has no recorded model', async () => {
    expect(await refusal(null)).toMatch(/no recorded model/);
  });
});
