import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EFFORT_LEVELS, getHarnessBehavior, KNOWN_HARNESSES } from '@overdeck/contracts';
import { resolveEffort } from '../agents/resolve-effort.js';
import { getProviderForModel } from '../providers.js';
import { parseMuseSessionMetadata } from '../conversations/harness-metadata.js';
import { applyFallback } from '../model-fallback.js';
import { getAgentCommand } from '../settings.js';
import { getPricing } from '../cost.js';
import { canUseHarness } from '../harness-policy.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { getAvailableModelsApi } from '../settings-api.js';
import { mergeConfigs } from '../config-yaml/merge.js';
import { parseMuseRecords, summarizeMuseRecords } from '../cost-parsers/muse-parser.js';
import { museDataHome, resolveMuseSessionPath } from '../runtimes/storage/muse.js';
import { renderForHarness } from '../context-layers/harness.js';
import { parseMuseConversationMessages } from '../../dashboard/server/services/muse-conversation-parser.js';
import { readSessionIndex } from '../session-history.js';
import { MuseRuntimeSync } from '../runtimes/muse.js';
import { tmuxCreateSession } from '../runtimes/tmux-cli.js';
import { waitForPromptReady } from '../agents/runtime-command.js';
import { fakeTerminalBackend } from '../../../tests/helpers/fake-terminal-backend.js';

vi.mock('../harness-binary.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../harness-binary.js')>();
  return { ...actual, prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/usr/bin/muse', pathExport: '' })) };
});
vi.mock('../runtimes/tmux-cli.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtimes/tmux-cli.js')>();
  return {
    ...actual,
    tmuxCreateSession: vi.fn(async () => undefined),
    tmuxSessionExists: vi.fn(async () => false),
    tmuxKillSession: vi.fn(async () => undefined),
  };
});
vi.mock('../agents/runtime-command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/runtime-command.js')>();
  return { ...actual, waitForPromptReady: vi.fn(async () => true) };
});
const launchMocks = vi.hoisted(() => ({ agentPaneExists: vi.fn(async () => false) }));
vi.mock('../terminal-backends/launch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../terminal-backends/launch.js')>();
  return { ...actual, agentPaneExists: launchMocks.agentPaneExists };
});
vi.mock('../runtimes/muse-context.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtimes/muse-context.js')>();
  return { ...actual, materializeMuseContext: vi.fn(async () => '/tmp/fake-muse-context.md') };
});

const models = ['muse-wonder-1.0', 'muse-spark-1.3', 'muse-spark-1.3-contributor', 'muse-ember-1.0', 'muse-ember-1.1'] as const;
// Muse Wonder Full (operator addition, issue comment 2026-11-10): Muse Code-only,
// no per-token price, so it is excluded from the priced `models` tuple above.
const museWonderFullId = 'muse-wonder-full-1.0';
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe('Muse model and harness support', () => {
  it('registers every Muse model without changing its exact identity', () => {
    expect(KNOWN_HARNESSES.has('muse')).toBe(true);
    expect(getHarnessBehavior('muse').executableName).toBe('muse');
    expect(getAvailableModelsApi().meta.map(model => model.id)).toEqual([...models, museWonderFullId]);
    for (const model of models) {
      expect(getProviderForModel(model)).toMatchObject({ name: 'meta', defaultHarness: 'muse' });
      expect(canUseHarness('muse', model, undefined).allowed).toBe(true);
      expect(canUseHarness('claude-code', model, undefined).allowed).toBe(false);
    }
    expect(canUseHarness('muse', 'claude-sonnet-5', undefined).allowed).toBe(false);
    expect(applyFallback(models[0], new Set(['meta']), 'claude-sonnet-5')).toBe(models[0]);
    expect(() => applyFallback(models[0], new Set(['anthropic']), 'claude-sonnet-5')).toThrow('Meta (Muse) is disabled');
    expect(getAvailableModelsApi().meta.find(model => model.id === 'muse-spark-1.3-contributor')?.name).toContain('training data');
    expect(getAvailableModelsApi().meta[0]).toMatchObject({ id: 'muse-wonder-1.0', name: 'Muse Wonder 1.0 (1M context)', costPer1MTokens: 12 });
    expect(getAvailableModelsApi().meta.find(model => model.id === 'muse-ember-1.0')).toMatchObject({ name: 'Muse Ember 1.0 (1M context)', costPer1MTokens: 0.3, harness: 'muse' });
    // Muse Wonder Full: Muse Code-only, no per-token price (operator addition, issue comment 2026-11-10).
    expect(getAvailableModelsApi().meta.at(-1)).toMatchObject({ id: museWonderFullId, name: 'Muse Wonder Full 1.0 (1M context)', costPer1MTokens: 0, harness: 'muse' });
    expect(getProviderForModel(museWonderFullId)).toMatchObject({ name: 'meta', defaultHarness: 'muse' });
    expect(canUseHarness('muse', museWonderFullId, undefined).allowed).toBe(true);
    expect(canUseHarness('claude-code', museWonderFullId, undefined).allowed).toBe(false);
    expect(getPricing('custom', museWonderFullId)).toBeNull();
  });

  it('preserves opt-in provider settings and Muse-specific context', () => {
    const { config } = mergeConfigs({ models: { providers: { meta: { enabled: true, harness: 'muse' } } } });
    expect(config.enabledProviders.has('meta')).toBe(true);
    expect(config.providerHarnesses.meta).toBe('muse');
    expect(renderForHarness('shared {{#harness:muse}}native{{/harness:muse}}{{#harness:claude}}claude{{/harness:claude}}', 'muse')).toBe('shared native');
  });

  it('honors a higher-precedence provider disable after Meta was enabled', () => {
    const { config, explicitlyDisabled } = mergeConfigs(
      { models: { providers: { meta: false } } },
      { models: { providers: { meta: true } } },
    );
    expect(config.enabledProviders.has('meta')).toBe(false);
    expect(explicitlyDisabled.has('meta')).toBe(true);
    expect(() => applyFallback(models[0], config.enabledProviders, 'claude-sonnet-5')).toThrow('Meta (Muse) is disabled');
  });

  it.each(models)('routes the command helper for %s to native Muse', model => {
    expect(getAgentCommand(model)).toEqual({ command: 'muse', args: ['--model', model] });
  });

  it('clears the completed-turn marker when a resumed turn starts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-active-turn-')); temporary.push(root);
    const file = join(root, 'session.jsonl');
    const raw = await readFile(resolve('tests/fixtures/muse/echo-session.jsonl'), 'utf8');
    await writeFile(file, raw + '\n' + JSON.stringify({ id: 'new-turn', payload_type: 'runtime.session',
      payload: { kind: 'run', event: { kind: 'started', prompt: 'Continue' } } }));
    const result = await parseMuseConversationMessages(file);
    expect(result.streaming).toBe(true);
    expect(result.lastTurnCompletedAt).toBeUndefined();
  });

  it('deduplicates root record IDs consistently while preserving anonymous records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-duplicate-turn-')); temporary.push(root);
    const file = join(root, 'session.jsonl');
    const raw = await readFile(resolve('tests/fixtures/muse/echo-session.jsonl'), 'utf8');
    await writeFile(file, raw + '\n' + raw);
    expect((await parseMuseSessionMetadata(file)).messageCount).toBe(4);
    expect((await parseMuseConversationMessages(file)).messages).toHaveLength(4);
    const anonymous = JSON.stringify({ id: '', payload_type: 'runtime.session', payload: {} });
    expect(parseMuseRecords(anonymous + '\n' + anonymous)).toHaveLength(2);
  });

  it.each(models)('launches %s interactively and resumes only a native UUID', model => {
    const script = generateLauncherScript({ role: 'work', workingDir: '/tmp/muse workspace', harness: 'muse',
      museModel: model, museEffort: 'high', overdeckEnv: { agentId: 'conv-muse-test' },
      resumeSessionId: 'stale-claude-id', museResumeSessionId: 'native-muse-id',
      museContextFile: '/tmp/context with spaces.md', spawnMode: 'conversation' });
    expect(script).toContain(`muse --model '${model}' --reasoning-effort 'high'`);
    expect(script).toContain("resume 'native-muse-id'");
    expect(script).toContain('XDG_DATA_HOME=');
    expect(script).toContain("TBH_EVAL_APPEND_DEVELOPER_PROMPT_FILE='/tmp/context with spaces.md'");
    expect(script).not.toContain('stale-claude-id');
    expect(script).not.toContain('muse exec');
    expect(script).not.toContain('--yolo');
  });

  it('requires an explicit model instead of using Muse settings as a fallback', () => {
    expect(() => generateLauncherScript({ role: 'work', workingDir: '/tmp', harness: 'muse',
      overdeckEnv: { agentId: 'agent-muse-test' } })).toThrow('explicit supported Muse');
  });

  it('buildMuseCommand accepts muse-ember-1.0 and clamps max to xhigh', () => {
    const museEffort = resolveEffort({ explicit: 'max', model: 'muse-ember-1.0', harness: 'muse' }).effort;
    const script = generateLauncherScript({ role: 'work', workingDir: '/tmp', harness: 'muse',
      museModel: 'muse-ember-1.0', museEffort, overdeckEnv: { agentId: 'agent-muse-ember-test' } });
    expect(script).toContain("muse --model 'muse-ember-1.0' --reasoning-effort 'xhigh'");
  });

  it('buildMuseCommand accepts muse-wonder-full-1.0 and clamps max to xhigh', () => {
    const museEffort = resolveEffort({ explicit: 'max', model: 'muse-wonder-full-1.0', harness: 'muse' }).effort;
    const script = generateLauncherScript({ role: 'work', workingDir: '/tmp', harness: 'muse',
      museModel: 'muse-wonder-full-1.0', museEffort, overdeckEnv: { agentId: 'agent-muse-wonder-full-test' } });
    expect(script).toContain("muse --model 'muse-wonder-full-1.0' --reasoning-effort 'xhigh'");
  });

  it.each(EFFORT_LEVELS)('muse launch argv carries the resolved effort %s (max clamps to xhigh)', level => {
    const museEffort = resolveEffort({ explicit: level, model: 'muse-spark-1.3', harness: 'muse' }).effort;
    const script = generateLauncherScript({ role: 'work', workingDir: '/tmp', harness: 'muse',
      museModel: 'muse-spark-1.3', museEffort, overdeckEnv: { agentId: 'agent-muse-effort-test' } });
    const expected = level === 'max' ? 'xhigh' : level;
    expect(script).toContain(`--reasoning-effort '${expected}'`);
  });

  it('muse launcher without museEffort throws', () => {
    expect(() => generateLauncherScript({ role: 'work', workingDir: '/tmp', harness: 'muse',
      museModel: 'muse-spark-1.3', overdeckEnv: { agentId: 'agent-muse-test' } })).toThrow('muse launcher requires museEffort');
  });

  it('selects only the newest root session in the requested agent directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-sessions-')); temporary.push(root);
    const dir = join(museDataHome('conv-one', root), 'muse', 'sessions', '2026', '09', '08');
    for (const path of [join(dir, '01-older', 'session.jsonl'), join(dir, '02-newer', 'session.jsonl'),
      join(dir, '02-newer', 'subagent', '99-child', 'session.jsonl')]) {
      await mkdir(resolve(path, '..'), { recursive: true }); await writeFile(path, '{}\n');
    }
    expect(await resolveMuseSessionPath('conv-one', root)).toBe(join(dir, '02-newer', 'session.jsonl'));
    expect(await resolveMuseSessionPath('conv-two', root)).toBeNull();
    expect(() => museDataHome('../escape', root)).toThrow('identity');
  });

  it.each(models)('prices %s with cached input counted once', model => {
    const metadata = { id: 'metadata', payload_type: 'runtime.session.metadata', payload: { record: { model_id: model } } };
    const completion = { id: 'completion', payload_type: 'runtime.session', payload: { kind: 'run', event: {
      kind: 'model_completed', usage: { input_tokens: 1000000, output_tokens: 1000000, cached_tokens: 500000 },
    } } };
    const records = parseMuseRecords([metadata, completion, completion].map(record => JSON.stringify(record)).join('\n') + '\n{"partial":');
    const result = summarizeMuseRecords(records, '/sessions/root/session.jsonl');
    const price = getPricing('custom', model)!;
    expect(result?.usage).toEqual({ inputTokens: 500000, outputTokens: 1000000, cacheReadTokens: 500000 });
    const tierMultiplier = model === 'muse-ember-1.0' ? 3 : 1;
    expect(result?.cost).toBeCloseTo((500 * price.inputPer1k + 1000 * price.outputPer1k + 500 * price.cacheReadPer1k!) * tierMultiplier);
    expect(result?.cost).toBeCloseTo({ 'muse-wonder-1.0': 22.1, 'muse-spark-1.3': 4.95, 'muse-spark-1.3-contributor': 0.251, 'muse-ember-1.0': 1.656, 'muse-ember-1.1': 0.386 }[model]);
  });

  it('applies the Muse Ember long-context tier per request, not per session', () => {
    const metadata = { id: 'metadata', payload_type: 'runtime.session.metadata', payload: { record: { model_id: 'muse-ember-1.0' } } };
    const baseRateEvents = [1, 2].map(n => ({
      id: `completion-${n}`, payload_type: 'runtime.session', payload: { kind: 'run', event: {
        kind: 'model_completed', usage: { input_tokens: 150000, output_tokens: 1000, cached_tokens: 0 },
      } },
    }));
    const baseRateRecords = parseMuseRecords([metadata, ...baseRateEvents].map(record => JSON.stringify(record)).join('\n') + '\n');
    // Two 150K-input requests each stay under the 200K tier threshold: 2 * (150 * 0.0001 + 1 * 0.0005) = 0.031.
    expect(summarizeMuseRecords(baseRateRecords, '/sessions/root/session.jsonl')?.cost).toBeCloseTo(2 * (150 * 0.0001 + 1 * 0.0005), 6);

    const tieredEvent = { id: 'completion-tiered', payload_type: 'runtime.session', payload: { kind: 'run', event: {
      kind: 'model_completed', usage: { input_tokens: 300000, output_tokens: 1000, cached_tokens: 100000 },
    } } };
    const tieredRecords = parseMuseRecords([metadata, tieredEvent].map(record => JSON.stringify(record)).join('\n') + '\n');
    // One 300K-input (100K cached) request crosses the tier: 3 * (200 * 0.0001 + 1 * 0.0005 + 100 * 0.000004) = 0.0627.
    expect(summarizeMuseRecords(tieredRecords, '/sessions/root/session.jsonl')?.cost).toBeCloseTo(3 * (200 * 0.0001 + 1 * 0.0005 + 100 * 0.000004), 6);
  });

  it('reads real Muse 1.0.2 echo turns without rendering private reasoning or duplicating user intents', async () => {
    const result = await parseMuseConversationMessages(resolve('tests/fixtures/muse/echo-session.jsonl'));
    expect(result.messages.map(message => message.text)).toEqual([
      'Muse integration echo fixture', 'echo: Muse integration echo fixture',
      'Second isolated message', 'echo: Second isolated message',
    ]);
    const metadata = await parseMuseSessionMetadata(resolve('tests/fixtures/muse/echo-session.jsonl'));
    expect(metadata.messageCount).toBe(4);
    expect(metadata.cwdFromFirstMessage).toBeTruthy();
    expect(result.streaming).toBe(false);
    expect(result.lastTurnCompletedAt).toBeTruthy();
  });

  it('records the real session log path in the session index after a native spawn (PAN-3959)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-spawn-')); temporary.push(root);
    const originalOverdeckHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = root;
    try {
      const agentId = 'agent-muse-spawn-test';
      const sessionDir = join(museDataHome(agentId, join(root, 'agents')), 'muse', 'sessions', '2026', '09', '20', '01-fresh');
      await mkdir(sessionDir, { recursive: true });
      const sessionLogPath = join(sessionDir, 'session.jsonl');
      await writeFile(sessionLogPath, '{}\n');

      const backend = fakeTerminalBackend('tmux');
      const runtime = new MuseRuntimeSync({ resolveBackend: async () => backend });
      const agent = await runtime.spawnAgent({
        agentId,
        workspace: '/tmp/muse-workspace',
        runtime: 'muse',
        model: 'muse-spark-1.3',
      });

      expect(agent.sessionId).toBe('01-fresh');
      expect(readSessionIndex(agentId)).toEqual([
        expect.objectContaining({
          sessionId: '01-fresh',
          source: 'launcher',
          harness: 'muse',
          model: 'muse-spark-1.3',
          path: sessionLogPath,
        }),
      ]);
      // PAN-3936: tmux keeps the PTY supervisor, launched through launchAgentPane.
      expect(tmuxCreateSession).not.toHaveBeenCalled();
      const launcher = join(root, 'agents', agentId, 'launcher.sh');
      expect(backend.starts).toHaveLength(1);
      expect(backend.starts[0]!.spec).toMatchObject({ name: agentId, argv: ['nice', '-n', '10', '--', 'bash', launcher], tokens: { harness: 'muse' } });
      expect(await readFile(launcher, 'utf8')).toContain('pty-supervisor');
    } finally {
      if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = originalOverdeckHome;
    }
  });

  async function withMuseHome(agentId: string, run: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'muse-herdr-')); temporary.push(root);
    const originalOverdeckHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = root;
    try {
      const sessionDir = join(museDataHome(agentId, join(root, 'agents')), 'muse', 'sessions', '2026', '09', '24', '01-herdr');
      await mkdir(sessionDir, { recursive: true });
      await writeFile(join(sessionDir, 'session.jsonl'), '{}\n');
      await run(root);
    } finally {
      if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = originalOverdeckHome;
    }
  }

  it('launches on Herdr through launchAgentPane and keeps the PTY supervisor as its delivery path (PAN-3936)', async () => {
    const agentId = 'agent-muse-herdr-test';
    await withMuseHome(agentId, async (root) => {
      vi.mocked(tmuxCreateSession).mockClear();
      const backend = fakeTerminalBackend('herdr');
      const agent = await new MuseRuntimeSync({ resolveBackend: async () => backend }).spawnAgent({
        agentId, workspace: '/tmp/muse-workspace', runtime: 'muse', model: 'muse-spark-1.3',
      });
      expect(agent.sessionId).toBe('01-herdr');
      expect(tmuxCreateSession).not.toHaveBeenCalled();
      const launcher = join(root, 'agents', agentId, 'launcher.sh');
      expect(backend.starts).toHaveLength(1);
      expect(backend.starts[0]!.spec).toMatchObject({
        name: agentId, cwd: '/tmp/muse-workspace', argv: ['nice', '-n', '10', '--', 'bash', launcher], detection: 'not-required',
        tokens: { harness: 'muse', model: 'muse-spark-1.3' },
      });
      expect(await readFile(launcher, 'utf8')).toContain('pty-supervisor');
      expect((await readFile(join(root, 'agents', agentId, 'pty-token'), 'utf8')).trim()).not.toBe('');
    });
  });

  it('on Herdr, accepts a present pane with a session log when the prompt scan reads nothing (PAN-3936)', async () => {
    const agentId = 'agent-muse-herdr-fullscreen';
    await withMuseHome(agentId, async () => {
      vi.mocked(waitForPromptReady).mockResolvedValueOnce(false);
      launchMocks.agentPaneExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const backend = fakeTerminalBackend('herdr');
      const agent = await new MuseRuntimeSync({ resolveBackend: async () => backend }).spawnAgent({
        agentId, workspace: '/tmp/muse-workspace', runtime: 'muse', model: 'muse-spark-1.3',
      });
      expect(agent.sessionId).toBe('01-herdr');
      expect(backend.closes).toEqual([]);
    });
  });

  it('on tmux, still fails a spawn whose prompt never appears', async () => {
    const agentId = 'agent-muse-tmux-timeout';
    await withMuseHome(agentId, async () => {
      vi.mocked(waitForPromptReady).mockResolvedValueOnce(false);
      const backend = fakeTerminalBackend('tmux');
      await expect(new MuseRuntimeSync({ resolveBackend: async () => backend }).spawnAgent({
        agentId, workspace: '/tmp/muse-workspace', runtime: 'muse', model: 'muse-spark-1.3',
      })).rejects.toThrow('Muse startup timed out');
    });
  });
});
