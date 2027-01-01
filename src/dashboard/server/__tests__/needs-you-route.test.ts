/** PAN-4944 (PAN-4927 W-APPR1, D-1–D-3): GET /api/needs-you — this machine's Needs-You for any read:conversations token. */
import type { AgentQuestion } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const wired = vi.hoisted(() => ({
  kind: 'token',
  list: null as null | { read: (...args: never[]) => unknown },
}));
vi.mock('../routes/dashboard-auth.js', async (original) => ({
  ...(await original<typeof import('../routes/dashboard-auth.js')>()),
  rejectUnauthorizedDashboardRequest: () => null,
  resolveRequestCredential: () => ({ kind: wired.kind, scopes: ['read:conversations', 'read:state'] }),
}));
vi.mock('../services/needs-you-list.js', async (original) => ({
  ...(await original<typeof import('../services/needs-you-list.js')>()),
  readNeedsYouList: (...args: never[]) => wired.list!.read(...args),
}));
vi.mock('../services/needs-you-feed.js', async (original) => ({
  ...(await original<typeof import('../services/needs-you-feed.js')>()),
  buildNeedsYou: async () => ({ hash: '', conversations: [], agents: [] }),
}));
vi.mock('../services/needs-you-state.js', async (original) => ({
  ...(await original<typeof import('../services/needs-you-state.js')>()),
  readNeedsYouFeeds: async () => questionFeeds(),
}));

import { ReadModelService } from '../read-model.js';
import { requiredScopeFor } from '../route-scopes.js';
import { handleLocalNeedsYou, localNeedsYou, type LocalNeedsYouDeps, needsYouRouteLayer } from '../routes/needs-you.js';
import type { NeedsYouFeed } from '../services/needs-you-feed.js';
import { createNeedsYouList, NEEDS_YOU_INPUT_ROUTES, type NeedsYouListDeps } from '../services/needs-you-list.js';
import type { NeedsYouFeeds } from '../services/needs-you-state.js';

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

/** Two questions about one issue: the asker of the first has ended. */
const question = (overrides: Partial<AgentQuestion>): AgentQuestion => ({
  id: 'q-0000000a', askerKind: 'agent', askerId: 'agent-pan-9', askerLabel: 'PAN-9 work', askerEnded: true, issueId: 'PAN-9', title: 'Which region?',
  context: 'background one', choices: [{ label: 'choice one', effect: 'effect one' }], recommended: 0, careful: false, link: 'https://link.example/one',
  allowFreeAnswer: true, askedAt: '2026-12-30T12:00:00.000Z', status: 'open', answer: 'answer one', lastError: null, ...overrides,
});
const QUESTIONS = [
  question({}),
  question({ id: 'q-0000000b', askerLabel: 'PAN-9 helper', askerEnded: false, title: 'Which size?', context: 'background two', choices: [{ label: 'choice two', effect: 'effect two' }], link: 'https://link.example/two', answer: 'answer two', askedAt: '2026-12-30T13:00:00.000Z' }),
];
const HIDDEN = /background|choice (one|two)|effect (one|two)|link\.example|answer (one|two)/;
function questionFeeds(): NeedsYouFeeds {
  return { revision: 1, ages: {}, unanswered: [], feeds: { questions: { questions: QUESTIONS, endedIds: [] } } };
}

describe('agent questions on the wired routes (PAN-8361)', () => {
  const inputs: Record<string, unknown> = {
    waiting: { subjects: [], permissions: [] }, issues: {}, activity: [], managedBots: [],
    flywheel: [{ key: 'line', text: 'Answer q-0000000a', label: 'Answer q-0000000a' }, { key: 'own', text: 'Release?', label: 'Release?' }],
    planUsage: { snapshot: null, warnPercent: 80 },
  };
  const web = HttpRouter.toWebHandler(
    needsYouRouteLayer.pipe(Layer.provideMerge(Layer.succeed(ReadModelService, { getSnapshot: Effect.succeed({ agents: [] }) } as never))) as never,
    { disableLogger: true },
  );
  afterAll(() => web.dispose());
  beforeEach(() => {
    wired.kind = 'token';
    wired.list = createNeedsYouList({
      sources: Object.fromEntries(Object.keys(NEEDS_YOU_INPUT_ROUTES).map((name) => [name, { read: async () => inputs[name] }])) as NeedsYouListDeps['sources'],
      readFeeds: async () => questionFeeds(),
      changed: () => {},
      titleOf: () => undefined,
      projects: () => ({ issue: () => 'overdeck', conversation: () => undefined }),
    }) as never;
  });
  const get = async (path: string) => {
    const response = await web.handler(new Request(`http://dashboard.test${path}`));
    expect(response.status).toBe(200);
    return await response.json() as { items: Array<Record<string, unknown>>; feeds: Record<string, unknown>; list?: Array<{ key: string; decision?: { agentQuestion?: unknown } }> };
  };

  it('lists a question of an ended agent for a token, without background, choices or answer', async () => {
    const { items } = await get('/api/needs-you');
    expect(items.filter(({ kind }) => kind === 'decision')).toEqual([
      { key: 'decision:q-0000000a', kind: 'decision', title: 'Which region?', ask: 'Asked by PAN-9 work, which has ended. The dashboard has the choices.', askedBy: 'PAN-9 work', askerEnded: true, issueId: 'PAN-9', projectKey: 'overdeck', since: '2026-12-30T12:00:00.000Z' },
      { key: 'decision:q-0000000b', kind: 'decision', title: 'Which size?', ask: 'Asked by PAN-9 helper. The dashboard has the choices.', askedBy: 'PAN-9 helper', askerEnded: false, issueId: 'PAN-9', projectKey: 'overdeck', since: '2026-12-30T13:00:00.000Z' },
    ]);
    expect(JSON.stringify(items)).not.toMatch(HIDDEN);
  });

  it('gives a caller that may read the questions the background as before', async () => {
    wired.kind = 'device';
    const { items } = await get('/api/needs-you');
    expect(items.find(({ key }) => key === 'decision:q-0000000a')).toMatchObject({ ask: 'background one', askedBy: 'PAN-9 work', askerEnded: true });
  });

  it('lists a question once when a Flywheel line names it', async () => {
    const { items } = await get('/api/needs-you');
    expect(items.map(({ key }) => key).sort()).toEqual(['decision:q-0000000a', 'decision:q-0000000b', 'flywheel:own']);
  });

  it.each(['/api/needs-you/feeds', '/api/needs-you/feeds?list=1'])('gives a token no question on %s', async (path) => {
    const forToken = await get(path);
    expect(forToken.feeds).not.toHaveProperty('questions');
    expect(JSON.stringify(forToken)).not.toMatch(HIDDEN);
    expect(forToken.list?.some((item) => item.decision?.agentQuestion) ?? false).toBe(false);
    wired.kind = 'device';
    const forPerson = await get(path);
    expect(forPerson.feeds).toHaveProperty('questions');
    if (path.endsWith('list=1')) {
      expect(forToken.list?.map((item) => item.key)).toContain('flywheel:line');
      expect(forPerson.list?.filter((item) => item.decision?.agentQuestion)).toHaveLength(2);
    }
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
