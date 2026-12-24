/** PAN-6966: `pan conversations tree` builds the scope tree from the real conversation doors and injected local state. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PullRequestLink } from '@overdeck/contracts';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import type { WorkerListing } from '../../../../lib/agents/worker/list.js';
import { listScopeTreeRows } from '../../../../lib/overdeck/conversation-tree-rows.js';
import {
  createConversation,
  getConversationById,
  recordConversationHandoff,
  setClearedToConvId,
} from '../../../../lib/overdeck/conversations.js';
import { buildTreeOutput, treeAction, type TreeCliDeps } from '../tree.js';

let fixture: OverdeckTestDb;
beforeEach(() => { fixture = setupOverdeckTestDb(); });
afterEach(() => { teardownOverdeckTestDb(fixture); });

function seed(name: string, extra: Partial<Parameters<typeof createConversation>[0]> = {}) {
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: fixture.home, ...extra });
}

function worker(id: string, parentId: string | null): WorkerListing {
  return {
    id,
    facts: { id, issueId: 'PAN-1', parentId, readOnly: false, cwd: fixture.home, branch: null, name: null, startedAt: '2026-12-21T00:00:00.000Z' },
    latestReport: { seq: 1, at: '2026-12-21T01:00:00.000Z', status: 'done', body: 'finished' },
  };
}

function prLink(number: number, overrides: Partial<PullRequestLink> = {}): PullRequestLink {
  return {
    host: 'github.com',
    repository: 'eltmon/overdeck',
    number,
    url: `https://github.com/eltmon/overdeck/pull/${number}`,
    source: 'created',
    linkedAt: '2026-12-21T00:00:00.000Z',
    dismissedAt: null,
    snapshot: null,
    ...overrides,
  };
}

function deps(overrides: Partial<TreeCliDeps> = {}): TreeCliDeps & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    rows: listScopeTreeRows,
    current: async () => null,
    conversation: getConversationById,
    workers: async () => [],
    standIns: async () => [],
    remoteLanes: async () => [],
    prLinks: () => new Map(),
    transcript: () => ({ status: 'unknown', path: null }),
    launches: async () => [],
    agentExists: () => false,
    isAlive: async () => ({ alive: false, reason: 'no-session' }),
    approvalWaits: async () => new Map(),
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    out,
    err,
    ...overrides,
  };
}

/** G → P (root); P → handoff H; H → /clear C; critic K of P; sibling S under G. */
function seedAcceptanceTree(): void {
  seed('G');
  seed('P', { parentName: 'G' });
  seed('H', { parentName: 'P' });
  recordConversationHandoff('P', 'H', '/handoffs/p.md');
  const c = seed('C');
  setClearedToConvId('H', c.id);
  seed('K', { parentName: 'P', lane: { run: 'run-1', key: 'critic-1', role: 'critic', criticOfName: 'P' } });
  seed('S', { parentName: 'G' });
}

describe('pan conversations tree', () => {
  it('returns exactly the root and its descendants, with the workers they spawned', async () => {
    seedAcceptanceTree();
    const d = deps({ workers: async () => [worker('agent-pan-1-worker-1', 'conv-P'), worker('agent-pan-1-worker-2', 'conv-G')] });

    const result = await buildTreeOutput('P', d);

    expect(result.code).toBe(0);
    expect(result.json?.conversations.map((conv) => [conv.name, conv.relation, conv.depth])).toEqual([
      ['P', 'root', 0],
      ['H', 'handoff', 1],
      ['K', 'critic', 1],
      ['C', 'clear-continuation', 2],
    ]);
    expect(result.json?.workers.map((entry) => entry.id)).toEqual(['agent-pan-1-worker-1']);
    expect(result.json?.workers[0]).toMatchObject({ parentId: 'conv-P', issueId: 'PAN-1', state: 'stopped', latestReport: { seq: 1, status: 'done' } });
    expect(result.json?.issues).toEqual([
      { id: 'PAN-1', sources: [{ kind: 'worker', node: 'agent-pan-1-worker-1' }], agent: null },
    ]);
    expect(result.json?.root).toEqual({ id: listScopeTreeRows().find((row) => row.name === 'P')!.number, name: 'P' });
  });

  it('prints JSON with exactly the contract top-level keys', async () => {
    seedAcceptanceTree();
    const d = deps();

    await treeAction('P', { json: true }, d);

    const parsed = JSON.parse(d.out.join('\n')) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['root', 'conversations', 'workers', 'linked', 'issues', 'pullRequests', 'missing', 'warnings']);
  });

  it('resolves the root by conversation number and prints the human tree', async () => {
    seedAcceptanceTree();
    const p = listScopeTreeRows().find((row) => row.name === 'P')!;
    const d = deps();

    await treeAction(String(p.number), {}, d);

    expect(d.out[0]).toBe(`#${p.number} P [active] root — (untitled)`);
    expect(d.out.slice(1, 4).map((line) => line.replace(/#\d+ /, ''))).toEqual([
      '  H [active] handoff — (untitled)',
      '  K [active] critic — (untitled)',
      '    C [active] clear-continuation — (untitled)',
    ]);
  });

  it('exits 2 for an unknown target and 1 when the current conversation cannot be resolved', async () => {
    seedAcceptanceTree();
    const unknown = deps();
    expect((await buildTreeOutput('nope', unknown)).code).toBe(2);
    expect(unknown.err).toEqual(['No conversation found for "nope".']);

    const noCurrent = deps();
    expect((await buildTreeOutput(undefined, noCurrent)).code).toBe(1);
    expect(noCurrent.err).toEqual(['Could not determine the current conversation; pass <conv>.']);
  });

  it('uses the current conversation when no target is given', async () => {
    seedAcceptanceTree();
    const h = listScopeTreeRows().find((row) => row.name === 'H')!;

    const result = await buildTreeOutput(undefined, deps({ current: async () => ({ id: h.number }) }));

    expect(result.json?.conversations.map((conv) => conv.name)).toEqual(['H', 'C']);
  });

  it('does not scan a codex transcript and reports open, undismissed PR links only', async () => {
    seed('P');
    seed('X', { parentName: 'P', harness: 'codex' });
    const scanned: string[] = [];
    const d = deps({
      transcript: (cwd) => { scanned.push(cwd); return { status: 'ok', path: '/transcripts/p.jsonl' }; },
      launches: async () => ['PAN-7'],
      agentExists: (id) => id === 'agent-pan-7',
      isAlive: async () => ({ alive: true, paneAlive: true }),
      prLinks: () => new Map([
        ['P', [prLink(1, { dismissedAt: '2026-12-21T02:00:00.000Z' }), prLink(2, { snapshot: { state: 'open' } as PullRequestLink['snapshot'] })]],
      ]),
    });

    const result = await buildTreeOutput('P', d);

    const x = result.json?.conversations.find((conv) => conv.name === 'X');
    expect(x).toMatchObject({ harness: 'codex', transcript: { status: 'not-scanned', path: null }, launchedIssues: [] });
    expect(scanned).toHaveLength(1);
    expect(result.json?.conversations[0]).toMatchObject({ name: 'P', launchedIssues: ['PAN-7'], transcript: { status: 'ok' } });
    expect(result.json?.issues).toEqual([
      { id: 'PAN-7', sources: [{ kind: 'launched', node: 'P' }], agent: { id: 'agent-pan-7', state: 'running' } },
    ]);
    expect(result.json?.pullRequests).toEqual([
      { conversation: 'P', url: 'https://github.com/eltmon/overdeck/pull/2', repository: 'eltmon/overdeck', number: 2, source: 'created', state: 'open' },
    ]);
  });

  it('marks a child conversation that waits for approval, with its age (PAN-7057)', async () => {
    seed('P');
    seed('C', { parentName: 'P' });
    const d = deps({ approvalWaits: async () => new Map([['C', 'waiting for approval, 22 h']]) });
    const result = await buildTreeOutput('P', d);
    expect(result.json?.conversations.map((conv) => [conv.name, conv.approvalWait])).toEqual([['P', null], ['C', 'waiting for approval, 22 h']]);
  });

  it('lists remote lanes and stand-in workers of the tree as linked entries', async () => {
    seed('P');
    const d = deps({
      remoteLanes: async (parentName) => parentName === 'P'
        ? [{ facts: { name: 'lane-a', environmentId: 'env-1', label: 'laptop', parentName: 'P' }, mirror: null, archivedAt: null } as never]
        : [],
      standIns: async () => [
        { localId: 'agent-pan-1-worker-9', standIn: { environmentId: 'env-1', label: 'laptop', parentId: 'CONV-P' } as never },
        { localId: 'agent-pan-1-worker-8', standIn: { environmentId: 'env-1', label: 'laptop', parentId: 'conv-other' } as never },
      ],
    });

    const result = await buildTreeOutput('P', d);

    expect(result.json?.linked).toEqual([
      { kind: 'remote-lane', name: 'lane-a', environmentId: 'env-1', label: 'laptop', parent: 'P' },
      { kind: 'remote-worker', name: 'agent-pan-1-worker-9', environmentId: 'env-1', label: 'laptop', parent: 'CONV-P' },
    ]);
  });
});
