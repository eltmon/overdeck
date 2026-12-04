/**
 * PAN-5845 WI-2: operatorStopAgentProgram — the operator stop door with a
 * choice about the issue's Docker stack. `stopDocker: false` (Release session)
 * must never touch the stack; the program resolves the backend close result.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, appendFile: vi.fn(async () => undefined), mkdir: vi.fn(async () => undefined) };
});

vi.mock('../../../../lib/agents.js', () => ({
  getAgentState: vi.fn(),
  getAgentStateProgram: vi.fn(),
  stopAgent: vi.fn(),
  stopAgentProgram: vi.fn(),
}));

vi.mock('../../../../lib/workspace-manager.js', () => ({
  stopWorkspaceDocker: vi.fn(async () => ({ containersFound: true, steps: ['stopped'] })),
}));

vi.mock('../../services/agent-projection.js', () => ({
  saveAgentStateAndEmitEventProgram: vi.fn(() => Effect.void),
}));

vi.mock('../../../../lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
}));

vi.mock('../../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => ({ projectPath: '/projects/demo' })),
}));

vi.mock('../../../../lib/lifecycle/archive-planning.js', () => ({
  findWorkspacePath: vi.fn(() => '/projects/demo/workspaces/feature-pan-1'),
}));

vi.mock('../../../../lib/agents/liveness.js', () => ({
  isAlive: vi.fn(async () => ({ alive: false })),
}));

import { operatorStopAgentProgram } from '../agents/lifecycle-stop.js';
import { getAgentState, stopAgent } from '../../../../lib/agents.js';
import { stopWorkspaceDocker } from '../../../../lib/workspace-manager.js';
import type { CloseAgentPaneResult } from '../../../../lib/terminal-backends/launch.js';

const mockGetAgentState = vi.mocked(getAgentState);
const mockStopAgent = vi.mocked(stopAgent);
const mockStopWorkspaceDocker = vi.mocked(stopWorkspaceDocker);

function run(stopDocker: boolean): Promise<CloseAgentPaneResult> {
  const program = operatorStopAgentProgram('agent-pan-1', { lifecycleEvent: 'agent.stop_requested', stopDocker });
  return Effect.runPromise(program as unknown as Effect.Effect<CloseAgentPaneResult>);
}

describe('operatorStopAgentProgram', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAgentState.mockReturnValue({ issueId: 'PAN-1', role: 'review' } as any);
    mockStopAgent.mockReturnValue(Effect.succeed({ outcome: 'closed' }) as any);
  });

  it('stopDocker: false stops the agent and never stops the Docker stack', async () => {
    await run(false);
    expect(mockStopAgent).toHaveBeenCalledWith('agent-pan-1', 'operator');
    expect(mockStopWorkspaceDocker).not.toHaveBeenCalled();
  });

  it('stopDocker: true stops the issue workspace Docker stack once', async () => {
    await run(true);
    expect(mockStopWorkspaceDocker).toHaveBeenCalledTimes(1);
    expect(mockStopWorkspaceDocker).toHaveBeenCalledWith('/projects/demo/workspaces/feature-pan-1', 'pan-1');
  });

  it('stopDocker: true keeps the workspace volumes: Stop never asks for a wipe (PAN-5956)', async () => {
    await run(true);
    const [, , options] = mockStopWorkspaceDocker.mock.calls[0] as unknown[];
    expect((options as { wipeVolumes?: boolean } | undefined)?.wipeVolumes).not.toBe(true);
  });

  it('resolves the close result stopAgent resolved, unchanged', async () => {
    mockStopAgent.mockReturnValue(Effect.succeed({ outcome: 'failed', reason: 'x' }) as any);
    await expect(run(false)).resolves.toEqual({ outcome: 'failed', reason: 'x' });
  });
});
