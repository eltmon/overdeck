/** PAN-4944 (PAN-4927 W-APPR1, D-1–D-3): GET /api/needs-you — this machine's Needs-You for any read:conversations token. */
import { describe, expect, it, vi } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';

import { requiredScopeFor } from '../route-scopes.js';
import { handleLocalNeedsYou, localNeedsYou, type LocalNeedsYouDeps } from '../routes/needs-you.js';
import type { NeedsYouFeed } from '../services/needs-you-feed.js';

const feed = (overrides: Partial<NeedsYouFeed> = {}): NeedsYouFeed => ({
  hash: 'should-be-dropped',
  conversations: [{ name: 'conv-a' }],
  agents: [{ id: 'agent-pan-1', issueId: 'PAN-1', pendingInputKinds: ['exitPlanMode'] }],
  ...overrides,
});

function deps(overrides: Partial<LocalNeedsYouDeps> = {}): LocalNeedsYouDeps {
  return {
    build: async () => feed(),
    snapshot: async () => ({ agents: [], channelPermissionRequests: [] }),
    ...overrides,
  };
}

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: Record<string, unknown> }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) as Record<string, unknown> };
}

describe('localNeedsYou (PAN-4944)', () => {
  it('returns { conversations, agents, issues } and drops hash', async () => {
    const result = await localNeedsYou(deps());
    expect(result).toEqual({ conversations: [{ name: 'conv-a' }], agents: [{ id: 'agent-pan-1', issueId: 'PAN-1', pendingInputKinds: ['exitPlanMode'] }], issues: [] });
    expect(result).not.toHaveProperty('hash');
  });

  it('names the projects whose issues are not known yet, and nothing once all are (PAN-7255)', async () => {
    expect(await localNeedsYou(deps({ issueStateGaps: () => ({ waiting: [{ key: 'overdeck', name: 'Overdeck' }], failed: [{ key: 'b', name: 'B' }], old: [], unreadable: [] }) }))).toMatchObject({ issuesPending: ['overdeck'], issuesFailed: ['b'] });
    const [old, unreadable] = [[{ key: 'c', name: 'C' }], [{ key: 'd', name: 'D' }]];
    expect(await localNeedsYou(deps({ issueStateGaps: () => ({ waiting: [], failed: [], old, unreadable }) }))).toMatchObject({ projectsOld: ['c'], projectsUnreadable: ['d'] });
    const complete = await localNeedsYou(deps({ issueStateGaps: () => ({ waiting: [], failed: [], old: [], unreadable: [] }) }));
    expect(complete).not.toHaveProperty('issuesPending');
    expect(complete).not.toHaveProperty('issuesFailed');
  });

  it('lists the issues whose derived attention is needs-you, such as a stack that will not start (PAN-5762)', async () => {
    const result = await localNeedsYou(deps({
      snapshot: async () => ({
        agents: [],
        derivedIssueStates: [
          { issueId: 'MIN-1163', state: 'in-review', attention: 'needs-you' },
          { issueId: 'PAN-2', state: 'working', attention: 'stuck' },
          { issueId: 'MIN-1161', state: 'in-review', attention: 'needs-you' },
          { issueId: 'PAN-3', state: 'working' },
        ],
      }),
    }));
    expect(result.issues).toEqual([
      { issueId: 'MIN-1161', state: 'in-review' },
      { issueId: 'MIN-1163', state: 'in-review' },
    ]);
  });

  it('leaves out an issue whose agent already has something to answer, so no item appears twice (PAN-5762)', async () => {
    const result = await localNeedsYou(deps({
      build: async () => feed({ agents: [{ id: 'agent-pan-1', issueId: 'pan-1', pendingInputKinds: ['askUserQuestion'] }] }),
      snapshot: async () => ({
        agents: [],
        channelPermissionRequests: [
          { requestId: 'req-1', agentId: 'agent-pan-4', issueId: 'PAN-4', toolName: 'Bash', description: 'run', inputPreview: 'ls', createdAt: '2026-11-03T00:00:00.000Z' },
        ],
        derivedIssueStates: [
          { issueId: 'PAN-1', state: 'working', attention: 'needs-you' },
          { issueId: 'PAN-4', state: 'working', attention: 'needs-you' },
          { issueId: 'MIN-1163', state: 'in-review', attention: 'needs-you' },
        ],
      }),
    }));
    expect(result.issues).toEqual([{ issueId: 'MIN-1163', state: 'in-review' }]);
    expect(result.agents.map((agent) => agent.id)).toEqual(['agent-pan-1', 'agent-pan-4']);
  });

  it('copies a snapshot agent\'s pendingAskUserQuestion onto its row', async () => {
    const result = await localNeedsYou(deps({
      snapshot: async () => ({
        agents: [{ id: 'agent-pan-1', pendingAskUserQuestion: { toolUseId: 't1', askedAt: '2026-11-03T00:00:00.000Z', questions: [] } }],
      }),
    }));
    expect(result.agents[0]?.pendingAskUserQuestion).toEqual({ toolUseId: 't1', askedAt: '2026-11-03T00:00:00.000Z', questions: [] });
  });

  it('adds permissionRequests (redacted) and appends permissionRequest to pendingInputKinds exactly once', async () => {
    const result = await localNeedsYou(deps({
      snapshot: async () => ({
        agents: [],
        channelPermissionRequests: [
          { requestId: 'req-1', agentId: 'agent-pan-1', toolName: 'Bash', description: 'run a command', inputPreview: 'token: ghp_abc123', createdAt: '2026-11-03T00:00:00.000Z' },
        ],
      }),
    }));
    const agent = result.agents.find((a) => a.id === 'agent-pan-1');
    expect(agent?.permissionRequests).toEqual([
      { requestId: 'req-1', toolName: 'Bash', description: 'run a command', inputPreview: 'token: [REDACTED]', createdAt: '2026-11-03T00:00:00.000Z' },
    ]);
    expect(agent?.pendingInputKinds.filter((kind) => kind === 'permissionRequest')).toHaveLength(1);
    expect(agent?.pendingInputKinds).toContain('exitPlanMode');
  });

  it('adds the one list as text and ids, never what a waiting tool call would run (PAN-7283)', async () => {
    const list = async () => ({
      missing: ['flywheel'],
      items: [{
        key: 'issue:PAN-1', kind: 'pending-input' as const, title: 'PAN-1', ask: 'Run it?', issueId: 'PAN-1',
        subjects: [{ agentId: 'agent-pan-1', source: 'agent' as const, kinds: [], permissionRequestIds: [], since: '', permissionCommand: 'export TOKEN=secret' }],
      }],
    });
    const result = await localNeedsYou(deps({ list }));
    expect(result.items).toEqual([{ key: 'issue:PAN-1', kind: 'pending-input', title: 'PAN-1', ask: 'Run it?', issueId: 'PAN-1', waiting: ['agent-pan-1'] }]);
    expect(result.itemsMissing).toEqual(['flywheel']);
    expect(JSON.stringify(result.items)).not.toContain('secret');
  });

  it('still says who waits when the list cannot be built (PAN-7283)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await localNeedsYou(deps({ list: async () => { throw new Error('boom'); } }));
    expect(result.conversations).toEqual([{ name: 'conv-a' }]);
    expect(result).not.toHaveProperty('items');
    error.mockRestore();
  });

  it('adds an agent present only in channelPermissionRequests', async () => {
    const result = await localNeedsYou(deps({
      build: async () => feed({ agents: [] }),
      snapshot: async () => ({
        agents: [],
        channelPermissionRequests: [
          { requestId: 'req-2', agentId: 'agent-pan-2', issueId: 'PAN-2', toolName: 'Write', description: 'write a file', inputPreview: 'ok', createdAt: '2026-11-03T00:00:00.000Z' },
        ],
      }),
    }));
    expect(result.agents).toEqual([
      {
        id: 'agent-pan-2',
        issueId: 'PAN-2',
        pendingInputKinds: ['permissionRequest'],
        permissionRequests: [{ requestId: 'req-2', toolName: 'Write', description: 'write a file', inputPreview: 'ok', createdAt: '2026-11-03T00:00:00.000Z' }],
      },
    ]);
  });
});

describe('handleLocalNeedsYou (PAN-4944)', () => {
  it('answers 500 with the standard error text when build throws', async () => {
    const { status, json } = await read(await handleLocalNeedsYou(deps({ build: () => { throw new Error('boom'); } })));
    expect(status).toBe(500);
    expect(json).toEqual({ error: 'the Needs-You feed could not be built' });
  });
});

describe('route-scopes (PAN-4944)', () => {
  it('requires read:conversations for GET /api/needs-you', () => {
    expect(requiredScopeFor('GET', '/api/needs-you')).toBe('read:conversations');
  });
});
