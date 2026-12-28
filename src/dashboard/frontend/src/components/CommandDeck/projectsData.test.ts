import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import type { ProjectFeature } from './ProjectTree/ProjectNode';
import {
  fetchProjectPipelineMembership,
  fetchProjects,
  groupProjects,
  isMembershipTransientError,
  isUnscopedConversation,
  MembershipTransientError,
  refreshProjectPipelineMembership,
  resolveConversationProject,
  type RegisteredProjectLite,
} from './projectsData';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({
    'Content-Type': 'application/json',
    'x-overdeck-csrf-token': 'test-token',
  }),
}));

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function feature(issueId: string, projectName: string): ProjectFeature {
  return {
    issueId,
    title: issueId,
    projectName,
    branch: `feature/${issueId.toLowerCase()}`,
    status: 'open',
    stateLabel: 'In Progress',
    agentStatus: null,
    hasPlanning: false,
    hasPrd: false,
    hasState: false,
    isShadow: false,
  };
}

describe('resolveConversationProject', () => {
  const registeredProjects: RegisteredProjectLite[] = [
    { key: 'root-key', name: 'Root Project', path: '/projects/root' },
    { key: 'nested-key', name: 'Nested Project', path: '/projects/root/nested' },
  ];

  it('resolves an explicit association for an isolated handoff cwd', () => {
    expect(resolveConversationProject(
      { projectKey: 'nested-key', cwd: '/isolated/handoff' },
      registeredProjects,
    )).toEqual(registeredProjects[1]);
  });

  it('falls back to cwd containment only when no explicit association exists', () => {
    expect(resolveConversationProject(
      { projectKey: null, cwd: '/projects/root/src' },
      registeredProjects,
    )).toEqual(registeredProjects[0]);
  });

  it('does not override an unknown explicit association with cwd containment', () => {
    expect(resolveConversationProject(
      { projectKey: 'missing', cwd: '/projects/root/src' },
      registeredProjects,
    )).toBeNull();
  });
});

describe('project pipeline membership probes', () => {
  it('rejects a typed unavailable GET body returned with HTTP 200', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      status: 'unavailable',
      reason: 'forge_unavailable',
      message: 'HTTP 404',
      projectKey: 'overdeck',
    }), { status: 200 }));

    await expect(fetchProjectPipelineMembership('overdeck'))
      .rejects.toThrow('HTTP 404 (forge_unavailable)');
  });

  it('accepts a bare membership array returned with HTTP 200', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }));

    await expect(fetchProjectPipelineMembership('overdeck')).resolves.toBe(true);
  });

  it('PAN-3527: classifies the snapshot-loading 503 as transient and carries Retry-After', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      status: 'loading',
      code: 'snapshot_loading',
      error: 'Pipeline membership snapshot is loading',
      projectKey: 'overdeck',
    }), { status: 503, headers: { 'Retry-After': '5' } }));

    const error = await fetchProjectPipelineMembership('overdeck').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MembershipTransientError);
    expect((error as MembershipTransientError).message).toBe('Pipeline membership snapshot is loading');
    expect((error as MembershipTransientError).retryAfterMs).toBe(5_000);
  });

  it('PAN-3527: classifies a non-JSON proxy 502 and a failed fetch as transient', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
    const proxyError = await fetchProjectPipelineMembership('overdeck').catch((e: unknown) => e);
    expect(isMembershipTransientError(proxyError)).toBe(true);
    expect((proxyError as Error).message).toBe('Pipeline membership is temporarily unavailable');

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const networkError = await fetchProjectPipelineMembership('overdeck').catch((e: unknown) => e);
    expect(isMembershipTransientError(networkError)).toBe(true);
    expect((networkError as Error).message).toBe('Failed to fetch');
  });

  it('PAN-3527: keeps a typed unavailable answer and a 500 as settled errors', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      status: 'unavailable',
      reason: 'forge_unavailable',
      message: 'HTTP 404',
      projectKey: 'overdeck',
    }), { status: 200 }));
    const unavailable = await fetchProjectPipelineMembership('overdeck').catch((e: unknown) => e);
    expect(isMembershipTransientError(unavailable)).toBe(false);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    const serverError = await fetchProjectPipelineMembership('overdeck').catch((e: unknown) => e);
    expect(isMembershipTransientError(serverError)).toBe(false);
    expect((serverError as Error).message).toBe('boom');
  });

  it('rejects a typed unavailable POST refresh body returned with HTTP 200', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      status: 'unavailable',
      reason: 'repo_unavailable',
      message: 'Repository missing',
      projectKey: 'overdeck',
    }), { status: 200 }));

    await expect(refreshProjectPipelineMembership('overdeck'))
      .rejects.toThrow('Repository missing (repo_unavailable)');
  });
});

describe('isUnscopedConversation (PAN-1577 grouping precedence)', () => {
  const registeredProjects: RegisteredProjectLite[] = [
    { key: 'krux', name: 'Krux', path: '/home/user/Projects/krux' },
    { key: 'myn', name: 'MYN', path: '/home/user/Projects/myn' },
  ];

  it('prefers the projectKey override over cwd when both are present', () => {
    const conv = { cwd: '/home/user/Projects/krux', projectKey: 'myn' };
    expect(isUnscopedConversation(conv, registeredProjects)).toBe(false);
  });

  it('is unscoped when projectKey is set but matches no registered project, even if cwd would match one', () => {
    const conv = { cwd: '/home/user/Projects/krux', projectKey: 'deleted-project' };
    expect(isUnscopedConversation(conv, registeredProjects)).toBe(true);
  });

  it('falls back to cwd inference when projectKey is null', () => {
    const conv = { cwd: '/home/user/Projects/myn/sub', projectKey: null };
    expect(isUnscopedConversation(conv, registeredProjects)).toBe(false);
  });

  it('is unscoped when projectKey is null and cwd matches no registered project', () => {
    const conv = { cwd: '/home/user/Projects/unrelated', projectKey: null };
    expect(isUnscopedConversation(conv, registeredProjects)).toBe(true);
  });

  it('is unscoped when neither projectKey nor cwd is set', () => {
    expect(isUnscopedConversation({}, registeredProjects)).toBe(true);
  });
});

describe('groupProjects', () => {
  it('sorts project features by numeric issue id', () => {
    const projects = groupProjects([
      feature('PAN-2822', 'Overdeck'),
      feature('PAN-532', 'Overdeck'),
      feature('PAN-806', 'Overdeck'),
      feature('PAN-538', 'Overdeck'),
    ]);

    expect(projects[0].features.map((item) => item.issueId)).toEqual([
      'PAN-532',
      'PAN-538',
      'PAN-806',
      'PAN-2822',
    ]);
  });

  it('preserves project-name ordering', () => {
    const projects = groupProjects([
      feature('PAN-2', 'Zeta'),
      feature('PAN-1', 'Alpha'),
    ]);

    expect(projects.map((project) => project.name)).toEqual(['Alpha', 'Zeta']);
  });
});

describe('fetchProjects (PAN-3527)', () => {
  it('bounds both requests with a timeout so a hung fetch cannot pin the query', async () => {
    fetchMock.mockImplementation(async (input: unknown) => new Response(
      JSON.stringify(input === '/api/registered-projects' ? [{ key: 'overdeck', name: 'Overdeck', path: '/p' }] : []),
      { status: 200 },
    ));

    await expect(fetchProjects({ client: new QueryClient() })).resolves.toEqual([
      expect.objectContaining({ key: 'overdeck', name: 'Overdeck' }),
    ]);

    for (const url of ['/api/issues/resource-allocated?scan=1&kept=1', '/api/registered-projects']) {
      expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    }
  });

  it('says that a project is asleep instead of waiting for its first scan (PAN-7684)', async () => {
    const registered = ['a', 'b'].map((key) => ({ key, name: key, path: `/${key}` }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => Response.json(input === '/api/registered-projects' ? registered : {
      issues: [], scan: { complete: false, projects: { a: { state: 'waiting', asleep: true }, b: { state: 'waiting' } } },
    }));
    expect((await fetchProjects({ client: new QueryClient() })).map((project) => project.scan)).toEqual(['asleep', 'waiting']);
  });

  it('marks the projects the server has not scanned yet (PAN-7251)', async () => {
    const registered = ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, name: key, path: `/${key}` }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => Response.json(input === '/api/registered-projects' ? registered : {
      issues: [{ issueId: 'A-1', projectName: 'a', title: 'x' }],
      scan: { complete: false, projects: { a: { state: 'waiting', keptAt: '2026-12-24T11:12:00.000Z' }, b: { state: 'failed' }, c: { state: 'ready' }, d: { state: 'waiting', nextTryAt: '2026-12-24T11:13:00.000Z' }, e: { state: 'waiting', deferred: true } } },
    }));

    const projects = await fetchProjects({ client: new QueryClient() });
    expect(projects.map((project) => [project.key, project.scan, project.features.length]))
      .toEqual([['a', 'waiting', 1], ['b', 'failed', 0], ['c', undefined, 0], ['d', 'waiting', 0], ['e', 'deferred', 0]]);
    expect(projects.map((project) => project.nextTryAt)).toEqual([undefined, undefined, undefined, '2026-12-24T11:13:00.000Z', undefined]);
    expect(projects.map((project) => project.keptAt)).toEqual(['2026-12-24T11:12:00.000Z', undefined, undefined, undefined, undefined]);
  });
});

describe('fetchProjects and the registered projects query (PAN-7369)', () => {
  const REGISTRY = '/api/registered-projects';
  const project = (key: string) => ({ key, name: key, path: `/${key}` });
  const asked = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(path)).length;
  const observeRegistry = (client: QueryClient) => new QueryObserver(client, { queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 }).subscribe(() => {});

  it('joins a read of the page that is under way, and sends a new one after the answer', async () => {
    fetchMock.mockImplementation(async (input: unknown) => Response.json(input === REGISTRY ? [project('a')] : []));
    const client = new QueryClient();
    const unsubscribe = observeRegistry(client);

    await expect(fetchProjects({ client })).resolves.toHaveLength(1);
    expect(asked(REGISTRY)).toBe(1);

    await fetchProjects({ client });
    expect(asked(REGISTRY)).toBe(2);
    unsubscribe();
  });

  it('shows a project added in between when the deck list is invalidated first, as App does', async () => {
    const registry = [project('a')];
    fetchMock.mockImplementation(async (input: unknown) => Response.json(input === REGISTRY ? [...registry] : []));
    const client = new QueryClient();
    const unsubscribe = observeRegistry(client);
    const deck = new QueryObserver(client, { queryKey: ['command-deck-projects'], queryFn: fetchProjects, staleTime: Infinity });
    const unsubscribeDeck = deck.subscribe(() => {});
    await vi.waitFor(() => expect(deck.getCurrentResult().data).toHaveLength(1));

    registry.push(project('b'));
    void client.invalidateQueries({ queryKey: ['command-deck-projects'] });
    void client.invalidateQueries({ queryKey: ['registered-projects'] });

    await vi.waitFor(() => expect(deck.getCurrentResult().data?.map(({ key }) => key)).toEqual(['a', 'b']));
    expect(deck.getCurrentResult().failureCount).toBe(0);
    unsubscribe();
    unsubscribeDeck();
  });
});
