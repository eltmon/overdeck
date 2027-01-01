import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boot = vi.hoisted(() => ({ startBootRequests: vi.fn(), initTelemetry: vi.fn(async () => undefined), ensureDashboardSession: vi.fn(async () => undefined) }));

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  ensureDashboardSession: boot.ensureDashboardSession,
  // PAN-6521: the Team inbox and notes panels send presence heartbeats.
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }),
}));

// main.tsx's operator tree and boot work, stubbed so the test sees only which tree it mounts.
vi.mock('../../App', () => ({ default: () => <div>operator app</div> }));
vi.mock('../../lib/bootRequests', () => ({ startBootRequests: boot.startBootRequests }));
vi.mock('../../lib/telemetry', () => ({ initTelemetry: boot.initTelemetry }));
vi.mock('../../lib/requestFailures', () => ({ installRequestFailureObserver: () => undefined }));
vi.mock('../../lib/queryRecovery', () => ({ installQueryRecovery: () => undefined }));
vi.mock('../../recovery', () => ({ installRecovery: () => undefined, RootErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('../../hooks/useDesignLanguage', () => ({ useDesignLanguage: { getState: () => ({ reconcileFromServer: async () => undefined }) } }));
vi.mock('../../hooks/useColorTheme', () => ({ useColorTheme: { getState: () => ({ reconcileFromServer: async () => undefined }) } }));
vi.mock('../../App/routes', () => ({ normalizeCurrentRoute: () => undefined, phoneIssueAddress: () => null }));
vi.mock('../DialogProvider', () => ({ DialogProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('../DisplayCurrencyBootstrap', () => ({ DisplayCurrencyBootstrap: () => null }));
vi.mock('../chat/LinkPullRequestDialog', () => ({ LinkPullRequestDialogHost: () => null }));
vi.mock('../skills/SkillsPanel', () => ({ SkillsPanelHost: () => null }));
vi.mock('../chat/ConversationScheduleDialog', () => ({ ConversationScheduleDialogHost: () => null }));
vi.mock('../chat/PullHereDialog', () => ({ PullHereDialogHost: () => null }));
vi.mock('../chat/continueOnDevice/ContinueOnDeviceDialog', () => ({ ContinueOnDeviceDialogHost: () => null }));
vi.mock('../newConversation/NewConversationDialog', () => ({ NewConversationDialogHost: () => null }));
vi.mock('../chat/sharing/ShareDialog', () => ({ ShareDialogHost: () => null }));
vi.mock('../project/team/projectTeamDialog', () => ({ ProjectTeamDialogHost: () => null }));
vi.mock('../Settings/anywhere/AnywhereDialogHost', () => ({ AnywhereDialogHost: () => null }));
vi.mock('../AgentRequestDialogHost', () => ({ AgentRequestDialogHost: () => null }));
vi.mock('../RestartRecoveryDialog', () => ({ RestartRecoveryDialogHost: () => null }));
vi.mock('../Stage/panes/browser/extensions/ExtensionDialogHost', () => ({ ExtensionDialogHost: () => null }));
vi.mock('../chat/ImageLightbox', () => ({ ImageLightboxHost: () => null }));
vi.mock('../open/FileOverlayHost', () => ({ FileOverlayHost: () => null }));

import { isMemberPage, MemberApp } from './MemberApp';

type Answer = { status: number; body: unknown } | 'pending';

const EMPTY_INBOX = { principal: { kind: 'member', userId: 'u-vee', login: 'vee' }, presenceOptIn: false, unread: 0, notifications: [], pinned: [], snoozed: [] };

function mockFetch(routes: Record<string, () => Answer>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const answer = routes[url]?.() ?? { status: 404, body: { error: 'not stubbed' } };
    if (answer === 'pending') return new Promise<Response>(() => {});
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }));
}

function renderApp() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemberApp />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  boot.ensureDashboardSession.mockReset();
  boot.ensureDashboardSession.mockResolvedValue(undefined);
  boot.startBootRequests.mockReset();
  boot.initTelemetry.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('MemberApp (PAN-630)', () => {
  // AC ui-member-page.ac1
  it('shows a loading state, then each project with its role and its shared queue (PAN-6520)', async () => {
    let meAnswer: Answer = 'pending';
    mockFetch({
      '/api/team/me': () => meAnswer,
      '/api/team/inbox?project=alpha': () => ({ status: 200, body: EMPTY_INBOX }),
      '/api/team/projects/alpha/queue': () => ({ status: 200, body: {
        projectKey: 'alpha', principal: { kind: 'member', userId: 'u-vee', login: 'vee' }, role: 'viewer', canAnswer: false,
        generatedAt: '2026-12-14T00:00:00.000Z', messages: [], assignees: [],
        tasks: [
          { issueId: 'ALP-1', title: 'Fix the login', state: 'In Progress', owner: { kind: 'member', userId: 'u-mate', login: 'mate' }, ownerRevision: 0, ownerStatus: 'active', agents: [{ agentId: 'agent-alp-1', role: 'work', status: 'running' }], decisions: [] },
          { issueId: 'ALP-2', title: 'Tidy the docs', state: 'Todo', owner: { kind: 'operator', login: 'octo-host' }, ownerRevision: 2, ownerStatus: 'active', agents: [], decisions: [] },
        ],
      } }),
    });
    const { unmount } = renderApp();
    expect(screen.getByText('Loading your shared projects…')).toBeTruthy();
    unmount();

    meAnswer = { status: 200, body: { principal: { kind: 'member', login: 'vee', orgId: 'o1' }, projects: [{ projectKey: 'alpha', name: 'Alpha', role: 'viewer' }] } };
    renderApp();
    expect(await screen.findByText('Alpha')).toBeTruthy();
    expect(screen.getByText('viewer')).toBeTruthy();
    expect(await screen.findByText('Fix the login')).toBeTruthy();
    expect(screen.getByText('mate')).toBeTruthy();
    expect(screen.getByText('octo-host')).toBeTruthy();
    // PAN-6521: a viewer reads team notes too, so the only buttons are the inbox's Mark all read and the task rows' Notes.
    expect(screen.queryAllByRole('button').map((button) => button.textContent)).toEqual(['Mark all read', 'Notes', 'Notes']);
    expect(boot.ensureDashboardSession).toHaveBeenCalled();
  });

  it('shows the empty state when nothing is shared', async () => {
    mockFetch({ '/api/team/me': () => ({ status: 200, body: { principal: { kind: 'member', login: 'vee', orgId: 'o1' }, projects: [] } }) });
    renderApp();
    expect(await screen.findByText('No shared projects.')).toBeTruthy();
  });

  // AC ui-member-page.ac2
  it('shows the revoked text for a 401', async () => {
    mockFetch({ '/api/team/me': () => ({ status: 401, body: { error: 'unauthorized' } }) });
    renderApp();
    expect((await screen.findByRole('alert')).textContent).toBe('This access was revoked. Ask the host for a new link.');
  });

  // AC ui-member-page.ac3
  it('shows the unavailable text for a 503', async () => {
    mockFetch({ '/api/team/me': () => ({ status: 503, body: { error: 'team-unavailable' } }) });
    renderApp();
    expect((await screen.findByRole('alert')).textContent).toBe('The host cannot check team access right now.');
  });

  it('shows the revoked text when the pairing link was refused', async () => {
    boot.ensureDashboardSession.mockRejectedValue(Object.assign(new Error('Pairing failed: unknown or already used pairing credential'), { status: 401 }));
    mockFetch({});
    renderApp();
    expect((await screen.findByRole('alert')).textContent).toBe('This access was revoked. Ask the host for a new link.');
  });
});

describe('MemberApp team notes (PAN-6521)', () => {
  const QUEUE = (projectKey: string) => ({
    projectKey, principal: { kind: 'member', userId: 'u-mate', login: 'mate' }, role: 'editor', canAnswer: true,
    generatedAt: '2026-12-14T00:00:00.000Z', messages: [], assignees: [],
    tasks: [{ issueId: `${projectKey.slice(0, 3).toUpperCase()}-1`, title: `Task of ${projectKey}`, state: 'Todo', owner: null, ownerRevision: 0, ownerStatus: null, agents: [], decisions: [] }],
  });
  const ME = { principal: { kind: 'member', login: 'mate', orgId: 'o1' }, projects: [{ projectKey: 'alpha', name: 'Alpha', role: 'editor' }, { projectKey: 'beta', name: 'Beta', role: 'editor' }] };
  const NOTES = { projectKey: 'alpha', issueId: 'ALP-1', title: 'Task of alpha', principal: { kind: 'member', userId: 'u-mate', login: 'mate' }, canPost: true, notes: [], subscription: { following: false, pinned: false, snoozedUntil: null }, viewers: [], presenceOptIn: false };

  function calls(url: string): number {
    return vi.mocked(fetch).mock.calls.filter(([called, init]) => called === url && (init as RequestInit | undefined)?.method !== 'POST').length;
  }

  // AC member-page.ac1
  it('reads one Team inbox per shared project and renders it before that project\'s queue', async () => {
    mockFetch({
      '/api/team/me': () => ({ status: 200, body: ME }),
      '/api/team/inbox?project=alpha': () => ({ status: 200, body: EMPTY_INBOX }),
      '/api/team/inbox?project=beta': () => ({ status: 200, body: EMPTY_INBOX }),
      '/api/team/projects/alpha/queue': () => ({ status: 200, body: QUEUE('alpha') }),
      '/api/team/projects/beta/queue': () => ({ status: 200, body: QUEUE('beta') }),
    });
    renderApp();
    expect(await screen.findByText('Task of beta')).toBeTruthy();
    expect(await screen.findAllByRole('heading', { name: 'Team inbox' })).toHaveLength(2);
    expect(calls('/api/team/inbox?project=alpha')).toBe(1);
    expect(calls('/api/team/inbox?project=beta')).toBe(1);
    const [firstInbox] = screen.getAllByRole('heading', { name: 'Team inbox' });
    expect(firstInbox!.compareDocumentPosition(screen.getByText('Task of alpha')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // AC member-page.ac2
  it("toggles a task's notes with its Notes button", async () => {
    mockFetch({
      '/api/team/me': () => ({ status: 200, body: { ...ME, projects: [ME.projects[0]] } }),
      '/api/team/inbox?project=alpha': () => ({ status: 200, body: EMPTY_INBOX }),
      '/api/team/projects/alpha/queue': () => ({ status: 200, body: QUEUE('alpha') }),
      '/api/team/projects/alpha/issues/ALP-1/notes': () => ({ status: 200, body: NOTES }),
    });
    renderApp();
    const notes = await screen.findByRole('button', { name: 'Notes' });
    expect(notes.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(notes);
    expect(notes.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByText('No notes yet.')).toBeTruthy();
    expect(calls('/api/team/projects/alpha/issues/ALP-1/notes')).toBeGreaterThanOrEqual(1);
    fireEvent.click(notes);
    expect(notes.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('No notes yet.')).toBeNull();
  });

  // AC member-page.ac3
  it('shows the revoked text when the inbox answers 401', async () => {
    mockFetch({
      '/api/team/me': () => ({ status: 200, body: { ...ME, projects: [ME.projects[0]] } }),
      '/api/team/inbox?project=alpha': () => ({ status: 401, body: { error: 'unauthorized' } }),
      '/api/team/projects/alpha/queue': () => ({ status: 200, body: QUEUE('alpha') }),
    });
    renderApp();
    expect((await screen.findByRole('alert')).textContent).toBe('This access was revoked. Ask the host for a new link.');
  });
});

describe('main.tsx on /team (PAN-630 D-11)', () => {
  async function bootAt(path: string) {
    window.history.replaceState(null, '', path);
    document.body.innerHTML = '<div id="root"></div>';
    mockFetch({ '/api/team/me': () => 'pending' });
    vi.resetModules();
    await act(async () => {
      await import('../../main');
    });
  }

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('recognizes only the /team path', () => {
    expect(isMemberPage('/team')).toBe(true);
    expect(isMemberPage('/team/')).toBe(true);
    expect(isMemberPage('/')).toBe(false);
    expect(isMemberPage('/teams')).toBe(false);
  });

  // AC ui-member-page.ac4
  it('mounts MemberApp and not App on /team, with no operator boot requests', async () => {
    await bootAt('/team');
    expect(document.body.textContent).toContain('Loading your shared projects…');
    expect(document.body.textContent).not.toContain('operator app');
    expect(boot.startBootRequests).not.toHaveBeenCalled();
    expect(boot.initTelemetry).not.toHaveBeenCalled();
  });

  // AC ui-member-page.ac4
  it('mounts App on / as before', async () => {
    await bootAt('/');
    expect(document.body.textContent).toContain('operator app');
    expect(boot.startBootRequests).toHaveBeenCalledTimes(1);
    expect(boot.initTelemetry).toHaveBeenCalledTimes(1);
  });
});
