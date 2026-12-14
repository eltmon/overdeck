import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DashboardAccessPanel } from './DashboardAccessPanel';
import { ProjectTeamSection } from './ProjectTeamSection';
import { dashboardAccessQueryKey, type DashboardAccessCredential } from './useDashboardAccess';
import type { ProjectTeamView } from './useProjectTeam';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-csrf': 't' })),
}));

const CODE = `odp_${'d'.repeat(64)}`;
const ACCESS_URL = '/api/projects/overdeck/team/dashboard-access';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

type Answer = { status: number; body: unknown } | 'pending';

/** Answers each `METHOD url` from `routes` (functions so a test can change them) and records every request. */
function mockFetch(routes: Record<string, () => Answer>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const answer = routes[`${method} ${url}`]?.() ?? { status: 200, body: { ok: true } };
      if (answer === 'pending') return new Promise<Response>(() => {});
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    }),
  );
  return calls;
}

const SHARED: Extract<ProjectTeamView, { state: 'shared' }> = {
  state: 'shared',
  org: { orgId: 'o1', name: 'Platform' },
  project: { projectId: 'p1', name: 'overdeck' },
  me: { userId: 'u-alice', orgRole: 'owner', access: 'owner' },
  members: [
    { userId: 'u-alice', githubLogin: 'alice', orgRole: 'owner', joinedAt: 1, access: [{ scope: 'instance', projectId: null, role: 'owner' }] },
    { userId: 'u-bob', githubLogin: 'bob', orgRole: 'member', joinedAt: 2, access: [{ scope: 'project', projectId: 'p1', role: 'editor' }] },
    { userId: 'u-cy', githubLogin: 'cy', orgRole: 'member', joinedAt: 3, access: [{ scope: 'project', projectId: 'p1', role: 'viewer' }] },
  ],
  invitations: [],
  canManage: true,
};

const BOB_CREDENTIAL: DashboardAccessCredential = {
  tokenId: 't1', userId: 'u-bob', login: 'bob', createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: null,
  activeWork: [{ issueId: 'PAN-9', agentId: 'agent-pan-9' }],
};

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <DashboardAccessPanel projectKey="overdeck" view={SHARED} />
    </QueryClientProvider>,
  );
  return { client, ...utils };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('DashboardAccessPanel (PAN-630)', () => {
  // AC ui-access-panel.ac1
  it('shows the loading text while the access list loads', () => {
    mockFetch({ [`GET ${ACCESS_URL}`]: () => 'pending' });
    renderPanel();
    expect(screen.getByText('Loading dashboard access…')).toBeTruthy();
  });

  // AC ui-access-panel.ac1
  it('shows the empty text, one row per teammate and the editor warning for an empty list', async () => {
    mockFetch({ [`GET ${ACCESS_URL}`]: () => ({ status: 200, body: { credentials: [] } }) });
    renderPanel();
    expect(await screen.findByText('No teammate has dashboard access yet.')).toBeTruthy();
    expect(screen.getByText('bob')).toBeTruthy();
    expect(screen.getByText('cy')).toBeTruthy();
    expect(screen.queryByText('alice')).toBeNull();
    expect(screen.getAllByText('Editors can run commands on this machine through agents and terminals.')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Give dashboard access' })).toHaveLength(2);
  });

  // AC ui-access-panel.ac1
  it('shows a denied message for a 403', async () => {
    mockFetch({ [`GET ${ACCESS_URL}`]: () => ({ status: 403, body: { error: 'insufficient_scope' } }) });
    renderPanel();
    expect((await screen.findByRole('alert')).textContent).toBe('You cannot manage dashboard access from this session.');
  });

  it('shows an unavailable message for a 5xx', async () => {
    mockFetch({ [`GET ${ACCESS_URL}`]: () => ({ status: 502, body: { error: 'unreachable' } }) });
    renderPanel();
    expect((await screen.findByRole('alert')).textContent).toBe('Dashboard access cannot be loaded right now. Try again later.');
  });

  // AC ui-access-panel.ac2
  it('shows the grant link once, then hides it after the access list refetches', async () => {
    const calls = mockFetch({
      [`GET ${ACCESS_URL}`]: () => ({ status: 200, body: { credentials: [] } }),
      [`POST ${ACCESS_URL}`]: () => ({ status: 200, body: { code: CODE, expiresAt: '2026-12-14T00:10:00.000Z' } }),
    });
    const { client } = renderPanel();
    await screen.findByText('No teammate has dashboard access yet.');
    fireEvent.click(screen.getAllByRole('button', { name: 'Give dashboard access' })[0]!);

    const field = await screen.findByLabelText('Dashboard access link for bob');
    expect((field as HTMLInputElement).value).toBe(`${window.location.origin}/team#pair=${CODE}`);
    expect((field as HTMLInputElement).readOnly).toBe(true);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(screen.getByText(/It works once\./)).toBeTruthy();
    expect(calls.find((call) => call.method === 'POST')).toMatchObject({ body: { userId: 'u-bob' }, headers: { 'x-csrf': 't' } });

    await client.invalidateQueries({ queryKey: dashboardAccessQueryKey('overdeck') });
    await waitFor(() => expect(screen.queryByLabelText('Dashboard access link for bob')).toBeNull());
  });

  // AC ui-access-panel.ac3
  it('revokes a live credential with a DELETE that carries the dashboard mutation headers', async () => {
    const calls = mockFetch({ [`GET ${ACCESS_URL}`]: () => ({ status: 200, body: { credentials: [BOB_CREDENTIAL] } }) });
    renderPanel();
    expect(await screen.findByText('PAN-9')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'DELETE')).toBe(true));
    expect(calls.find((call) => call.method === 'DELETE')).toMatchObject({ url: `${ACCESS_URL}/t1`, headers: { 'x-csrf': 't' } });
  });
});

describe('ProjectTeamSection with dashboard access (PAN-630)', () => {
  function renderSection(view: ProjectTeamView) {
    mockFetch({
      'GET /api/projects/overdeck/team': () => ({ status: 200, body: view }),
      [`GET ${ACCESS_URL}`]: () => ({ status: 200, body: { credentials: [] } }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ProjectTeamSection projectKey="overdeck" />
      </QueryClientProvider>,
    );
  }

  // AC ui-access-panel.ac4
  it('renders neither panel when the viewer cannot manage the team', async () => {
    renderSection({ ...SHARED, canManage: false, me: { userId: 'u-cy', orgRole: 'member', access: 'viewer' } });
    expect(await screen.findByText(/Shared with Platform/)).toBeTruthy();
    expect(screen.queryByText('Dashboard access')).toBeNull();
    expect(screen.queryByText('Access log')).toBeNull();
  });

  it('renders both panels for an owner', async () => {
    renderSection(SHARED);
    expect(await screen.findByText('Dashboard access')).toBeTruthy();
    expect(screen.getByText('Access log')).toBeTruthy();
  });
});
