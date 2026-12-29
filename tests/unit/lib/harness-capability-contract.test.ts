/**
 * PAN-4562 FR-17: a fake runtime definition drives CLI and dashboard-server
 * behavior with no consumer code change. Only the definition lookups in
 * @overdeck/contracts are mocked; each case sets a whole fake definition and
 * runs twice with opposite declarations, and the observed behavior flips.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HarnessBehavior, HarnessCapabilities } from '@overdeck/contracts';

const TEST_HOME = join(tmpdir(), `harness-capability-contract-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });

const fakeSlot = vi.hoisted(() => ({ current: null as HarnessBehavior | null }));
const configSlot = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const activityParsers = vi.hoisted(() => {
  const result = () => ({
    messages: [], workLog: [], byteOffset: 0, streaming: false, totalCost: 0, totalTokens: 0,
    latestAssistantUsage: null, observedEffort: null, contextBoundaryOffset: 0, contextActiveBytes: 0,
    pendingToolUse: new Map(), unresolvedResults: new Map(), lastSequence: 0, mtimeMs: 0,
  });
  const codexSnapshot = () => ({
    mtimeMs: 0, size: 0, messageCount: 0, lastMessageId: null, lastMessageRole: null, currentTool: null, inconclusive: false,
  });
  return { codex: vi.fn(async () => codexSnapshot()), kimi: vi.fn(async () => result()) };
});

vi.mock('@overdeck/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@overdeck/contracts')>();
  const isFake = (harness: unknown) => harness === 'fake-harness';
  const fake = () => {
    if (!fakeSlot.current) throw new Error('fake-harness definition not set');
    return fakeSlot.current;
  };
  return {
    ...actual,
    normalizeHarnessName: (harness: unknown) => (isFake(harness) ? 'fake-harness' : actual.normalizeHarnessName(harness)),
    getHarnessBehavior: (harness: never) => (isFake(harness) ? fake() : actual.getHarnessBehavior(harness)),
    getRuntimeBehavior: (harness: never) => (isFake(harness) ? fake() : actual.getRuntimeBehavior(harness)),
  };
});
vi.mock('../../../src/lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => (configSlot.current ? { config: configSlot.current } : actual.loadConfigSync()),
  };
});
vi.mock('../../../src/dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));
vi.mock('../../../src/dashboard/server/services/codex-conversation-parser.js', () => ({
  parseCodexConversationActivity: activityParsers.codex,
  parseCodexConversationMessages: vi.fn(),
}));
vi.mock('../../../src/dashboard/server/services/kimi-conversation-parser.js', () => ({
  parseKimiConversationMessages: activityParsers.kimi,
}));

const contracts = await import('@overdeck/contracts');
const { closeOverdeckDatabase } = await import('../../../src/lib/overdeck/infra.js');
const { createConversation } = await import('../../../src/lib/overdeck/conversations.js');
const { startConversationRuntime } = await import('../../../src/lib/overdeck/conversation-runtime.js');
const { transformMessageForHarness } = await import('../../../src/lib/overdeck/conversation-message.js');
const { configuredHarnessBinaryPath } = await import('../../../src/lib/harness-binary.js');
const { summarizeConversationActivity } = await import('../../../src/dashboard/server/services/conversation/activity-summary.js');
const { getGlobalRegistry } = await import('../../../src/lib/runtimes/index.js');

type FakeRuntime = Parameters<typeof transformMessageForHarness>[1];
const FAKE = 'fake-harness' as FakeRuntime;

/** Set the whole fake definition: Muse's adapter kinds with the given overrides. */
function declareFake(overrides: Partial<Omit<HarnessBehavior, 'capabilities'>> & { capabilities?: Partial<HarnessCapabilities> } = {}): void {
  const { capabilities, ...behavior } = overrides;
  fakeSlot.current = {
    ...contracts.MUSE_BEHAVIOR,
    displayName: 'Fake Harness',
    ...behavior,
    capabilities: { ...contracts.MUSE_CAPABILITIES, ...capabilities },
  };
}

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

beforeEach(() => {
  fakeSlot.current = null;
  configSlot.current = null;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('a fake runtime definition drives behavior with no consumer code change (PAN-4562)', () => {
  it.each([true, false])('startConversationRuntime tears down on a spawn failure iff stopRuntimeOnStartFailure (%s)', async (stopRuntimeOnStartFailure) => {
    declareFake({ capabilities: { stopRuntimeOnStartFailure } });
    const name = `fake-start-${stopRuntimeOnStartFailure}`;
    const conv = createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = {
      spawn: vi.fn(async () => { throw new Error('spawn failed'); }),
      waitReady: vi.fn(async () => undefined),
      deliver: vi.fn(async () => ({ ok: true as const, method: 'tmux' as const })),
      stop: vi.fn(async () => undefined),
    };

    await startConversationRuntime({
      conv, tmuxSession: `conv-${name}`, cwd: TEST_HOME, claudeSessionId: `sess-${name}`,
      harness: FAKE, launchContext: { bareContext: false, skipClaudeMd: false }, message: 'go',
    }, deps as never);

    expect(deps.stop).toHaveBeenCalledTimes(stopRuntimeOnStartFailure ? 1 : 0);
  });

  it.each(['native', 'inline-paths'] as const)('transformMessageForHarness follows attachmentDelivery=%s (the dashboard message route path)', (attachmentDelivery) => {
    declareFake({ capabilities: { attachmentDelivery } });
    const out = transformMessageForHarness('see file', FAKE, ['/tmp/a.png']);
    if (attachmentDelivery === 'native') expect(out).toBe('see file');
    else expect(out).toBe('Use the Read tool to inspect these attached files:\n- /tmp/a.png\n\nMessage:\nsee file');
  });

  it.each([
    ['acp.kimi.binaryPath', '/opt/acp-kimi'],
    ['kimiCode.binaryPath', '/opt/kimi-code'],
  ] as const)('configuredHarnessBinaryPath reads the declared binaryConfigKey %s', (binaryConfigKey, expected) => {
    configSlot.current = { acp: { kimi: { binaryPath: '/opt/acp-kimi' } }, kimiCode: { binaryPath: '/opt/kimi-code' } };
    declareFake({ capabilities: { binaryConfigKey } });
    expect(configuredHarnessBinaryPath(FAKE)).toBe(expected);
  });

  it.each([
    ['codex-rollout-jsonl', 'codex'],
    ['kimi-wire-jsonl', 'kimi'],
  ] as const)('the dashboard activity summary selects its parser from the declared transcriptKind %s', async (transcriptKind, parser) => {
    declareFake({ transcriptKind });
    activityParsers.codex.mockClear();
    activityParsers.kimi.mockClear();
    // A distinct file per run: the activity cache key includes the path.
    const file = join(TEST_HOME, `fake-${transcriptKind}.jsonl`);
    writeFileSync(file, '{}\n');

    await summarizeConversationActivity(file, { harness: 'fake-harness' });

    expect(activityParsers.codex).toHaveBeenCalledTimes(parser === 'codex' ? 1 : 0);
    expect(activityParsers.kimi).toHaveBeenCalledTimes(parser === 'kimi' ? 1 : 0);
  });
});

describe('every registered runtime declares its capabilities (PAN-4562 AC1)', () => {
  it('has every HARNESS_CAPABILITY_KEYS value defined', () => {
    const runtimes = getGlobalRegistry().getAll();
    expect(runtimes.length).toBeGreaterThan(0);
    for (const runtime of runtimes) {
      const capabilities = contracts.getRuntimeBehavior(runtime.name).capabilities;
      for (const key of contracts.HARNESS_CAPABILITY_KEYS) expect(capabilities[key], `${runtime.name}.${key}`).not.toBeUndefined();
    }
  });

  it('registers the Grok Build ACP runtime (PAN-5078)', () => {
    expect(getGlobalRegistry().get('grok')?.name).toBe('grok');
  });
});

describe('composer skill forms (PAN-7868)', () => {
  it.each([
    ['claude-code', 'slash'],
    ['codex', 'dollar'],
    ['pi', 'sentence'],
    ['ohmypi', 'sentence'],
    ['acp', 'sentence'],
    ['kimi-code', 'sentence'],
    ['opencode', 'sentence'],
    ['grok', 'sentence'],
    ['muse', 'sentence'],
    ['prime-agent', 'sentence'],
    ['antigravity', null],
  ] as const)('%s declares skillInvocation=%s', (harness, form) => {
    expect(contracts.getRuntimeBehavior(harness as never).capabilities.skillInvocation).toBe(form);
  });
});

describe('composer skill mentions (PAN-5662)', () => {
  it('claude-code mentions as slash, codex as dollar, every other harness has none', () => {
    const value = (harness: string) => contracts.getRuntimeBehavior(harness as never).capabilities.skillMention;
    expect(value('claude-code')).toBe('slash');
    expect(value('codex')).toBe('dollar');
    for (const harness of ['pi', 'ohmypi', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity']) {
      expect(value(harness), harness).toBeNull();
    }
  });

  it('a harness with a mention form runs skills in that same form', () => {
    const runtimes = getGlobalRegistry().getAll();
    expect(runtimes.length).toBeGreaterThan(0);
    for (const runtime of runtimes) {
      const capabilities = contracts.getRuntimeBehavior(runtime.name).capabilities;
      if (capabilities.skillMention !== null) expect(capabilities.skillInvocation, runtime.name).toBe(capabilities.skillMention);
    }
  });
});

describe('conversation skill apply (PAN-5465)', () => {
  it('claude-code hot-reloads, codex restarts, and every other harness gets no conversation packs', () => {
    const value = (harness: string) => contracts.getRuntimeBehavior(harness as never).capabilities.conversationSkillApply;
    expect(value('claude-code')).toBe('hot-reload');
    expect(value('codex')).toBe('restart');
    for (const harness of ['pi', 'ohmypi', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok']) {
      expect(value(harness), harness).toBeNull();
    }
  });
});

describe('conversation rewind tier (PAN-5852 D-1)', () => {
  it.each([
    ['claude-code', 'transcript-copy'],
    ['pi', 'transcript-copy'],
    ['codex', 'none'],
    ['acp', 'fresh-replay'],
    ['opencode', 'fresh-replay'],
    ['grok', 'fresh-replay'],
    ['antigravity', 'fresh-replay'],
    ['kimi-code', 'none'],
    ['ohmypi', 'none'],
    ['muse', 'none'],
    ['prime-agent', 'none'],
  ] as const)('%s declares conversationRewind=%s', (harness, tier) => {
    expect(contracts.getRuntimeBehavior(harness as never).capabilities.conversationRewind).toBe(tier);
  });
});

describe('launch preflight (PAN-6891)', () => {
  it('only claude-code and codex declare one', () => {
    const declared = getGlobalRegistry().getAll()
      .map(({ name }) => [name, contracts.getRuntimeBehavior(name as never).capabilities.launchPreflight] as const)
      .filter(([, preflight]) => preflight !== null);
    expect(Object.fromEntries(declared)).toEqual({
      'claude-code': 'claude-code-model-minimum',
      codex: 'codex-model-minimum',
    });
  });
});

describe('harness update data (PAN-4654 D-6)', () => {
  it('update data: claude, codex, kimi and opencode declare an update argv; muse, prime-agent and ohmypi declare none', () => {
    const update = (harness: string) => {
      const { updateArgs, npmPackage } = contracts.getRuntimeBehavior(harness as never).capabilities;
      return { updateArgs, npmPackage };
    };
    expect(update('claude-code')).toEqual({ updateArgs: ['update'], npmPackage: '@anthropic-ai/claude-code' });
    expect(update('codex')).toEqual({ updateArgs: ['update'], npmPackage: '@openai/codex' });
    expect(update('kimi-code')).toEqual({ updateArgs: ['upgrade', '--yes'], npmPackage: null });
    expect(update('acp')).toEqual({ updateArgs: ['upgrade', '--yes'], npmPackage: null });
    expect(update('opencode')).toEqual({ updateArgs: ['upgrade'], npmPackage: 'opencode-ai' });
    expect(update('muse')).toEqual({ updateArgs: null, npmPackage: null });
    expect(update('prime-agent')).toEqual({ updateArgs: null, npmPackage: null });
    expect(update('ohmypi')).toEqual({ updateArgs: null, npmPackage: null });
  });
});
