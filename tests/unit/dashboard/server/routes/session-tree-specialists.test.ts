import { beforeEach, describe, expect, it, vi } from 'vitest';
import { terminalHandle, type BackendPane } from '@overdeck/contracts';

vi.mock('../../../../../src/lib/agents.js', () => ({
  getAgentDir: vi.fn(),
  getAgentState: vi.fn(() => null),
}));

vi.mock('../../../../../src/dashboard/server/routes/jsonl-resolver.js', () => ({
  resolveJsonlPath: vi.fn(async () => null),
}));

vi.mock('../../../../../src/dashboard/server/routes/reviewer-tree.js', () => ({
  buildReviewerNodes: vi.fn(async () => []),
  readSynthesisRounds: vi.fn(async () => []),
}));

vi.mock('../../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

const countRunningBackgroundTasks = vi.hoisted(() => vi.fn(async () => 1));
vi.mock('../../../../../src/dashboard/server/services/conversation/background-task-count.js', () => ({ countRunningBackgroundTasks }));

import { idleBackgroundTaskCount } from '../../../../../src/dashboard/server/routes/idle-background-tasks.js';
import { buildSpecialistSessionNodes } from '../../../../../src/dashboard/server/routes/session-tree-specialists.js';
import { resolveJsonlPath } from '../../../../../src/dashboard/server/routes/jsonl-resolver.js';

function pane(overrides: Partial<BackendPane> = {}): BackendPane {
  return {
    id: 'w1:p1',
    role: 'review',
    harness: 'claude-code',
    model: 'claude-sonnet-5',
    state: 'working',
    ...overrides,
  };
}

describe('buildSpecialistSessionNodes', () => {
  it('reads a done review pane as presence idle (PAN-5011, was active)', async () => {
    const sections = await buildSpecialistSessionNodes({
      issueId: 'PAN-5011',
      fallbackProjectKey: 'overdeck',
      workspacePath: '/tmp/overdeck/workspaces/feature-pan-5011',
      projectPath: '/tmp/overdeck',
      tmuxSessionNames: new Set(),
      derived: null,
      panes: [pane({ role: 'review', state: 'done' })],
    });

    const review = sections.find((s) => s.type === 'review');
    expect(review?.presence).toBe('idle');
  });

  it('reads a working test pane as presence active', async () => {
    const sections = await buildSpecialistSessionNodes({
      issueId: 'PAN-5011',
      fallbackProjectKey: 'overdeck',
      workspacePath: '/tmp/overdeck/workspaces/feature-pan-5011',
      projectPath: '/tmp/overdeck',
      tmuxSessionNames: new Set(),
      derived: null,
      panes: [pane({ role: 'test', state: 'working' })],
    });

    const test = sections.find((s) => s.type === 'test');
    expect(test?.presence).toBe('active');
  });

  it.each(['review', 'test'] as const)('PAN-7454: a live Herdr review pane gives the agent name (%s)', async (role) => {
    const agentId = `agent-pan-7431-${role}`;
    const sections = await buildSpecialistSessionNodes({
      issueId: 'PAN-7431',
      fallbackProjectKey: 'overdeck',
      workspacePath: '/tmp/overdeck/workspaces/feature-pan-7431',
      projectPath: '/tmp/overdeck',
      tmuxSessionNames: new Set(),
      derived: null,
      panes: [pane({ id: 'w1:p2', terminalId: terminalHandle('term_66390d8e1e6bbb2'), agentId, role })],
    });

    expect(sections.find((s) => s.type === role)).toMatchObject({ sessionId: agentId, tmuxSession: agentId });
    expect(JSON.stringify(sections)).not.toContain('term_');
  });
});

describe('background commands of an idle agent (PAN-7454)', () => {
  beforeEach(() => { countRunningBackgroundTasks.mockReset().mockResolvedValue(1); });

  it('counts them for an idle live agent only', async () => {
    await expect(idleBackgroundTaskCount('idle', 'claude-code', '/t.jsonl')).resolves.toBe(1);
    for (const presence of ['active', 'suspended', 'ended'] as const) {
      await expect(idleBackgroundTaskCount(presence, 'claude-code', '/t.jsonl')).resolves.toBeUndefined();
    }
    await expect(idleBackgroundTaskCount('idle', 'codex', '/t.jsonl')).resolves.toBeUndefined();
    await expect(idleBackgroundTaskCount('idle', 'claude-code', null)).resolves.toBeUndefined();
    expect(countRunningBackgroundTasks).toHaveBeenCalledTimes(1);
  });

  it('an unreadable transcript leaves the count out and the row in', async () => {
    vi.mocked(resolveJsonlPath).mockResolvedValue('/t.jsonl');
    const build = (state: BackendPane['state']) => buildSpecialistSessionNodes({
      issueId: 'PAN-7431', fallbackProjectKey: 'overdeck', workspacePath: '/w', projectPath: '/p',
      tmuxSessionNames: new Set(), derived: null, panes: [pane({ role: 'review', state }), pane({ id: 'w1:p2', role: 'test', state })],
    });
    try {
      expect((await build('done')).map((row) => row.runningBackgroundTaskCount)).toEqual([1, 1]);
      expect((await build('working')).map((row) => row.runningBackgroundTaskCount)).toEqual([undefined, undefined]);
      countRunningBackgroundTasks.mockRejectedValue(new Error('EACCES'));
      const rows = await build('done');
      expect(rows.map((row) => [row.type, row.presence, row.runningBackgroundTaskCount])).toEqual([['review', 'idle', undefined], ['test', 'idle', undefined]]);
    } finally {
      vi.mocked(resolveJsonlPath).mockResolvedValue(null);
    }
  });
});
