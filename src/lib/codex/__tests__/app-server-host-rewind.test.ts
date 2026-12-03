/**
 * PAN-5852 D-10, D-22: the Codex host's `revert` and `turn-id` ops map a user-message
 * ordinal to a turn id through thread/read, and revert before it.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../runtimes/codex.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtimes/codex.js')>();
  return { ...actual, waitForCodexRollout: vi.fn(async () => '/fake/rollout.jsonl') };
});

import { CodexAppServerHost } from '../app-server-host.js';
import type { CodexAppServerState } from '../app-server-manager.js';

const userTurn = (id: string, extra: Array<Record<string, unknown>> = []) => ({
  id,
  items: [{ type: 'userMessage', id: `${id}-u`, content: [] }, { type: 'agentMessage', id: `${id}-a` }, ...extra],
});

class RewindFakeManager extends EventEmitter {
  readonly reverted: string[] = [];
  turns: Array<Record<string, unknown>> = [
    { id: 'turn-ctx', items: [{ type: 'contextCompaction', id: 'c' }] },
    userTurn('turn-a'),
    userTurn('turn-b'),
    userTurn('turn-c'),
  ];

  async start(): Promise<void> {}
  stop(): void {}
  getState(): Readonly<CodexAppServerState> { return { state: 'idle', threadId: 'thread-1' }; }
  async startThread(): Promise<void> {}
  async resumeThread(): Promise<void> {}
  async startTurn(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  answerApproval(): void {}
  answerUserInput(): void {}
  async readThread(): Promise<unknown> { return { thread: { id: 'thread-1', turns: this.turns } }; }
  async revertThread(beforeTurnId: string): Promise<unknown> { this.reverted.push(beforeTurnId); return { thread: { id: 'thread-1', turns: [] } }; }
}

let overdeckHome: string;

beforeEach(() => {
  overdeckHome = mkdtempSync(join(tmpdir(), 'pan-codex-rewind-'));
});

afterEach(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

function host(manager: RewindFakeManager): CodexAppServerHost {
  return new CodexAppServerHost({
    agentId: 'agent-rewind-test',
    cwd: '/tmp/workspace',
    overdeckHome,
    manager,
    effort: 'high',
    promptMemory: async ({ prompt }) => ({ text: prompt, contextChars: 0 }),
  });
}

describe('Codex host revert and turn-id ops (PAN-5852)', () => {
  it.each([undefined, 0, -1, 1.5, '2'])('answers 400 for userOrdinal %s', async (userOrdinal) => {
    const manager = new RewindFakeManager();
    const result = await host(manager).handleOp({ op: 'revert', userOrdinal });
    expect(result.status).toBe(400);
    expect(manager.reverted).toEqual([]);
  });

  it('reverts before the second user-input turn and records op/revert', async () => {
    const manager = new RewindFakeManager();
    const result = await host(manager).handleOp({ op: 'revert', userOrdinal: 2 });
    expect(result).toEqual({ status: 200, body: { ok: true, beforeTurnId: 'turn-b' } });
    expect(manager.reverted).toEqual(['turn-b']);
    const events = readFileSync(join(overdeckHome, 'agents', 'agent-rewind-test', 'appserver-events.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toEqual([expect.objectContaining({ type: 'op/revert', userOrdinal: 2, beforeTurnId: 'turn-b' })]);
  });

  it('refuses an ordinal past the thread with 409 harness-refused', async () => {
    const manager = new RewindFakeManager();
    const result = await host(manager).handleOp({ op: 'revert', userOrdinal: 4 });
    expect(result).toEqual({ status: 409, body: { code: 'harness-refused', error: 'Codex thread has no turn 4' } });
    expect(manager.reverted).toEqual([]);
  });

  it('refuses a message that was sent while its turn was running', async () => {
    const manager = new RewindFakeManager();
    manager.turns = [userTurn('turn-a', [{ type: 'userMessage', id: 'steer' }]), userTurn('turn-b')];
    const result = await host(manager).handleOp({ op: 'revert', userOrdinal: 2 });
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'harness-refused' });
    expect(manager.reverted).toEqual([]);
    // The message after the steered turn still maps to its own turn.
    expect(await host(manager).handleOp({ op: 'turn-id', userOrdinal: 3 })).toEqual({ status: 200, body: { turnId: 'turn-b' } });
  });

  it('turn-id maps the ordinal and reverts nothing', async () => {
    const manager = new RewindFakeManager();
    expect(await host(manager).handleOp({ op: 'turn-id', userOrdinal: 2 })).toEqual({ status: 200, body: { turnId: 'turn-b' } });
    expect(manager.reverted).toEqual([]);
  });

  it('maps a Codex error from thread/revert to 409 harness-refused', async () => {
    const manager = new RewindFakeManager();
    manager.revertThread = async () => { throw new Error('thread is not paginated'); };
    expect(await host(manager).handleOp({ op: 'revert', userOrdinal: 1 })).toEqual({ status: 409, body: { code: 'harness-refused', error: 'thread is not paginated' } });
  });
});
