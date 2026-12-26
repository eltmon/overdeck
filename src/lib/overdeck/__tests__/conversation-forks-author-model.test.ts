/**
 * PAN-7121 WI-1 (FR-1, FR-2, FR-3, FR-8): handleConversationSummaryFork resolves
 * the handoff author before the successor row exists, reports it, and persists it.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import { eventually } from '../../../../tests/helpers/eventually.js';

// Without these mocks the result would depend on this machine's real config and sign-in.
vi.mock('../../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => {
      const real = actual.loadConfigSync();
      return {
        ...real,
        config: {
          ...real.config,
          enabledProviders: new Set(['anthropic', 'openai']),
          conversations: { ...real.config.conversations, handoffAuthorModel: undefined },
        },
      };
    },
  };
});
vi.mock('../../claude-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../claude-auth.js')>()),
  getClaudeAuthStatus: vi.fn(() => Effect.succeed({ loggedIn: true, hasAnthropicApiKey: false })),
}));
vi.mock('../../openai-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../openai-auth.js')>()),
  getOpenAIAuthStatus: vi.fn(async () => ({ loggedIn: true })),
}));
vi.mock('../../conversations/summary-fork.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../conversations/summary-fork.js')>()),
  reserveSummaryForkSession: vi.fn(async () => ({ sessionId: `fork-${Math.random().toString(36).slice(2)}` })),
  // Park the background pipeline at its first external step.
  authorHandoffExternal: vi.fn(() => new Promise(() => {})),
  requestHandoffFromAgent: vi.fn(() => new Promise(() => {})),
  generateSummaryForFork: vi.fn(() => new Promise(() => {})),
  generateFallbackSummary: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-runtime.js')>()),
  resolveAllowedHarness: vi.fn(async () => 'claude-code'),
  spawnConversationSession: vi.fn(async () => {}),
  isInsideGitWorkTree: vi.fn(async () => true),
}));

const { handleConversationSummaryFork } = await import('../conversation-forks.js');
const { sessionFilePath } = await import('../../runtimes/storage/claude-code.js');
const { authorHandoffExternal, generateSummaryForFork, requestHandoffFromAgent } = await import('../../conversations/summary-fork.js');
const { createConversation, getConversationByName, listConversations } = await import('../conversations.js');

let testHome: string;
let originalHome: string | undefined;
let parentCwd: string;

async function readBody(response: HttpServerResponse.HttpServerResponse): Promise<Record<string, unknown>> {
  return JSON.parse(await HttpServerResponse.toWeb(response).text()) as Record<string, unknown>;
}

function seed(name: string, model: string | undefined, transcript = '{"type":"prompt"}\n') {
  const file = sessionFilePath(parentCwd, `${name}-session`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, transcript);
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: parentCwd, claudeSessionId: `${name}-session`, harness: 'claude-code', ...(model ? { model } : {}) });
}

async function handoff(source: string, body: Record<string, unknown> = {}) {
  // Wait for the background pipeline to park so teardown never races it.
  const parkedSteps = () => vi.mocked(authorHandoffExternal).mock.calls.length
    + vi.mocked(requestHandoffFromAgent).mock.calls.length
    + vi.mocked(generateSummaryForFork).mock.calls.length;
  const parked = parkedSteps();
  const response = await handleConversationSummaryFork(source, { forkMode: 'handoff', focus: 'carry on', ...body });
  const json = await readBody(response);
  if (response.status === 200 && body['fresh'] !== true) {
    await eventually(() => expect(parkedSteps()).toBe(parked + 1));
  }
  return { status: response.status, body: json };
}

beforeEach(async () => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-7121-author-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  mkdirSync(testHome, { recursive: true });
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  parentCwd = join(testHome, 'parent-project');
  mkdirSync(parentCwd, { recursive: true });
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('handoff author model (PAN-7121)', () => {
  it('uses, reports and persists the source conversation model when nothing else is set', async () => {
    seed('opus-source', 'claude-opus-5-5');
    const { status, body } = await handoff('opus-source');
    expect(status).toBe(200);
    expect(body['handoffAuthorModel']).toEqual({ model: 'claude-opus-5-5', from: 'source-conversation' });
    const name = (body['conversation'] as { name: string }).name;
    expect(JSON.parse(getConversationByName(name)?.forkRequest ?? '{}')).toMatchObject({ handoffAuthorModel: 'claude-opus-5-5' });
    expect(vi.mocked(authorHandoffExternal).mock.calls.at(-1)?.[3]).toBe('claude-opus-5-5');
  });

  it('a requested model wins and is reported as the request', async () => {
    seed('opus-source', 'claude-opus-5-5');
    const { body } = await handoff('opus-source', { handoffAuthorModel: 'claude-haiku-5-5' });
    expect(body['handoffAuthorModel']).toEqual({ model: 'claude-haiku-5-5', from: 'request' });
  });

  it('reads the model from the transcript when the row has none', async () => {
    seed('bare-source', undefined, '{"type":"prompt"}\n{"type":"assistant","message":{"model":"claude-sonnet-5-5","content":[]}}\n');
    const { status, body } = await handoff('bare-source');
    expect(status).toBe(200);
    expect(body['handoffAuthorModel']).toEqual({ model: 'claude-sonnet-5-5', from: 'source-conversation' });
  });

  it('refuses with 400 and creates no row when the row and transcript record no model', async () => {
    seed('bare-source', undefined);
    const before = listConversations().length;
    const { status, body } = await handoff('bare-source');
    expect(status).toBe(400);
    expect(body['code']).toBe('handoff-author-unavailable');
    expect(body['error']).toMatch(/no recorded model/);
    expect(listConversations().length).toBe(before);
  });

  it('refuses an opencode/* source with 400 naming the model, the reason, the flag and the setting, and creates no row', async () => {
    seed('opencode-source', 'opencode/claude-opus-5-5');
    const before = listConversations().length;
    const { status, body } = await handoff('opencode-source');
    expect(status).toBe(400);
    const error = String(body['error']);
    expect(error).toContain('opencode/claude-opus-5-5');
    expect(error).toContain('Claude Code writes the document and cannot run this model');
    expect(error).toContain('--author-model');
    expect(error).toContain('conversations.handoff_author_model');
    expect(error).toContain('No conversation was created.');
    expect(listConversations().length).toBe(before);
  });

  it('a fresh start resolves no author', async () => {
    seed('opencode-source', 'opencode/claude-opus-5-5');
    const { __setForkPipelineRuntimeOverridesForTest, __resetForkPipelineRuntimeOverridesForTest } = await import('../conversation-forks.js');
    __setForkPipelineRuntimeOverridesForTest({ sessionExists: async () => true, isHarnessProcessAlive: async () => true });
    try {
      const { status, body } = await handoff('opencode-source', { fresh: true });
      expect(status).toBe(200);
      expect(body).not.toHaveProperty('handoffAuthorModel');
    } finally {
      __resetForkPipelineRuntimeOverridesForTest();
    }
  });

  it('a source-authored handoff resolves no author', async () => {
    seed('opencode-source', 'opencode/claude-opus-5-5');
    const { status, body } = await handoff('opencode-source', { handoffAuthor: 'source' });
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('handoffAuthorModel');
    const name = (body['conversation'] as { name: string }).name;
    expect(JSON.parse(getConversationByName(name)?.forkRequest ?? '{}')).not.toHaveProperty('handoffAuthorModel');
  });
});
