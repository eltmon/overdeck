/**
 * PAN-7128 WI-20: the stuck-work nudge leaves an agent alone while the
 * operator has the next move (an open push wait), and never nudges an
 * operator-push agent about unpushed commits.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  workspace: '',
  deliver: vi.fn(async () => undefined),
}));
vi.mock('../../agents.js', () => ({
  listAgentStates: () => [{ id: 'agent-pan-7', issueId: 'PAN-7', workspace: mocks.workspace, role: 'work', status: 'running' }],
}));
vi.mock('../../agents/agent-state.js', () => ({ getIssuePause: () => ({ status: 'unpaused' }) }));
vi.mock('../../agents/delivery.js', () => ({ deliverAgentMessage: mocks.deliver }));
vi.mock('../../agents/liveness.js', () => ({ isIdle: () => true }));
vi.mock('../../terminal-backends/inventory.js', () => ({ liveAgentInventory: async () => ({ panes: [{ agentId: 'agent-pan-7', state: 'idle' }] }) }));
vi.mock('../../workspaces/git-state.js', () => ({ countUnpushedCommits: async () => 3 }));
vi.mock('../stuck-work-remaining.js', () => ({
  readOpenPlanWork: async () => ({ openCount: 2, nextItem: { id: 'next-item', title: 'Next item' }, inProgress: false }),
}));
vi.mock('../../orders/release-reconcile.js', () => ({ remainingTasksWaitOnRelease: () => false }));
vi.mock('../../projects/push-policy.js', () => ({ issuePushPolicy: () => 'operator' }));

import { __resetStuckWorkAgentCooldownForTests, checkStuckWorkAgents } from '../stuck-work-nudge.js';
import { appendPipelineEntry } from '../pipeline-journal.js';

beforeEach(() => {
  mocks.workspace = mkdtempSync(join(tmpdir(), 'stuck-nudge-operator-push-'));
  mocks.deliver.mockClear();
  __resetStuckWorkAgentCooldownForTests();
});

afterEach(() => {
  rmSync(mocks.workspace, { recursive: true, force: true });
});

describe('checkStuckWorkAgents for an operator-push issue (PAN-7128)', () => {
  it('sends nothing to an agent idle for an hour while its push wait is open (ac1)', async () => {
    appendPipelineEntry(mocks.workspace, { type: 'operator.push-requested', issueId: 'PAN-7', data: { repos: [] } });
    expect(await checkStuckWorkAgents(Date.now())).toEqual([]);
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it('names the next item and never mentions pushing for unpushed commits (ac2)', async () => {
    await checkStuckWorkAgents(Date.now());
    expect(mocks.deliver).toHaveBeenCalledOnce();
    const message = String((mocks.deliver.mock.calls[0] as unknown[])[1]);
    expect(message).toContain('`next-item` (Next item)');
    expect(message.toLowerCase()).not.toContain('push');
  });
});
