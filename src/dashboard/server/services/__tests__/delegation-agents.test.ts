import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appendPipelineEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { emitActivityEntry } from '../../../../lib/activity-logger.js';
import { launchPanCommandDetached } from '../../../../lib/composer-commands/detached.js';
import { resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { getAgentState } from '../../../../lib/agents/agent-state-read.js';
import { isAlive } from '../../../../lib/agents/liveness.js';
import { waitForPromptReady } from '../../../../lib/agents/runtime-command.js';
import { getWorkAgentLifecycleState } from '../../../../lib/work-agent-lifecycle.js';
import { deliverOnce, launchIssueCommand, workStartNoticeOf, type MessageAgent } from '../delegation-agents.js';

vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../../../lib/composer-commands/detached.js', () => ({ launchPanCommandDetached: vi.fn() }));
vi.mock('../../../../lib/agents/agent-state-read.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/agent-state-read.js')>()),
  getAgentState: vi.fn(),
}));
vi.mock('../../../../lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/liveness.js')>()),
  isAlive: vi.fn(),
}));
vi.mock('../../../../lib/agents/runtime-command.js', () => ({ waitForPromptReady: vi.fn() }));
vi.mock('../../../../lib/work-agent-lifecycle.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/work-agent-lifecycle.js')>()),
  getWorkAgentLifecycleState: vi.fn(),
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: vi.fn(),
}));

const OPTS = { caller: 'github-reply', dedupKey: 'github:comment:1' };
const outcome = (fields: Partial<Awaited<ReturnType<MessageAgent>>>) => fields as Awaited<ReturnType<MessageAgent>>;

describe('deliverOnce', () => {
  it('sends once more without a key when the transport cannot enforce one', async () => {
    const onUnkeyedRetry = vi.fn();
    const messageAgent = vi
      .fn<MessageAgent>()
      .mockRejectedValueOnce(new Error('this pane cannot enforce a dedup key'))
      .mockResolvedValueOnce(outcome({ delivered: true }));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', { ...OPTS, onUnkeyedRetry })).resolves.toBe('sent');
    expect(messageAgent.mock.calls).toEqual([
      ['agent-web-42', 'hi', 'github-reply', { dedupKey: 'github:comment:1' }],
      ['agent-web-42', 'hi', 'github-reply', {}],
    ]);
    expect(onUnkeyedRetry).toHaveBeenCalledTimes(1);
  });

  it('does not retry any other failure', async () => {
    const messageAgent = vi.fn<MessageAgent>().mockRejectedValue(new Error('no pane'));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', OPTS)).resolves.toBe('failed');
    expect(messageAgent).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ delivered: true }, 'sent'],
    [{ delivered: false, queuedToMail: true }, 'saved'],
    [{ delivered: false }, 'failed'],
    [{ delivered: true, landedInSubagent: true }, 'failed'],
  ] as const)('reads %j as %s', async (fields, expected) => {
    const messageAgent = vi.fn<MessageAgent>().mockResolvedValue(outcome(fields as Partial<Awaited<ReturnType<MessageAgent>>>));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', OPTS)).resolves.toBe(expected);
  });
});

describe('workStartNoticeOf (PAN-7729)', () => {
  let projectPath: string;
  let workspace: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'pan-7729-notice-'));
    workspace = join(projectPath, 'workspaces', 'feature-acme-7729');
    mkdirSync(workspace, { recursive: true });
    vi.mocked(resolveProjectFromIssueSync).mockReturnValue({ projectPath } as ReturnType<typeof resolveProjectFromIssueSync>);
  });
  afterEach(() => rmSync(projectPath, { recursive: true, force: true }));

  const journal = (type: 'handoff.abandoned' | 'handoff.deferred', data: Record<string, unknown>) =>
    appendPipelineEntry(workspace, { type, issueId: 'ACME-7729', source: 'complete-planning', data });

  it.each([
    ['handoff.abandoned', { outcome: 'failed', error: 'uncommitted files' }, 'not-started'],
    ['handoff.abandoned', { outcome: 'gave-up', error: 'still refused' }, 'not-started'],
    ['handoff.deferred', { error: 'ceiling reached' }, 'waiting'],
    ['handoff.deferred', { error: 'ceiling reached', deaconPaused: true }, 'held'],
    ['handoff.abandoned', { outcome: 'stood-down', reason: 'already running' }, null],
  ] as const)('reads a journaled %s %j as %s', (type, data, expected) => {
    journal(type, data);
    expect(workStartNoticeOf('ACME-7729')).toBe(expected);
  });

  it('is null without a journal entry', () => {
    expect(workStartNoticeOf('ACME-7729')).toBeNull();
  });

  it('is null without a project, or when the project cannot be resolved', () => {
    journal('handoff.abandoned', { outcome: 'failed' });
    vi.mocked(resolveProjectFromIssueSync).mockReturnValue(null);
    expect(workStartNoticeOf('ACME-7729')).toBeNull();
    vi.mocked(resolveProjectFromIssueSync).mockImplementation(() => { throw new Error('projects.yaml unreadable'); });
    expect(workStartNoticeOf('ACME-7729')).toBeNull();
  });
});

describe('a launched start (PAN-7877)', () => {
  const INPUT = { issueId: 'ACME-7877', cwd: '/srv/acme' };
  let exit: PromiseWithResolvers<void>;
  let alive = false;
  let status: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    exit = Promise.withResolvers<void>();
    alive = false;
    status = 'running';
    vi.mocked(launchPanCommandDetached).mockResolvedValue({ completion: exit.promise } as Awaited<ReturnType<typeof launchPanCommandDetached>>);
    vi.mocked(getWorkAgentLifecycleState).mockResolvedValue({ isRunning: false } as Awaited<ReturnType<typeof getWorkAgentLifecycleState>>);
    vi.mocked(isAlive).mockImplementation(async () => ({ alive }) as Awaited<ReturnType<typeof isAlive>>);
    vi.mocked(getAgentState).mockImplementation((id) =>
      id === 'planning-acme-7877' && status ? ({ status, harness: 'claude-code' } as ReturnType<typeof getAgentState>) : null,
    );
    vi.mocked(waitForPromptReady).mockResolvedValue(true);
  });
  afterEach(() => vi.useRealTimers());

  /** Launches, lets the command exit with code 0, and tells whether `completion` has resolved. */
  const launched = async (verb: 'start' | 'resume' | 'kill' = 'start') => {
    const { completion } = await launchIssueCommand([verb, 'ACME-7877'], INPUT);
    const state = { done: false, completion };
    void completion.then(() => { state.done = true; });
    exit.resolve();
    await vi.advanceTimersByTimeAsync(0);
    return state;
  };

  it('waits for a planner that comes up after 3 seconds and is ready after 4', async () => {
    vi.mocked(waitForPromptReady).mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(true), 1000))); // wall-clock-ok: fake timers
    setTimeout(() => { alive = true; }, 3000);
    const state = await launched();
    await vi.advanceTimersByTimeAsync(3900);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(state.done).toBe(true);
    expect(waitForPromptReady).toHaveBeenCalledWith('planning-acme-7877', 'claude-code', 27);
  });

  it.each(['stopped', 'error', undefined])('ends at once when the record says %s', async (recorded) => {
    status = recorded;
    expect((await launched()).done).toBe(true);
    expect(waitForPromptReady).not.toHaveBeenCalled();
  });

  it('ends after 30 seconds when the agent never comes up', async () => {
    status = 'starting';
    const state = await launched('resume');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.done).toBe(true);
  });

  it('resolves when the readiness check throws', async () => {
    alive = true;
    vi.mocked(waitForPromptReady).mockRejectedValue(new Error('no host socket'));
    const state = await launched();
    await expect(state.completion).resolves.toBeUndefined();
  });

  it('does not wait after a kill', async () => {
    const state = await launched('kill');
    expect(state.done).toBe(true);
    expect(getWorkAgentLifecycleState).not.toHaveBeenCalled();
  });

  it('rejects with the error of a failed command, without a wait', async () => {
    const { completion } = await launchIssueCommand(['start', 'ACME-7877'], INPUT);
    exit.reject(new Error('exit 1'));
    await expect(completion).rejects.toThrow('exit 1');
    expect(getWorkAgentLifecycleState).not.toHaveBeenCalled();
  });
});

describe('a failed start (PAN-7877)', () => {
  const INPUT = { issueId: 'acme-7877', cwd: '/srv/acme' };
  const KEY = `sk-ant-api03-${'a1B2'.repeat(24)}`;
  const OUTPUT = `${'setup\n'.repeat(500)}\u001b[31mError:\u001b[0m bad key ANTHROPIC_API_KEY=${KEY}\nno stack`;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errorLog.mockRestore());

  const exits = (error: Error): void => {
    const completion = Promise.reject(error);
    completion.catch(() => undefined);
    vi.mocked(launchPanCommandDetached).mockResolvedValue({ completion } as Awaited<ReturnType<typeof launchPanCommandDetached>>);
  };
  const expectOneReport = (): void => {
    expect(errorLog).toHaveBeenCalledTimes(1);
    const line = String(errorLog.mock.calls[0]![0]);
    expect(line).toMatch(/^\[issue-start\] ACME-7877 did not start: .*Error: bad key .* no stack$/);
    expect(line).not.toContain('\n');
    expect(emitActivityEntry).toHaveBeenCalledTimes(1);
    const row = vi.mocked(emitActivityEntry).mock.calls[0]![0];
    expect(row).toMatchObject({ source: 'start-agent', level: 'error', audience: 'timeline', issueId: 'ACME-7877' });
    expect(row.message).toMatch(/^ACME-7877 did not start: .*Error: bad key .* no stack$/);
    expect(row.message.length).toBeLessThanOrEqual('ACME-7877 did not start: '.length + 300);
    expect(row.details!.length).toBeLessThanOrEqual(2000);
    for (const written of [line, row.message, row.details!]) {
      expect(written).not.toContain(KEY);
      expect(written).not.toContain('\u001b');
    }
  };

  it('reports a start that exits with an error, and the caller gets the same error', async () => {
    const error = new Error(OUTPUT);
    exits(error);
    const { completion } = await launchIssueCommand(['start', 'acme-7877'], INPUT);
    await expect(completion).rejects.toBe(error);
    expectOneReport();
  });

  it('reports a resume that cannot be spawned', async () => {
    const error = new Error(OUTPUT);
    vi.mocked(launchPanCommandDetached).mockRejectedValue(error);
    await expect(launchIssueCommand(['resume', 'acme-7877'], INPUT)).rejects.toBe(error);
    expectOneReport();
  });

  it('does not report a failed kill', async () => {
    exits(new Error(OUTPUT));
    const { completion } = await launchIssueCommand(['kill', 'acme-7877'], INPUT);
    await expect(completion).rejects.toThrow('no stack');
    expect(errorLog).not.toHaveBeenCalled();
    expect(emitActivityEntry).not.toHaveBeenCalled();
  });
});
