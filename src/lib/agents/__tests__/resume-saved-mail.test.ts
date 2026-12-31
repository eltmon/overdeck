/**
 * PAN-8371: a resume brings the messages that were saved while the agent was
 * stopped, and marks them as delivered only when the agent answered.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeName } from '../../runtimes/types.js';

const mocks = vi.hoisted(() => ({
  harness: 'claude-code',
  alive: false,
  /** Every prompt that reached the agent, in order. */
  prompts: [] as string[],
  /** What the harness does with a prompt: write it, and the answer or not. */
  onPrompt: (_prompt: string): void => {},
  accept: true,
  move: vi.fn(),
  waitForSentMail: vi.fn(),
}));

const take = vi.hoisted(() => (prompt: string) => {
  mocks.prompts.push(prompt);
  mocks.onPrompt(prompt);
  return mocks.accept;
});

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityEntryPortable: vi.fn(async () => true),
}));
vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  closeAgentPane: vi.fn(async () => true),
  launchAgentPane: vi.fn(async () => ({ backend: 'tmux', paneId: 'pane-1' })),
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
vi.mock('../../harness-resolve.js', () => ({ resolveHarness: vi.fn(async () => mocks.harness) }));
vi.mock('../../claude-account-use.js', () => ({ ensureOnCurrentClaudeAccount: mocks.move }));
vi.mock('../liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../liveness.js')>()),
  isAlive: vi.fn(async () => (mocks.alive ? { alive: true } : { alive: false, reason: 'no-session' })),
}));
vi.mock('../runtime-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-command.js')>()),
  writeOhmypiAgentPrompt: vi.fn(async (_id: string, prompt: string) => {
    if (!take(prompt)) throw new Error('no fifo');
  }),
}));
vi.mock('../delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delivery.js')>()),
  deliverAgentMessage: vi.fn(async (_id: string, message: string) => ({ ok: take(message) })),
  deliverInitialPromptWithRetry: vi.fn(async (_id: string, prompt: string) => ({ ok: take(prompt) })),
  deliverResumeMessageWithTranscriptConfirmation: vi.fn(async ({ message }: { message: string }) => ({
    delivered: take(message), attempts: 1,
  })),
}));
vi.mock('../resume-pane-choice.js', () => ({
  prepareAutonomousAgentResumePane: vi.fn(async () => ({ ready: true, action: 'clear' })),
  deliverPastResumeQuestion: (deliver: unknown) => deliver,
}));
vi.mock('../identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../identity.js')>()),
  waitForReadySignal: vi.fn(async () => true),
}));
// The real wait, but a resume without an answer gives up at once instead of after 30 s.
vi.mock('../saved-mail.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../saved-mail.js')>();
  mocks.waitForSentMail.mockImplementation((agentId: string) => actual.waitForSentMail(agentId, 0));
  return { ...actual, waitForSentMail: mocks.waitForSentMail };
});

import { sessionFilePath } from '../../runtimes/storage/claude-code.js';
import { getAgentState, saveAgentStateSync } from '../agent-state.js';
import { agentMailDir, agentMailReadDir, agentMailSendingDir, formatMailFileContent } from '../monitor-transport.js';
import { resumeAgent } from '../resume.js';

const AGENT = 'agent-pan-8371';
const SESSION = '01a2c000-0000-7000-8000-000000008371';
const STARTED_AT = Date.now();

/** How each harness writes a prompt and an answer into its session file. */
const RECORDS: Record<string, { prompt: (text: string) => unknown; answer: unknown }> = {
  'claude-code': {
    prompt: (text) => ({ type: 'user', message: { role: 'user', content: text } }),
    answer: { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-6', content: [] } },
  },
  codex: {
    prompt: (text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text }] } }),
    answer: { type: 'response_item', payload: { type: 'reasoning' } },
  },
  'kimi-code': {
    prompt: (text) => ({ type: 'turn.prompt', input: [{ type: 'text', text }] }),
    answer: { type: 'context.append_loop_event', event: { type: 'content.part' } },
  },
  acp: {
    prompt: (text) => ({ role: 'user', content: text }),
    answer: { role: 'assistant', content: 'ok' },
  },
  ohmypi: {
    prompt: (text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }),
    answer: { type: 'message', message: { role: 'assistant', content: [], stopReason: 'stop' } },
  },
};

let home: string;
let workspace: string;
let transcript: string;
let written = '';

const agentDir = () => join(home, 'agents', AGENT);
const list = (dir: string) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort() : []);
const inMail = () => list(agentMailDir(AGENT));
const inRead = () => list(agentMailReadDir(AGENT));
const inSending = () => (existsSync(agentMailSendingDir(AGENT))
  ? readdirSync(agentMailSendingDir(AGENT)).flatMap((batch) => list(join(agentMailSendingDir(AGENT), batch))) : []);

function save(stem: string, body: string, minutesAgo: number): string {
  const date = new Date(STARTED_AT - minutesAgo * 60_000);
  mkdirSync(agentMailDir(AGENT), { recursive: true });
  writeFileSync(join(agentMailDir(AGENT), `${stem}.md`), formatMailFileContent(body, 'pan-tell', date));
  return date.toISOString();
}

function append(...records: unknown[]): void {
  written += records.map((record) => `${JSON.stringify(record)}\n`).join('');
  writeFileSync(transcript, written);
}

function useHarness(harness: string, status: 'stopped' | 'running' = 'stopped'): void {
  mocks.harness = harness;
  mocks.onPrompt = (prompt) => append(RECORDS[harness]!.prompt(prompt), RECORDS[harness]!.answer);
  if (harness === 'claude-code') {
    transcript = sessionFilePath(workspace, SESSION);
    mkdirSync(join(transcript, '..'), { recursive: true });
  }
  mkdirSync(agentDir(), { recursive: true });
  for (const file of ['kimi-session-id', 'acp-session-id', 'codex-thread-id']) writeFileSync(join(agentDir(), file), SESSION);
  writeFileSync(join(agentDir(), 'sessions.json'), `${JSON.stringify({ sessionId: SESSION, at: new Date().toISOString(), source: 'test', harness, path: transcript })}\n`);
  append({ type: 'summary', summary: 'prior work' });
  saveAgentStateSync({
    id: AGENT, issueId: 'PAN-8371', workspace, harness: harness as RuntimeName, role: 'work', model: 'claude-opus-5-6',
    status, startedAt: new Date().toISOString(), kickoffDelivered: true, sessionId: SESSION,
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-8371-resume-'));
  workspace = join(home, 'workspace');
  mkdirSync(workspace);
  transcript = join(home, 'session.jsonl');
  written = '';
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.alive = false;
  mocks.accept = true;
  mocks.prompts = [];
  mocks.move.mockReset().mockResolvedValue({ outcome: 'not-stranded' });
  mocks.waitForSentMail.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.error).mockRestore();
  rmSync(home, { recursive: true, force: true });
});

describe('resumeAgent with saved messages', () => {
  it.each(Object.keys(RECORDS))('%s: puts them in the first prompt, oldest first, and settles them after the answer', async (harness) => {
    useHarness(harness);
    const newest = save('2026-12-31T10-00-00-000Z', 'run the lint', 1);
    const oldest = save('dedup-abc', 'fix the test', 60);

    const result = await resumeAgent(AGENT);

    expect(result).toEqual({ success: true, messageDelivered: true });
    expect(mocks.prompts).toHaveLength(1);
    const [own, saved] = mocks.prompts[0]!.split('\n\n---\n\nMessages saved for you while you were stopped');
    expect(own!.length).toBeGreaterThan(20);
    const order = [`at: ${oldest}`, 'fix the test', `at: ${newest}`, 'run the lint', 'End of saved messages (saved-mail-']
      .map((part) => saved!.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(inRead()).toEqual(['2026-12-31T10-00-00-000Z.delivered.md', 'dedup-abc.delivered.md']);
    expect([...inMail(), ...inSending()]).toEqual([]);
  });

  it('adds nothing and waits for nothing when no message is saved', async () => {
    useHarness('claude-code');
    await resumeAgent(AGENT, 'please continue');
    expect(mocks.prompts[0]).not.toContain('saved');
    expect(mocks.waitForSentMail).not.toHaveBeenCalled();
  });

  it.each(Object.keys(RECORDS))('%s: an accepted prompt without an answer marks nothing, and the next resume sends it again', async (harness) => {
    useHarness(harness);
    save('dedup-abc', 'fix the test', 5);
    mocks.onPrompt = (prompt) => append(RECORDS[harness]!.prompt(prompt));

    expect(await resumeAgent(AGENT)).toEqual({ success: true, messageDelivered: true });
    expect(inRead()).toEqual([]);
    expect(inSending()).toEqual(['dedup-abc.md']);

    saveAgentStateSync({ ...getAgentState(AGENT)!, status: 'stopped' });
    await resumeAgent(AGENT);
    expect(mocks.prompts).toHaveLength(2);
    expect(mocks.prompts[1]).toContain('fix the test');
    expect(inSending()).toEqual(['dedup-abc.md']);
  });

  it('does not repeat what the agent answered before a crash', async () => {
    useHarness('claude-code');
    save('dedup-abc', 'fix the test', 5);
    mocks.onPrompt = (prompt) => append(RECORDS['claude-code']!.prompt(prompt));
    await resumeAgent(AGENT);
    // The answer came, and Overdeck was gone before it could settle the files.
    append(RECORDS['claude-code']!.answer);

    saveAgentStateSync({ ...getAgentState(AGENT)!, status: 'stopped' });
    await resumeAgent(AGENT);

    expect(mocks.prompts).toHaveLength(2);
    expect(mocks.prompts[1]).not.toContain('fix the test');
    expect(inRead()).toEqual(['dedup-abc.delivered.md']);
  });

  it('loses nothing when the resume fails', async () => {
    useHarness('claude-code');
    save('dedup-abc', 'fix the test', 5);
    mocks.accept = false;
    mocks.onPrompt = () => {};

    expect((await resumeAgent(AGENT)).success).toBe(false);
    expect(mocks.waitForSentMail).not.toHaveBeenCalled();
    expect(inSending()).toEqual(['dedup-abc.md']);

    mocks.accept = true;
    useHarness('claude-code');
    await resumeAgent(AGENT);
    expect(mocks.prompts.at(-1)).toContain('fix the test');
    expect(inRead()).toEqual(['dedup-abc.delivered.md']);
  });

  it('delivers them once when a live pane moves to another account, before the message of the caller', async () => {
    useHarness('claude-code', 'running');
    mocks.alive = true;
    save('dedup-abc', 'fix the test', 5);
    // What moveRow in claude-account-sessions.ts does: stop the pane, then resume the agent.
    mocks.move.mockImplementationOnce(async () => {
      mocks.alive = false;
      saveAgentStateSync({ ...getAgentState(AGENT)!, status: 'stopped' });
      return (await resumeAgent(AGENT)).success ? { outcome: 'moved' } : { outcome: 'failed', error: 'no resume' };
    });

    const result = await resumeAgent(AGENT, 'message of the caller');

    expect(result).toEqual({ success: true, messageDelivered: true });
    expect(mocks.prompts).toHaveLength(2);
    expect(mocks.prompts[0]).toContain('fix the test');
    expect(mocks.prompts[1]).toBe('message of the caller');
    expect(inRead()).toEqual(['dedup-abc.delivered.md']);
  });
});
