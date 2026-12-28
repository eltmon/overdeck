import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const agentMocks = vi.hoisted(() => ({
  messageAgent: vi.fn(
    async (): Promise<{
      delivered: boolean;
      queuedToMail: boolean;
      reason?: string;
      confirmed?: boolean;
      landedInSubagent?: { agentId: string; description: string };
      inputTarget?: 'main';
      switchedFromSubagent?: string;
      inputTargetRefusal?: { reason: string; inputTarget: 'main' | { subagent: string } | 'unknown' };
    }> =>
      ({ delivered: true, queuedToMail: false }),
  ),
}));

const conversationMocks = vi.hoisted(() => ({ getConversationByAgentId: vi.fn((): { laneRole: string | null } | null => null) }));
vi.mock('../../../lib/overdeck/conversations.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getConversationByAgentId: conversationMocks.getConversationByAgentId,
}));

const remoteMocks = vi.hoisted(() => ({
  loadRemoteAgentState: vi.fn(() => null),
  sendToRemoteAgent: vi.fn(async () => {}),
}));

// Keep a focused resolver implementation for the PAN-1749/PAN-1820 regressions:
// singleton IDs and known prefixes must not get a naive `agent-` prefix, and
// issue IDs can resolve to non-work agents when that is the registered run.
// PAN-4465: tellCommand now routes through the shared agent-target resolver,
// which calls isQualifiedAgentId directly (not just through resolveAgentTarget).
const isQualifiedAgentIdForTest = (id: string): boolean => {
  const lower = id.toLowerCase();
  return (
    lower === 'flywheel-orchestrator' ||
    lower.startsWith('agent-') ||
    lower.startsWith('planning-') ||
    lower.startsWith('conv-') ||
    lower.startsWith('strike-') ||
    lower.startsWith('inspect-')
  );
};

vi.mock('../../../lib/agents.js', () => ({
  isQualifiedAgentId: isQualifiedAgentIdForTest,
  resolveAgentTarget: (id: string) => {
    const lower = id.toLowerCase();
    if (lower === 'pan-1820') return 'strike-pan-1820';
    if (isQualifiedAgentIdForTest(lower)) return lower;
    return `agent-${lower}`;
  },
  getAgentState: (id: string) => ({ id, issueId: 'PAN-123' }),
  messageAgent: agentMocks.messageAgent,
}));

vi.mock('../../../lib/work-agent-lifecycle.js', () => ({
  issueOwesRework: vi.fn(async () => false),
}));

// W4 (PAN-3846): tellCommand now ends through exitCli on success and failure —
// intercept it so process.exit never fires inside the test runner.
vi.mock('../../exit.js', () => ({
  exitCli: vi.fn(async (_code: number) => undefined as never),
}));

const decisionMocks = vi.hoisted(() => ({
  closeOpenDecisionOnOperatorMessage: vi.fn(() => false),
}));

vi.mock('../../../lib/cloister/operator-decision.js', () => ({
  closeOpenDecisionOnOperatorMessage: decisionMocks.closeOpenDecisionOnOperatorMessage,
}));

vi.mock('../../../lib/remote/index.js', () => ({
  loadRemoteAgentState: remoteMocks.loadRemoteAgentState,
  sendToRemoteAgent: remoteMocks.sendToRemoteAgent,
}));

describe('tellCommand agent ID resolution (PAN-1749)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
    remoteMocks.loadRemoteAgentState.mockReturnValue(null);
  });

  it('does not prefix the flywheel-orchestrator singleton ID', async () => {
    const { tellCommand } = await import('../tell.js');
    await tellCommand('flywheel-orchestrator', 'strike PAN-1: parking — need operator decision');
    expect(agentMocks.messageAgent).toHaveBeenCalledWith(
      'flywheel-orchestrator',
      'strike PAN-1: parking — need operator decision',
      'pan-tell',
      { owesRework: false },
    );
  });

  it('prefixes bare issue IDs with agent-', async () => {
    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'hello');
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-123', 'hello', 'pan-tell', { owesRework: false });
  });

  it('PAN-4650: passes --message-id as the delivery idempotency key', async () => {
    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'hello', { messageId: 'm1' });
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-123', 'hello', 'pan-tell', { owesRework: false, dedupKey: 'm1' });
  });

  it('can resolve an issue ID to its registered strike agent', async () => {
    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-1820', 'hello strike');
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('strike-pan-1820', 'hello strike', 'pan-tell', { owesRework: false });
  });

  it('preserves known agent prefixes like planning-', async () => {
    const { tellCommand } = await import('../tell.js');
    await tellCommand('planning-pan-123', 'hello');
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('planning-pan-123', 'hello', 'pan-tell', { owesRework: false });
  });
});

describe('tellCommand outcome reporting (PAN-3736)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remoteMocks.loadRemoteAgentState.mockReturnValue(null);
  });

  it('prints the busy-agent reason with the mail file path', async () => {
    const mailPath = '/home/user/.overdeck/agents/agent-pan-123/mail/2026-08-14T10-00-00-000Z.pending.md';
    const reason = `agent is alive and mid-turn; message queued to its mail file (${mailPath})`;
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: true, reason });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'peer ping');

    const printed = logSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(printed).toContain('agent is alive and mid-turn');
    expect(printed).toContain(mailPath);
    logSpy.mockRestore();
  });

  it('prints no extra line when the delivery door had nothing to explain', async () => {
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'peer ping');

    expect(logSpy).toHaveBeenCalledTimes(2);
    logSpy.mockRestore();
  });
});

describe('tellCommand subagent-landing outcome (PAN-4247)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remoteMocks.loadRemoteAgentState.mockReturnValue(null);
  });

  it('prints the subagent name and exits 1 instead of confirming delivery (AC2/AC3)', async () => {
    agentMocks.messageAgent.mockResolvedValue({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      landedInSubagent: { agentId: 'agent-1', description: 'Investigate flaky test' },
      reason: 'Claude Code routed the message into running subagent "Investigate flaky test" (agent-1), not the main conversation. Stop or finish that subagent, then resend.',
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { exitCli } = await import('../../exit.js');

    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'please pause and check the logs');

    const printed = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(printed).toContain('agent-pan-123');
    expect(printed).toContain('Investigate flaky test');
    expect(printed).toContain('agent-1');
    expect(printed).not.toContain('turn confirmed');
    expect(exitCli).toHaveBeenCalledWith(1);
    errorSpy.mockRestore();
  });
});

describe('tellCommand main-agent input target (PAN-4268)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remoteMocks.loadRemoteAgentState.mockReturnValue(null);
  });

  it('prints the refusal and exits 1 when input could not be moved to the main agent', async () => {
    const reason = "Could not move keyboard focus into Claude Code's agent selector.";
    agentMocks.messageAgent.mockResolvedValue({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      reason,
      inputTargetRefusal: { reason, inputTarget: { subagent: 'Counter run' } },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { exitCli } = await import('../../exit.js');

    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'please continue');

    const printed = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(printed).toContain('could not be moved to the main agent');
    expect(printed).toContain(reason);
    expect(printed).not.toContain('turn confirmed');
    expect(exitCli).toHaveBeenCalledWith(1);
    errorSpy.mockRestore();
  });

  it("names the main agent on a confirmed delivery", async () => {
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: true, confirmed: true, inputTarget: 'main' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { exitCli } = await import('../../exit.js');

    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'please continue');

    const printed = logSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(printed).toContain("agent-pan-123's main agent (turn confirmed)");
    expect(exitCli).toHaveBeenCalledWith(0);
    logSpy.mockRestore();
  });

  it('names the subagent it switched away from', async () => {
    agentMocks.messageAgent.mockResolvedValue({
      delivered: true,
      queuedToMail: true,
      confirmed: true,
      inputTarget: 'main',
      switchedFromSubagent: 'Counter run',
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'please continue');

    const printed = logSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(printed).toContain('Switched Claude Code\'s input from subagent "Counter run"');
    logSpy.mockRestore();
  });
});

describe('tellCommand --steer (PAN-4292)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: true, confirmed: true });
    remoteMocks.loadRemoteAgentState.mockReturnValue(null);
  });

  it('passes steer: true to messageAgent and reports the steer', async () => {
    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'change course', { steer: true });

    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-123', 'change course', 'pan-tell', {
      owesRework: false,
      steer: true,
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Message steered into agent-pan-123's running turn"));
  });

  it('passes no steer option without the flag', async () => {
    const { tellCommand } = await import('../tell.js');
    await tellCommand('PAN-123', 'queue this');

    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-123', 'queue this', 'pan-tell', { owesRework: false });
  });

  it('refuses --steer for a remote agent with exit 1 and nothing sent', async () => {
    const { exitCli } = await import('../../exit.js');
    remoteMocks.loadRemoteAgentState.mockReturnValue({ location: 'remote', vmName: 'fly-vm-1' } as never);
    const { tellCommand } = await import('../tell.js');

    await tellCommand('PAN-123', 'change course', { steer: true });

    expect(remoteMocks.sendToRemoteAgent).not.toHaveBeenCalled();
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
    expect(exitCli).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--steer is not supported for remote agents'));
  });

  it('does not claim a steer when the message went out as a normal submit', async () => {
    agentMocks.messageAgent.mockResolvedValue({
      delivered: true,
      queuedToMail: true,
      confirmed: true,
      reason: 'supervisor predates steer; delivered as a normal submit',
    });
    const { tellCommand } = await import('../tell.js');

    await tellCommand('PAN-123', 'change course', { steer: true });

    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('steered into'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Message delivered to agent-pan-123'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('supervisor predates steer'));
  });

  it('exits 1 with the reason when messageAgent refuses the steer', async () => {
    const { exitCli } = await import('../../exit.js');
    agentMocks.messageAgent.mockResolvedValue({
      delivered: false,
      queuedToMail: false,
      reason: 'steer is supported for Claude Code only; agent-pan-123 runs Codex. Send it without steer to deliver a normal message.',
    });
    const { tellCommand } = await import('../tell.js');

    await tellCommand('PAN-123', 'change course', { steer: true });

    expect(exitCli).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('runs Codex'));
  });
});

describe('tellCommand from the Flywheel conversation (PAN-6286)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([['a work agent', 'agent-pan-7'], ['another conversation', 'conv-20261222-1']])('delivers to %s', async (_who, target) => {
    vi.clearAllMocks();
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-flywheel');
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { tellCommand } = await import('../tell.js');
    const { exitCli } = await import('../../exit.js');

    await tellCommand(target, 'status?');

    expect(agentMocks.messageAgent).toHaveBeenCalledWith(target, 'status?', 'pan-tell', { owesRework: false });
    expect(exitCli).toHaveBeenCalledWith(0);
    log.mockRestore();
  });
});

describe('tellCommand closes an open operator decision (PAN-4383)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remoteMocks.loadRemoteAgentState.mockReturnValue(null);
    decisionMocks.closeOpenDecisionOnOperatorMessage.mockReturnValue(false);
    // An operator shell: no agent id, and none of the variables a harness sets (PAN-7670).
    for (const name of ['OVERDECK_AGENT_ID', 'CLAUDECODE', 'OVERDECK_LAUNCH_ID', 'OVERDECK_SESSION_TYPE']) vi.stubEnv(name, undefined);
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['the asking agent', 'agent-pan-7', null, false],
    ['another agent', 'agent-pan-7-review', null, false],
    ['a lane conversation', 'conv-lane', { laneRole: 'critic' }, false],
    ['a conversation with no row', 'conv-gone', null, false],
    ['an operator conversation', 'conv-mine', { laneRole: null }, true],
    ['the Flywheel conversation', 'conv-flywheel', { laneRole: null }, true],
  ])('PAN-6286: a delivered tell from %s answers the decision only with the operator credential', async (_who, id, row, closes) => {
    vi.stubEnv('OVERDECK_AGENT_ID', id);
    conversationMocks.getConversationByAgentId.mockReturnValue(row);
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { tellCommand } = await import('../tell.js');

    await tellCommand('agent-pan-7', 'Yes, rotate it');

    expect(agentMocks.messageAgent).toHaveBeenCalledTimes(1);
    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).toHaveBeenCalledTimes(closes ? 1 : 0);
    log.mockRestore();
  });

  it('closes the decision with pan-tell after a delivered message', async () => {
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
    decisionMocks.closeOpenDecisionOnOperatorMessage.mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { tellCommand } = await import('../tell.js');

    await tellCommand('PAN-7', 'Yes, rotate it');

    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).toHaveBeenCalledWith('agent-pan-7', 'Yes, rotate it', 'pan-tell');
    expect(log.mock.calls.map(([line]) => String(line)).join('\n')).toContain('Closed the open operator decision for agent-pan-7.');
    log.mockRestore();
  });

  it('PAN-6286: still reports a delivered message when the sender lookup fails', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-mine');
    conversationMocks.getConversationByAgentId.mockImplementationOnce(() => { throw new Error('database is locked'); });
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { tellCommand } = await import('../tell.js');
    const { exitCli } = await import('../../exit.js');

    await tellCommand('agent-pan-7', 'go on');

    expect(exitCli).toHaveBeenCalledWith(0);
    expect(exitCli).not.toHaveBeenCalledWith(1);
    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('does not close the decision when the message was not delivered', async () => {
    agentMocks.messageAgent.mockResolvedValue({ delivered: false, queuedToMail: true, reason: 'busy' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { tellCommand } = await import('../tell.js');

    await tellCommand('PAN-7', 'Yes, rotate it');

    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
