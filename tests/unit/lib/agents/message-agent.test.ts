import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';
import { readdirSync, readFileSync, rmSync } from 'node:fs';

const mocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  getAgentRuntimeStateSync: vi.fn(),
  deliverAgentMessage: vi.fn(),
  sessionExists: vi.fn(),
  listPaneValues: vi.fn(),
  waitForAgentIdle: vi.fn(),
  getCodexAppServerStatus: vi.fn(),
  findAgentRuntimePidInSubtree: vi.fn(),
  appendOperatorInterventionEvent: vi.fn(),
  logAgentLifecycle: vi.fn(),
  resumeAgent: vi.fn(),
  getLatestSessionId: vi.fn(),
  hasAgentRuntimeInSubtree: vi.fn(),
  getConversationByName: vi.fn(),
  captureTranscriptUserRecordSnapshot: vi.fn(),
  probeTranscriptSince: vi.fn(),
  captureSidechainOffsets: vi.fn(),
  probeSidechainsSince: vi.fn(),
  ensureMainInputTarget: vi.fn(),
  ensureOnCurrentClaudeAccount: vi.fn(),
}));

vi.mock('../../../../src/lib/claude-account-use.js', () => ({
  ensureOnCurrentClaudeAccount: mocks.ensureOnCurrentClaudeAccount,
}));

vi.mock('../../../../src/lib/agents/input-target.js', () => ({
  ensureMainInputTarget: mocks.ensureMainInputTarget,
}));

vi.mock('../../../../src/lib/agents/agent-state.js', () => ({
  getAgentDir: (agentId: string) => `/tmp/${agentId}`,
  getAgentResumeGateBlockReason: (state: { paused?: boolean; troubled?: boolean; consecutiveFailures?: number }) => {
    if (state.paused) return { reason: 'agent is paused' };
    if (state.troubled) return { reason: `agent is troubled (${state.consecutiveFailures ?? 0} failures)` };
    return undefined;
  },
  decideResumeGate: (block: { reason?: string } | undefined) => block
    ? { decision: 'block', reason: block.reason }
    : { decision: 'proceed', clearStoppedByUser: false },
  getAgentState: mocks.getAgentState,
  markAgentRunning: vi.fn(),
  saveAgentStateSync: vi.fn(),
}));

vi.mock('../../../../src/lib/agents/runtime-state.js', () => ({
  getAgentRuntimeStateSync: mocks.getAgentRuntimeStateSync,
}));

vi.mock('../../../../src/lib/agents/identity.js', () => ({
  clearReadySignal: vi.fn(),
  normalizeAgentId: (agentId: string) => agentId,
  waitForAgentIdle: mocks.waitForAgentIdle,
}));

vi.mock('../../../../src/lib/agents/delivery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/agents/delivery.js')>();
  return {
    ...actual,
    deliverAgentMessage: mocks.deliverAgentMessage,
    // Run the REAL confirming primitive, but with the mocked transport injected
    // so the test drives polling through the stubbed probe and fake timers.
    deliverMessageWithTranscriptConfirmation: (args: Record<string, unknown>) =>
      actual.deliverMessageWithTranscriptConfirmation({
        ...args,
        deliver: mocks.deliverAgentMessage,
      } as Parameters<typeof actual.deliverMessageWithTranscriptConfirmation>[0]),
    resilientDeliveryMethod: (method: unknown) => method,
  };
});

vi.mock('../../../../src/lib/transcript-landing.js', () => ({
  captureTranscriptUserRecordSnapshot: mocks.captureTranscriptUserRecordSnapshot,
  probeTranscriptSince: mocks.probeTranscriptSince,
  captureSidechainOffsets: mocks.captureSidechainOffsets,
  probeSidechainsSince: mocks.probeSidechainsSince,
}));

vi.mock('../../../../src/lib/tmux.js', () => ({
  createSession: vi.fn(),
  killSession: vi.fn(),
  listPaneValues: mocks.listPaneValues,
  sessionExists: mocks.sessionExists,
}));

vi.mock('../../../../src/lib/agents/runtime-command.js', () => ({
  claudeSystemPromptFiles: vi.fn(),
  getCodexLauncherFields: vi.fn(),
  getOhmypiLauncherFields: vi.fn(),
  getRoleRuntimeBaseCommand: vi.fn(),
  hasAgentRuntimeInSubtree: mocks.hasAgentRuntimeInSubtree,
  getCodexAppServerStatus: mocks.getCodexAppServerStatus,
  waitForPromptReady: vi.fn(),
}));

// PAN-3849: the liveness oracle's process probe lives in runtime-pid-probe.js.
// Kept alongside the PAN-3879 conversations mock — messageAgent now needs BOTH:
// the oracle decides zombie-ness, the conversation lookup decides routing.
vi.mock('../../../../src/lib/agents/runtime-pid-probe.js', () => ({
  findAgentRuntimePidInSubtree: mocks.findAgentRuntimePidInSubtree,
  findAgentRuntimePidInSubtreeSync: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/overdeck/conversations.js', () => ({
  getConversationByName: mocks.getConversationByName,
}));

vi.mock('../../../../src/lib/agents/activity.js', () => ({
  getLatestSessionId: mocks.getLatestSessionId,
}));

vi.mock('../../../../src/lib/agents/supervisor-channels.js', () => ({
  buildResumeMessageForAgent: vi.fn(),
  markKickoffRedelivered: vi.fn(),
  prepareSupervisorForRelaunch: vi.fn(),
}));

vi.mock('../../../../src/lib/operator-interventions.js', () => ({
  appendOperatorInterventionEvent: mocks.appendOperatorInterventionEvent,
}));

vi.mock('../../../../src/lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
}));

vi.mock('../../../../src/lib/persistent-logger.js', () => ({
  logAgentLifecycle: mocks.logAgentLifecycle,
}));

vi.mock('../../../../src/lib/providers.js', () => ({
  clearCredentialFileAuth: vi.fn(),
  getProviderForModel: vi.fn(),
  setupCredentialFileAuth: vi.fn(),
}));

vi.mock('../../../../src/lib/launcher-generator.js', () => ({
  generateLauncherScript: vi.fn(),
}));

vi.mock('../../../../src/lib/child-env.js', () => ({
  BLANKED_PROVIDER_ENV: {},
}));

vi.mock('../../../../src/lib/session-rotation.js', () => ({
  ALLOW_SESSION_ROTATION_ON_RESUME: false,
}));

vi.mock('../../../../src/lib/agents.js', () => ({
  assertWorkspaceStackHealthyForSpawn: vi.fn(),
  resumeAgent: mocks.resumeAgent,
}));

vi.mock('../../../../src/lib/agents/provider-env.js', () => ({
  getProviderEnvForModel: vi.fn(),
  getProviderExportsForModel: vi.fn(),
}));

import { messageAgent } from '../../../../src/lib/agents/messaging.js';

describe('messageAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAgentRuntimeStateSync.mockReturnValue({ state: 'idle', lastActivity: new Date().toISOString() });
    mocks.sessionExists.mockReturnValue(Effect.succeed(true));
    // PAN-3849: the liveness oracle reads pane rows as '<pid>\t<dead>'; one
    // live pane plus a runtime pid in its subtree means a live agent.
    mocks.listPaneValues.mockResolvedValue(['4242\t0']);
    mocks.findAgentRuntimePidInSubtree.mockResolvedValue(4242);
    mocks.waitForAgentIdle.mockResolvedValue(true);
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true });
    mocks.resumeAgent.mockResolvedValue({ success: true, messageDelivered: true });
    mocks.getLatestSessionId.mockImplementation((agentId, options) =>
      options?.getAgentState?.(agentId)?.sessionId);
    mocks.captureTranscriptUserRecordSnapshot.mockResolvedValue({
      sessionFile: '/tmp/session.jsonl',
      userRecordCount: 0,
      fileSize: 0,
      readOffset: 0,
    });
    mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: false, realAssistantTurnCount: 0 });
    mocks.captureSidechainOffsets.mockResolvedValue(new Map());
    mocks.probeSidechainsSince.mockResolvedValue(null);
    mocks.getCodexAppServerStatus.mockRejectedValue(new Error('no app-server'));
    mocks.hasAgentRuntimeInSubtree.mockResolvedValue(true);
    mocks.getConversationByName.mockReturnValue(null);
    mocks.ensureMainInputTarget.mockResolvedValue({ ok: true, check: 'no-selector' });
    mocks.ensureOnCurrentClaudeAccount.mockResolvedValue({ outcome: 'not-stranded' });
  });

  afterEach(() => {
    rmSync('/tmp/agent-pan-2262', { recursive: true, force: true });
    rmSync('/tmp/agent-pan-2701', { recursive: true, force: true });
    rmSync('/tmp/conv-20260716-1234', { recursive: true, force: true });
    rmSync('/tmp/conv-20260917-1267', { recursive: true, force: true });
    rmSync('/tmp/conv-20260917-1300', { recursive: true, force: true });
    rmSync('/tmp/conv-20260917-1400', { recursive: true, force: true });
  });

  it('delivers to a troubled agent when its tmux session is live', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'running',
      workspace: '/repo',
      harness: 'claude-code',
      sessionId: 'session-2262',
      troubled: true,
      consecutiveFailures: 3,
    });
    mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: true, realAssistantTurnCount: 0 });

    await expect(messageAgent('agent-pan-2262', 'review feedback', 'pan-tell')).resolves.toEqual({
      delivered: true,
      queuedToMail: true,
      inputTarget: 'main',
      confirmed: true,
    });

    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'agent-pan-2262',
      'review feedback',
      'messageAgent:pan-tell',
      undefined,
    );
    expect(mocks.logAgentLifecycle).not.toHaveBeenCalledWith(
      'agent-pan-2262',
      expect.stringContaining('queued mail without resume'),
    );
  });

  it('fails loudly for a Claude Code agent with no identifiable transcript (PR #3870 finding 2)', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'running',
      workspace: '/repo',
      harness: 'claude-code',
      // no sessionId, and none recorded in activity
    });
    mocks.getLatestSessionId.mockReturnValue(undefined);

    const outcome = await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

    expect(outcome.delivered).toBe(false);
    expect(outcome.confirmed).toBe(false);
    expect(outcome.reason).toContain('no Claude transcript identifiable');
    // Nothing was injected — the composer path must not claim an unconfirmed success.
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    expect(mocks.logAgentLifecycle).toHaveBeenCalledWith(
      'agent-pan-2262',
      expect.stringContaining('messageAgent NOT confirmed'),
    );
  });

  it('fails loudly for a Claude Code agent with no workspace on record', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'running',
      harness: 'claude-code',
      sessionId: 'session-2262',
    });

    const outcome = await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

    expect(outcome.delivered).toBe(false);
    expect(outcome.reason).toContain('no Claude transcript identifiable');
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('keeps the composer-level contract for a Claude conversation without agent state', async () => {
    mocks.getAgentState.mockReturnValue(undefined);
    mocks.getCodexAppServerStatus.mockRejectedValue(new Error('no app-server'));

    const outcome = await messageAgent('conv-20260716-1234', 'operator message', 'pan-tell');

    expect(outcome).toEqual({ delivered: true, queuedToMail: true, confirmed: false, inputTarget: 'main' });
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'conv-20260716-1234',
      'operator message',
      'messageAgent:pan-tell',
      undefined,
    );
  });

  it('delivers keyed Claude feedback without transcript confirmation (the dedup door owns the receipt)', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'running',
      workspace: '/repo',
      harness: 'claude-code',
      sessionId: 'session-2262',
      deliveryMethod: 'supervisor',
    });

    await expect(messageAgent(
      'agent-pan-2262',
      'review feedback',
      'internal',
      { dedupKey: 'review-feedback:cycle-3' },
    )).resolves.toEqual({
      delivered: true,
      queuedToMail: false,
      confirmed: false,
      inputTarget: 'main',
    });

    // Keyed deliveries never enter the confirming primitive: the dedup door
    // owns their receipt, so no transcript snapshot or probe runs.
    expect(mocks.captureTranscriptUserRecordSnapshot).not.toHaveBeenCalled();
    expect(mocks.probeTranscriptSince).not.toHaveBeenCalled();
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'agent-pan-2262',
      'review feedback',
      'messageAgent:internal',
      'supervisor',
      { dedupKey: 'review-feedback:cycle-3' },
    );
  });

  it('reports paused-agent mail as undelivered with the gate reason', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'stopped',
      workspace: '/repo',
      paused: true,
    });

    await expect(messageAgent('agent-pan-2262', 'review feedback')).resolves.toEqual({
      delivered: false,
      queuedToMail: true,
      savedForResume: true,
      reason: 'agent is paused',
    });
    expect(mocks.resumeAgent).not.toHaveBeenCalled();
  });

  it.each([
    ['paused', { status: 'stopped', paused: true }, 'idle'],
    ['suspended and gated', { status: 'running', troubled: true }, 'suspended'],
    ['stopped and gated', { status: 'stopped', troubled: true }, 'idle'],
  ])('PAN-8371: saves the message of a %s agent with its source and date', async (_name, state, runtime) => {
    mocks.getAgentRuntimeStateSync.mockReturnValue({ state: runtime, lastActivity: new Date().toISOString() });
    mocks.getAgentState.mockReturnValue({ id: 'agent-pan-2262', issueId: 'PAN-2262', workspace: '/repo', ...state });

    const outcome = await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

    expect(outcome).toMatchObject({ delivered: false, queuedToMail: true, savedForResume: true });
    const files = readdirSync('/tmp/agent-pan-2262/mail');
    expect(files).toEqual([expect.stringMatching(/^[^.]+\.md$/)]);
    expect(readFileSync(`/tmp/agent-pan-2262/mail/${files[0]}`, 'utf8'))
      .toMatch(/^# Message\n\nsource: pan-tell\ndate: \d{4}-\d\d-\d\dT[\d:.]+Z\n\nreview feedback\n$/);
  });

  it.each([
    ['only a receipt when the resume delivered it', { success: true, messageDelivered: true }, /^[^.]+\.delivered\.md$/, undefined],
    ['a saved message when the resume failed', { success: false, error: 'no session' }, /^[^.]+\.md$/, true],
    ['a saved message when the resumed agent did not get it', { success: true, messageDelivered: false }, /^[^.]+\.md$/, true],
  ])('PAN-8371: a stopped agent has %s', async (_name, resume, fileName, savedForResume) => {
    mocks.getAgentState.mockReturnValue({ id: 'agent-pan-2262', issueId: 'PAN-2262', status: 'stopped', workspace: '/repo' });
    mocks.resumeAgent.mockResolvedValue(resume);

    const outcome = await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

    expect(outcome.savedForResume).toBe(savedForResume);
    expect(readdirSync('/tmp/agent-pan-2262/mail')).toEqual([expect.stringMatching(fileName)]);
  });

  it('PAN-8371: promises no resume for a message that is saved for a conversation', async () => {
    mocks.getAgentState.mockReturnValue(undefined);
    mocks.ensureMainInputTarget.mockResolvedValue({ ok: false, reason: 'no focus', inputTarget: { subagent: 'Counter run' } });

    const outcome = await messageAgent('conv-20260716-1234', 'operator message', 'pan-tell');

    expect(outcome).toMatchObject({ delivered: false, queuedToMail: true });
    expect(outcome).not.toHaveProperty('savedForResume');
  });

  it('reports a failed stopped-agent resume without rotating the session', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'stopped',
      workspace: '/repo',
    });
    mocks.resumeAgent.mockResolvedValue({ success: false, error: 'session not found' });

    await expect(messageAgent('agent-pan-2262', 'review feedback')).resolves.toEqual({
      delivered: false,
      queuedToMail: true,
      savedForResume: true,
      reason: expect.stringContaining('resume failed (session not found)'),
    });
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('delivers through the app-server to a mid-turn codex agent instead of parking it in mail', async () => {
    // Codex adds a message posted during an active turn to that turn as user
    // input, so a running app-server is no reason to queue (2026-11-06).
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'running' });
    mocks.sessionExists.mockReturnValue(Effect.succeed(false));
    const result = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell');

    expect(result.delivered).toBe(true);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'agent-pan-2701',
      'review feedback',
      'messageAgent:pan-tell',
      undefined,
    );
    const pending = readdirSync('/tmp/agent-pan-2701/mail').filter((file) => file.endsWith('.pending.md'));
    expect(pending).toEqual([]);
  });

  it('marks direct codex delivery as backup mail rather than pending mail', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'ready' });
    mocks.sessionExists.mockReturnValue(Effect.succeed(false));

    await messageAgent('agent-pan-2701', 'operator message', 'pan-tell');

    expect(mocks.deliverAgentMessage).toHaveBeenCalledOnce();
    const files = readdirSync('/tmp/agent-pan-2701/mail');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/\.md$/);
    expect(files[0]).not.toContain('.pending.md');
  });

  it('delivers back-to-back messages to an idle app-server agent that has no turn-completed marker', async () => {
    // 2026-11-06: Codex app-server does not run the notify hook at each turn
    // end, so the marker never appeared and every `pan tell` was parked in mail
    // that nothing drains, for hours, while the agent sat idle.
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'ready' });
    mocks.sessionExists.mockReturnValue(Effect.succeed(false));

    const first = await messageAgent('agent-pan-2701', 'first message', 'pan-tell');
    const second = await messageAgent('agent-pan-2701', 'second message', 'pan-tell');

    expect(first.delivered).toBe(true);
    expect(second.delivered).toBe(true);
    expect(first.reason).toBeUndefined();
    expect(second.reason).toBeUndefined();
    expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(2);
    const pending = readdirSync('/tmp/agent-pan-2701/mail').filter((file) => file.endsWith('.pending.md'));
    expect(pending).toEqual([]);
  });

  it('falls back to tmux delivery for a codex agent when the app-server reports closed', async () => {
    // 'closed' is not a live state — the app-server branch must not claim it;
    // the legacy liveness path delivers instead.
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'closed' });

    const outcome = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell');

    expect(outcome.delivered).toBe(true);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'agent-pan-2701',
      'review feedback',
      'messageAgent:pan-tell',
      undefined,
    );
  });

  it('falls back to tmux delivery for a codex agent when the app-server reports error', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'error' });

    const outcome = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell');

    expect(outcome.delivered).toBe(true);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'agent-pan-2701',
      'review feedback',
      'messageAgent:pan-tell',
      undefined,
    );
  });

  it('falls back to tmux delivery for a codex agent when the app-server probe throws', async () => {
    // The default beforeEach rejection (no socket/token on disk) is the exact
    // shape a target with no app-server at all presents — the catch in
    // messageAgent must route it through the legacy liveness path, same as
    // an explicit closed/error state.
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });

    const outcome = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell');

    expect(outcome.delivered).toBe(true);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'agent-pan-2701',
      'review feedback',
      'messageAgent:pan-tell',
      undefined,
    );
  });

  it('resumes a zombie codex agent when the app-server is closed and the tmux runtime is gone', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'closed' });
    mocks.findAgentRuntimePidInSubtree.mockResolvedValue(null);
    mocks.resumeAgent.mockResolvedValue({ success: true, messageDelivered: true });

    const outcome = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell');

    expect(mocks.resumeAgent).toHaveBeenCalledWith('agent-pan-2701', 'review feedback');
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    expect(outcome).toEqual({ delivered: true, queuedToMail: false });
  });

  it('passes the dedup key through the app-server delivery path', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'running' });

    const outcome = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell', { dedupKey: 'key-1' });

    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'agent-pan-2701',
      'review feedback',
      'messageAgent:pan-tell',
      undefined,
      { dedupKey: 'key-1' },
    );
    expect(outcome).toEqual({ delivered: true, queuedToMail: true });
  });

  it('surfaces the delivery failure reason when the app-server rejects the message', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-2701',
      issueId: 'PAN-2701',
      status: 'running',
      workspace: '/repo',
      harness: 'codex',
    });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'running' });
    mocks.deliverAgentMessage.mockResolvedValue({ ok: false, failure: 'transport refused' });

    const outcome = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell');

    expect(outcome).toEqual({ delivered: false, queuedToMail: true, reason: 'transport refused' });
  });

  it('falls back to tmux delivery for a codex conversation when the app-server is closed', async () => {
    mocks.getAgentState.mockReturnValue(undefined);
    mocks.getConversationByName.mockReturnValue({ name: 'conv-20260716-1234', harness: 'codex' });
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'closed' });

    const outcome = await messageAgent('conv-20260716-1234', 'operator message', 'pan-tell');

    expect(outcome).toEqual({ delivered: true, queuedToMail: true, confirmed: false });
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'conv-20260716-1234',
      'operator message',
      'messageAgent:pan-tell',
      undefined,
    );
  });

  it('detects a codex conversation through app-server without agent state', async () => {
    mocks.getAgentState.mockReturnValue(undefined);
    mocks.getCodexAppServerStatus.mockResolvedValue({ state: 'ready' });
    mocks.sessionExists.mockReturnValue(Effect.succeed(false));

    await messageAgent('conv-20260716-1234', 'operator message', 'pan-tell');

    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'conv-20260716-1234',
      'operator message',
      'messageAgent:pan-tell',
      undefined,
    );
    expect(mocks.sessionExists).not.toHaveBeenCalled();
  });

  describe('conversation harness routing (PAN-3879)', () => {
    // Conversations have no agents/<id>/state.json, so messageAgent must
    // resolve the harness from the conversation row. The idle wait is mocked,
    // so no fake timers are needed for these paths.
    // PAN-3849: the liveness oracle reads pane rows as '<pid>\t<dead>' and asks
    // runtime-pid-probe for a runtime pid in the pane subtree; the old
    // hasAgentRuntimeInSubtree seam is no longer on this path.
    function mockLiveConvPane() {
      mocks.getCodexAppServerStatus.mockRejectedValue(new Error('no app-server'));
      mocks.listPaneValues.mockResolvedValue(['4242\t0']);
    }

    it('resolves an opencode conversation harness from the conversation row', async () => {
      mocks.getAgentState.mockReturnValue(undefined);
      mocks.getConversationByName.mockReturnValue({ name: 'conv-20260917-1267', harness: 'opencode' });
      mockLiveConvPane();
      mocks.findAgentRuntimePidInSubtree.mockResolvedValue(4242);

      const outcome = await messageAgent('conv-20260917-1267', 'steer this session', 'pan-tell');

      // The oracle's subtree probe runs against the conversation harness
      // (acp-host lives), not the claude-code fallback.
      expect(mocks.findAgentRuntimePidInSubtree).toHaveBeenCalledWith('4242', 'opencode');
      expect(mocks.resumeAgent).not.toHaveBeenCalled();
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
        'conv-20260917-1267',
        'steer this session',
        'messageAgent:pan-tell',
        undefined,
      );
      expect(outcome).toEqual({ delivered: true, queuedToMail: true, confirmed: false });
    });

    it('skips the zombie resume for an opencode conversation and hands off to delivery', async () => {
      mocks.getAgentState.mockReturnValue(undefined);
      mocks.getConversationByName.mockReturnValue({ name: 'conv-20260917-1267', harness: 'opencode' });
      mockLiveConvPane();
      mocks.findAgentRuntimePidInSubtree.mockResolvedValue(null);

      const outcome = await messageAgent('conv-20260917-1267', 'steer this session', 'pan-tell');

      expect(mocks.resumeAgent).not.toHaveBeenCalled();
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
        'conv-20260917-1267',
        'steer this session',
        'messageAgent:pan-tell',
        undefined,
      );
      expect(outcome.delivered).toBe(true);
    });

    it('skips the zombie resume for a codex conversation (PAN-2546/PAN-2580 class)', async () => {
      mocks.getAgentState.mockReturnValue(undefined);
      mocks.getConversationByName.mockReturnValue({ name: 'conv-20260917-1300', harness: 'codex' });
      mockLiveConvPane();
      mocks.findAgentRuntimePidInSubtree.mockResolvedValue(null);

      const outcome = await messageAgent('conv-20260917-1300', 'steer this session', 'pan-tell');

      expect(mocks.resumeAgent).not.toHaveBeenCalled();
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
        'conv-20260917-1300',
        'steer this session',
        'messageAgent:pan-tell',
        undefined,
      );
      expect(outcome.delivered).toBe(true);
    });

    it('still resumes a claude-code agent whose runtime exited', async () => {
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-2262',
        issueId: 'PAN-2262',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-2262',
      });
      mocks.getCodexAppServerStatus.mockRejectedValue(new Error('no app-server'));
      mocks.listPaneValues.mockResolvedValue(['4242\t0']);
      mocks.findAgentRuntimePidInSubtree.mockResolvedValue(null);
      mocks.resumeAgent.mockResolvedValue({ success: true, messageDelivered: true });

      const outcome = await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

      expect(mocks.getConversationByName).not.toHaveBeenCalled();
      expect(mocks.resumeAgent).toHaveBeenCalledWith('agent-pan-2262', 'review feedback');
      expect(outcome).toEqual({ delivered: true, queuedToMail: false });
    });

    it('fails loudly for a dead claude-code conversation without calling resume', async () => {
      mocks.getAgentState.mockReturnValue(undefined);
      mocks.getConversationByName.mockReturnValue({ name: 'conv-20260917-1400', harness: 'claude-code' });
      mockLiveConvPane();
      mocks.findAgentRuntimePidInSubtree.mockResolvedValue(null);

      await expect(messageAgent('conv-20260917-1400', 'operator message', 'pan-tell'))
        .rejects.toThrow('cannot be resumed by pan tell');
      expect(mocks.resumeAgent).not.toHaveBeenCalled();
      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    });
  });

  describe('confirmed turn for running Claude Code agents (PAN-3846)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-2262',
        issueId: 'PAN-2262',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-2262',
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns delivered+confirmed when the probe matches on the second poll', async () => {
      mocks.probeTranscriptSince
        .mockResolvedValueOnce({ matchedUserRecord: false, realAssistantTurnCount: 0 })
        .mockResolvedValue({ matchedUserRecord: true, realAssistantTurnCount: 0 });

      const promise = messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');
      await vi.advanceTimersByTimeAsync(150);
      await expect(promise).resolves.toEqual({
        delivered: true,
        queuedToMail: true,
        confirmed: true,
        inputTarget: 'main',
      });
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
        'agent-pan-2262',
        'review feedback',
        'messageAgent:pan-tell',
        undefined,
      );
      expect(mocks.probeTranscriptSince).toHaveBeenCalledTimes(2);
      expect(mocks.logAgentLifecycle).toHaveBeenCalledWith(
        'agent-pan-2262',
        expect.stringContaining('messageAgent confirmed turn in session-2262'),
      );
    });

    it('returns delivered:false, confirmed:false when no turn appears in either attempt', async () => {
      mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: false, realAssistantTurnCount: 0 });

      const promise = messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');
      await vi.advanceTimersByTimeAsync(70_000);
      const outcome = await promise;

      expect(outcome.delivered).toBe(false);
      expect(outcome.confirmed).toBe(false);
      expect(outcome.queuedToMail).toBe(true);
      expect(outcome.reason).toContain('no turn appeared in transcript session-2262');
      // Two attempts of the confirming primitive, each with its own window.
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(2);
      expect(mocks.logAgentLifecycle).toHaveBeenCalledWith(
        'agent-pan-2262',
        expect.stringContaining('messageAgent NOT confirmed'),
      );
    });

    it('returns delivered false, confirmed false, and landedInSubagent when the message routed into a subagent (PAN-4247 AC1)', async () => {
      mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: false, realAssistantTurnCount: 0 });
      mocks.probeSidechainsSince.mockResolvedValue({ agentId: 'agent-1', description: 'Investigate flaky test' });

      const promise = messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');
      await vi.advanceTimersByTimeAsync(10);
      const outcome = await promise;

      expect(outcome).toEqual({
        delivered: false,
        queuedToMail: true,
        savedForResume: true,
        confirmed: false,
        landedInSubagent: { agentId: 'agent-1', description: 'Investigate flaky test' },
        reason: 'Claude Code routed the message into running subagent "Investigate flaky test" (agent-1), not the main conversation. Stop or finish that subagent, then resend.',
      });
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
      expect(mocks.logAgentLifecycle).toHaveBeenCalledWith(
        'agent-pan-2262',
        expect.stringContaining('messageAgent landed in subagent agent-1'),
      );
    });
  });
  describe('Claude Code input target (PAN-4268)', () => {
    const claudeAgent = {
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'running',
      workspace: '/repo',
      harness: 'claude-code',
      sessionId: 'session-2262',
    };

    it('refuses, queues plain mail, and pastes nothing when input cannot reach main', async () => {
      mocks.getAgentState.mockReturnValue(claudeAgent);
      const reason = "Could not move keyboard focus into Claude Code's agent selector.";
      mocks.ensureMainInputTarget.mockResolvedValue({ ok: false, reason, inputTarget: { subagent: 'Counter run' } });

      const outcome = await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

      expect(outcome).toEqual({
        delivered: false,
        queuedToMail: true,
        savedForResume: true,
        confirmed: false,
        reason,
        inputTargetRefusal: { reason, inputTarget: { subagent: 'Counter run' } },
      });
      expect(mocks.ensureMainInputTarget).toHaveBeenCalledWith('agent-pan-2262');
      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      const files = readdirSync('/tmp/agent-pan-2262/mail');
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/\.md$/);
      expect(files[0]).not.toMatch(/\.(pending|delivered)\.md$/);
    });

    it('reports the subagent it switched away from on a confirmed delivery', async () => {
      mocks.getAgentState.mockReturnValue(claudeAgent);
      mocks.ensureMainInputTarget.mockResolvedValue({ ok: true, check: 'switched', switchedFromSubagent: 'Counter run' });
      mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: true, realAssistantTurnCount: 0 });

      const outcome = await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

      expect(outcome).toMatchObject({ delivered: true, confirmed: true, inputTarget: 'main', switchedFromSubagent: 'Counter run' });
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
    });

    it('never runs the check for a codex target', async () => {
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-2701',
        issueId: 'PAN-2701',
        status: 'running',
        workspace: '/repo',
        harness: 'codex',
      });

      const outcome = await messageAgent('agent-pan-2701', 'review feedback', 'pan-tell');

      expect(mocks.ensureMainInputTarget).not.toHaveBeenCalled();
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
      expect(outcome).not.toHaveProperty('inputTarget');
    });
  });
  describe('PAN-6360 trigger 2 (agent-message delivery)', () => {
    const before = {
      id: 'agent-pan-2262',
      issueId: 'PAN-2262',
      status: 'running',
      workspace: '/repo',
      harness: 'claude-code',
      sessionId: 'session-2262',
      deliveryMethod: 'supervisor',
    };

    it('moves a live stranded agent first, then delivers to it with the state the move rewrote', async () => {
      const order: string[] = [];
      // The resume moved the agent off the supervisor transport.
      mocks.getAgentState.mockReturnValueOnce(before).mockReturnValue({ ...before, deliveryMethod: 'tmux' });
      mocks.ensureOnCurrentClaudeAccount.mockImplementation(async () => {
        order.push('move');
        return { outcome: 'moved' };
      });
      mocks.deliverAgentMessage.mockImplementation(async () => {
        order.push('deliver');
        return { ok: true };
      });

      await expect(messageAgent('agent-pan-2262', 'review feedback', 'pan-tell', { dedupKey: 'k-1' })).resolves.toMatchObject({ delivered: true });

      expect(mocks.ensureOnCurrentClaudeAccount).toHaveBeenCalledWith('agent-pan-2262', 'message');
      expect(order).toEqual(['move', 'deliver']);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith('agent-pan-2262', 'review feedback', 'messageAgent:pan-tell', 'tmux', { dedupKey: 'k-1' });
    });

    it('a failed move delivers nothing and keeps the message in mail', async () => {
      mocks.getAgentState.mockReturnValue(before);
      mocks.ensureOnCurrentClaudeAccount.mockResolvedValue({ outcome: 'failed', error: 'Resume failed' });

      await expect(messageAgent('agent-pan-2262', 'review feedback', 'pan-tell')).resolves.toEqual({
        delivered: false,
        queuedToMail: true,
        savedForResume: true,
        reason: 'Could not move agent-pan-2262 to the current Claude account: Resume failed',
      });

      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      expect(readdirSync('/tmp/agent-pan-2262/mail').length).toBe(1);
    });

    it('never checks a paused agent (it is queued, not restarted)', async () => {
      mocks.getAgentState.mockReturnValue({ ...before, paused: true });

      await messageAgent('agent-pan-2262', 'review feedback', 'pan-tell');

      expect(mocks.ensureOnCurrentClaudeAccount).not.toHaveBeenCalled();
    });
  });
});
