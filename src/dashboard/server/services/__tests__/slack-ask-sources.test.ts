/**
 * PAN-6602 WI-3: what a subject waits for and the door that takes its answer, one test per row of D-1.
 * The reads and the doors are fakes; the prompt parser and the hash are real.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { AgentSnapshot, ChannelPermissionRequestSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parsePermissionPrompt } from '../../../../lib/agents/permission-prompt.js';
import type { AgentQuestionRecord } from '../../../../lib/overdeck/agent-question-records.js';
import type { PendingPermission } from '../../../../lib/overdeck/conversation-permission.js';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import { noteGivenAnswer, resetGivenAnswers } from '../../../../lib/given-answers.js';
import { holdsTurn } from '../chat-ask-sources.js';
import { createSlackAskSources, type AskAnswer, type PendingAsk, type SlackAskSourceDeps, type SlackAskSources } from '../slack-ask-sources.js';

const fixture = (name: string, version = '2.1.280'): string =>
  readFileSync(new URL(`../../../../lib/agents/__fixtures__/claude-code-${version}/${name}`, import.meta.url), 'utf8');
const BASH = parsePermissionPrompt(fixture('permission-bash.txt'))!;
const RM = parsePermissionPrompt(fixture('permission-dangerous-rm.txt'))!;
const CLIPPED = parsePermissionPrompt(fixture('permission-subagent-clipped.txt', '2.1.284'))!;
const hash = (signature: string): string => `sha256:${createHash('sha256').update(signature).digest('hex')}`;

const AGENT = { kind: 'agent', name: 'agent-pan-1', issueId: 'PAN-1' } as const;
const CONVERSATION = { kind: 'conversation', name: 'otter-1', issueId: null } as const;
const ALLOW: AskAnswer = { behavior: 'allow', confirmedSince: null };
const DENY: AskAnswer = { behavior: 'deny', confirmedSince: null };
const set = (toolId: string, question = 'Which database?') => ({
  toolId, timestamp: '2026-12-27T08:00:00.000Z', questions: [{ question, header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: '' }] }],
});
const channel = (requestId: string, more: Partial<ChannelPermissionRequestSnapshot> = {}): ChannelPermissionRequestSnapshot => ({
  requestId, agentId: 'agent-pan-1', issueId: 'PAN-1', toolName: 'Bash', description: 'Run the tests', inputPreview: '{"command":"npm test"}', createdAt: '2026-12-27T08:00:00.000Z', ...more,
});
const permission = (prompt: typeof BASH, more: Partial<PendingPermission> = {}): PendingPermission => ({
  signature: prompt.signature, answerable: true, agentLabel: 'Main agent', agentKey: 'main', toolName: 'Bash', header: prompt.header, clipped: prompt.clipped,
  inputPreview: null, detailLines: [...prompt.detailLines], reason: prompt.reason, options: [], since: '2026-12-27T08:00:00.000Z', ...more,
});

let agents: Array<Pick<AgentSnapshot, 'id' | 'status'>>;
let permissions: ChannelPermissionRequestSnapshot[];
let harness: 'claude-code' | 'codex' | 'ohmypi';
let alive: boolean;
let transcript: string | null;
let deps: { [K in keyof SlackAskSourceDeps]: ReturnType<typeof vi.fn> };
let sources: SlackAskSources;

beforeEach(() => {
  agents = [{ id: 'agent-pan-1', status: 'running' } as AgentSnapshot];
  permissions = [];
  harness = 'claude-code';
  alive = true;
  transcript = '/transcript.jsonl';
  resetGivenAnswers();
  deps = {
    waitFacts: vi.fn(async () => ({ agents, permissions })),
    agentHarness: vi.fn(async () => harness),
    agentQuestions: vi.fn(async () => []),
    openAgentQuestions: vi.fn(async () => []),
    agentQuestion: vi.fn(async () => null),
    answerAgentQuestion: vi.fn(async () => ({ status: 200, body: { id: 'q-1', status: 'received' } })),
    agentTranscript: vi.fn(async () => transcript),
    agentPrompt: vi.fn(async () => null),
    agentLiveTranscript: vi.fn(async () => transcript),
    askedCommand: vi.fn(async () => null),
    conversation: vi.fn(async () => (alive ? ({ name: 'otter-1', harness } as LegacyConversation) : null)),
    conversationTranscript: vi.fn(async () => transcript),
    conversationQuestions: vi.fn(async () => []),
    conversationPermission: vi.fn(async () => ({ pendingPermission: null, paneText: 'a screen' })),
    answerQuestion: vi.fn(async () => ({ status: 200, body: { deliveryOk: true } })),
    answerChannel: vi.fn(async () => ({ status: 200, body: { ok: true } })),
    answerAgentPrompt: vi.fn(async () => ({ body: { ok: true } })),
    messageConversation: vi.fn(async () => ({ status: 200, body: {} })),
    answerConversationPrompt: vi.fn(async () => ({ body: { ok: true } })),
    decisionAnswer: vi.fn(async () => null),
  };
  sources = createSlackAskSources(deps as unknown as SlackAskSourceDeps);
});

const one = async (subject: typeof AGENT | typeof CONVERSATION): Promise<PendingAsk> => {
  const asks = await sources.read(subject, []);
  expect(asks).toHaveLength(1);
  return asks[0]!;
};

describe('an agent', () => {
  it('asks a question or a pan ask decision, and its exact id is answered', async () => {
    deps.agentQuestions.mockResolvedValue([set('toolu_1'), set('operator-decision:7')]);
    const asks = await sources.read(AGENT, []);
    expect(asks.map((ask) => [ask.kind, ask.ref])).toEqual([['question', 'toolu_1'], ['question', 'operator-decision:7']]);
    expect(await sources.answer(AGENT, asks[1]!, { answers: ['Postgres'] })).toEqual({ kind: 'delivered' });
    expect(deps.answerQuestion).toHaveBeenCalledWith('agent-pan-1', { answers: ['Postgres'], toolUseId: 'operator-decision:7' });
  });

  it('a codex approval is no question, and neither is a Deft menu', async () => {
    deps.agentQuestions.mockResolvedValue([set('codex-approval:conv-x:1'), set('deft-menu:1'), set('deft-escalation:2')]);
    expect(await sources.read(AGENT, [])).toEqual([]);
  });

  it('asks through its channel, and only its own requests count', async () => {
    permissions = [channel('perm-1'), channel('perm-2', { agentId: 'agent-pan-2' })];
    const ask = await one(AGENT);
    expect(ask).toEqual({ kind: 'permission', ref: 'perm-1', tool: 'Bash', details: 'Run the tests\n\n{"command":"npm test"}', cut: false });
    expect(await sources.answer(AGENT, ask, ALLOW)).toEqual({ kind: 'delivered' });
    expect(deps.answerChannel).toHaveBeenCalledWith({ agentId: 'agent-pan-1', requestId: 'perm-1', behavior: 'allow', confirmedSince: null });
  });

  it.each([
    ['inputPreview', { inputPreview: 'npm test …' }],
    ['description', { description: 'Run the...' }],
    ['the middle', { inputPreview: 'a [120 code points elided] b' }],
  ])('marks a channel request as cut by its %s', async (_label, more) => {
    permissions = [channel('perm-1', more)];
    expect(await one(AGENT)).toMatchObject({ cut: true });
  });

  it('a two-option prompt of an agent is an ask, named by the hash of its signature', async () => {
    expect(RM.options).toHaveLength(2);
    deps.agentPrompt.mockResolvedValue(RM);
    const ask = await one(AGENT);
    expect(ask).toMatchObject({ kind: 'permission', ref: hash(RM.signature), tool: RM.header, cut: false });
    expect((ask as Extract<PendingAsk, { kind: 'permission' }>).details).toContain(RM.reason);
    expect(await sources.answer(AGENT, ask, DENY)).toEqual({ kind: 'delivered' });
    expect(deps.answerAgentPrompt).toHaveBeenCalledWith(AGENT, { choice: 'deny', signature: RM.signature, confirmedSince: undefined });
  });

  it('allows once, and passes the start time on only when it was confirmed', async () => {
    deps.agentPrompt.mockResolvedValue(BASH);
    const ask = await one(AGENT);
    await sources.answer(AGENT, ask, { behavior: 'allow', confirmedSince: '2026-12-27T08:00:00.000Z' });
    expect(deps.answerAgentPrompt).toHaveBeenCalledWith(AGENT, { choice: 'allow-once', signature: BASH.signature, confirmedSince: '2026-12-27T08:00:00.000Z' });
  });

  it('delivers nothing to a prompt that changed since it was read', async () => {
    deps.agentPrompt.mockResolvedValueOnce(BASH).mockResolvedValue(RM);
    expect(await sources.answer(AGENT, await one(AGENT), ALLOW)).toEqual({ kind: 'gone' });
    expect(deps.answerAgentPrompt).not.toHaveBeenCalled();
  });

  it('marks a clipped prompt and one with an elided line as cut', async () => {
    deps.agentPrompt.mockResolvedValue(CLIPPED);
    expect(await one(AGENT)).toMatchObject({ cut: true, tool: 'a tool' });
    deps.agentPrompt.mockResolvedValue({ ...BASH, detailLines: ['cat <<EOF', '… +12 lines'] });
    expect(await one(AGENT)).toMatchObject({ cut: true });
  });

  it('has no prompt read on another harness, and no asks when it is stopped or gone', async () => {
    harness = 'codex';
    await sources.read(AGENT, []);
    expect(deps.agentPrompt).not.toHaveBeenCalled();
    harness = 'claude-code';
    deps.agentPrompt.mockResolvedValue(BASH);
    agents = [{ id: 'agent-pan-1', status: 'stopped' } as AgentSnapshot];
    expect(await sources.read(AGENT, ['toolu_1'])).toEqual([]);
    agents = [];
    expect(await sources.read(AGENT, ['toolu_1'])).toEqual([]);
  });
});

describe('a conversation', () => {
  it('asks a question that is answered with a message', async () => {
    deps.conversationQuestions.mockResolvedValue([set('toolu_9')]);
    const ask = await one(CONVERSATION);
    expect(await sources.answer(CONVERSATION, ask, { answers: ['SQLite please'] })).toEqual({ kind: 'delivered' });
    expect(deps.messageConversation).toHaveBeenCalledWith('otter-1', 'Operator answered the pending question:\n\nQ: Which database?\nA: SQLite please', 'toolu_9');
  });

  it('gets no message when the question is gone, because its door does not refuse', async () => {
    deps.conversationQuestions.mockResolvedValueOnce([set('toolu_9')]).mockResolvedValue([set('toolu_10')]);
    expect(await sources.answer(CONVERSATION, await one(CONVERSATION), { answers: ['x'] })).toEqual({ kind: 'gone' });
    expect(deps.messageConversation).not.toHaveBeenCalled();
  });

  it('has no question on a harness that does not take the answer as a message', async () => {
    harness = 'ohmypi';
    deps.conversationQuestions.mockResolvedValue([set('ask_1')]);
    expect(await sources.read(CONVERSATION, [])).toEqual([]);
  });

  it('asks for a permission, only while the prompt is on screen', async () => {
    deps.conversationPermission.mockResolvedValue({ pendingPermission: permission(BASH), paneText: 'screen' });
    const ask = await one(CONVERSATION);
    expect(ask).toMatchObject({ kind: 'permission', ref: hash(BASH.signature), tool: 'Bash', cut: false });
    expect(await sources.answer(CONVERSATION, ask, ALLOW)).toEqual({ kind: 'delivered' });
    expect(deps.answerConversationPrompt).toHaveBeenCalledWith('otter-1', { choice: 'allow-once', signature: BASH.signature, confirmedSince: undefined });
    deps.conversationPermission.mockResolvedValue({ pendingPermission: permission(BASH, { answerable: false, signature: null }), paneText: 'screen' });
    expect(await sources.read(CONVERSATION, [])).toEqual([]);
  });

  it('has no asks when its session is not live', async () => {
    deps.conversationQuestions.mockResolvedValue([set('toolu_9')]);
    alive = false;
    expect(await sources.read(CONVERSATION, ['toolu_9'])).toEqual([]);
  });
});

describe('the command of a permission prompt (PAN-7876)', () => {
  const ASKED = { toolUseId: 'toolu_5', command: 'npm test -- --run', unsandboxed: false };
  const SCREEN = fixture('permission-bash.txt');
  /** The same call after Claude Code repainted the screen: other leftovers, another signature. */
  const REPAINTED = { ...BASH, signature: `${BASH.signature} repainted`, detailLines: [...BASH.detailLines, 'main'] };

  it('shows the command of the transcript, not of the screen', async () => {
    deps.agentPrompt.mockResolvedValue(BASH);
    deps.askedCommand.mockResolvedValue(ASKED);
    expect(await one(AGENT)).toEqual({ kind: 'permission', ref: hash('toolu_5'), tool: 'Bash command', details: ASKED.command, cut: false, signature: BASH.signature });
    expect(deps.askedCommand).toHaveBeenCalledWith(BASH, '/transcript.jsonl');
    // Only the live session's transcript: the other one can be an older session's.
    expect(deps.agentTranscript).not.toHaveBeenCalled();

    deps.agentPrompt.mockResolvedValue(RM);
    deps.askedCommand.mockResolvedValue({ ...ASKED, command: 'echo "a … b"', unsandboxed: true });
    expect(await one(AGENT)).toEqual({
      kind: 'permission', ref: hash('toolu_5'), tool: 'Bash command outside the sandbox', details: `echo "a … b"\n\nWarning on the screen: ${RM.reason}`, cut: false, signature: RM.signature,
    });

    deps.askedCommand.mockClear().mockResolvedValue(ASKED);
    deps.conversationPermission.mockResolvedValue({ pendingPermission: permission(BASH), paneText: SCREEN });
    expect(await one(CONVERSATION)).toEqual({ kind: 'permission', ref: hash('toolu_5'), tool: 'Bash command', details: ASKED.command, cut: false, signature: BASH.signature });
    expect(deps.askedCommand).toHaveBeenCalledWith(BASH, '/transcript.jsonl');
  });

  it('keeps its ref when the screen is repainted', async () => {
    deps.agentPrompt.mockResolvedValue(BASH);
    deps.askedCommand.mockResolvedValue(ASKED);
    const ask = await one(AGENT);
    deps.agentPrompt.mockResolvedValue(REPAINTED);
    expect((await one(AGENT)).ref).toBe(ask.ref);
    expect(await sources.answer(AGENT, ask, ALLOW)).toEqual({ kind: 'delivered' });
    // The door gets the prompt that is on the screen now.
    expect(deps.answerAgentPrompt).toHaveBeenCalledWith(AGENT, { choice: 'allow-once', signature: REPAINTED.signature, confirmedSince: undefined });
  });

  it('delivers nothing when another call asks', async () => {
    deps.agentPrompt.mockResolvedValue(BASH);
    deps.askedCommand.mockResolvedValue(ASKED);
    const ask = await one(AGENT);
    deps.askedCommand.mockResolvedValue({ ...ASKED, toolUseId: 'toolu_6' });
    expect(await sources.answer(AGENT, ask, ALLOW)).toEqual({ kind: 'gone' });
    expect(deps.answerAgentPrompt).not.toHaveBeenCalled();
  });

  it.each([
    ['no call is certain', () => deps.askedCommand.mockResolvedValue(null)],
    ['the lookup fails', () => deps.askedCommand.mockRejectedValue(new Error('x'))],
    ['there is no transcript', () => { transcript = null; }],
    ['the transcript cannot be resolved', () => {
      deps.agentLiveTranscript.mockRejectedValue(new Error('x'));
      // The first read of a conversation's transcript is for its questions.
      deps.conversationTranscript.mockResolvedValueOnce('/transcript.jsonl').mockRejectedValue(new Error('x'));
    }],
  ])('falls back to the screen when the transcript does not say: %s', async (_label, arrange) => {
    deps.askedCommand.mockResolvedValue(ASKED);
    deps.agentPrompt.mockResolvedValue(BASH);
    deps.conversationPermission.mockResolvedValue({ pendingPermission: permission(BASH), paneText: SCREEN });
    arrange();
    const screenAsk = { kind: 'permission', ref: hash(BASH.signature), details: BASH.detailLines.join('\n'), cut: false, fromScreen: true, signature: BASH.signature };
    expect(await one(AGENT)).toEqual({ ...screenAsk, tool: BASH.header });
    expect(await one(CONVERSATION)).toEqual({ ...screenAsk, tool: 'Bash' });
  });
});

describe('a failed read throws', () => {
  it.each([
    ['the read model is not ready', AGENT, () => deps.waitFacts.mockRejectedValue(new Error('x'))],
    ['the pane of an agent cannot be read', AGENT, () => deps.agentPrompt.mockRejectedValue(new Error('x'))],
    ['the pane of a conversation cannot be read', CONVERSATION, () => deps.conversationPermission.mockResolvedValue({ pendingPermission: null, paneText: null })],
    ['the pane of a conversation reads empty', CONVERSATION, () => deps.conversationPermission.mockResolvedValue({ pendingPermission: null, paneText: ' \n' })],
  ] as const)('when %s', async (_label, subject, arrange) => {
    arrange();
    await expect(sources.read(subject, [])).rejects.toThrow();
  });

  it('when the transcript of an open question is missing; without one, there is no question yet', async () => {
    transcript = null;
    for (const subject of [AGENT, CONVERSATION]) {
      expect(await sources.read(subject, [])).toEqual([]);
      await expect(sources.read(subject, ['toolu_1'])).rejects.toThrow();
    }
    // A decision of `pan ask` is not in a transcript.
    expect(await sources.read(AGENT, ['operator-decision:7'])).toEqual([]);
  });
});

describe('what the door answered', () => {
  const answered = async (result: { status?: number; body: unknown }) => {
    deps.agentQuestions.mockResolvedValue([set('toolu_1')]);
    deps.answerQuestion.mockResolvedValue(result);
    return sources.answer(AGENT, (await sources.read(AGENT, []))[0]!, { answers: ['a'] });
  };

  it.each([
    [{ status: 409, body: { code: 'decision-closed' } }, 'gone'],
    [{ status: 404, body: {} }, 'gone'],
    [{ status: 200, body: { deliveryOk: false } }, 'failed'],
    [{ status: 502, body: { code: 'delivery-failed' } }, 'failed'],
    [{ status: 409, body: { code: 'owned-by-other' } }, 'failed'],
  ])('%j is %s', async (result, kind) => {
    expect(await answered(result)).toEqual({ kind });
  });

  it('a late approval carries its start time', async () => {
    deps.agentPrompt.mockResolvedValue(BASH);
    deps.answerAgentPrompt.mockResolvedValue({ status: 409, body: { code: 'late-approval-unconfirmed', since: '2026-12-27T08:00:00.000Z' } });
    expect(await sources.answer(AGENT, await one(AGENT), ALLOW)).toEqual({ kind: 'late', since: '2026-12-27T08:00:00.000Z' });
    for (const code of ['prompt-gone', 'prompt-changed']) {
      deps.answerAgentPrompt.mockResolvedValue({ status: 409, body: { code } });
      expect(await sources.answer(AGENT, await one(AGENT), ALLOW)).toEqual({ kind: 'gone' });
    }
  });

  it('a channel answer that did not reach the agent is lost, and a door that throws has failed', async () => {
    permissions = [channel('perm-1')];
    const ask = await one(AGENT);
    deps.answerChannel.mockResolvedValue({ status: 502, body: { ok: false } });
    expect(await sources.answer(AGENT, ask, ALLOW)).toEqual({ kind: 'lost' });
    deps.answerChannel.mockResolvedValue({ status: 404, body: { ok: false } });
    expect(await sources.answer(AGENT, ask, ALLOW)).toEqual({ kind: 'gone' });
    deps.answerChannel.mockRejectedValue(new Error('x'));
    expect(await sources.answer(AGENT, ask, ALLOW)).toEqual({ kind: 'failed' });
  });
});

describe('the default channel door', () => {
  it('a repeated channel answer delivers nothing', async () => {
    const deliver = vi.fn(async () => undefined);
    vi.doMock('../../../../lib/agents.js', () => ({ deliverAgentPermissionDecision: deliver }));
    vi.doMock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
    vi.doMock('../../event-store.js', () => ({ getEventStore: () => ({ append: () => { permissions = []; return 1; } }) }));
    const access = await import('../agent-snapshots-access.js');
    access.setAgentWaitFactsSource(() => ({ agents: agents as AgentSnapshot[], permissions }));
    permissions = [channel('perm-1', { createdAt: new Date().toISOString() })];
    const { answerAgentChannel } = await import('../slack-ask-sources.js');
    const answer = { agentId: 'agent-pan-1', requestId: 'perm-1', behavior: 'allow', confirmedSince: null } as const;
    expect((await answerAgentChannel(answer)).status).toBe(200);
    expect((await answerAgentChannel(answer)).status).toBe(404);
    expect(deliver).toHaveBeenCalledTimes(1);
    access.setAgentWaitFactsSource(null);
  });
});

describe('the answer that was given somewhere else (PAN-7905)', () => {
  const questions = (...texts: string[]): PendingAsk => ({
    kind: 'question', ref: 'toolu_1', questions: texts.map((question) => ({ question, header: '', multiSelect: false, options: [] })),
  });
  const SINCE_ASKED = Date.UTC(2026, 11, 27, 8, 0, 0);
  const given = (subject: typeof AGENT | typeof CONVERSATION, ask: PendingAsk) => sources.given(subject, ask, SINCE_ASKED);
  const composed = (...lines: string[]): string => `Operator answered the pending question${lines.length > 1 ? 's' : ''}:\n\n${lines.join('\n\n')}`;

  beforeEach(() => vi.useFakeTimers({ now: SINCE_ASKED + 60_000 }));
  afterEach(() => vi.useRealTimers());

  it("is the note of an agent's answers, made since the ask", async () => {
    noteGivenAnswer('agent-pan-1', 'toolu_1', { answers: ['alpha'] });
    expect(await given(AGENT, questions('alpha or beta?'))).toEqual({ answers: ['alpha'] });
    expect(await sources.given(AGENT, questions('alpha or beta?'), SINCE_ASKED + 120_000)).toBeNull();
    expect(await given({ ...AGENT, name: 'agent-pan-2' }, questions('alpha or beta?'))).toBeNull();
    expect(deps.decisionAnswer).not.toHaveBeenCalled();
  });

  it("splits a conversation's message with one question", async () => {
    noteGivenAnswer('otter-1', 'toolu_1', { message: composed('Q: alpha or beta?\nA: alpha\n\nand more') });
    expect(await given(CONVERSATION, questions('alpha or beta?'))).toEqual({ answers: ['alpha\n\nand more'] });
  });

  it("splits a conversation's message with two questions and line breaks in an answer", async () => {
    noteGivenAnswer('otter-1', 'toolu_1', { message: composed('Q: First\nand why?\nA: one\n\ntwo\nQ: no', 'Q: Question 2\nA: three') });
    expect(await given(CONVERSATION, questions('First\nand why?', ''))).toEqual({ answers: ['one\n\ntwo\nQ: no', 'three'] });
    noteGivenAnswer('otter-1', 'toolu_1', { message: composed('Q: \nA: one', 'Q: Second?\nA: two') });
    expect(await given(CONVERSATION, questions('', 'Second?'))).toEqual({ answers: ['one', 'two'] });
  });

  it('takes a message of another form for a single question, and none of it for a set', async () => {
    noteGivenAnswer('otter-1', 'toolu_1', { message: 'just alpha' });
    expect(await given(CONVERSATION, questions('alpha or beta?'))).toEqual({ answers: ['just alpha'] });
    expect(await given(CONVERSATION, questions('First?', 'Second?'))).toBeNull();
    noteGivenAnswer('otter-1', 'toolu_1', { message: composed('Q: First?\nA: a', 'Q: Other?\nA: b') });
    expect(await given(CONVERSATION, questions('First?', 'Second?'))).toBeNull();
  });

  it('reads a pan ask answer from the journal, whatever was noted', async () => {
    const ask: PendingAsk = { ...questions('Rotate?'), ref: 'operator-decision:od-1' } as PendingAsk;
    expect(await given(AGENT, ask)).toBeNull();
    deps.decisionAnswer.mockResolvedValue('Yes, rotate it');
    expect(await given(AGENT, ask)).toEqual({ answers: ['Yes, rotate it'] });
    expect(deps.decisionAnswer).toHaveBeenLastCalledWith('agent-pan-1', 'od-1');
  });

  it('finds the verdict of a prompt by its signature, and of a channel request by its id', async () => {
    deps.agentPrompt.mockResolvedValue(BASH);
    deps.askedCommand.mockResolvedValue({ command: 'touch a', toolUseId: 'toolu_9', unsandboxed: false });
    permissions = [channel('perm-1')];
    const [request, prompt] = (await sources.read(AGENT, [])) as PendingAsk[];
    expect(prompt).toMatchObject({ ref: hash('toolu_9'), signature: BASH.signature });
    expect(await given(AGENT, prompt!)).toBeNull();
    noteGivenAnswer('agent-pan-1', BASH.signature, { behavior: 'deny' });
    noteGivenAnswer('agent-pan-1', 'perm-1', { behavior: 'allow' });
    expect(await given(AGENT, prompt!)).toEqual({ behavior: 'deny' });
    expect(await given(AGENT, request!)).toEqual({ behavior: 'allow' });
    expect(await given({ ...AGENT, name: 'agent-pan-2' }, prompt!)).toBeNull();
  });

  it('is unknown without a note', async () => {
    expect(await given(AGENT, questions('alpha or beta?'))).toBeNull();
  });
});

describe('a question that was asked without stopping (PAN-8481)', () => {
  const row = (more: Partial<AgentQuestionRecord> = {}): AgentQuestionRecord => ({
    id: 'q-1', askerKind: 'conversation', askerId: 'otter-1', issueId: null, title: 'Which color?', context: 'Both are ready.',
    choices: [{ label: 'Blue', effect: '' }, { label: 'Green', effect: 'Takes a day longer' }], recommended: 0, careful: false, link: null,
    allowFreeAnswer: true, createdAtMs: 1_000, source: 'codex', status: 'open', answer: null, answeredAtMs: null, endedAtMs: null, lastError: null, receipt: null, ...more,
  });
  const ASK: PendingAsk = {
    kind: 'question', ref: 'agent-question:q-1',
    questions: [{ question: 'Which color?', context: 'Both are ready.', header: '', multiSelect: false, options: [{ label: 'Blue', description: 'Recommended' }, { label: 'Green', description: 'Takes a day longer' }] }],
  };

  it('is an ask with its options, of an agent and of a conversation, and holds no turn', async () => {
    deps.openAgentQuestions.mockResolvedValue([row()]);
    expect(await one(AGENT)).toEqual(ASK);
    expect(await one(CONVERSATION)).toEqual(ASK);
    expect([holdsTurn(ASK.ref), holdsTurn('toolu_1'), holdsTurn('operator-decision:7')]).toEqual([false, true, true]);
  });

  it('is read of a conversation whose session has ended, and of no stopped agent', async () => {
    deps.openAgentQuestions.mockResolvedValue([row()]);
    alive = false;
    expect(await sources.read(CONVERSATION, [])).toEqual([ASK]);
    agents = [{ id: 'agent-pan-1', status: 'stopped' } as AgentSnapshot];
    expect(await sources.read(AGENT, [])).toEqual([]);
  });

  it('needs no transcript', async () => {
    deps.openAgentQuestions.mockResolvedValue([row()]);
    transcript = null;
    expect(await sources.read(AGENT, [ASK.ref])).toEqual([ASK]);
    expect(await sources.read(CONVERSATION, [ASK.ref])).toEqual([ASK]);
    await expect(sources.read(CONVERSATION, [ASK.ref, 'toolu_1'])).rejects.toThrow('transcript');
  });

  it.each([
    ['taken', { status: 200, body: { status: 'sent' } }, 'delivered'],
    ['answered before', { status: 409, body: { code: 'already-answered' } }, 'gone'],
    ['unknown', { status: 404, body: { code: 'unknown-question' } }, 'gone'],
    ['refused', { status: 409, body: { code: 'comment-not-confirmed' } }, 'failed'],
    ['not delivered', { status: 502, body: { code: 'delivery-failed' } }, 'failed'],
  ])('its answer goes to its own door, not as a message: %s', async (_label, door, kind) => {
    deps.answerAgentQuestion.mockResolvedValue(door);
    expect(await sources.answer(CONVERSATION, ASK, { answers: ['Green'] })).toEqual({ kind });
    expect(deps.answerAgentQuestion).toHaveBeenCalledWith('q-1', 'Green');
    expect(deps.messageConversation).not.toHaveBeenCalled();
  });

  it('knows the answer that was given in Overdeck since it was sent', async () => {
    deps.agentQuestion.mockResolvedValue(row({ status: 'received', answer: 'Blue', answeredAtMs: 5_000 }));
    expect(await sources.given(CONVERSATION, ASK, 5_000)).toEqual({ answers: ['Blue'] });
    expect(await sources.given(CONVERSATION, ASK, 5_001)).toBeNull();
    deps.agentQuestion.mockResolvedValue(row({ status: 'dismissed' }));
    expect(await sources.given(CONVERSATION, ASK, 0)).toBeNull();
  });
});
