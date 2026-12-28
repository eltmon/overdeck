/** PAN-7204 WI-3: every message Overdeck delivers is recorded with who sent it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptSender } from '../../terminal-backends/types.js';

const mocks = vi.hoisted(() => ({
  home: '',
  recordingFails: false,
  wakingFails: false,
  sendKeys: vi.fn<(agentId: string, text: string) => void>(),
  resumeAgent: vi.fn<(agentId: string, message?: string) => Promise<{ success: boolean; messageDelivered: boolean }>>(),
}));

vi.mock('../../paths.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get AGENTS_DIR() { return join(mocks.home, 'agents'); },
}));
vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionExists: () => Effect.succeed(true),
  isPaneDead: () => Effect.succeed(false),
  sendKeys: (agentId: string, text: string) => Effect.sync(() => mocks.sendKeys(agentId, text)),
}));
vi.mock('../../tmux-dedup.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendKeysDedup: vi.fn(async () => 'pasted'),
  completeKeyedSubmit: vi.fn(async () => undefined),
}));
vi.mock('../../operator-interventions.js', () => ({ appendOperatorInterventionEvent: vi.fn(async () => undefined), operatorInterventionEvent: vi.fn() }));
vi.mock('../../persistent-logger.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), logAgentLifecycle: vi.fn() }));
vi.mock('../../runtimes/ohmypi-fifo.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), writeOhmypiCommandSync: vi.fn() }));
vi.mock('../resume.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), resumeAgent: mocks.resumeAgent }));
vi.mock('../../overdeck/message-origins.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../overdeck/message-origins.js')>();
  return {
    ...actual,
    recordMessageOrigin: (input: Parameters<typeof actual.recordMessageOrigin>[0]) => {
      if (mocks.recordingFails) throw new Error('database is locked');
      return actual.recordMessageOrigin(input);
    },
  };
});
vi.mock('../../overdeck/conversation-wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../overdeck/conversation-wake.js')>();
  return {
    ...actual,
    wakeConversation: (...args: Parameters<typeof actual.wakeConversation>) => {
      if (mocks.wakingFails) throw new Error('wake failed');
      return actual.wakeConversation(...args);
    },
  };
});

import { createConversation } from '../../overdeck/conversations.js';
import { getConversationTriage, settleConversation } from '../../overdeck/conversation-triage-store.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { senderFromEnv } from '../../terminal-backends/prompt-guard.js';
import { deliverAgentMessage } from '../delivery.js';
import { inferMessageOrigin, originOfSender, runWithMessageOrigin, withMessageOrigin, type MessageOriginInfo } from '../message-origin.js';
import { messageAgent } from '../messaging.js';
import { writeOhmypiAgentPrompt } from '../runtime-command.js';

const HARNESS_VARIABLES = ['CLAUDECODE', 'OVERDECK_LAUNCH_ID', 'OVERDECK_SESSION_TYPE'];
const AGENT = 'agent-pan-1';
const OPERATOR = senderFromEnv({});
const REVIEWER: PromptSender = { id: 'agent-pan-1-review', issue: 'PAN-1', role: 'review' };
const TYPED: MessageOriginInfo = { origin: 'typed', senderId: null };

interface StoredOrigin { session: string; preview: string; origin: string; sender: string | null; sender_name: string | null }
const stored = (): StoredOrigin[] => getOverdeckDatabase()
  .prepare('SELECT session, preview, origin, sender, sender_name FROM message_origins ORDER BY id').all<StoredOrigin>();

function writeAgent(status: 'running' | 'stopped'): void {
  const dir = join(mocks.home, 'agents', AGENT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    id: AGENT, issueId: 'PAN-1', workspace: mocks.home, harness: 'claude-code', role: 'work', model: 'claude-opus-5-6',
    status, startedAt: '2026-12-24T00:00:00.000Z', deliveryMethod: 'tmux',
  }));
}

beforeEach(() => {
  mocks.home = mkdtempSync(join(tmpdir(), 'pan-7204-origin-'));
  vi.stubEnv('OVERDECK_HOME', mocks.home);
  vi.stubEnv('OVERDECK_AGENT_ID', '');
  // The tests often run inside a harness themselves.
  for (const name of HARNESS_VARIABLES) vi.stubEnv(name, undefined);
  mocks.recordingFails = false;
  mocks.wakingFails = false;
  mocks.sendKeys.mockReset();
  mocks.resumeAgent.mockReset();
  closeOverdeckDatabase();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(mocks.home, { recursive: true, force: true });
});

afterAll(() => closeOverdeckDatabase());

describe('originOfSender', () => {
  it.each<[string, PromptSender, string]>([
    ['the operator', OPERATOR, 'typed'],
    ['a teammate', { id: 'member:octocat' }, 'typed'],
    ['another conversation', { id: 'conv-lead' }, 'agent'],
    ['an agent', REVIEWER, 'agent'],
    ['an operator id of another process', { id: 'conv-operator-0' }, 'agent'],
  ])('answers for %s', (_name, sender, origin) => {
    expect(originOfSender(sender)).toBe(origin);
  });
});

describe('inferMessageOrigin', () => {
  // One row for each line of the call-site table in .pan/drafts/PAN-7204.md.
  it.each<[string, string, Parameters<typeof inferMessageOrigin>[1], MessageOriginInfo]>([
    ['message route, the operator', 'conversation-message', { sender: OPERATOR }, { origin: 'typed', senderId: OPERATOR.id }],
    ['message route, a conversation', 'conversation-message', { sender: { id: 'conv-lead' } }, { origin: 'agent', senderId: 'conv-lead' }],
    ['agent message route', 'messageAgent:dashboard:agent-message', { sender: REVIEWER }, { origin: 'agent', senderId: REVIEWER.id }],
    ['pan tell from a shell', 'pan-tell', {}, { origin: 'typed', senderId: OPERATOR.id }],
    ['pan tell inside messageAgent', 'messageAgent:pan-tell', {}, { origin: 'typed', senderId: OPERATOR.id }],
    ['trigger, schedule and PR watch on a conversation', 'conversation-message', { origin: 'system' }, { origin: 'system', senderId: null }],
    ['PR watch on an agent', 'messageAgent:pr-watch', {}, { origin: 'system', senderId: null }],
    ['usage-limit resume', 'messageAgent:usage-limit-resume', {}, { origin: 'system', senderId: null }],
    ['shared session, compact send, held message', 'conversation-message', { origin: 'typed' }, TYPED],
    ['fork summary', 'summary-fork', { origin: 'handoff' }, { origin: 'handoff', senderId: null }],
    ['decision answer', 'operator-decision-answer', {}, TYPED],
    ['question answer', 'ask-user-question-answer', {}, TYPED],
    ['planning message', 'planning user message', {}, TYPED],
    ['escalation answer', 'deft-escalation-answer', {}, TYPED],
    ['menu answer', 'deft-menu-answer', {}, TYPED],
    ['plan feedback', 'plan-action-feedback', {}, TYPED],
    ['review verdict', 'messageAgent:review-verdict', {}, { origin: 'agent', senderId: null, senderName: 'Review' }],
    ['specialist feedback', 'messageAgent:specialist-feedback', {}, { origin: 'agent', senderId: null, senderName: 'Review' }],
    ['first prompt of a run', 'spawnRun:initial-prompt', {}, { origin: 'handoff', senderId: null }],
    ['first prompt of an agent', 'spawnAgent:initial-prompt', {}, { origin: 'handoff', senderId: null }],
    ['a resume Overdeck starts', 'resumeAgent:resume-prompt', {}, { origin: 'system', senderId: null }],
    ['any other caller', 'internal', {}, { origin: 'system', senderId: null }],
    ['no caller', 'unknown', {}, { origin: 'system', senderId: null }],
  ])('%s', (_name, caller, opts, expected) => {
    expect(inferMessageOrigin(caller, opts)).toEqual(expected);
  });

  it('names the agent that runs pan tell', () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-9');
    expect(inferMessageOrigin('pan-tell', {})).toEqual({ origin: 'agent', senderId: 'agent-pan-9' });
  });

  it.each(HARNESS_VARIABLES)('PAN-7670: records an agent without its id as an agent when %s is set', (name) => {
    vi.stubEnv(name, '1');
    const unnamed = { origin: 'agent', senderId: null, senderName: 'Another agent' };
    expect(inferMessageOrigin('pan-tell', {})).toEqual(unnamed);
    expect(inferMessageOrigin('messageAgent:pan-tell', {})).toEqual(unnamed);
    // The composer of a dashboard that an agent restarted still speaks for a person.
    expect(inferMessageOrigin('dashboard:user-message', { sender: OPERATOR }).origin).toBe('typed');
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-9');
    expect(inferMessageOrigin('pan-tell', {})).toEqual({ origin: 'agent', senderId: 'agent-pan-9' });
  });

  it('uses the enclosing origin, but a named sender wins', async () => {
    await runWithMessageOrigin(TYPED, async () => {
      expect(inferMessageOrigin('resumeAgent:resume-prompt', {})).toEqual(TYPED);
      expect(inferMessageOrigin('x', { sender: REVIEWER }).origin).toBe('agent');
    });
    expect(inferMessageOrigin('resumeAgent:resume-prompt', {}).origin).toBe('system');
  });
});

describe('withMessageOrigin', () => {
  it('records before it runs', async () => {
    const seen = await withMessageOrigin('conv-a', 'hello', { origin: 'agent', senderId: 'agent-pan-9' }, async () => stored());
    expect(seen).toEqual([{ session: 'conv-a', preview: 'hello', origin: 'agent', sender: 'agent-pan-9', sender_name: 'agent-pan-9' }]);
    expect(stored()).toHaveLength(1);
  });

  it('forgets the record after a throw', async () => {
    await expect(withMessageOrigin('conv-a', 'hello', TYPED, async () => { throw new Error('pane gone'); })).rejects.toThrow('pane gone');
    expect(stored()).toEqual([]);
  });

  it.each([{ ok: false }, { ok: true, deduplicated: true }])('forgets the record after %o', async (result) => {
    expect(await withMessageOrigin('conv-a', 'hello', TYPED, async () => result)).toBe(result);
    expect(stored()).toEqual([]);
  });
});

describe('withMessageOrigin on a settled conversation (PAN-7712)', () => {
  const settled = () => getConversationTriage('lead')?.settledAt !== null;

  beforeEach(() => {
    createConversation({ name: 'lead', tmuxSession: 'conv-lead', cwd: mocks.home, harness: 'claude-code' });
    settleConversation('lead', 'merge', 1_000);
  });

  it('wakes it when a person wrote, before the delivery is answered', async () => {
    await withMessageOrigin('conv-lead', 'one more thing', TYPED, async () => ({ ok: true }));
    expect(settled()).toBe(false);
  });

  it.each(['agent', 'system', 'handoff'] as const)('does not wake it for the origin %s', async (origin) => {
    await withMessageOrigin('conv-lead', 'PR merged', { origin, senderId: null }, async () => ({ ok: true }));
    expect(settled()).toBe(true);
  });

  it.each([{ ok: false }, { ok: true, deduplicated: true }])('does not wake it after %o', async (result) => {
    await withMessageOrigin('conv-lead', 'one more thing', TYPED, async () => result);
    expect(settled()).toBe(true);
  });

  it('does not wake it when the delivery throws', async () => {
    await expect(withMessageOrigin('conv-lead', 'one more thing', TYPED, async () => { throw new Error('pane gone'); })).rejects.toThrow('pane gone');
    expect(settled()).toBe(true);
  });

  it('returns the same result and keeps the record when the wake throws', async () => {
    mocks.wakingFails = true;
    const result = { ok: true };
    expect(await withMessageOrigin('conv-lead', 'one more thing', TYPED, async () => result)).toBe(result);
    expect(stored()).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('wake failed'));
  });
});

describe('delivery', () => {
  beforeEach(() => writeAgent('running'));

  it('stores system for a delivery without a sender or a listed caller', async () => {
    expect(await deliverAgentMessage(AGENT, 'CI is green', 'internal', 'tmux')).toMatchObject({ ok: true });
    expect(stored()).toEqual([{ session: AGENT, preview: 'CI is green', origin: 'system', sender: null, sender_name: null }]);
  });

  it('returns the same result and logs when the record cannot be written', async () => {
    const expected = await deliverAgentMessage(AGENT, 'CI is green', 'internal', 'tmux');
    mocks.recordingFails = true;
    expect(await deliverAgentMessage(AGENT, 'CI is green', 'internal', 'tmux')).toEqual(expected);
    expect(mocks.sendKeys).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
    expect(stored()).toHaveLength(1);
  });
});

describe('a message to a stopped agent', () => {
  beforeEach(() => {
    writeAgent('stopped');
    // The real resume delivers the text under its own caller label, without the sender.
    mocks.resumeAgent.mockImplementation(async (agentId, message) => {
      await deliverAgentMessage(agentId, message ?? 'Continue.', 'resumeAgent:resume-prompt', 'tmux');
      return { success: true, messageDelivered: true };
    });
  });

  it('keeps the origin of the operator and of an agent', async () => {
    await messageAgent(AGENT, 'please stop here', 'dashboard:user-message', { sender: OPERATOR });
    await messageAgent(AGENT, 'findings attached', 'dashboard:agent-message', { sender: REVIEWER });
    expect(stored().map(({ preview, origin, sender }) => [preview, origin, sender])).toEqual([
      ['please stop here', 'typed', OPERATOR.id],
      ['findings attached', 'agent', REVIEWER.id],
    ]);
  });

  it('stores system for the resume prompt before a keyed message, and the sender for the message', async () => {
    await messageAgent(AGENT, 'keyed text', 'x', { sender: REVIEWER, dedupKey: 'k1' });
    expect(stored().map(({ preview, origin }) => [preview, origin])).toEqual([['Continue.', 'system'], ['keyed text', 'agent']]);
  });

  it('stores system when Overdeck resumes the agent itself', async () => {
    await mocks.resumeAgent(AGENT);
    expect(stored().map((row) => row.origin)).toEqual(['system']);
  });
});

describe('a Pi agent', () => {
  it('stores its first prompt as a handoff and any other prompt as system', async () => {
    const dir = join(mocks.home, 'agents', AGENT);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ready.json'), '{}');
    await writeOhmypiAgentPrompt(AGENT, 'Work on PAN-1', 1, 'spawnRun:initial-prompt');
    await writeOhmypiAgentPrompt(AGENT, 'Continue', 1);
    expect(stored().map(({ preview, origin }) => [preview, origin])).toEqual([['Work on PAN-1', 'handoff'], ['Continue', 'system']]);
  });
});
