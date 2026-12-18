import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let transport: 'app-server' | 'tui' = 'app-server';
let tmpHome: string;
let nextResponses: unknown[] = [];
const httpBodies: unknown[] = [];

vi.mock('../../config-yaml.js', () => ({
  loadConfigSync: () => ({ config: { codex: { transport } } }),
}));

let conversationHarness: string = 'codex';

vi.mock('../conversations.js', () => ({
  getConversationById: vi.fn(() => null),
  getConversationByName: vi.fn(() => ({
    id: 1,
    name: 'conv-test',
    tmuxSession: 'conv-test',
    harness: conversationHarness,
  })),
  setConversationEffort: vi.fn(),
  updateConversationDeliveryMethod: vi.fn(),
}));

vi.mock('../../runtimes/conversation-control.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtimes/conversation-control.js')>();
  return {
    ...actual,
    // PAN-4254: simulate an instant ack so sendConversationControlCommand's
    // pending promise (used by the pi thinking-level path) resolves without
    // a real control-channel runtime on the other end.
    writeConversationControlCommand: vi.fn(async (_session: string, command: { id: string }) => {
      const { resolveConversationControlAck } = await import('../conversation-delivery.js');
      resolveConversationControlAck({ id: command.id, ok: true });
    }),
  };
});

vi.mock('../conversation-runtime.js', () => ({
  tmuxSessionExists: vi.fn(async () => true),
}));

vi.mock('../../agent-input-detection.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    detectAwaitingInputForAgent: vi.fn(async () => ({
      reason: 'other',
      prompt: 'Would you like to run the following command?\n\nls\n\n1. Yes\n2. No',
    })),
  };
});

vi.mock('../../tmux.js', () => ({
  sendRawKeystroke: vi.fn(() => Effect.void),
  sendKeysAsync: vi.fn(async () => {}),
}));

const paneIoMocks = vi.hoisted(() => ({
  sendKey: vi.fn(async () => {}),
}));
let paneIoBackend: 'herdr' | 'tmux' = 'tmux';
vi.mock('../../terminal-backends/agent-pane-io.js', () => ({
  resolveAgentPaneIo: vi.fn(async () => ({
    backend: paneIoBackend,
    read: async () => '',
    sendKey: paneIoMocks.sendKey,
    pressSendNow: async () => {},
  })),
}));

vi.mock('node:http', () => ({
  request: vi.fn((_options, callback) => {
    const req = new EventEmitter() as EventEmitter & { write: (chunk: string) => void; end: () => void };
    let body = '';
    req.write = (chunk: string) => {
      body += chunk;
    };
    req.end = () => {
      httpBodies.push(JSON.parse(body));
      const response = new EventEmitter() as EventEmitter & { statusCode: number; setEncoding: (encoding: string) => void };
      response.statusCode = 200;
      response.setEncoding = vi.fn();
      callback(response);
      queueMicrotask(() => {
        response.emit('data', JSON.stringify(nextResponses.shift() ?? { ok: true }));
        response.emit('end');
      });
    };
    return req;
  }),
}));

import { setConversationEffort } from '../conversations.js';
import { detectAwaitingInputForAgent } from '../../agent-input-detection.js';
import { sendRawKeystroke } from '../../tmux.js';
import { codexConversationPendingInput, handleConversationCodexApproval, handleConversationThinkingLevel } from '../conversation-delivery.js';
import { operatorAnsweredBetween, resetOperatorAnswers } from '../../push/operator-answers.js';

function noted(key: string): boolean {
  return operatorAnsweredBetween(key, 0, Number.MAX_SAFE_INTEGER);
}

function seedAppServerFiles(session = 'conv-test'): void {
  mkdirSync(join(tmpHome, 'agents', session), { recursive: true });
  mkdirSync(join(tmpHome, 'sockets'), { recursive: true });
  writeFileSync(join(tmpHome, 'agents', session, 'appserver-token'), 'token-123\n');
  writeFileSync(join(tmpHome, 'sockets', `appserver-${session}.sock`), '');
}

describe('conversation codex approvals', () => {
  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-conv-delivery-'));
    process.env.OVERDECK_HOME = tmpHome;
    transport = 'app-server';
    conversationHarness = 'codex';
    nextResponses = [];
    httpBodies.length = 0;
    vi.clearAllMocks();
    resetOperatorAnswers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.OVERDECK_HOME;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('acknowledges a live Codex effort change before persisting it', async () => {
    seedAppServerFiles();
    const pending = handleConversationThinkingLevel('conv-test', { level: 'high' });
    expect(setConversationEffort).not.toHaveBeenCalled();
    await pending;
    expect(httpBodies).toEqual([{ op: 'set-effort', effort: 'high' }]);
    expect(setConversationEffort).toHaveBeenCalledWith('conv-test', 'high');
  });

  it('does not persist an effort change when the live host is unavailable', async () => {
    await expect(handleConversationThinkingLevel('conv-test', { level: 'high' })).rejects.toThrow('socket missing');
    expect(setConversationEffort).not.toHaveBeenCalled();
  });

  it('accepts max for a codex conversation (PAN-4254)', async () => {
    seedAppServerFiles();
    const response = await handleConversationThinkingLevel('conv-test', { level: 'max' });
    expect(response.status).toBe(200);
    expect(httpBodies).toEqual([{ op: 'set-effort', effort: 'max' }]);
    expect(setConversationEffort).toHaveBeenCalledWith('conv-test', 'max');
  });

  it('rejects a bogus thinking level with 400 (PAN-4254)', async () => {
    const response = await handleConversationThinkingLevel('conv-test', { level: 'bogus' });
    expect(response.status).toBe(400);
    expect(setConversationEffort).not.toHaveBeenCalled();
  });

  it('sends set_thinking_level off to a pi conversation and stores it canonically as low (PAN-4254)', async () => {
    conversationHarness = 'ohmypi';

    const response = await handleConversationThinkingLevel('conv-test', { level: 'off' });

    expect(response.status).toBe(200);
    expect(httpBodies).toHaveLength(0);
    expect(setConversationEffort).toHaveBeenCalledWith('conv-test', 'low');
  });

  it('sources app-server pending approval input from status without pane capture', async () => {
    seedAppServerFiles();
    nextResponses.push({
      pendingRequests: [{
        id: 71,
        method: 'item/commandExecution/requestApproval',
        params: { command: 'git status' },
      }],
    });

    const result = await codexConversationPendingInput({
      id: 1,
      name: 'conv-test',
      tmuxSession: 'conv-test',
      harness: 'codex',
    } as never, true, '2026-07-12T00:00:00.000Z');

    expect(result.kinds).toEqual(['permissionRequest']);
    expect(result.approval?.toolUseId).toBe('codex-approval:conv-test:71');
    expect(result.approval?.questions[0]?.question).toContain('git status');
    expect(detectAwaitingInputForAgent).not.toHaveBeenCalled();
    expect(httpBodies).toEqual([{ op: 'status' }]);
  });

  it('posts app-server approval decisions instead of sending digit keystrokes', async () => {
    seedAppServerFiles();
    nextResponses.push(
      {
        pendingRequests: [{
          id: 71,
          method: 'item/commandExecution/requestApproval',
          params: { command: 'git status' },
        }],
      },
      { ok: true },
    );

    await handleConversationCodexApproval('conv-test', {
      optionNumber: 1,
      toolUseId: 'codex-approval:conv-test:71',
    });

    expect(httpBodies).toEqual([
      { op: 'status' },
      { op: 'approval', requestId: 71, decision: 'accept' },
    ]);
    expect(sendRawKeystroke).not.toHaveBeenCalled();
    // PAN-5111: the verified approval is credited in the push history.
    expect(noted('auq:codex-approval:conv-test:71')).toBe(true);
  });

  it('rejects app-server approval decisions for stale request ids', async () => {
    seedAppServerFiles();
    nextResponses.push({
      pendingRequests: [{
        id: 72,
        method: 'item/commandExecution/requestApproval',
        params: { command: 'git status' },
      }],
    });

    const response = await handleConversationCodexApproval('conv-test', {
      optionNumber: 1,
      toolUseId: 'codex-approval:conv-test:71',
    });

    expect(response.status).toBe(409);
    expect(httpBodies).toEqual([{ op: 'status' }]);
    expect(sendRawKeystroke).not.toHaveBeenCalled();
    expect(noted('auq:codex-approval:conv-test:71')).toBe(false);
    expect(noted('auq:codex-approval:conv-test:72')).toBe(false);
  });

  it('preserves the digit-keystroke approval path for tui transport (tmux io)', async () => {
    vi.useFakeTimers();
    transport = 'tui';
    paneIoBackend = 'tmux';

    const handled = handleConversationCodexApproval('conv-test', { optionNumber: 2 });
    await vi.advanceTimersByTimeAsync(70);
    await handled;

    expect(httpBodies).toHaveLength(0);
    expect(sendRawKeystroke).toHaveBeenNthCalledWith(1, 'conv-test', 'Down', 'codex-approval');
    expect(sendRawKeystroke).toHaveBeenNthCalledWith(2, 'conv-test', 'Enter', 'codex-approval');
    expect(paneIoMocks.sendKey).not.toHaveBeenCalled();
    // The terminal menu never checks an id, so it writes no note.
    expect(noted('auq:codex-approval:conv-test:71')).toBe(false);
  });

  it('answers a Herdr-held tui conversation through the Herdr pane (PAN-5685)', async () => {
    vi.useFakeTimers();
    transport = 'tui';
    paneIoBackend = 'herdr';
    paneIoMocks.sendKey.mockClear();

    const handled = handleConversationCodexApproval('conv-test', { optionNumber: 2 });
    await vi.advanceTimersByTimeAsync(70);
    await handled;

    expect(paneIoMocks.sendKey).toHaveBeenNthCalledWith(1, 'Down');
    expect(paneIoMocks.sendKey).toHaveBeenNthCalledWith(2, 'Enter');
    expect(sendRawKeystroke).not.toHaveBeenCalled();
  });
});
