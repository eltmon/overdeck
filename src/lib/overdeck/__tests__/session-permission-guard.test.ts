/**
 * PAN-6602 WI-1: the permission prompt on an agent's own pane, for an agent that has no conversation
 * row. The menu door cannot answer it: it rejects the long "always allow" label.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-6602-agent-prompt-'));
process.env.OVERDECK_HOME = TEST_HOME;

const pane = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('../../terminal-backends/agent-pane-io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/agent-pane-io.js')>()),
  resolveAgentPaneIo: pane.resolve,
}));

const { closeOverdeckDatabase } = await import('../infra.js');
const { parsePermissionPrompt } = await import('../../agents/permission-prompt.js');
const { answerAgentPermissionPrompt, readAgentPermissionPrompt } = await import('../session-permission-guard.js');
const { givenAnswerSince, resetGivenAnswers } = await import('../../given-answers.js');
const { createChatAskSources } = await import('../../../dashboard/server/services/chat-ask-sources.js');

const fixture = (name: string) => readFileSync(new URL(`../../agents/__fixtures__/claude-code-2.1.280/${name}`, import.meta.url), 'utf8');
const BASH = fixture('permission-bash.txt');
const RM = fixture('permission-dangerous-rm.txt');
const ANSWERED = fixture('permission-answered.txt');
const ASKED = '2026-12-27T08:00:00.000Z';
const HOUR = 3_600_000;
const COMMAND = 'touch /tmp/pan4278-probe-marker.txt';
const AGENT = 'planning-pan-1';
const transcript = join(TEST_HOME, 'session.jsonl');
const record = vi.fn();
const signature = parsePermissionPrompt(BASH)!.signature;

async function answer(body: { choice: 'allow-once' | 'deny'; signature: string; confirmedSince?: string }, options: { screen?: string; after?: string; age?: number } = {}) {
  const sent: string[] = [];
  const { screen = BASH, after = ANSWERED, age = 60_000 } = options;
  pane.resolve.mockResolvedValue({ read: async () => (sent.length === 0 ? screen : after), sendKey: async (key: string) => { sent.push(key); } });
  const result = await answerAgentPermissionPrompt(AGENT, body, {
    via: 'Slack', issueId: 'PAN-1', now: () => Date.parse(ASKED) + age, record, transcriptPath: async () => transcript, sleep: async () => {},
  });
  return { ...result, sent };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetGivenAnswers();
  writeFileSync(transcript, `${JSON.stringify({
    type: 'assistant', timestamp: ASKED, message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: COMMAND } }] },
  })}\n`);
});

afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('answerAgentPermissionPrompt', () => {
  it('allows a three-option prompt of an agent without a conversation row', async () => {
    expect(parsePermissionPrompt(BASH)!.options).toHaveLength(3);
    expect(await answer({ choice: 'allow-once', signature })).toMatchObject({ body: { ok: true, answered: 'allow-once' }, sent: ['Enter'] });
    expect(record).toHaveBeenCalledTimes(1);
    const [entry] = record.mock.calls[0]!;
    expect(entry).toMatchObject({ issueId: 'PAN-1', message: `${AGENT}: permission for Bash allowed once through Slack after 1 min` });
    expect(JSON.stringify(entry)).not.toContain(COMMAND);
  });

  it('sends no key when the prompt changed', async () => {
    expect(await answer({ choice: 'allow-once', signature }, { screen: RM })).toMatchObject({ status: 409, body: { code: 'prompt-changed' }, sent: [] });
    expect(await answer({ choice: 'allow-once', signature }, { screen: ANSWERED })).toMatchObject({ status: 409, body: { code: 'prompt-gone' }, sent: [] });
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses a late allow until its start time is repeated, and never delays a denial', async () => {
    const late = { age: 2 * HOUR };
    expect(await answer({ choice: 'allow-once', signature }, late)).toMatchObject({ status: 409, body: { code: 'late-approval-unconfirmed', since: ASKED }, sent: [] });
    expect(await answer({ choice: 'allow-once', signature, confirmedSince: '2026-12-27T08:00:01.000Z' }, late)).toMatchObject({ status: 409, sent: [] });
    expect(await answer({ choice: 'allow-once', signature, confirmedSince: ASKED }, late)).toMatchObject({ body: { ok: true }, sent: ['Enter'] });
    expect(await answer({ choice: 'deny', signature }, late)).toMatchObject({ body: { ok: true }, sent: ['Down', 'Down', 'Enter'] });
  });

  it('says so and records nothing when the prompt stays up after the keys', async () => {
    expect(await answer({ choice: 'allow-once', signature }, { after: BASH })).toMatchObject({ status: 409, body: { code: 'delivery-unconfirmed' } });
    expect(record).not.toHaveBeenCalled();
  });
});

describe('the note of a verdict (PAN-7905)', () => {
  const noted = () => givenAnswerSince(AGENT, signature, 0);

  it('is made when the prompt left the screen, for allow and for deny', async () => {
    await answer({ choice: 'allow-once', signature });
    expect(noted()).toEqual({ behavior: 'allow' });
    await answer({ choice: 'deny', signature });
    expect(noted()).toEqual({ behavior: 'deny' });
  });

  it('is not made when the prompt stays up or no key was sent', async () => {
    await answer({ choice: 'allow-once', signature }, { after: BASH });
    await answer({ choice: 'allow-once', signature }, { screen: RM });
    await answer({ choice: 'allow-once', signature }, { age: 2 * HOUR });
    expect(noted()).toBeNull();
  });
});

describe('the verdict of a chat ask (PAN-7905)', () => {
  it('is that of a prompt denied here, for this agent only, also when another shows the same prompt', async () => {
    const other = 'planning-pan-2';
    const sources = createChatAskSources('Slack', {
      waitFacts: async () => ({ agents: [AGENT, other].map((id) => ({ id, status: 'running' })), permissions: [] }),
      agentQuestions: async () => [],
      agentHarness: async () => 'claude-code',
      agentPrompt: async () => parsePermissionPrompt(BASH),
      agentLiveTranscript: async () => transcript,
      askedCommand: async () => null,
      openAgentQuestions: async () => [],
    } as never);
    const since = Date.now();
    const verdictOf = async (name: string) => {
      const subject = { kind: 'agent' as const, name, issueId: 'PAN-1' };
      const [ask] = await sources.read(subject, []);
      return sources.given(subject, ask!, since);
    };
    expect(await verdictOf(AGENT)).toBeNull();
    await answer({ choice: 'deny', signature });
    expect(await verdictOf(AGENT)).toEqual({ behavior: 'deny' });
    expect(await verdictOf(other)).toBeNull();
  });
});

describe('readAgentPermissionPrompt', () => {
  const screen = (text: string) => pane.resolve.mockResolvedValue({ read: async () => text });

  it('returns the prompt on screen or null, and never reads a Herdr agent through tmux', async () => {
    screen(BASH);
    expect((await readAgentPermissionPrompt(AGENT))?.signature).toBe(signature);
    expect(pane.resolve).toHaveBeenCalledWith(AGENT, undefined, { legacyTmuxFallback: false });
    screen(ANSWERED);
    expect(await readAgentPermissionPrompt(AGENT)).toBeNull();
  });

  it('throws when the pane cannot be read, also when tmux answers with an empty screen', async () => {
    pane.resolve.mockRejectedValue(new Error('herdr holds no pane'));
    await expect(readAgentPermissionPrompt(AGENT)).rejects.toThrow('herdr holds no pane');
    screen('\n');
    await expect(readAgentPermissionPrompt(AGENT)).rejects.toThrow('empty screen');
  });
});
