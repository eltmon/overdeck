import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AddMemberRepository, issueMembersQueryKey, membersStatusPollInterval, useIssueMembers } from './AddMemberRepository';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const HOME = { key: 'overdeck', isHome: true, branch: 'feature/pan-1', defaultBranch: 'main', targetBranch: 'main', state: 'ready' };
const DEPLOY = { key: 'deploy', isHome: false, branch: 'feature/pan-1', defaultBranch: 'main', targetBranch: 'release', state: 'ready' };

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

interface PostBody { projects: string[]; intent: string; dryRun: boolean }

function server(options: { home?: string | null; attachFails?: boolean } = {}) {
  let members = [HOME];
  const posts: PostBody[] = [];
  let memberGets = 0;
  const home = options.home === undefined ? 'overdeck' : options.home;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/issues/PAN-1/members' && !init?.method) {
      memberGets += 1;
      return json({ issueId: 'PAN-1', home, members: home === null ? [] : members });
    }
    if (url === '/api/issues/PAN-1/members' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as PostBody;
      posts.push(body);
      const key = body.projects[0]!;
      if (body.dryRun) {
        const target = key === 'deploy' ? 'release' : 'main';
        return json({
          issueId: 'PAN-1', home: 'overdeck', dryRun: true, steps: [],
          members: [HOME, ...body.projects.map((project) => ({ key: project, isHome: false, path: `/ws/.members/${project}`, branch: 'feature/pan-1', defaultBranch: 'main', targetBranch: target, state: 'planned' }))],
        });
      }
      if (options.attachFails) return json({ error: 'deploy has uncommitted changes' }, 409);
      members = [HOME, DEPLOY];
      return json({ issueId: 'PAN-1', home: 'overdeck', dryRun: false, steps: [], members });
    }
    if (url === '/api/registered-projects') {
      return json([{ key: 'overdeck', path: '/p/overdeck' }, { key: 'deploy', path: '/p/deploy' }, { key: 'billing', path: '/p/billing' }]);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { posts, memberGets: () => memberGets };
}

function renderIt() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><AddMemberRepository issueId="PAN-1" /></QueryClientProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AddMemberRepository', () => {
  it('previews each selected project with its own dry run before any attach', async () => {
    const api = server();
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'Add repository' }));

    const picker = await screen.findByTestId('add-member-picker');
    expect(within(picker).queryByRole('checkbox', { name: 'overdeck' })).toBeNull();
    fireEvent.click(within(picker).getByRole('checkbox', { name: 'deploy' }));
    fireEvent.click(within(picker).getByRole('checkbox', { name: 'billing' }));

    await waitFor(() => expect(screen.getByTestId('add-member-preview-deploy')).toHaveTextContent('feature/pan-1 from main · target release'));
    await waitFor(() => expect(screen.getByTestId('add-member-preview-billing')).toHaveTextContent('feature/pan-1 from main · target main'));
    expect(api.posts).toEqual([
      { projects: ['deploy'], intent: 'attach', dryRun: true },
      { projects: ['billing'], intent: 'attach', dryRun: true },
    ]);
    expect(screen.getByRole('button', { name: 'Confirm 2 repositories' })).toBeEnabled();
  });

  it('attach and refresh', async () => {
    const api = server();
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'Add repository' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'deploy' }));
    const confirm = screen.getByRole('button', { name: 'Confirm' });
    await waitFor(() => expect(confirm).toBeEnabled());
    const getsBefore = api.memberGets();

    fireEvent.click(confirm);

    expect(await screen.findByTestId('issue-member-deploy')).toHaveTextContent('deploy');
    expect(api.posts.filter((post) => !post.dryRun)).toEqual([{ projects: ['deploy'], intent: 'attach', dryRun: false }]);
    expect(api.memberGets()).toBeGreaterThan(getsBefore);
    expect(screen.queryByTestId('add-member-picker')).toBeNull();
  });

  it('shows the attach refusal and keeps the picker open', async () => {
    server({ attachFails: true });
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'Add repository' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'deploy' }));
    const confirm = screen.getByRole('button', { name: 'Confirm' });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    expect(await screen.findByRole('alert')).toHaveTextContent('Attach failed: deploy has uncommitted changes');
    expect(screen.getByTestId('add-member-picker')).toBeTruthy();
  });

  it('renders nothing for an issue with no home project', async () => {
    const api = server({ home: null });
    renderIt();
    await waitFor(() => expect(api.memberGets()).toBe(1));
    expect(screen.queryByRole('button', { name: 'Add repository' })).toBeNull();
    expect(screen.queryByTestId('issue-members')).toBeNull();
  });
});

describe('useIssueMembers', () => {
  function readMembers(answer: () => Response) {
    vi.stubGlobal('fetch', vi.fn(async () => answer()));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    return { client, ...renderHook(() => useIssueMembers('PAN-1'), { wrapper }) };
  }

  it('gives null when the server cannot read the membership record (409)', async () => {
    const { result } = readMembers(() => json({ error: 'membership record is corrupt' }, 409));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.data).toBeNull();
    expect(result.current.isError).toBe(false);
  });

  it('keeps the members of a good read when a later read fails otherwise', async () => {
    let answer = json({ issueId: 'PAN-1', home: 'overdeck', members: [HOME, DEPLOY] });
    const { client, result } = readMembers(() => answer);
    await waitFor(() => expect(result.current.data?.members).toHaveLength(2));
    answer = json({ error: 'restarting' }, 500);
    await act(() => client.invalidateQueries({ queryKey: issueMembersQueryKey('PAN-1') }));
    await waitFor(() => expect(client.getQueryState(issueMembersQueryKey('PAN-1'))?.status).toBe('error'));
    expect(result.current.data?.members).toHaveLength(2);
  });
});

describe('membersStatusPollInterval', () => {
  it('polls every 60 s while a blocker or an open member PR remains, and stops once nothing can change', () => {
    const member = (key: string, extra: Record<string, unknown> = {}) => ({ key, isHome: key === 'service', branch: 'feature/svc-42', defaultBranch: 'main', targetBranch: 'main', state: 'ready', ...extra });
    const base = { issueId: 'SVC-42', home: 'service' };
    expect(membersStatusPollInterval({ ...base, members: [member('service')] })).toBe(false);
    expect(membersStatusPollInterval({ ...base, members: [member('service', { pr: { state: 'open' } })] } as never)).toBe(60_000);
    expect(membersStatusPollInterval({ ...base, members: [member('service', { pr: { state: 'merged' } }), member('deploy', { pr: { state: 'open' } })] } as never)).toBe(60_000);
    expect(membersStatusPollInterval({ ...base, blockers: [{ kind: 'release-wait', message: 'Waiting for library tag v2.4.0' }], members: [member('service'), member('deploy')] } as never)).toBe(60_000);
    expect(membersStatusPollInterval({ ...base, members: [member('service', { pr: { state: 'merged' } }), member('deploy', { pr: { state: 'merged' } })] } as never)).toBe(false);
  });
});
