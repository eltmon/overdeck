import { describe, expect, it } from 'vitest';
import type { BackendPane } from '@overdeck/contracts';

import {
  buildHeldResources,
  type HeldInput,
  markPaidOwnersLive,
} from '../../../../src/dashboard/server/routes/resources/held-by-issue.js';
import type { PaidMachine } from '../../../../src/dashboard/server/routes/resources/paid-resources.js';
import type { ResourceStack } from '../../../../src/dashboard/server/routes/resources/stacks.js';

/**
 * PAN-5840 WI-2: buildHeldResources groups every pane once — an issue row's
 * live agents, Conversations, Finished, or terminal panes with no agent.
 */

function pane(overrides: Partial<BackendPane> & { id: string }): BackendPane {
  return { harness: 'claude-code', model: 'claude-opus-5', state: 'idle', ...overrides };
}

function input(overrides: Partial<HeldInput>): HeldInput {
  return {
    panes: [],
    memoryByPaneId: new Map(),
    stacks: [],
    paidMachines: [],
    remoteAgents: [],
    issueTitle: () => null,
    conversationFor: () => null,
    closedIssueIds: new Set(),
    ...overrides,
  };
}

function paidMachine(overrides: Partial<PaidMachine> & { id: string }): PaidMachine {
  return {
    provider: 'fly-machine',
    name: `machine-${overrides.id}`,
    appName: 'pan-workspaces',
    state: 'started',
    size: 'shared-cpu-2x',
    memoryMb: 2048,
    region: 'iad',
    createdAt: null,
    owner: { kind: 'issue', id: 'PAN-1' },
    remoteAgentLive: false,
    ownerHasLiveAgent: false,
    usdPerHour: null,
    usdMonthToDate: null,
    ...overrides,
  };
}

function stack(issueId: string, statuses: string[]): ResourceStack {
  return {
    id: issueId,
    issueId,
    issueTitle: issueId,
    composeProject: `feature-${issueId.toLowerCase()}`,
    serviceCount: statuses.length,
    services: statuses.map((status, index) => ({ id: `c${index}`, name: `svc-${index}`, status })),
    aggregates: { cpuPercent: 0, memoryBytes: 0, diskBytes: 0 },
    state: null,
  };
}

describe('buildHeldResources', () => {
  const mixedPanes: BackendPane[] = [
    pane({ id: 'w1:p1', agentId: 'agent-pan-1', issue: 'pan-1', role: 'work', state: 'working', stateSince: 3_000 }),
    pane({ id: 'w1:p2', agentId: 'agent-pan-1-review', issue: 'PAN-1', role: 'review', state: 'unknown' }),
    pane({ id: 'w1:p3', agentId: 'agent-pan-1-old', issue: 'PAN-1', role: 'work', state: 'done', stateSince: 1_000 }),
    pane({ id: 'w1:p4', agentId: 'agent-pan-2', issue: 'PAN-2', role: 'work', state: 'exited' }),
    pane({ id: 'w2:p1', agentId: 'conv-alpha', role: 'conversation', state: 'blocked', stateSince: 2_000 }),
    pane({ id: 'w2:p2', agentId: 'conv-beta', role: 'conversation', state: 'done', stateSince: 4_000 }),
    pane({ id: 'w8G:p1', harness: 'unknown', model: 'unknown', state: 'idle', workspace: '/home/u' }),
  ];

  it('lists every non-exited agent pane exactly once', () => {
    const held = buildHeldResources(input({ panes: mixedPanes }));
    const listed = [
      ...held.issues.flatMap((row) => row.liveAgents.map((agent) => agent.paneId)),
      ...held.conversations.map((agent) => agent.paneId),
      ...held.finished.map((agent) => agent.paneId),
    ];
    const expected = mixedPanes
      .filter((p) => p.agentId && p.state !== 'exited')
      .map((p) => p.id);
    expect(listed.sort()).toEqual([...expected].sort());
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed).not.toContain('w1:p4');
  });

  // PAN-5845 D20: Herdr `done` only means the turn ended.
  it('keeps a done work pane of an open issue live on its row, not in Finished', () => {
    const held = buildHeldResources(input({ panes: mixedPanes }));
    const row = held.issues.find((issue) => issue.issueId === 'PAN-1');
    expect(row?.liveAgents.map((agent) => agent.paneId)).toContain('w1:p3');
    expect(row?.finishedCount).toBe(0);
    expect(held.finished.map((agent) => agent.paneId)).not.toContain('w1:p3');
  });

  it('lists done and idle panes of a closed issue under Finished and counts them on its row', () => {
    const held = buildHeldResources(input({
      panes: [
        pane({ id: 'a', agentId: 'agent-pan-1', issue: 'PAN-1', role: 'work', state: 'done', stateSince: 2_000 }),
        pane({ id: 'b', agentId: 'agent-pan-1-review', issue: 'pan-1', role: 'review', state: 'idle', stateSince: 1_000 }),
      ],
      memoryByPaneId: new Map([['a', 500], ['b', 781]]),
      closedIssueIds: new Set(['PAN-1']),
    }));
    const row = held.issues.find((issue) => issue.issueId === 'PAN-1');
    expect(held.finished.map((agent) => agent.paneId)).toEqual(['a', 'b']);
    expect(row?.finishedCount).toBe(2);
    expect(row?.finishedMemoryBytes).toBe(1_281);
    expect(row?.liveAgents).toEqual([]);
  });

  it('keeps a working pane of a closed issue live', () => {
    const held = buildHeldResources(input({
      panes: [pane({ id: 'a', agentId: 'agent-pan-1', issue: 'PAN-1', role: 'work', state: 'working' })],
      closedIssueIds: new Set(['PAN-1']),
    }));
    expect(held.finished).toEqual([]);
    expect(held.issues[0]?.liveAgents.map((agent) => agent.paneId)).toEqual(['a']);
  });

  it('lists a done conversation pane under Conversations, never Finished', () => {
    const held = buildHeldResources(input({
      panes: [pane({ id: 'c', agentId: 'conv-beta', role: 'conversation', state: 'done' })],
      closedIssueIds: new Set(['PAN-1']),
    }));
    expect(held.conversations.map((agent) => agent.paneId)).toEqual(['c']);
    expect(held.finished).toEqual([]);
  });

  it('names a conversation pane by its conversation, not its terminal session', () => {
    const held = buildHeldResources(input({
      panes: mixedPanes,
      conversationFor: (agentId) => (agentId === 'conv-alpha' ? { id: 12, name: 'alpha', title: 'Alpha work' } : null),
    }));
    const alpha = held.conversations.find((agent) => agent.paneId === 'w2:p1');
    expect(held.conversations).toHaveLength(2);
    expect(alpha).toMatchObject({ paneId: 'w2:p1', issueId: null, conversation: { id: 12, title: 'Alpha work' } });
  });

  it('attributes a no-agent pane to the issue whose workspace holds its cwd', () => {
    const held = buildHeldResources(input({
      panes: [
        pane({ id: 'w9:p1', harness: 'unknown', model: 'unknown', workspace: '/home/u/p/workspaces/feature-pan-12/src', terminalId: 't9' }),
        pane({ id: 'w9:p2', harness: 'unknown', model: 'unknown', workspace: '/home/u' }),
      ],
    }));
    expect(held.unmanagedPanes).toEqual([
      { paneId: 'w9:p2', terminalId: null, cwd: '/home/u', state: 'idle', issueId: null },
      { paneId: 'w9:p1', terminalId: 't9', cwd: '/home/u/p/workspaces/feature-pan-12/src', state: 'idle', issueId: 'PAN-12' },
    ]);
    expect(held.issues.map((row) => row.issueId)).toEqual(['PAN-12']);
    expect(held.issues[0]).toMatchObject({ paneCount: 1, workspacePath: '/home/u/p/workspaces/feature-pan-12/src' });
  });

  it('attributes a no-agent pane to a Rally issue by its workspace (PAN-6605)', () => {
    const held = buildHeldResources(input({
      panes: [pane({ id: 'w9:p1', harness: 'unknown', model: 'unknown', workspace: '/home/u/p/workspaces/feature-us100/src' })],
    }));
    expect(held.issues.map((row) => row.issueId)).toEqual(['US100']);
  });

  it('gives a row to an issue that holds only a stack, only a Fly machine, or only a remote agent', () => {
    const held = buildHeldResources(input({
      stacks: [stack('PAN-3', ['running', 'running', 'stopped'])],
      paidMachines: [paidMachine({ id: 'm5', owner: { kind: 'issue', id: 'PAN-5' }, usdPerHour: 0.02 })],
      remoteAgents: [{ agentId: 'agent-pan-7', issueId: 'PAN-7', model: 'claude-opus-5', status: 'running', flyMachineId: null }],
      issueTitle: (issueId) => (issueId === 'PAN-3' ? 'Stack only' : null),
    }));
    const byId = new Map(held.issues.map((row) => [row.issueId, row]));
    expect(byId.get('PAN-3')).toMatchObject({ title: 'Stack only', stack: { composeProject: 'feature-pan-3', running: 2, total: 3 } });
    expect(byId.get('PAN-5')).toMatchObject({ flyMachine: { id: 'm5', region: 'iad', state: 'started' }, usdPerHour: 0.02 });
    expect(byId.get('PAN-7')?.remoteAgents).toEqual([{ agentId: 'agent-pan-7', model: 'claude-opus-5', status: 'running' }]);
    expect(held.liveAgentCount).toBe(1);
  });

  it('prices a stopped machine row at null', () => {
    const held = buildHeldResources(input({
      paidMachines: [paidMachine({ id: 'm5', state: 'stopped', owner: { kind: 'issue', id: 'PAN-5' }, usdPerHour: 0.02 })],
    }));
    expect(held.issues[0].usdPerHour).toBeNull();
  });

  it('sorts issues by RAM and counts live agents across rows and conversations', () => {
    const held = buildHeldResources(input({
      panes: [
        pane({ id: 'a', agentId: 'agent-pan-1', issue: 'PAN-1', role: 'work', state: 'working' }),
        pane({ id: 'b', agentId: 'agent-pan-2', issue: 'PAN-2', role: 'work', state: 'idle' }),
        pane({ id: 'c', agentId: 'conv-x', role: 'conversation', state: 'idle' }),
      ],
      memoryByPaneId: new Map([['a', 100], ['b', 900]]),
    }));
    expect(held.issues.map((row) => row.issueId)).toEqual(['PAN-2', 'PAN-1']);
    expect(held.liveAgentCount).toBe(3);
  });
});

describe('markPaidOwnersLive', () => {
  const finishedOnly = buildHeldResources(input({
    panes: [pane({ id: 'f', agentId: 'agent-pan-1', issue: 'PAN-1', role: 'work', state: 'done' })],
    closedIssueIds: new Set(['PAN-1']),
  }));
  const liveLocal = buildHeldResources(input({
    panes: [pane({ id: 'l', agentId: 'agent-pan-1', issue: 'PAN-1', role: 'work', state: 'working' })],
  }));

  it('is false when the owner issue has only finished agents', () => {
    const [machine] = markPaidOwnersLive([paidMachine({ id: 'm1' })], finishedOnly);
    expect(machine.ownerHasLiveAgent).toBe(false);
  });

  it('is true when the owner issue has a live local agent', () => {
    const [machine] = markPaidOwnersLive([paidMachine({ id: 'm1' })], liveLocal);
    expect(machine.ownerHasLiveAgent).toBe(true);
  });

  it('is true when a remote agent runs on the machine', () => {
    const [machine] = markPaidOwnersLive([paidMachine({ id: 'm1', remoteAgentLive: true })], finishedOnly);
    expect(machine.ownerHasLiveAgent).toBe(true);
  });

  it('is false for a linked machine with no issue owner', () => {
    const [machine] = markPaidOwnersLive([paidMachine({ id: 'm1', owner: { kind: 'linked-machine', id: 'fly-m1' } })], liveLocal);
    expect(machine.ownerHasLiveAgent).toBe(false);
  });
});
