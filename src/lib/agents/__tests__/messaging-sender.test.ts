/**
 * PAN-6286: `messageAgent` judges `opts.sender` before it does anything to the target, and hands the
 * sender to the delivery door. A refused sender resumes nothing and leaves no mail.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agents.js';
import type { PromptSender } from '../../terminal-backends/types.js';

let home: string;

vi.mock('../../operator-interventions.js', () => ({ appendOperatorInterventionEvent: vi.fn(async () => undefined), operatorInterventionEvent: vi.fn() }));
vi.mock('../../persistent-logger.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), logAgentLifecycle: vi.fn() }));
vi.mock('../../paths.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get AGENTS_DIR() { return join(home, 'agents'); },
}));
vi.mock('../runtime-command.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCodexAppServerStatus: vi.fn(async () => ({ state: 'running' })),
}));
const { deliver, resume } = vi.hoisted(() => ({
  deliver: vi.fn(async (..._args: unknown[]): Promise<{ ok: boolean; path: string; failure?: string }> => ({ ok: true, path: 'app-server' })),
  resume: vi.fn(async () => ({ success: true, messageDelivered: true })),
}));
vi.mock('../delivery.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), deliverAgentMessage: deliver }));
vi.mock('../../agents.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), resumeAgent: resume }));

import { messageAgent } from '../messaging.js';

const WORKER = 'agent-pan-1-worker-1';
const REVIEWER: PromptSender = { id: 'agent-pan-1-review', issue: 'PAN-1', role: 'review' };

function writeWorker(partial: Partial<AgentState> = {}): void {
  const dir = join(home, 'agents', WORKER);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    id: WORKER, issueId: 'PAN-1', workspace: '/tmp/workspace', harness: 'codex', role: 'worker', model: 'gpt-5.6-codex',
    status: 'running', startedAt: '2026-12-22T00:00:00.000Z', parentId: 'conv-lead', ...partial,
  }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6286-'));
  process.env.OVERDECK_HOME = home;
  deliver.mockClear();
  resume.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.OVERDECK_HOME;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('messageAgent sender (PAN-6286)', () => {
  it.each([
    ['running', {}],
    ['paused', { paused: true }],
    ['stopped', { status: 'stopped' as const }],
  ])('refuses a reviewer writing to a %s worker, with no resume, delivery or mail', async (_name, partial) => {
    writeWorker(partial);
    const outcome = await messageAgent(WORKER, 'change course', 'dashboard:agent-message', { sender: REVIEWER });
    expect(outcome).toMatchObject({ delivered: false, queuedToMail: false, senderRefusal: expect.stringContaining('may not prompt a worker pane') });
    expect(resume).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(existsSync(join(home, 'agents', WORKER, 'mail'))).toBe(false);
  });

  it.each<[string, PromptSender]>([
    ['the operator', { id: 'conv-operator-1' }],
    ['the Flywheel conversation', { id: 'conv-flywheel' }],
    ['the worker\'s parent, linked to an issue', { id: 'conv-lead', issue: 'PAN-9' }],
    ['the issue\'s work agent', { id: 'agent-pan-1', issue: 'PAN-1', role: 'work' }],
  ])('delivers for %s and tells the door who sent it', async (_name, sender) => {
    writeWorker();
    const outcome = await messageAgent(WORKER, 'go on', 'dashboard:agent-message', { sender });
    expect(outcome).toMatchObject({ delivered: true });
    expect(deliver.mock.calls[0]?.[0]).toBe(WORKER);
    expect(deliver.mock.calls[0]?.[4]).toEqual({ sender });
  });

  it('keeps the old call for Overdeck\'s own deliveries, which pass no sender', async () => {
    writeWorker();
    expect(await messageAgent(WORKER, 'CI failed', 'internal')).toMatchObject({ delivered: true });
    expect(deliver.mock.calls[0]).toHaveLength(4);
  });

  it('keeps the idempotency key next to the sender', async () => {
    writeWorker();
    await messageAgent(WORKER, 'go on', 'x', { sender: { id: 'conv-lead' }, dedupKey: 'k1' });
    expect(deliver.mock.calls[0]?.[4]).toEqual({ dedupKey: 'k1', sender: { id: 'conv-lead' } });
  });

  it('reports a refusal the door makes, and leaves no receipt', async () => {
    writeWorker({ role: 'work' });
    deliver.mockResolvedValueOnce({ ok: false, path: 'herdr', failure: 'refused: sender-refused: the backend could not report what it is' });
    expect(await messageAgent(WORKER, 'hello', 'x', { sender: REVIEWER }))
      .toEqual({ delivered: false, queuedToMail: false, reason: 'the backend could not report what it is', senderRefusal: 'the backend could not report what it is' });
    expect(existsSync(join(home, 'agents', WORKER, 'mail'))).toBe(false);
  });
});
