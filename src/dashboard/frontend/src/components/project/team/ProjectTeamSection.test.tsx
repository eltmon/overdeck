import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectTeamSection } from './ProjectTeamSection';
import type { ProjectTeamView } from './useProjectTeam';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-csrf': 't' })),
}));

const CODE = `odi_${'c'.repeat(64)}`;

interface Call {
  method: string;
  url: string;
  body: unknown;
}

/** Answers GET /team with `view` (a function so a test can change it) and records every request. */
function mockFetch(view: () => ProjectTeamView | 'pending', extra: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const key = `${method} ${url}`;
      if (key === 'GET /api/projects/overdeck/team') {
        const current = view();
        if (current === 'pending') return new Promise<Response>(() => {});
        return new Response(JSON.stringify(current), { status: 200 });
      }
      if (key in extra) return new Response(JSON.stringify(extra[key]), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }),
  );
  return calls;
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <ProjectTeamSection projectKey="overdeck" />
    </QueryClientProvider>,
  );
  return { client, ...utils };
}

const SHARED: Extract<ProjectTeamView, { state: 'shared' }> = {
  state: 'shared',
  org: { orgId: 'o1', name: 'Platform' },
  project: { projectId: 'p1', name: 'overdeck' },
  me: { userId: 'u-alice', orgRole: 'owner', access: 'owner' },
  members: [
    { userId: 'u-alice', githubLogin: 'alice', orgRole: 'owner', joinedAt: 1, access: [{ scope: 'instance', projectId: null, role: 'owner' }] },
    { userId: 'u-bob', githubLogin: 'bob', orgRole: 'member', joinedAt: 2, access: [{ scope: 'project', projectId: 'p1', role: 'editor' }] },
  ],
  invitations: [],
  canManage: true,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ProjectTeamSection (PAN-2608)', () => {
  it('shows Loading team… while the view loads', () => {
    mockFetch(() => 'pending');
    renderSection();
    expect(screen.getByText('Loading team…')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Team' })).toBeTruthy();
  });

  it('a signed-out local project shows the forms with disabled submits and the sign-in sentence', async () => {
    mockFetch(() => ({ state: 'local', signedIn: false }));
    renderSection();
    expect(await screen.findByText('This project is local to this machine.')).toBeTruthy();
    expect(screen.getByText(/Sign in to overdeck.ai in/).textContent).toBe('Sign in to overdeck.ai in Settings → Anywhere first.');
    expect((screen.getByRole('button', { name: 'Share with a team' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Join with an invitation' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Link to a team you belong to' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    ['signed-out', 'this machine is signed out of overdeck.ai'],
    ['unsupported', 'overdeck.ai does not offer teams yet. Your project still works locally.'],
    ['unreachable', 'overdeck.ai cannot be reached right now'],
    ['account-refused', 'overdeck.ai refused this machine’s sign-in'],
  ] as const)('unavailable/%s shows its sentence and no member controls', async (reason, text) => {
    mockFetch(() => ({ state: 'unavailable', reason }));
    renderSection();
    expect(await screen.findByText((content) => content.includes(text))).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('denied shows the sentence and Unlink sends DELETE /team/link', async () => {
    const calls = mockFetch(() => ({ state: 'denied', reason: 'not_a_member' }));
    renderSection();
    expect(await screen.findByText('You are no longer a member of this team.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink this project' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/projects/overdeck/team/link')).toBe(true));
  });

  it('a local project loads its team choices only after Link to a team you belong to is clicked', async () => {
    const calls = mockFetch(() => ({ state: 'local', signedIn: true }), {
      'GET /api/projects/overdeck/team/choices': { orgs: [{ orgId: 'o1', name: 'Platform', orgRole: 'member', projects: [{ projectId: 'p1', name: 'overdeck' }] }] },
    });
    renderSection();
    await screen.findByText('This project is local to this machine.');
    expect(calls.some((c) => c.url.endsWith('/team/choices'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Link to a team you belong to' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Link to overdeck' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/team/link'))?.body).toEqual({ orgId: 'o1', projectId: 'p1' }));
    expect(screen.queryByRole('button', { name: 'Add this project to Platform' })).toBeNull();
  });

  it('share and join send their one field', async () => {
    const calls = mockFetch(() => ({ state: 'local', signedIn: true }));
    renderSection();
    await screen.findByText('This project is local to this machine.');
    fireEvent.change(screen.getByLabelText('Team name'), { target: { value: ' Platform ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Share with a team' }));
    fireEvent.change(screen.getByLabelText('Invitation code'), { target: { value: CODE } });
    fireEvent.click(screen.getByRole('button', { name: 'Join with an invitation' }));
    await waitFor(() => {
      expect(calls.find((c) => c.url.endsWith('/team/share'))?.body).toEqual({ teamName: 'Platform' });
      expect(calls.find((c) => c.url.endsWith('/team/join'))?.body).toEqual({ code: CODE });
    });
  });

  it('a member who cannot manage sees rows with no role select and no Remove, and a manager sees both', async () => {
    let view: ProjectTeamView = { ...SHARED, me: { userId: 'u-bob', orgRole: 'member', access: 'editor' }, canManage: false, invitations: null };
    mockFetch(() => view);
    const { client } = renderSection();
    expect(await screen.findAllByTestId('team-member-row')).toHaveLength(2);
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Leave team' })).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'Invite a teammate' })).toBeNull();

    view = SHARED;
    await client.invalidateQueries();
    expect(await screen.findByRole('combobox', { name: 'Team role for bob' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
    expect(screen.getByText('Editor on this project')).toBeTruthy();
  });

  it('a role change and a confirmed removal send their requests', async () => {
    const calls = mockFetch(() => SHARED);
    renderSection();
    fireEvent.change(await screen.findByRole('combobox', { name: 'This project access for bob' }), { target: { value: 'viewer' } });
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ url: '/api/projects/overdeck/team/members/u-bob', body: { access: { scope: 'project', role: 'viewer' } } }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/projects/overdeck/team/members/u-bob')).toBe(true));
  });

  it('a refused change over the daily limit shows its sentence and no error code (PAN-8155)', async () => {
    mockFetch(() => SHARED);
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      init?.method === 'POST' ? new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }) : answer(url, init));
    const { container } = renderSection();
    fireEvent.change(await screen.findByLabelText('GitHub login'), { target: { value: 'carol' } });
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }));
    expect(await screen.findByText('Too many team changes in the last 24 hours. Try again later.')).toBeTruthy();
    expect(container.textContent).not.toMatch(/rate_limited|429/);
  });

  it('a successful invite shows the code once; Done hides it and a reload of the team never shows it again', async () => {
    const calls = mockFetch(() => SHARED, {
      'POST /api/projects/overdeck/team/invitations': { invitationId: 'i1', code: CODE, expiresAt: Date.UTC(2026, 11, 9), invitee: { githubId: 200, githubLogin: 'carol' } },
    });
    const { client, unmount } = renderSection();
    fireEvent.change(await screen.findByLabelText('GitHub login'), { target: { value: 'carol' } });
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }));
    const field = (await screen.findByLabelText('Invitation code')) as HTMLInputElement;
    expect(field.value).toBe(CODE);
    expect(field.readOnly).toBe(true);
    expect(screen.getAllByDisplayValue(CODE)).toHaveLength(1);
    expect(screen.getByText((content) => content.includes('Share it privately; it works once.'))).toBeTruthy();
    expect(calls.find((c) => c.url.endsWith('/team/invitations'))?.body).toEqual({ githubLogin: 'carol', orgRole: 'member', access: { scope: 'project', role: 'editor' } });
    expect(JSON.stringify(client.getQueryData(['project-team', 'overdeck']))).not.toContain(CODE);

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await client.invalidateQueries();
    expect(screen.queryByDisplayValue(CODE)).toBeNull();
    unmount();
    renderSection();
    await screen.findAllByTestId('team-member-row');
    expect(screen.queryByDisplayValue(CODE)).toBeNull();
  });

  it('a refused request shows the plain sentence for its error code', async () => {
    mockFetch(() => ({ state: 'local', signedIn: true }));
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ state: 'local', signedIn: true }), { status: 200 });
      return new Response(JSON.stringify({ error: 'invitation_expired' }), { status: 410 });
    });
    renderSection();
    fireEvent.change(await screen.findByLabelText('Invitation code'), { target: { value: CODE } });
    fireEvent.click(screen.getByRole('button', { name: 'Join with an invitation' }));
    expect(await screen.findByText('That invitation expired. Ask for a new one.')).toBeTruthy();
  });
});

describe('ProjectTeamSection Team inbox (PAN-6521)', () => {
  const INBOX = { principal: { kind: 'operator', login: 'octo-host' }, presenceOptIn: false, unread: 0, notifications: [], pinned: [], snoozed: [] };

  // AC team-dialog-inbox.ac1
  it('a shared view renders the Team inbox after the Shared queue', async () => {
    const calls = mockFetch(() => SHARED, { 'GET /api/team/inbox?project=overdeck': INBOX });
    renderSection();
    const inbox = await screen.findByRole('heading', { name: 'Team inbox' });
    const queue = screen.getByText('Shared queue');
    expect(queue.compareDocumentPosition(inbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await screen.findByText('No notifications.')).toBeTruthy();
    expect(calls.some((call) => call.method === 'GET' && call.url === '/api/team/inbox?project=overdeck')).toBe(true);
  });

  // AC team-dialog-inbox.ac2
  it('a local view renders no Team inbox and asks for none', async () => {
    const calls = mockFetch(() => ({ state: 'local', signedIn: true }));
    renderSection();
    expect(await screen.findByRole('button', { name: 'Share with a team' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Team inbox' })).toBeNull();
    expect(calls.some((call) => call.url.startsWith('/api/team/'))).toBe(false);
  });
});
