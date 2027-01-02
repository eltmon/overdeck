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
let conversationModel: string | undefined;

vi.mock('../conversations.js', () => ({
  getConversationById: vi.fn(() => null),
  getConversationByName: vi.fn(() => ({
    id: 1,
    name: 'conv-test',
    tmuxSession: 'conv-test',
    harness: conversationHarness,
    model: conversationModel,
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
}));

const paneIoMocks = vi.hoisted(() => ({
  sendKey: vi.fn(async () => {}),
  read: vi.fn(async () => ''),
  pasteText: vi.fn(async (_text: string) => {}),
}));
let paneIoBackend: 'herdr' | 'tmux' = 'tmux';
vi.mock('../../terminal-backends/agent-pane-io.js', () => ({
  resolveAgentPaneIo: vi.fn(async () => ({
    backend: paneIoBackend,
    read: paneIoMocks.read,
    sendKey: paneIoMocks.sendKey,
    pasteText: paneIoMocks.pasteText,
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

import { request as httpRequest } from 'node:http';
import { setConversationEffort } from '../conversations.js';
import { detectAwaitingInputForAgent } from '../../agent-input-detection.js';
import { sendRawKeystroke } from '../../tmux.js';
import { writeConversationControlCommand } from '../../runtimes/conversation-control.js';
import { codexApprovalCaller, codexConversationPendingInput, deliverPlanActionToSession, handleConversationCodexApproval, handleConversationPlanAction, handleConversationThinkingLevel, isCodexHooksReviewToolUseId } from '../conversation-delivery.js';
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
    conversationModel = undefined;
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

  it('sends an effort change of an ACP conversation to the named pipe on Windows (PAN-8321)', async () => {
    conversationHarness = 'antigravity';
    mkdirSync(join(tmpHome, 'agents', 'conv-test'), { recursive: true });
    mkdirSync(join(tmpHome, 'sockets'), { recursive: true });
    writeFileSync(join(tmpHome, 'agents', 'conv-test', 'acp-token'), 'token-123\n');
    const socketPath = join(tmpHome, 'sockets', 'acp-conv-test.sock');
    writeFileSync(socketPath, '');
    nextResponses = [{ effort: 'high' }];
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await handleConversationThinkingLevel('conv-test', { level: 'high' });
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
    expect(vi.mocked(httpRequest).mock.calls[0]?.[0]).toMatchObject({ socketPath: `\\\\.\\pipe\\${socketPath}` });
    expect(httpBodies).toEqual([{ op: 'set-effort', effort: 'high' }]);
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

  it.each([
    ['pi', 'grok-5-beta', 'high'],
    ['pi', 'grok-4.7', 'xhigh'],
    ['ohmypi', 'grok-4.7', 'xhigh'],
  ])('lowers max in a running %s conversation with %s to %s, and says so (PAN-8570)', async (harness, model, lowered) => {
    conversationHarness = harness;
    conversationModel = model;

    const response = await handleConversationThinkingLevel('conv-test', { level: 'max' });

    expect(response.status).toBe(200);
    expect(vi.mocked(writeConversationControlCommand)).toHaveBeenCalledWith('conv-test', expect.objectContaining({ type: 'set_thinking_level', level: lowered }));
    expect(setConversationEffort).toHaveBeenCalledWith('conv-test', lowered);
    const body = response.body as { body: Uint8Array };
    expect(JSON.parse(new TextDecoder().decode(body.body))).toMatchObject({ effort: lowered, warning: expect.stringContaining(`using '${lowered}'`) });
  });

  it('sends off to a Pi conversation with a Grok model as it is, and refuses a wrong level (PAN-8570)', async () => {
    conversationHarness = 'pi';
    conversationModel = 'grok-5-beta';

    expect((await handleConversationThinkingLevel('conv-test', { level: 'off' })).status).toBe(200);
    expect(vi.mocked(writeConversationControlCommand)).toHaveBeenCalledWith('conv-test', expect.objectContaining({ level: 'off' }));
    expect(setConversationEffort).toHaveBeenCalledWith('conv-test', 'low');

    vi.mocked(setConversationEffort).mockClear();
    expect((await handleConversationThinkingLevel('conv-test', { level: 'bogus' })).status).toBe(400);
    expect(setConversationEffort).not.toHaveBeenCalled();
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

    // The rollout lookup is real file I/O, which fake timers do not wait for.
    const handled = handleConversationCodexApproval('conv-test', { optionNumber: 2 }, { operator: false }, { rolloutPath: async () => null });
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

    // The rollout lookup is real file I/O, which fake timers do not wait for.
    const handled = handleConversationCodexApproval('conv-test', { optionNumber: 2 }, { operator: false }, { rolloutPath: async () => null });
    await vi.advanceTimersByTimeAsync(70);
    await handled;

    expect(paneIoMocks.sendKey).toHaveBeenNthCalledWith(1, 'Down');
    expect(paneIoMocks.sendKey).toHaveBeenNthCalledWith(2, 'Enter');
    expect(sendRawKeystroke).not.toHaveBeenCalled();
  });

  // PAN-6975: hooks the operator has not trusted are one pending input, answered only by the operator.
  describe('Codex hooks review', () => {
    const conv = { id: 1, name: 'conv-test', tmuxSession: 'conv-test', harness: 'codex' } as never;
    const review = {
      id: 'abc123',
      hooks: [{
        key: '/repo/.codex/hooks.json:stop:0:0',
        eventName: 'stop',
        source: 'project',
        sourcePath: '/repo/.codex/hooks.json',
        command: 'impeccable hook',
        currentHash: 'sha256:new',
        trustStatus: 'untrusted',
      }],
    };
    const toolUseId = 'codex-approval:conv-test:hooks-review:abc123';

    it('raises one pending input naming the hook, with Trust and Run without these hooks', async () => {
      seedAppServerFiles();
      nextResponses.push({ pendingRequests: [], hooksReview: review });

      const result = await codexConversationPendingInput(conv, true, '2026-12-21T00:00:00.000Z');

      expect(result.kinds).toEqual(['permissionRequest']);
      expect(result.approval?.toolUseId).toBe(toolUseId);
      expect(result.approval?.questions).toHaveLength(1);
      expect(result.approval?.questions[0]?.question).toContain('1 Codex hook needs review');
      expect(result.approval?.questions[0]?.question).toContain('impeccable hook');
      expect(result.approval?.questions[0]?.options.map((o) => o.label)).toEqual(['1. Trust', '2. Run without these hooks']);
    });

    it('shows a pending command approval before the hooks review', async () => {
      seedAppServerFiles();
      nextResponses.push({ pendingRequests: [{ id: 71, method: 'item/commandExecution/requestApproval', params: { command: 'ls' } }], hooksReview: review });

      const result = await codexConversationPendingInput(conv, true, '2026-12-21T00:00:00.000Z');

      expect(result.approval?.toolUseId).toBe('codex-approval:conv-test:71');
    });

    it('posts the trust decision for the operator', async () => {
      seedAppServerFiles();
      nextResponses.push({ hooksReview: review }, { ok: true, decision: 'trust', trusted: 1 });

      const response = await handleConversationCodexApproval('conv-test', { optionNumber: 1, toolUseId }, { operator: true });

      expect(response.status).toBe(200);
      expect(httpBodies).toEqual([{ op: 'status' }, { op: 'hooks-review', decision: 'trust', reviewId: 'abc123' }]);
      expect(noted(`auq:${toolUseId}`)).toBe(true);
    });

    it('maps option 2 to running without the hooks', async () => {
      seedAppServerFiles();
      nextResponses.push({ hooksReview: review }, { ok: true, decision: 'skip' });

      await handleConversationCodexApproval('conv-test', { optionNumber: 2, toolUseId }, { operator: true });

      expect(httpBodies[1]).toEqual({ op: 'hooks-review', decision: 'skip', reviewId: 'abc123' });
    });

    it('counts only the operator credentials as the operator', () => {
      const operator = (credential: unknown) => codexApprovalCaller(credential as never).operator;
      expect(operator({ kind: 'internal-token' })).toBe(true);
      expect(operator({ kind: 'root-session' })).toBe(true);
      expect(operator({ kind: 'device', deviceId: 'd', scopes: ['approve'] })).toBe(true);
      expect(operator({ kind: 'phone', tokenId: 't', clientId: 'c', phoneKey: 'k', scopes: ['approve'] })).toBe(true);
      expect(operator({ kind: 'machine', tokenId: 't', environmentId: 'e', scopes: ['approve'], actor: 'operator', access: 'operator' })).toBe(false);
      expect(operator({ kind: 'machine', tokenId: 't', environmentId: 'e', scopes: ['approve'], actor: {}, access: 'agent-fenced' })).toBe(false);
      expect(operator({ kind: 'token', tokenId: 't', scopes: ['approve'], agentId: 'conv-test', agentKind: 'conversation', role: 'conversation' })).toBe(false);
      expect(operator({ kind: 'token', tokenId: 't', scopes: ['approve'], oauthClientId: 'client' })).toBe(false);
      expect(operator({ kind: 'token', tokenId: 't', scopes: ['approve'] })).toBe(false);
      expect(operator({ kind: 'connector', tokenId: 't', clientId: 'c', connectorKey: 'k', scopes: ['approve'] })).toBe(false);
      expect(operator({ kind: 'member', tokenId: 't', userId: 'u', orgId: 'o', login: 'l', scopes: [] })).toBe(false);
      expect(operator(null)).toBe(false);
    });

    it('names a hooks review id so trigger delivery does not hold on it', () => {
      expect(isCodexHooksReviewToolUseId(toolUseId)).toBe(true);
      expect(isCodexHooksReviewToolUseId('codex-approval:conv-test:71')).toBe(false);
      expect(isCodexHooksReviewToolUseId(undefined)).toBe(false);
    });

    it('refuses an agent caller before reading or writing anything', async () => {
      seedAppServerFiles();

      const response = await handleConversationCodexApproval('conv-test', { optionNumber: 1, toolUseId });

      expect(response.status).toBe(403);
      expect(httpBodies).toHaveLength(0);
    });

    it('refuses an answer for a review that changed', async () => {
      seedAppServerFiles();
      nextResponses.push({ hooksReview: { ...review, id: 'other' } });

      const response = await handleConversationCodexApproval('conv-test', { optionNumber: 1, toolUseId }, { operator: true });

      expect(response.status).toBe(409);
      expect(httpBodies).toEqual([{ op: 'status' }]);
    });

    it('surfaces the native CLI hook prompt on tui transport without its Review hooks row, and refuses an agent answer', async () => {
      transport = 'tui';
      const hooksPrompt = {
        reason: 'tool_permission' as const,
        prompt: 'Hooks need review\n2 hooks are new or changed.\nHooks can run outside the sandbox after you trust them.\n› 1. Review hooks\n2. Trust all and continue\n3. Continue without trusting (hooks won\'t run)\nenter confirm · esc skip',
      };
      vi.mocked(detectAwaitingInputForAgent).mockResolvedValueOnce(hooksPrompt).mockResolvedValueOnce(hooksPrompt);

      const result = await codexConversationPendingInput(conv, true, '2026-12-21T00:00:00.000Z');
      expect(result.kinds).toEqual(['permissionRequest']);
      expect(result.approval?.questions[0]?.header).toBe('Codex hooks');
      expect(result.approval?.questions[0]?.options.map((o) => o.label)).toEqual([
        '2. Trust all and continue',
        "3. Continue without trusting (hooks won't run)",
      ]);

      const response = await handleConversationCodexApproval('conv-test', { optionNumber: 2 });
      expect(response.status).toBe(403);
      expect(sendRawKeystroke).not.toHaveBeenCalled();
    });

    it('moves from the live cursor row when the operator answers the native CLI prompt', async () => {
      vi.useFakeTimers();
      transport = 'tui';
      paneIoBackend = 'tmux';
      vi.mocked(detectAwaitingInputForAgent).mockResolvedValueOnce({
        reason: 'tool_permission',
        prompt: 'Hooks need review\n1 hook is new or changed.\n1. Review hooks\n2. Trust all and continue\n› 3. Continue without trusting (hooks won\'t run)\nenter confirm · esc skip',
      });

      const handled = handleConversationCodexApproval('conv-test', { optionNumber: 2 }, { operator: true });
      await vi.advanceTimersByTimeAsync(70);
      expect((await handled).status).toBe(200);

      expect(sendRawKeystroke).toHaveBeenNthCalledWith(1, 'conv-test', 'Up', 'codex-approval');
      expect(sendRawKeystroke).toHaveBeenNthCalledWith(2, 'conv-test', 'Enter', 'codex-approval');
      expect(sendRawKeystroke).toHaveBeenCalledTimes(2);
    });
  });
});

describe('plan actions (PAN-7970, PAN-8345)', () => {
  const PLAN_SCREEN = [
    '   Would you like to proceed?',
    '',
    '   ❯ 1. Yes, and use auto mode',
    '     2. Yes, manually approve edits',
    '     3. Tell Claude what to change',
    '        shift+tab to approve with this feedback',
  ].join('\n');
  const UNSENT = 'The plan answer may not have reached the agent. Look in the Terminal tab before you answer again.';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    paneIoMocks.read.mockResolvedValue(PLAN_SCREEN);
  });

  afterEach(() => {
    vi.useRealTimers();
    paneIoMocks.read.mockResolvedValue('');
    paneIoMocks.sendKey.mockResolvedValue(undefined);
    paneIoBackend = 'tmux';
  });

  async function answer(action: string, feedback = ''): Promise<string | null> {
    const result = deliverPlanActionToSession('conv-test', action, feedback);
    await vi.runAllTimersAsync();
    return result;
  }

  const pressed = () => paneIoMocks.sendKey.mock.calls;

  describe.each(['herdr', 'tmux'] as const)('in a %s pane', (backend) => {
    beforeEach(() => {
      paneIoBackend = backend;
    });

    it('approves the first row with Enter alone', async () => {
      await expect(answer('approve-auto')).resolves.toBeNull();
      expect(pressed()).toEqual([['Enter', 'plan-action-approve-auto']]);
      expect(paneIoMocks.read).toHaveBeenCalledTimes(1);
    });

    it('moves to the manual row and presses Enter', async () => {
      await expect(answer('approve-manual')).resolves.toBeNull();
      expect(pressed()).toEqual([['Down', 'plan-action-approve-manual'], ['Enter', 'plan-action-approve-manual']]);
      expect(paneIoMocks.pasteText).not.toHaveBeenCalled();
    });

    it('pastes the feedback into its row and presses Enter after the text', async () => {
      await expect(answer('reject-feedback', 'use the other file')).resolves.toBeNull();
      expect(pressed().map(([key]) => key)).toEqual(['Down', 'Down', 'Enter']);
      expect(paneIoMocks.pasteText).toHaveBeenCalledWith('use the other file');
      const [paste] = paneIoMocks.pasteText.mock.invocationCallOrder;
      const [, secondDown, enter] = paneIoMocks.sendKey.mock.invocationCallOrder;
      expect(secondDown).toBeLessThan(paste!);
      expect(paste).toBeLessThan(enter!);
    });

    it('names the offered rows when the wanted one is not there', async () => {
      await expect(answer('reject-ultraplan')).resolves.toBe(
        "The agent's question does not offer this answer. It offers: Yes, and use auto mode; Yes, manually approve edits; Tell Claude what to change.",
      );
      expect(pressed()).toEqual([]);
    });
  });

  it('says that no plan question is on the screen, also without any pane', async () => {
    paneIoMocks.read.mockResolvedValue('');
    await expect(answer('approve-manual')).resolves.toBe(
      "No plan question is on the agent's screen. It may be answered already; look in the Terminal tab.",
    );
    expect(pressed()).toEqual([]);
  });

  it('refuses while a permission prompt is on screen and presses nothing', async () => {
    paneIoMocks.read.mockResolvedValue(
      `${'─'.repeat(40)}\n Bash command\n\n   ls\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n`,
    );
    await expect(answer('approve-manual')).resolves.toBe(
      'The agent is waiting for a permission answer, not a plan answer. Answer the permission prompt first.',
    );
    expect(pressed()).toEqual([]);
  });

  it.each(['key', 'paste', 'read'] as const)('says the answer may not have arrived when the pane %s throws', async (part) => {
    const failure = new Error('pane gone');
    if (part === 'key') paneIoMocks.sendKey.mockRejectedValue(failure);
    if (part === 'paste') paneIoMocks.pasteText.mockRejectedValueOnce(failure);
    if (part === 'read') paneIoMocks.read.mockRejectedValue(failure);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(answer('reject-feedback', 'no')).resolves.toBe(UNSENT);
    log.mockRestore();
  });

  it('has the conversation route answer 400 with the sentence, never ok', async () => {
    paneIoMocks.read.mockResolvedValue('');
    const response = await handleConversationPlanAction('conv-test', { action: 'approve-manual' });
    const body = (response.body as { body: Uint8Array }).body;

    expect(response.status).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(body))).toEqual({
      error: "No plan question is on the agent's screen. It may be answered already; look in the Terminal tab.",
    });
  });

  it.each([
    ['approve-everything', '', 'Invalid action: approve-everything'],
    ['reject-feedback', '', 'Write what to change first.'],
  ])('refuses %s with feedback "%s" without reading the pane', async (action, feedback, text) => {
    await expect(answer(action, feedback)).resolves.toBe(text);
    expect(paneIoMocks.read).not.toHaveBeenCalled();
    expect(pressed()).toEqual([]);
  });
});
