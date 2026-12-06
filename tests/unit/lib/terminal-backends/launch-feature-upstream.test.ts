import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { repairUpstreams } = vi.hoisted(() => ({
  repairUpstreams: vi.fn(),
}));

vi.mock('../../../../src/lib/workspaces/feature-branch-upstream.js', () => ({
  repairWorkspaceFeatureBranchUpstreams: repairUpstreams,
}));

import { launchAgentPane } from '../../../../src/lib/terminal-backends/launch.js';
import type {
  AgentPaneRef,
  StartAgentSpec,
  TerminalBackend,
  WorkspaceRef,
} from '../../../../src/lib/terminal-backends/types.js';

function fakeBackend(startAgent = vi.fn()) {
  const workspace: WorkspaceRef = {
    backend: 'herdr',
    workspaceId: 'workspace-1',
    issueId: 'PAN-1',
    cwd: '/workspace',
  };
  const pane: AgentPaneRef = {
    backend: 'herdr',
    workspaceId: 'workspace-1',
    paneId: 'pane-1',
    terminalId: 'terminal-1',
    agentName: 'agent-pan-1',
  };
  const backend = {
    name: 'herdr',
    workspaceFor: vi.fn(() => Effect.succeed(workspace)),
    startAgent: (ref: WorkspaceRef, spec: StartAgentSpec) => {
      startAgent(ref, spec);
      return Effect.succeed(pane);
    },
  } as unknown as TerminalBackend;
  return { backend, startAgent };
}

function request(issueId?: string) {
  return {
    ...(issueId ? { issueId } : {}),
    cwd: '/workspace',
    agentId: issueId ? 'agent-pan-1' : 'conv-chat',
    argv: ['bash', 'launcher.sh'],
    env: {},
    tokens: issueId
      ? { issue: issueId, role: 'work' as const, harness: 'codex', model: 'm' }
      : { role: 'conversation' as const, harness: 'codex', model: 'm' },
    cpuClass: 'interactive' as const,
  };
}

describe('launchAgentPane feature upstream repair', () => {
  beforeEach(() => {
    repairUpstreams.mockReset();
    repairUpstreams.mockResolvedValue(undefined);
  });

  it('repairs an issue workspace before startAgent', async () => {
    const order: string[] = [];
    repairUpstreams.mockImplementation(async () => { order.push('repair'); });
    const fake = fakeBackend(vi.fn(() => { order.push('start'); }));

    await launchAgentPane(request('PAN-1'), fake.backend);

    expect(repairUpstreams).toHaveBeenCalledWith('PAN-1', '/workspace');
    expect(order).toEqual(['repair', 'start']);
  });

  it('does not inspect Git config for a conversation launch', async () => {
    const fake = fakeBackend();

    await launchAgentPane(request(), fake.backend);

    expect(repairUpstreams).not.toHaveBeenCalled();
    expect(fake.startAgent).toHaveBeenCalledOnce();
  });

  it('rejects before startAgent when a confirmed feature branch cannot be repaired', async () => {
    repairUpstreams.mockRejectedValue(new Error('Failed to repair feature upstream for api (/workspace/api)'));
    const fake = fakeBackend();

    await expect(launchAgentPane(request('PAN-1'), fake.backend)).rejects.toThrow(
      'Failed to repair feature upstream for api (/workspace/api)',
    );
    expect(fake.startAgent).not.toHaveBeenCalled();
  });
});
