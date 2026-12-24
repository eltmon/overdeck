import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_CODE_CAPABILITIES } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({
  compact: vi.fn(),
  deliverAgentMessage: vi.fn().mockResolvedValue({ ok: true, path: 'tmux' }),
  deliverControl: vi.fn().mockResolvedValue(undefined),
  getConversationByName: vi.fn(),
  getHarnessBehavior: vi.fn(() => ({
    injectsPromptTimeMemory: false,
    transcriptKind: 'claude-jsonl',
  })),
  runCapturedCommand: vi.fn(async (argv: readonly string[]) => ({
    kind: 'captured' as const,
    status: 'completed' as const,
    command: `/pan ${argv.join(' ')}`,
    output: 'captured output',
    truncated: false,
  })),
  runComposerReload: vi.fn(async () => ({ kind: 'activity', status: 'accepted', command: '/pan reload', activityId: 'reload-42', message: 'Building.' })),
  runDetachedCommand: vi.fn(async (argv: readonly string[]) => ({
    kind: 'activity' as const,
    status: 'accepted' as const,
    command: `/pan ${argv.join(' ')}`,
    activityId: 'activity-42',
    message: 'Started command. Watch activity activity-42 for progress.',
  })),
}));

vi.mock('../reload.js', () => ({ runComposerReload: mocks.runComposerReload }));

vi.mock('../detached.js', () => ({
  runDetachedCommand: mocks.runDetachedCommand,
}));
vi.mock('../executors.js', () => ({
  runCapturedCommand: mocks.runCapturedCommand,
}));
vi.mock('../../overdeck/conversations.js', () => ({
  getConversationByName: mocks.getConversationByName,
  setConversationClaudeSessionId: vi.fn(),
  updateConversationTitle: vi.fn(),
}));
vi.mock('../../../dashboard/server/services/conversation-compaction.js', () => ({
  compactConversationNative: mocks.compact,
  shouldInterceptManualCompact: vi.fn(() => false),
}));
vi.mock('../../../dashboard/server/services/conversation-eaten-message-watcher.js', () => ({
  watchForEatenConversationMessage: vi.fn(),
}));
vi.mock('../../model-capabilities.js', () => ({
  modelSupportsImages: vi.fn(() => true),
}));
vi.mock('../../runtimes/behavior.js', () => ({
  getHarnessBehavior: mocks.getHarnessBehavior,
}));
vi.mock('../../transcript-landing.js', () => ({
  captureTranscriptUserRecordSnapshot: vi.fn(),
}));
vi.mock('../../agents.js', () => ({
  deliverAgentMessage: mocks.deliverAgentMessage,
  injectPiConversationMemory: vi.fn(async (_context, message) => message),
}));
vi.mock('../../../dashboard/server/services/conversation-attachments.js', () => ({
  ensureConversationAttachmentDir: vi.fn(),
  extractConversationAttachmentPaths: vi.fn(() => []),
  getConversationAttachmentsRoot: vi.fn(),
  hasConversationAttachment: vi.fn(),
  isManagedConversationAttachmentPath: vi.fn(async () => false),
  removeConversationAttachment: vi.fn(),
}));
vi.mock('../../conversations/transcript-summary.js', () => ({
  derivePromptTitle: vi.fn(),
}));
vi.mock('../../overdeck/conversation-delivery.js', () => ({
  deliverConversationViaControlChannel: mocks.deliverControl,
  isPiControlChannelHarness: vi.fn(() => false),
  pickDeliverAs: vi.fn(() => 'prompt'),
  resolveConversationDeliveryMethod: vi.fn(() => 'auto'),
}));

import { handleConversationMessage } from '../../overdeck/conversation-message.js';
import { parseOverdeckComposerCommand } from '../parser.js';
import { ComposerCommandRefusedError, handleComposerCommand } from '../router.js';

function decodeJsonResponse(response: { body: unknown }) {
  const payload = response.body as { body: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

const conversation = {
  name: 'test-conversation',
  tmuxSession: 'conv-test',
  cwd: '/tmp/test-conversation',
  harness: 'claude-code' as const,
  status: 'active' as const,
  titleSource: 'manual' as const,
};

function dependencies() {
  return {
    resolveSessionFile: vi.fn(async () => null),
    generateAiTitle: vi.fn(async () => {}),
    shouldInterceptManualCompact: vi.fn(() => false),
    transformMessageForHarness: vi.fn((message: string) => message),
    ensureMainInputTarget: vi.fn(async () => ({ ok: true as const, check: 'no-selector' as const })),
    // PAN-6231: these cases send as a caller the route has authorized.
    authorizeComposerCommand: () => true,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getConversationByName.mockReturnValue(conversation);
  mocks.getHarnessBehavior.mockReturnValue({
    injectsPromptTimeMemory: false,
    transcriptKind: 'claude-jsonl',
    capabilities: CLAUDE_CODE_CAPABILITIES,
  });
});

describe('conversation composer command routing', () => {
  it('routes reload without an issue ID or sending it to the harness', async () => {
    const deps = dependencies();
    await handleConversationMessage('test-conversation', { message: '/pan reload' }, deps);
    expect(mocks.runComposerReload).toHaveBeenCalledWith(['reload']);
    expect(mocks.runDetachedCommand).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    expect(mocks.deliverControl).not.toHaveBeenCalled();
  });

  it('intercepts registered /pan commands before compact, transform, or delivery', async () => {
    const deps = dependencies();
    const response = await handleConversationMessage(
      conversation.name,
      { message: '/pan status' },
      deps,
    );
    const body = decodeJsonResponse(response);

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      kind: 'captured',
      status: 'completed',
      command: '/pan status',
    });
    expect(deps.shouldInterceptManualCompact).not.toHaveBeenCalled();
    expect(deps.transformMessageForHarness).not.toHaveBeenCalled();
    expect(mocks.deliverControl).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it.each(['/pan', '/pan help', '/pan --help'])(
    'answers %s with the command list without delivery',
    async message => {
      const deps = dependencies();
      const response = await handleConversationMessage(
        conversation.name,
        { message },
        deps,
      );
      const body = decodeJsonResponse(response);

      expect(response.status).toBe(200);
      expect(body).toMatchObject({
        kind: 'captured',
        status: 'completed',
        command: '/pan help',
      });
      expect(body.output).toContain('Run in this composer');
      expect(mocks.runCapturedCommand).not.toHaveBeenCalled();
      expect(mocks.runDetachedCommand).not.toHaveBeenCalled();
      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      expect(mocks.deliverControl).not.toHaveBeenCalled();
    },
  );

  it.each([
    '/handoff make it fast',
    '/pan-handoff make it fast',
    '/pan handoff make it fast',
  ])('routes the confirmed handoff alias %s to the UI without harness delivery', async message => {
    const deps = dependencies();
    const confirmationResponse = await handleConversationMessage(
      conversation.name,
      { message },
      deps,
    );
    const confirmation = decodeJsonResponse(confirmationResponse);

    expect(confirmationResponse.status).toBe(200);
    expect(confirmation).toMatchObject({
      kind: 'confirmation',
      status: 'confirmation_required',
    });
    expect(confirmation.consequence).toContain('Review the destination and focus');

    const response = await handleConversationMessage(
      conversation.name,
      { message, confirmationNonce: confirmation.nonce },
      deps,
    );
    expect(response.status).toBe(200);
    expect(decodeJsonResponse(response)).toEqual({
      kind: 'ui',
      status: 'requires_ui',
      action: 'handoff',
      args: { focus: 'make it fast' },
    });
    expect(deps.shouldInterceptManualCompact).not.toHaveBeenCalled();
    expect(deps.transformMessageForHarness).not.toHaveBeenCalled();
    expect(mocks.deliverControl).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('routes a confirmed /pan fork to the UI with its focus preserved', async () => {
    const message = '/pan fork summarize the current work';
    const confirmationResponse = await handleConversationMessage(
      conversation.name,
      { message },
      dependencies(),
    );
    const confirmation = decodeJsonResponse(confirmationResponse);
    const response = await handleConversationMessage(
      conversation.name,
      { message, confirmationNonce: confirmation.nonce },
      dependencies(),
    );

    expect(response.status).toBe(200);
    expect(decodeJsonResponse(response)).toEqual({
      kind: 'ui',
      status: 'requires_ui',
      action: 'fork',
      args: { focus: 'summarize the current work' },
    });
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('returns actionable parser errors without harness delivery', async () => {
    const deps = dependencies();
    const response = await handleConversationMessage(
      conversation.name,
      { message: '/pan bogus' },
      deps,
    );
    const body = decodeJsonResponse(response);

    expect(response.status).toBe(404);
    expect(body).toMatchObject({
      code: 'unknown-command',
      token: 'bogus',
      expected: '/pan <command>',
    });
    expect(body.error).toContain('Type /pan to list available commands');
    expect(deps.shouldInterceptManualCompact).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('rejects terminal-only commands with the exact portable command name', async () => {
    const response = await handleConversationMessage(
      conversation.name,
      { message: '/pan doctor' },
      dependencies(),
    );
    const body = decodeJsonResponse(response);

    expect(response.status).toBe(422);
    expect(body).toEqual({
      kind: 'terminal-only',
      status: 'rejected',
      message: '/pan doctor must run in a terminal. Composer execution has not been enabled for this command.',
    });
  });

  it.each([
    'ordinary prompt text',
    'pan start PAN-42',
  ])('preserves ordinary message delivery: %s', async message => {
    const deps = dependencies();
    const response = await handleConversationMessage(
      conversation.name,
      { message },
      deps,
    );

    expect(response.status).toBe(200);
    expect(decodeJsonResponse(response)).toEqual({ ok: true, inputTarget: 'main' });
    expect(deps.shouldInterceptManualCompact).toHaveBeenCalledWith(message);
    expect(deps.transformMessageForHarness).toHaveBeenCalledWith(message, 'claude-code', []);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      conversation.tmuxSession,
      message,
      'conversation-message',
      'auto',
      { origin: 'system' },
    );
  });

  it('dispatches captured policies with the canonical argv', async () => {
    const parsed = parseOverdeckComposerCommand('/pan status');
    expect(parsed).not.toBeNull();

    await expect(handleComposerCommand({
      parsed: parsed!,
      authorize: () => true,
      target: {
        kind: 'conversation',
        id: conversation.name,
        harness: conversation.harness,
      },
    })).resolves.toMatchObject({
      kind: 'captured',
      status: 'completed',
      command: '/pan status',
    });
    expect(mocks.runCapturedCommand).toHaveBeenCalledWith(['status']);
  });

  it('dispatches detached policies with only the canonical operator argv', async () => {
    const parsed = parseOverdeckComposerCommand('/pan start PAN-42');
    expect(parsed).not.toBeNull();

    await expect(handleComposerCommand({
      parsed: parsed!,
      authorize: () => true,
      target: {
        kind: 'conversation',
        id: conversation.name,
        harness: conversation.harness,
      },
    })).resolves.toMatchObject({
      kind: 'activity',
      status: 'accepted',
      command: '/pan start PAN-42',
    });
    expect(mocks.runDetachedCommand).toHaveBeenCalledWith(['start', 'PAN-42']);
  });
});

describe('composer command authorization (PAN-6231)', () => {
  const REFUSED = {
    error: 'This command needs an operator at the dashboard',
    code: 'composer-command-refused',
  };

  /** The dependencies an internal caller passes: no authorization. */
  function internalCallerDependencies() {
    const { authorizeComposerCommand: _authorize, ...deps } = dependencies();
    return deps;
  }

  function expectNothingRan() {
    expect(mocks.runCapturedCommand).not.toHaveBeenCalled();
    expect(mocks.runDetachedCommand).not.toHaveBeenCalled();
    expect(mocks.runComposerReload).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    expect(mocks.deliverControl).not.toHaveBeenCalled();
  }

  it.each([
    '/pan tell conv-x hi',
    '/pan start PAN-1',
    '/pan plan PAN-1',
    '/pan reload',
    '/pan status',
    '/pan',
    '/pan bogus',
    '/pan doctor',
    '/handoff make it fast',
    '/pan-handoff make it fast',
    '/pan fork summarize',
  ])('answers 403 to %s from a caller that passes no authorization, and runs and delivers nothing', async message => {
    const response = await handleConversationMessage(conversation.name, { message }, internalCallerDependencies());

    expect(response.status).toBe(403);
    expect(decodeJsonResponse(response)).toEqual(REFUSED);
    expectNothingRan();
  });

  it.each([
    ['/pan tell conv-x hi', ['tell']],
    ['/pan start PAN-1', ['start']],
    ['/pan reload', ['reload']],
    ['/pan', ['help']],
    ['/handoff make it fast', ['handoff']],
    ['/pan-handoff make it fast', ['handoff']],
    ['/pan fork summarize', ['fork']],
  ])('answers 403 to %s when the route\'s decision refuses its manifest path', async (message, path) => {
    const authorizeComposerCommand = vi.fn(() => false);
    const response = await handleConversationMessage(
      conversation.name,
      { message },
      { ...dependencies(), authorizeComposerCommand },
    );

    expect(response.status).toBe(403);
    expect(decodeJsonResponse(response)).toEqual(REFUSED);
    expect(authorizeComposerCommand).toHaveBeenCalledWith(path);
    expectNothingRan();
  });

  it('runs only the commands the route\'s decision accepts', async () => {
    const authorizeComposerCommand = (path: readonly string[]) => path.join(' ') === 'status';
    const deps = { ...dependencies(), authorizeComposerCommand };

    const status = await handleConversationMessage(conversation.name, { message: '/pan status' }, deps);
    const tell = await handleConversationMessage(conversation.name, { message: '/pan tell conv-x hi' }, deps);

    expect(status.status).toBe(200);
    expect(tell.status).toBe(403);
    expect(mocks.runCapturedCommand.mock.calls).toEqual([[['status']]]);
  });

  it.each([
    'ordinary prompt text',
    '/panel is ordinary text',
    'pan start PAN-42',
  ])('still delivers ordinary text from a caller that passes no authorization: %s', async message => {
    const response = await handleConversationMessage(conversation.name, { message }, internalCallerDependencies());

    expect(response.status).toBe(200);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      conversation.tmuxSession,
      message,
      'conversation-message',
      'auto',
      { origin: 'system' },
    );
    expect(mocks.runCapturedCommand).not.toHaveBeenCalled();
    expect(mocks.runDetachedCommand).not.toHaveBeenCalled();
  });

  it.each(['/pan status', '/pan start PAN-42', '/pan', '/pan handoff'])(
    'refuses %s in the router itself when no authorization is passed',
    async message => {
      const parsed = parseOverdeckComposerCommand(message);
      expect(parsed).not.toBeNull();

      await expect(handleComposerCommand({
        parsed: parsed!,
        target: { kind: 'conversation', id: conversation.name, harness: conversation.harness },
      })).rejects.toBeInstanceOf(ComposerCommandRefusedError);
      expectNothingRan();
    },
  );
});
