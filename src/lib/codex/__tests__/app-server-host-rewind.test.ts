/**
 * PAN-5852 D-10, D-22: the Codex host's `revert` and `turn-id` ops map a user-message
 * ordinal to a turn id through thread/read, and revert before it.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

class ForkFakeManager extends EventEmitter {
  readonly forkCalls: Array<{ options: unknown; source: { threadId: string; lastTurnId: string } }> = [];
  readonly startCalls: unknown[] = [];
  private state: CodexAppServerState = { state: 'ready' };

  async start(): Promise<void> {}
  stop(): void {}
  getState(): Readonly<CodexAppServerState> { return { ...this.state }; }
  async startThread(options: unknown): Promise<void> {
    this.startCalls.push(options);
    this.state = { state: 'idle', threadId: 'thread-fresh' };
  }
  async resumeThread(): Promise<void> {}
  async forkThread(options: unknown, source: { threadId: string; lastTurnId: string }): Promise<unknown> {
    this.forkCalls.push({ options, source });
    this.state = { state: 'idle', threadId: 'thread-forked' };
    return { thread: { id: 'thread-forked' } };
  }
  async startTurn(): Promise<void> {}
  async interruptTurn(): Promise<void> {}
  answerApproval(): void {}
  answerUserInput(): void {}
}

describe('Codex fork-from handshake (PAN-5852 D-22)', () => {
  let tmpHome: string;
  let previousHome: string | undefined;
  let home: string;
  let agentDir: string;
  let codexHomeDir: string;
  let sourceRollout: string;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-codex-forkfrom-'));
    previousHome = process.env.HOME;
    process.env.HOME = tmpHome;
    home = join(tmpHome, '.overdeck');
    agentDir = join(home, 'agents', 'agent-fork-test');
    codexHomeDir = join(agentDir, 'codex-home');
    mkdirSync(agentDir, { recursive: true });
    const sourceDir = join(tmpHome, 'source', 'codex-home', 'sessions', '2026', '12', '02');
    mkdirSync(sourceDir, { recursive: true });
    sourceRollout = join(sourceDir, 'rollout-2026-12-02T12-00-00-thread-source.jsonl');
    writeFileSync(sourceRollout, '{"type":"session_meta"}\n');
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  function forkHost(manager: ForkFakeManager): CodexAppServerHost {
    return new CodexAppServerHost({
      agentId: 'agent-fork-test',
      cwd: '/tmp/workspace',
      overdeckHome: home,
      codexHome: codexHomeDir,
      manager,
      effort: 'high',
      recordActivity: () => true,
      promptMemory: async ({ prompt }) => ({ text: prompt, contextChars: 0 }),
    });
  }

  it('forks the owner thread from codex-fork-from.json instead of starting one, then consumes the request', async () => {
    writeFileSync(join(agentDir, 'codex-fork-from.json'), JSON.stringify({ threadId: 'thread-source', path: sourceRollout, lastTurnId: 'turn-2' }));
    const manager = new ForkFakeManager();
    const result = await forkHost(manager).handleOp({ op: 'message', content: 'continue', model: 'gpt-5.6-sol', effort: 'high' });

    expect(result.status).toBe(200);
    expect(manager.startCalls).toEqual([]);
    expect(manager.forkCalls.map((call) => call.source)).toEqual([{ threadId: 'thread-source', lastTurnId: 'turn-2' }]);
    expect(existsSync(join(agentDir, 'codex-fork-from.json'))).toBe(false);
    expect(existsSync(join(agentDir, 'codex-fork-from.consumed.json'))).toBe(true);
    expect(readFileSync(join(agentDir, 'codex-thread-id'), 'utf8')).toBe('thread-forked');
    // The source rollout is readable from the fork's own CODEX_HOME, as a copy.
    const staged = join(codexHomeDir, 'sessions', '2026', '12', '02', 'rollout-2026-12-02T12-00-00-thread-source.jsonl');
    expect(readFileSync(staged, 'utf8')).toBe('{"type":"session_meta"}\n');
    expect(readFileSync(sourceRollout, 'utf8')).toBe('{"type":"session_meta"}\n');
  });

  it('starts a thread exactly as before when there is no fork-from request', async () => {
    const manager = new ForkFakeManager();
    await forkHost(manager).handleOp({ op: 'message', content: 'hello', model: 'gpt-5.6-sol', effort: 'high' });
    expect(manager.forkCalls).toEqual([]);
    expect(manager.startCalls).toHaveLength(1);
    expect(readFileSync(join(agentDir, 'codex-thread-id'), 'utf8')).toBe('thread-fresh');
  });
});
