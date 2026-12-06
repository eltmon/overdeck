import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  getAgentRuntimeStateSync: vi.fn(),
  getLatestSessionId: vi.fn(),
  hasCompletionMarkerForAgent: vi.fn(),
  claudeSessionTranscriptExists: vi.fn(),
  getPrFacts: vi.fn(),
  sessionExistsSync: vi.fn(),
  isAlive: vi.fn(),
}));

vi.mock('../../../src/lib/agents.js', async () => {
  const { Effect } = await import('effect');
  return {
    getAgentState: mocks.getAgentState,
    getLatestSessionId: mocks.getLatestSessionId,
    getAgentRuntimeState: () => Effect.succeed(mocks.getAgentRuntimeStateSync()),
    normalizeAgentId: (id: string) => id,
  };
});

// PAN-3926: the classifier asks the backend-aware oracle; never probe the
// host's real terminal backend from a unit test.
vi.mock('../../../src/lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agents/liveness.js')>()),
  isAlive: mocks.isAlive,
}));

vi.mock('../../../src/lib/agents/supervisor-channels.js', () => ({
  hasCompletionMarkerForAgent: mocks.hasCompletionMarkerForAgent,
}));

vi.mock('../../../src/lib/runtimes/storage/claude-code.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/runtimes/storage/claude-code.js')>()),
  claudeSessionTranscriptExists: mocks.claudeSessionTranscriptExists,
}));

// PAN-3917: owed rework is the PR's `CHANGES_REQUESTED`, not a status row.
vi.mock('../../../src/lib/cloister/pr-facts.js', () => ({
  getPrFacts: mocks.getPrFacts,
}));

vi.mock('../../../src/lib/tmux.js', () => ({
  sessionExistsSync: mocks.sessionExistsSync,
  sessionExists: vi.fn(),
}));

import { assertCanResumeSession, getWorkAgentLifecycleState, issueOwesRework } from '../../../src/lib/work-agent-lifecycle.js';

describe('issueOwesRework', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is true when the PR has changes requested', async () => {
    mocks.getPrFacts.mockResolvedValue({ changesRequested: true });
    await expect(issueOwesRework('PAN-3846')).resolves.toBe(true);
  });

  it('is false for an approved PR, a forge error, and no issue id', async () => {
    mocks.getPrFacts.mockResolvedValue({ changesRequested: false });
    await expect(issueOwesRework('PAN-3846')).resolves.toBe(false);
    mocks.getPrFacts.mockRejectedValue(new Error('gh exploded'));
    await expect(issueOwesRework('PAN-3846')).resolves.toBe(false);
    await expect(issueOwesRework(undefined)).resolves.toBe(false);
  });
});

describe('getWorkAgentLifecycleState after handoff (PAN-3334)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-3846',
      issueId: 'PAN-3846',
      workspace: '/tmp',
      harness: 'claude-code',
      model: 'claude-sonnet-5',
      status: 'stopped',
    });
    mocks.getAgentRuntimeStateSync.mockReturnValue(null);
    mocks.getLatestSessionId.mockReturnValue('session-3846');
    mocks.sessionExistsSync.mockReturnValue(false);
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
    mocks.getPrFacts.mockResolvedValue({ changesRequested: false });
    mocks.claudeSessionTranscriptExists.mockReturnValue(true);
    mocks.hasCompletionMarkerForAgent.mockReturnValue(true);
  });

  it('reports the handed-off agent as warm-resumable when its PR owes no rework (supersedes PAN-3334)', async () => {
    const state = await getWorkAgentLifecycleState('agent-pan-3846');

    expect(state.handedOff).toBe(true);
    expect(state.canResumeSession).toBe(true);
    expect(state.recommendedAction).toBe('resume');
    expect(state.reason).toContain('handed off');
    expect(mocks.getPrFacts).toHaveBeenCalledWith('PAN-3846');
  });

  it('leaves a non-handed-off stopped agent resumable', async () => {
    mocks.hasCompletionMarkerForAgent.mockReturnValue(false);

    const state = await getWorkAgentLifecycleState('agent-pan-3846');

    expect(state.handedOff).toBe(false);
    expect(state.canResumeSession).toBe(true);
  });
});

describe('assertCanResumeSession with no session to resume (PAN-6068)', () => {
  const stuckLaunch = {
    id: 'agent-pan-5986',
    issueId: 'PAN-5986',
    workspace: '/tmp',
    harness: 'claude-code',
    role: 'work',
    model: 'claude-opus-5-5',
    status: 'starting',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAgentState.mockReturnValue(stuckLaunch);
    mocks.getAgentRuntimeStateSync.mockReturnValue(null);
    // The launcher pinned a session id, but the harness never wrote its transcript.
    mocks.getLatestSessionId.mockReturnValue('d326160e-1369-4dd2-8b80-ca460f20eed0');
    mocks.claudeSessionTranscriptExists.mockReturnValue(false);
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
    mocks.hasCompletionMarkerForAgent.mockReturnValue(false);
    mocks.getPrFacts.mockResolvedValue({ changesRequested: false });
  });

  it('refuses a launch stuck at starting with the reason and the pan start command', async () => {
    const error = await assertCanResumeSession('agent-pan-5986').catch((err: unknown) => err as Error);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "Agent agent-pan-5986 has no harness session to resume (status=starting, no live pane, and its saved session wrote no transcript). Run 'pan start PAN-5986' to launch it fresh.",
    );
  });

  it('names pan start after the launch was settled as stopped', async () => {
    mocks.getAgentState.mockReturnValue({ ...stuckLaunch, status: 'stopped' });

    const error = await assertCanResumeSession('agent-pan-5986').catch((err: unknown) => err as Error);

    expect(error.message).toContain('jsonl-missing');
    expect(error.message).toContain("Run 'pan start PAN-5986' to launch it fresh.");
  });

  it('names pan plan for a planning agent', async () => {
    mocks.getAgentState.mockReturnValue({ ...stuckLaunch, id: 'planning-botstogether-1', issueId: 'BOTSTOGETHER-1', role: 'plan' });

    const error = await assertCanResumeSession('planning-botstogether-1').catch((err: unknown) => err as Error);

    expect(error.message).toContain("Run 'pan plan BOTSTOGETHER-1' to launch it fresh.");
  });

  it('names no fresh-launch command while the launch still has a live pane', async () => {
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });

    const error = await assertCanResumeSession('agent-pan-5986').catch((err: unknown) => err as Error);

    expect(error.message).toContain('its pane is still live');
    expect(error.message).not.toContain('pan start');
  });
});
