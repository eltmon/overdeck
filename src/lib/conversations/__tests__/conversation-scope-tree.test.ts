import { describe, expect, it } from 'vitest';

import {
  collectTreeConversations,
  collectTreeIssues,
  collectTreeWorkers,
  conversationParentKeys,
  type ScopeTreeRow,
} from '../conversation-scope-tree.js';

let nextNumber = 1;

function row(name: string, overrides: Partial<ScopeTreeRow> = {}): ScopeTreeRow {
  const number = nextNumber++;
  return {
    number,
    uuid: `uuid-${name}`,
    name,
    title: null,
    status: 'active',
    archivedAt: null,
    createdAt: `2026-12-21T00:00:${String(number).padStart(2, '0')}.000Z`,
    cwd: '/work',
    projectKey: 'overdeck',
    issueId: null,
    harness: 'claude-code',
    tmuxSession: `conv-${name}`,
    laneKey: null,
    laneRole: null,
    parentUuid: null,
    originalParentUuid: null,
    clearedToUuid: null,
    handoffTargetUuid: null,
    criticOfUuid: null,
    starterUuid: null,
    ...overrides,
  };
}

function summary(rootUuid: string, rows: ScopeTreeRow[]) {
  return collectTreeConversations(rootUuid, rows).conversations.map((node) => ({
    name: node.row.name,
    relation: node.relation,
    depth: node.depth,
    self: node.self,
    treeParent: node.treeParent,
  }));
}

describe('collectTreeConversations', () => {
  it('walks handoff, critic, started and /clear continuation edges with their relations and depths', () => {
    const c = row('C');
    const h = row('H', { parentUuid: 'uuid-P', clearedToUuid: c.uuid });
    const p = row('P', { handoffTargetUuid: h.uuid });
    const k = row('K', { parentUuid: p.uuid, criticOfUuid: p.uuid, laneKey: 'lane-1', laneRole: 'critic' });
    const f = row('F', { starterUuid: p.uuid });

    expect(summary(p.uuid, [p, h, c, k, f])).toEqual([
      { name: 'P', relation: 'root', depth: 0, self: true, treeParent: null },
      { name: 'H', relation: 'handoff', depth: 1, self: false, treeParent: 'P' },
      { name: 'K', relation: 'critic', depth: 1, self: false, treeParent: 'P' },
      { name: 'F', relation: 'started', depth: 1, self: false, treeParent: 'P' },
      { name: 'C', relation: 'clear-continuation', depth: 2, self: false, treeParent: 'H' },
    ]);
  });

  it('excludes siblings, the parent and the grandparent', () => {
    const g = row('G');
    const parent = row('Parent', { parentUuid: g.uuid });
    const p = row('P', { parentUuid: parent.uuid });
    const sibling = row('Sibling', { parentUuid: parent.uuid });
    const child = row('Child', { parentUuid: p.uuid });

    const result = collectTreeConversations(p.uuid, [g, parent, p, sibling, child]);
    expect(result.conversations.map((node) => node.row.name)).toEqual(['P', 'Child']);
    expect(result.warnings).toEqual([]);
  });

  it('treats the clear chain as self and walks the children of every chain member', () => {
    const p0 = row('P0', { clearedToUuid: 'uuid-P', handoffTargetUuid: 'uuid-HC' });
    const p = row('P', { clearedToUuid: 'uuid-P1' });
    const p1 = row('P1');
    const handoffChild = row('HC');

    expect(summary(p.uuid, [p0, p, p1, handoffChild])).toEqual([
      { name: 'P', relation: 'root', depth: 0, self: true, treeParent: null },
      { name: 'P0', relation: 'clear-chain', depth: 0, self: true, treeParent: null },
      { name: 'P1', relation: 'clear-chain', depth: 0, self: true, treeParent: null },
      { name: 'HC', relation: 'handoff', depth: 1, self: false, treeParent: 'P0' },
    ]);
  });

  it('keeps a detached successor through its original parent', () => {
    const p = row('P');
    const detached = row('D', { originalParentUuid: p.uuid });
    const lane = row('L', { parentUuid: p.uuid, laneKey: 'lane-1', laneRole: 'builder' });

    expect(summary(p.uuid, [p, detached, lane])).toEqual([
      { name: 'P', relation: 'root', depth: 0, self: true, treeParent: null },
      { name: 'D', relation: 'successor', depth: 1, self: false, treeParent: 'P' },
      { name: 'L', relation: 'lane', depth: 1, self: false, treeParent: 'P' },
    ]);
  });

  it('ignores the starter link when the row has a parent outside the tree', () => {
    const other = row('Other');
    const p = row('P');
    const handedOff = row('X', { parentUuid: other.uuid, starterUuid: p.uuid });

    expect(summary(p.uuid, [other, p, handedOff]).map((node) => node.name)).toEqual(['P']);
  });

  it('excludes an ancestor reached as a child, reports the cycle and returns', () => {
    const p = row('P', { parentUuid: 'uuid-A' });
    const a = row('A', { parentUuid: p.uuid });

    const result = collectTreeConversations(p.uuid, [p, a]);
    expect(result.conversations.map((node) => node.row.name)).toEqual(['P']);
    expect(result.warnings).toEqual([{ kind: 'cycle', name: 'A', via: 'P' }]);
  });

  it('reports a dangling /clear pointer as missing', () => {
    const p = row('P', { clearedToUuid: 'uuid-gone' });

    const result = collectTreeConversations(p.uuid, [p]);
    expect(result.conversations.map((node) => node.row.name)).toEqual(['P']);
    expect(result.missing).toEqual([{ from: 'P', field: 'clearedToConvId', targetId: 'uuid-gone' }]);
  });

  it('reports a dangling handoff pointer as missing', () => {
    const p = row('P');
    const h = row('H', { parentUuid: p.uuid, handoffTargetUuid: 'uuid-gone' });

    const result = collectTreeConversations(p.uuid, [p, h]);
    expect(result.missing).toEqual([{ from: 'H', field: 'handoffTargetConvId', targetId: 'uuid-gone' }]);
  });

  it('includes archived children and drops non-root pipeline agent rows', () => {
    const p = row('P');
    const archived = row('Old', { parentUuid: p.uuid, status: 'ended', archivedAt: '2026-12-20T00:00:00.000Z' });
    const agent = row('agent-pan-1', { parentUuid: p.uuid });
    const planning = row('planning-pan-2', { starterUuid: p.uuid });
    const specialist = row('specialist-review-pan-3', { parentUuid: p.uuid });

    const result = collectTreeConversations(p.uuid, [p, archived, agent, planning, specialist]);
    expect(result.conversations.map((node) => node.row.name)).toEqual(['P', 'Old']);
    expect(result.conversations[1]?.row.archivedAt).toBe('2026-12-20T00:00:00.000Z');
  });

  it('keeps a pipeline agent row when it is the root', () => {
    const root = row('agent-pan-1');
    const child = row('Child', { parentUuid: root.uuid });

    expect(summary(root.uuid, [root, child]).map((node) => node.name)).toEqual(['agent-pan-1', 'Child']);
  });

  it('returns an empty tree for an unknown root', () => {
    expect(collectTreeConversations('uuid-none', [row('P')])).toEqual({ conversations: [], missing: [], warnings: [] });
  });
});

describe('conversationParentKeys', () => {
  it('returns the lower-cased session, conv- name and claude-session keys without nulls', () => {
    expect(conversationParentKeys({ name: '20261221-AB12', tmuxSession: 'Conv-20261221-AB12', claudeSessionId: 'ABC' })).toEqual([
      'conv-20261221-ab12',
      'conv-20261221-ab12',
      'claude-session:abc',
    ]);
    expect(conversationParentKeys({ name: 'x', tmuxSession: null, claudeSessionId: null })).toEqual(['conv-x']);
  });
});

describe('collectTreeWorkers', () => {
  it('matches workers by conversation key case-insensitively, follows workers of workers and excludes unrelated ones', () => {
    const keys = conversationParentKeys({ name: 'P', tmuxSession: 'conv-P', claudeSessionId: null });
    const nested = { id: 'agent-pan-1-worker-2', parentId: 'AGENT-PAN-1-WORKER-10' };
    const direct = { id: 'agent-pan-1-worker-10', parentId: 'CONV-P' };
    const unrelated = { id: 'agent-pan-1-worker-3', parentId: 'conv-other' };
    const orphan = { id: 'agent-pan-1-worker-4', parentId: null };

    expect(collectTreeWorkers(keys, [nested, unrelated, direct, orphan])).toEqual([nested, direct]);
  });
});

describe('collectTreeIssues', () => {
  it('merges conversation, launched and worker sources for one id given in mixed case', () => {
    expect(
      collectTreeIssues({
        conversations: [
          { name: 'P', issueId: 'pan-12', launchedIssues: ['PAN-12', 'PAN-9'] },
          { name: 'H', issueId: null, launchedIssues: ['Pan-12'] },
        ],
        workers: [{ id: 'agent-pan-12-worker-1', issueId: 'PAN-12' }, { id: 'agent-x', issueId: null }],
      }),
    ).toEqual([
      { id: 'PAN-9', sources: [{ kind: 'launched', node: 'P' }] },
      {
        id: 'PAN-12',
        sources: [
          { kind: 'conversation', node: 'P' },
          { kind: 'launched', node: 'P' },
          { kind: 'launched', node: 'H' },
          { kind: 'worker', node: 'agent-pan-12-worker-1' },
        ],
      },
    ]);
  });
});
