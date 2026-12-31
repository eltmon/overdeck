/**
 * PAN-8371: a message that reached the agent with a resume is not typed again,
 * and one that was typed live does not come again with a resume. The real
 * resumeAgent and mail folder run here; only the pane and the typing are fakes.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  alive: false,
  answers: true,
  /** Every text that was typed into the agent, in order. */
  typed: [] as string[],
  write: (_text: string): void => {},
  move: vi.fn(),
}));
const type = vi.hoisted(() => (text: string) => {
  mocks.typed.push(text);
  mocks.write(text);
});

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityEntryPortable: vi.fn(async () => true),
}));
vi.mock('../../operator-interventions.js', () => ({
  appendOperatorInterventionEvent: vi.fn(async () => undefined),
  operatorInterventionEvent: vi.fn(),
}));
vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  closeAgentPane: vi.fn(async () => { mocks.alive = false; return true; }),
  launchAgentPane: vi.fn(async () => { mocks.alive = true; return { backend: 'tmux', paneId: 'pane-1' }; }),
}));
vi.mock('../spawn-prep.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../spawn-prep.js')>()),
  assertWorkspaceStackHealthyForSpawn: vi.fn(async () => undefined),
  buildAgentLaunchConfig: vi.fn(async () => ({ launcherContent: '#!/bin/bash\n', providerEnv: {} })),
}));
vi.mock('../../harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../harness-binary.js')>()),
  prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/bin/true', pathExport: '' })),
}));
vi.mock('../supervisor-channels.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../supervisor-channels.js')>()),
  prepareSupervisorForRelaunch: vi.fn(async () => ({ useSupervisor: false, supervisorScriptPath: undefined })),
}));
vi.mock('../../harness-resolve.js', () => ({ resolveHarness: vi.fn(async () => 'claude-code') }));
vi.mock('../../claude-account-use.js', () => ({ ensureOnCurrentClaudeAccount: mocks.move }));
vi.mock('../input-target.js', () => ({ ensureMainInputTarget: vi.fn(async () => ({ ok: true, check: 'no-selector' })) }));
vi.mock('../liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../liveness.js')>()),
  isAlive: vi.fn(async () => (mocks.alive ? { alive: true } : { alive: false, reason: 'no-session' })),
}));
vi.mock('../runtime-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-command.js')>()),
  getCodexAppServerStatus: vi.fn(async () => { throw new Error('no app-server'); }),
}));
// No importOriginal: delivery.js is in an import cycle, and messaging.js or resume.js would get the real one.
vi.mock('../delivery.js', () => ({
  resilientDeliveryMethod: (method: unknown) => method,
  deliverInitialPromptWithRetry: vi.fn(),
  deliverAgentMessage: vi.fn(async (_id: string, message: string) => { type(message); return { ok: true }; }),
  deliverMessageWithTranscriptConfirmation: vi.fn(async ({ message }: { message: string }) => {
    type(message);
    return { delivered: true, attempts: 1, landing: { kind: 'main' } };
  }),
  deliverResumeMessageWithTranscriptConfirmation: vi.fn(async ({ message }: { message: string }) => {
    type(message);
    return { delivered: true, attempts: 1 };
  }),
}));
vi.mock('../resume-pane-choice.js', () => ({
  prepareAutonomousAgentResumePane: vi.fn(async () => ({ ready: true, action: 'clear' })),
  deliverPastResumeQuestion: (deliver: unknown) => deliver,
}));
vi.mock('../identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../identity.js')>()),
  waitForReadySignal: vi.fn(async () => true),
  waitForAgentIdle: vi.fn(async () => true),
}));
// The real wait, but a resume without an answer gives up at once instead of after 30 s.
vi.mock('../saved-mail.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../saved-mail.js')>();
  return { ...actual, waitForSentMail: (agentId: string) => actual.waitForSentMail(agentId, 0) };
});

import { sessionFilePath } from '../../runtimes/storage/claude-code.js';
import { getAgentState, saveAgentStateSync, type AgentState } from '../agent-state.js';
import { messageAgent } from '../messaging.js';
import { agentMailDir, agentMailReadDir } from '../monitor-transport.js';
import { resumeAgent } from '../resume.js';
import { keyedMailStem } from '../saved-mail.js';

const AGENT = 'agent-pan-8371';
const SESSION = '01a2c000-0000-7000-8000-000000008372';
const TEXT = 'Review failed: fix the null check';
const KEY = { dedupKey: 'review-8371-1' };
const ANSWER = { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-6', content: [] } };

let home: string;
let written = '';
let transcript: string;

const files = (dir: string) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort() : []);
const typedText = () => mocks.typed.filter((text) => text.includes(TEXT));

function append(record: unknown): void {
  written += `${JSON.stringify(record)}\n`;
  writeFileSync(transcript, written);
}

function setState(partial: Partial<AgentState>): void {
  saveAgentStateSync({ ...getAgentState(AGENT)!, ...partial });
  if (partial.status) mocks.alive = partial.status === 'running';
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-8371-messaging-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  transcript = sessionFilePath(workspace, SESSION);
  mkdirSync(dirname(transcript), { recursive: true });
  written = '';
  append({ type: 'summary', summary: 'prior work' });
  mkdirSync(join(home, 'agents', AGENT), { recursive: true });
  writeFileSync(join(home, 'agents', AGENT, 'sessions.json'),
    `${JSON.stringify({ sessionId: SESSION, at: new Date().toISOString(), source: 'test', harness: 'claude-code', path: transcript })}\n`);
  saveAgentStateSync({
    id: AGENT, issueId: 'PAN-8371', workspace, harness: 'claude-code', role: 'work', model: 'claude-opus-5-6',
    status: 'stopped', startedAt: new Date().toISOString(), kickoffDelivered: true, sessionId: SESSION,
  });
  mocks.alive = false;
  mocks.answers = true;
  mocks.typed = [];
  mocks.write = (text) => {
    append({ type: 'user', message: { role: 'user', content: text } });
    if (mocks.answers) append(ANSWER);
  };
  mocks.move.mockReset().mockResolvedValue({ outcome: 'not-stranded' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('a resume took the message along', () => {
  it('pause, save, unpause, resume: the prompt has the text with its date, and a repeat of the key types nothing', async () => {
    setState({ paused: true });
    expect(await messageAgent(AGENT, TEXT, 'review', KEY)).toMatchObject({ delivered: false, savedForResume: true });

    setState({ paused: undefined });
    expect((await resumeAgent(AGENT)).success).toBe(true);
    expect(mocks.typed).toHaveLength(1);
    expect(mocks.typed[0]).toMatch(new RegExp(`source: review at: \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z\\n${TEXT}\\n`));

    expect(await messageAgent(AGENT, TEXT, 'review', KEY)).toEqual({
      delivered: true, queuedToMail: false, deduplicated: true, reason: 'deduplicated',
    });
    expect(mocks.typed).toHaveLength(1);
  });

  it('answers "not delivered" while the live agent has not answered, and "delivered" after it did', async () => {
    setState({ paused: true });
    await messageAgent(AGENT, TEXT, 'review', KEY);
    setState({ paused: undefined });
    mocks.answers = false;
    await resumeAgent(AGENT);

    expect(await messageAgent(AGENT, TEXT, 'review', KEY)).toEqual({
      delivered: false, queuedToMail: true, savedForResume: true,
      reason: 'the message went in with the resume; the agent has not answered yet',
    });
    expect(typedText()).toHaveLength(1);

    append(ANSWER);
    expect(await messageAgent(AGENT, TEXT, 'review', KEY)).toMatchObject({ delivered: true, deduplicated: true });
    expect(typedText()).toHaveLength(1);
  });

  it.each([[true, { delivered: true, deduplicated: true }], [false, { delivered: false, savedForResume: true }]])(
    'the send that resumes the agent does not type the saved key again (answered: %s)',
    async (answers, expected) => {
      setState({ paused: true });
      await messageAgent(AGENT, TEXT, 'review', KEY);
      setState({ paused: undefined });
      mocks.answers = answers;

      expect(await messageAgent(AGENT, TEXT, 'review', KEY)).toMatchObject(expected);
      expect(typedText()).toHaveLength(1);
    },
  );

  it('the send that moves the agent to another account does not type the saved key again', async () => {
    setState({ paused: true });
    await messageAgent(AGENT, TEXT, 'review', KEY);
    setState({ paused: undefined, status: 'running' });
    mocks.move.mockImplementationOnce(async () => {
      setState({ status: 'stopped' });
      return (await resumeAgent(AGENT)).success ? { outcome: 'moved' } : { outcome: 'failed', error: 'no resume' };
    });

    expect(await messageAgent(AGENT, TEXT, 'review', KEY)).toMatchObject({ delivered: true, deduplicated: true });
    expect(typedText()).toHaveLength(1);
  });

  it('a stopped agent without an answer gets the batch again', async () => {
    setState({ paused: true });
    await messageAgent(AGENT, TEXT, 'review', KEY);
    setState({ paused: undefined });
    mocks.answers = false;
    await resumeAgent(AGENT);

    setState({ status: 'stopped' });
    mocks.answers = true;
    expect(await messageAgent(AGENT, TEXT, 'review', KEY)).toMatchObject({ delivered: true, deduplicated: true });
    expect(typedText()).toHaveLength(2);
  });

  it('a key that was saved twice around the answer comes once', async () => {
    setState({ paused: true });
    await messageAgent(AGENT, TEXT, 'review', KEY);
    setState({ paused: undefined });
    mocks.answers = false;
    await resumeAgent(AGENT);
    setState({ paused: true, status: 'stopped' });
    await messageAgent(AGENT, TEXT, 'review', KEY);
    append(ANSWER);

    setState({ paused: undefined });
    await resumeAgent(AGENT);
    expect(typedText()).toHaveLength(1);
    expect(files(agentMailReadDir(AGENT))).toEqual([`${keyedMailStem(KEY.dedupKey)}.delivered.md`]);
  });
});

describe('the message was sent live', () => {
  it.each([['the same key', KEY], ['the same text without a key', {}]])('%s: the saved copy moves to read/ and no resume sends it', async (_name, opts) => {
    setState({ paused: true });
    await messageAgent(AGENT, TEXT, 'review', KEY);
    setState({ paused: undefined, status: 'running' });

    expect(await messageAgent(AGENT, TEXT, 'review', opts)).toMatchObject({ delivered: true });
    expect(files(agentMailReadDir(AGENT))).toEqual([`${keyedMailStem(KEY.dedupKey)}.delivered.md`]);
    expect(files(agentMailDir(AGENT)).filter((name) => !name.endsWith('.delivered.md'))).toEqual([]);

    setState({ status: 'stopped' });
    await resumeAgent(AGENT);
    expect(typedText()).toHaveLength(1);
  });

  it('a resume with the text of a saved message brings it once', async () => {
    setState({ paused: true });
    await messageAgent(AGENT, TEXT, 'pan-tell');
    setState({ paused: undefined });

    await resumeAgent(AGENT, TEXT);
    setState({ status: 'stopped' });
    await resumeAgent(AGENT);
    expect(typedText()).toHaveLength(1);
    expect(typedText()[0]!.split(TEXT)).toHaveLength(2);
  });

  it('two equal messages without a key both arrive', async () => {
    setState({ status: 'running' });
    expect(await messageAgent(AGENT, 'continue', 'pan-tell')).toMatchObject({ delivered: true });
    expect(await messageAgent(AGENT, 'continue', 'pan-tell')).toMatchObject({ delivered: true });
    expect(mocks.typed).toEqual(['continue', 'continue']);
  });
});
