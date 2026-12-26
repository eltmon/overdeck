import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// PAN-2421: a large module. Loaded here, it takes none of the first test's 5 s.
import '../../../../src/cli/commands/pause.js';

const agentMocks = vi.hoisted(() => ({
  resolveAgentTarget: vi.fn(),
  getAgentState: vi.fn(),
  setAgentPaused: vi.fn(),
  stopAgent: vi.fn(),
  // PAN-3917: agents/slot-reconcile.ts (listSlotAgents) is gone; pause.ts
  // inlines the swarm-slot pattern match over listAgentStates instead.
  listAgentStates: vi.fn((): Array<{ id: string }> => []),
}));

const tmuxMocks = vi.hoisted(() => ({
  sessionExistsSync: vi.fn(() => false),
  listSessionNamesSync: vi.fn((): string[] => []),
}));

const interventionMocks = vi.hoisted(() => ({
  appendOperatorInterventionEvent: vi.fn(async () => {}),
}));

vi.mock('../../../../src/lib/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/agents.js')>();
  return { ...actual, ...agentMocks };
});

// PAN-3947: pan kill/pause probe liveness through the terminal backend;
// the fake mirrors the tmux session mock so each case sets liveness once.
vi.mock('../../../../src/lib/terminal-backends/launch.js', () => ({
  agentPaneExists: vi.fn(async (id: string) => (tmuxMocks.sessionExistsSync as (name: string) => boolean)(id)),
}));

vi.mock('../../../../src/lib/tmux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/tmux.js')>();
  return {
    ...actual,
    sessionExistsSync: tmuxMocks.sessionExistsSync,
    listSessionNamesSync: tmuxMocks.listSessionNamesSync,
  };
});

vi.mock('../../../../src/lib/operator-interventions.js', () => ({
  appendOperatorInterventionEvent: interventionMocks.appendOperatorInterventionEvent,
}));

beforeEach(() => {
  agentMocks.setAgentPaused.mockReturnValue(Effect.succeed(null));
  vi.clearAllMocks();
  agentMocks.stopAgent.mockReturnValue(Effect.void);
  tmuxMocks.sessionExistsSync.mockReturnValue(false);
  tmuxMocks.listSessionNamesSync.mockReturnValue([]);
  agentMocks.listAgentStates.mockReturnValue([]);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

function stderrText(): string {
  return vi.mocked(console.error).mock.calls.map(call => call.join(' ')).join('\n');
}

describe('pan pause on a swarm issue (PAN-2214)', () => {
  it('exits non-zero and names pan swarm stop and pan swarm freeze when slot agents exist', async () => {
    agentMocks.resolveAgentTarget.mockReturnValue('agent-pan-1791');
    agentMocks.getAgentState.mockReturnValue(null);
    agentMocks.listAgentStates.mockReturnValue([
      { id: 'agent-pan-1791-slot-1' },
      { id: 'agent-pan-1791-slot-2' },
    ]);

    const { pauseCommand } = await import('../../../../src/cli/commands/pause.js');
    await expect(pauseCommand('PAN-1791', {})).rejects.toThrow('process.exit:1');

    const stderr = stderrText();
    expect(stderr).toContain('pan swarm stop PAN-1791');
    expect(stderr).toContain('pan swarm freeze PAN-1791');
    expect(stderr).toContain('swarm of 2 slot agent(s)');
    expect(stderr).toContain('no single agent');
    expect(agentMocks.setAgentPaused).not.toHaveBeenCalled();
    expect(agentMocks.stopAgent).not.toHaveBeenCalled();
  });

  it('detects slot agents from live tmux sessions when the registry has no rows', async () => {
    agentMocks.resolveAgentTarget.mockReturnValue('agent-pan-1791');
    agentMocks.getAgentState.mockReturnValue(null);
    tmuxMocks.listSessionNamesSync.mockReturnValue(['agent-pan-1791-slot-3', 'agent-pan-9999-slot-1']);

    const { pauseCommand } = await import('../../../../src/cli/commands/pause.js');
    await expect(pauseCommand('PAN-1791', {})).rejects.toThrow('process.exit:1');

    const stderr = stderrText();
    expect(stderr).toContain('swarm of 1 slot agent(s)');
    expect(stderr).toContain('pan swarm stop PAN-1791');
  });

  it('keeps the plain not-found error for a non-swarm issue with no agent', async () => {
    agentMocks.resolveAgentTarget.mockReturnValue('agent-pan-9');
    agentMocks.getAgentState.mockReturnValue(null);

    const { pauseCommand } = await import('../../../../src/cli/commands/pause.js');
    await expect(pauseCommand('PAN-9', {})).rejects.toThrow('process.exit:1');

    const stderr = stderrText();
    expect(stderr).toContain('Agent agent-pan-9 not found.');
    expect(stderr).not.toContain('pan swarm stop');
  });
});

describe('pan pause single-agent regression (PAN-2214)', () => {
  it('pauses and stops a running agent exactly as before', async () => {
    agentMocks.resolveAgentTarget.mockReturnValue('agent-pan-1723');
    agentMocks.getAgentState.mockReturnValue({ issueId: 'PAN-1723', status: 'running' });
    tmuxMocks.sessionExistsSync.mockReturnValue(true);

    const { pauseCommand } = await import('../../../../src/cli/commands/pause.js');
    await pauseCommand('PAN-1723', { reason: 'ram' });

    expect(agentMocks.setAgentPaused).toHaveBeenCalledWith('agent-pan-1723', 'ram', true, true);
    expect(agentMocks.stopAgent).toHaveBeenCalledWith('agent-pan-1723', 'operator');
    expect(interventionMocks.appendOperatorInterventionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: 'PAN-1723', kind: 'pause' }),
    );
    expect(process.exit).not.toHaveBeenCalled();
  });
});
