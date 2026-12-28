/** PAN-7686: the page of one organization on GitHub. The server is a fake that counts what it is asked. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowseOrganizationPage } from '../BrowseOrganizationPage';
import { TestDeckNavigationProvider, type DeckNavigationCall } from '../../components/frame/deck/deckNavigation';
import { AddProjectDialogHost } from '../../components/project/new/AddProjectDialog';
import { useAddProjectDialog } from '../../components/project/new/addProjectDialogStore';
import type { CatalogProblem, CatalogRepository, RepositoriesPage } from '../../lib/organizationCatalog';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/wsTransport')>(),
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }),
}));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const READ_AT = '2026-12-27T12:00:00.000Z';

function repository(index: number, extra: Partial<CatalogRepository> = {}): CatalogRepository {
  return {
    id: `R_${index}`, nameWithOwner: `acme/repo-${index}`, description: null, language: 'Go', isArchived: false, isFork: false,
    pushedAt: '2026-12-27T09:00:00.000Z', cloneUrl: `git@github.com:acme/repo-${index}.git`, ...extra,
  };
}

/** What GitHub has, and what the server was asked. A test changes it as it goes. */
let github: { account: string; repositories: CatalogRepository[]; readAt: string; problem: CatalogProblem | null; withheld: boolean };
/** What is here: stars of repositories by id, projects and their stars. */
let here: { stars: string[]; projects: Array<{ key: string; name: string; path: string; githubRepo: string | null }>; projectStars: string[]; refuseStars: boolean };
/** What the server says about the address of repo-1 in the clone form. */
const CLONE = {
  mode: 'clone', key: 'repo-1', name: 'repo-1', path: '/home/op/Projects/repo-1', parentDir: '/home/op/Projects', homeDir: '/home/op',
  provider: 'github', repoSlug: 'acme/repo-1', defaultBranch: 'main', remoteChecked: true, isGitRepository: true, gitRoot: null,
  proposedIssuePrefix: 'REPO', wouldClone: true, wouldGitInit: false, willCreateMainWorkspace: true, registeredKeyAtPath: null, findings: [],
};
/** Every request about GitHub. */
let asked: string[];
let posted: Array<[string, unknown]>;

async function local(path: string, init?: RequestInit): Promise<Response> {
  if (init?.method !== 'POST') return Response.json(path === '/api/registered-projects' ? here.projects : { stars: here.projectStars, lastUsed: {}, open: [] });
  const body = JSON.parse(String(init.body)) as { id?: string; key?: string; starred: boolean; url?: string };
  if (path === '/api/projects/resolve') return Response.json({ ...CLONE, cloneUrl: body.url });
  posted.push([path, body]);
  if (path === '/api/projects') return Response.json({ key: 'repo-1', name: 'repo-1', path: CLONE.path });
  if (here.refuseStars) return Response.json({ error: 'no' }, { status: 500 });
  const toggled = (all: string[], one: string) => (body.starred ? [...all, one] : all.filter((entry) => entry !== one));
  if (path === '/api/registered-projects/personal/star') {
    here.projectStars = toggled(here.projectStars, body.key!);
    return Response.json({ stars: here.projectStars, lastUsed: {}, open: [] });
  }
  here.stars = toggled(here.stars, body.id!);
  return Response.json({ id: body.id, starred: body.starred });
}

function answer(url: URL): unknown {
  if (github.problem) return url.pathname.endsWith('/repositories') ? { problem: github.problem } : { account: null, organizations: [], problem: github.problem };
  if (url.pathname === '/api/github/organizations') {
    return { account: github.account, organizations: [{ login: 'acme', name: 'Acme Inc' }, { login: 'other', name: null }] };
  }
  const listed = github.repositories.filter((entry) => (
    (!entry.isArchived || url.searchParams.has('archived')) && (!entry.isFork || url.searchParams.has('forks'))
  ));
  const start = Number(url.searchParams.get('after') ?? 0);
  const next = start + 100;
  return {
    account: github.account, organization: { login: 'acme', name: 'Acme Inc' }, total: listed.length, all: github.repositories.length,
    repositories: listed.slice(start, next), next: next < listed.length ? String(next) : null, withheld: github.withheld, readAt: github.readAt,
    ...(start === 0 ? { starred: github.repositories.filter((entry) => here.stars.includes(entry.id)) } : {}), starredIds: here.stars,
  } satisfies RepositoriesPage;
}

let client: QueryClient;
let navigated: DeckNavigationCall[];
let leavePage: () => void;
/** As in the app: the dialog lies over the page, and a new project takes its place. */
function App() {
  const [left, setLeft] = useState(false);
  leavePage = () => setLeft(true);
  return (
    <QueryClientProvider client={client}>
      <TestDeckNavigationProvider calls={navigated}>
        {!left && <BrowseOrganizationPage />}
        <AddProjectDialogHost onCreated={() => leavePage()} />
      </TestDeckNavigationProvider>
    </QueryClientProvider>
  );
}
const open = (address: string) => {
  window.history.replaceState(null, '', address);
  return render(<App />);
};
const names = () => [...document.querySelectorAll('[data-testid^="browse-repository-"]')].map((row) => row.getAttribute('data-testid')!.replace('browse-repository-', ''));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const REPOSITORIES = '/api/github/organizations/repositories?org=acme';

beforeEach(() => {
  asked = [];
  posted = [];
  navigated = [];
  here = { stars: [], projects: [], projectStars: [], refuseStars: false };
  toast.error.mockReset();
  github = { account: 'me', repositories: Array.from({ length: 200 }, (_, i) => repository(i)), readAt: READ_AT, problem: null, withheld: false };
  client = new QueryClient();
  useAddProjectDialog.getState().hide();
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST' || !input.startsWith('/api/github/')) return local(input, init);
    asked.push(input);
    return Response.json(answer(new URL(input, 'http://localhost')));
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the choice of an organization', () => {
  it('names the organizations of the account, and one click opens one', async () => {
    open('/projects/browse');
    expect(screen.getByRole('heading', { name: 'Browse an organization' })).toBeInTheDocument();
    expect(await screen.findByText('Organizations of me')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'other' })).toBeInTheDocument();
    click('Acme Inc');
    expect(await screen.findByRole('heading', { name: 'Acme Inc on GitHub' })).toBeInTheDocument();
    expect(window.location.search).toBe('?org=acme');
    expect(asked).toEqual(['/api/github/organizations', REPOSITORIES]);
  });

  it('opens a typed name or a link, also when GitHub names no organization', async () => {
    github.problem = { reason: 'no-access', message: 'Missing scope read:org', account: 'me' };
    open('/projects/browse');
    expect(await screen.findByRole('alert')).toHaveTextContent('GitHub does not show the organizations to me.Missing scope read:org');
    github.problem = null;
    const field = screen.getByLabelText('Name or link of an organization');
    fireEvent.change(field, { target: { value: 'not a name' } });
    click('Open');
    expect(screen.getByText('This is not the name of an organization on GitHub.')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'https://github.com/acme/repo-1' } });
    click('Open');
    expect(await screen.findByRole('heading', { name: 'Acme Inc on GitHub' })).toBeInTheDocument();
    click('Another organization');
    expect(await screen.findByText('Organizations of me')).toBeInTheDocument();
  });
});

describe('the repositories', () => {
  it('shows 100, and reads the next page only when all of them are shown', async () => {
    github.repositories = [
      repository(0), repository(1, { language: null, pushedAt: null, description: 'Pays people' }),
      ...Array.from({ length: 248 }, (_, i) => repository(i + 2)), repository(900, { isArchived: true }), repository(901, { isFork: true }),
    ];
    open('/projects/browse?org=acme');
    const first = await screen.findByTestId('browse-repository-repo-0');
    expect(names()).toHaveLength(100);
    expect(first).toHaveTextContent('repo-0Go, last change 3h ago');
    expect(screen.getByTestId('browse-repository-repo-1')).toHaveTextContent('repo-1no commits yetPays people');
    expect(screen.getByText(/^250 repositories\. Nothing is downloaded and nothing is checked until you choose one\. 2 archived or forks are hidden\.$/)).toBeInTheDocument();
    const link = within(first).getByRole('link', { name: 'Look on GitHub repo-0' });
    expect([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['https://github.com/acme/repo-0', '_blank', 'noopener noreferrer']);

    click('Show more');
    await waitFor(() => expect(names()).toHaveLength(200));
    click('Show more');
    await waitFor(() => expect(names()).toHaveLength(250));
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
    expect(asked).toEqual([REPOSITORIES, `${REPOSITORIES}&after=100`, `${REPOSITORIES}&after=200`]);
  });

  it('reads a new first page for each filter, and names what such a row is', async () => {
    github.repositories = [repository(0), repository(1, { isArchived: true }), repository(2, { isFork: true })];
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-0');
    expect(names()).toEqual(['repo-0']);
    expect(screen.getByLabelText('Archived')).not.toBeChecked();
    expect(screen.getByLabelText('Forks')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('Archived'));
    expect(await screen.findByTestId('browse-repository-repo-1')).toHaveTextContent(/, archived$|, archivedLook/);
    expect(screen.getByText(/1 archived or fork is hidden\./)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Forks'));
    expect(await screen.findByTestId('browse-repository-repo-2')).toHaveTextContent('last change 3h ago, fork');
    expect(asked).toEqual([REPOSITORIES, `${REPOSITORIES}&archived=1`, `${REPOSITORIES}&archived=1&forks=1`]);
  });

  it('asks nothing by itself; Refresh and opening the page again do', async () => {
    const view = open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-0');
    click('Show more');
    await waitFor(() => expect(names()).toHaveLength(200));
    asked.length = 0;
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    focusManager.setFocused(undefined);
    expect(asked).toEqual([]);

    const time = () => screen.getByText(/^Read at/).textContent;
    const before = time();
    github.readAt = '2026-12-27T15:30:00.000Z';
    click('Refresh');
    await waitFor(() => expect(time()).not.toBe(before));
    expect(asked).toEqual([REPOSITORIES]); // one page, not the two that were read
    expect(names()).toHaveLength(100);

    view.unmount();
    await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ['organization-repositories'] })).toEqual([])); // nothing outlives the page
    github.repositories = [repository(7)];
    open('/projects/browse?org=acme');
    expect(names()).toEqual([]);
    await waitFor(() => expect(names()).toEqual(['repo-7']));
    expect(asked).toEqual([REPOSITORIES, REPOSITORIES]);
  });

  it('says that GitHub keeps some back, and offers the other ways when there is nothing', async () => {
    Object.assign(github, { withheld: true, repositories: [] });
    open('/projects/browse?org=acme');
    expect(await screen.findByText('GitHub keeps some repositories of this organization back from this account.')).toBeInTheDocument();
    expect(screen.getByText('There is no repository to show.')).toBeInTheDocument();
    click('Open a folder');
    expect(useAddProjectDialog.getState()).toMatchObject({ open: true, mode: 'existing' });
  });
});

describe('stars', () => {
  const pressed = (name: string) => screen.getByTestId(`browse-star-${name}`).getAttribute('aria-pressed') === 'true';
  const rowsOf = (list: string) => within(screen.getByRole('list', { name: list })).getAllByRole('listitem').map((row) => row.getAttribute('data-testid')!.replace('browse-repository-', ''));

  it('shows a starred repository first, also from page three or archived, with one request', async () => {
    github.repositories = [...Array.from({ length: 300 }, (_, i) => repository(i)), repository(900, { isArchived: true })];
    here.stars = ['R_900', 'R_250', 'R_3', 'R_gone'];
    open('/projects/browse?org=acme');
    await screen.findByRole('heading', { name: 'Starred' });
    expect(rowsOf('Starred')).toEqual(['repo-3', 'repo-250', 'repo-900']);
    expect(screen.getByTestId('browse-repository-repo-900')).toHaveTextContent('archived');
    expect(rowsOf('All repositories')).toHaveLength(99);
    expect(rowsOf('All repositories')).not.toContain('repo-3');
    expect(screen.queryByTestId('browse-problem')).not.toBeInTheDocument();
    expect(asked).toEqual([REPOSITORIES]);
  });

  it('changes a star at once, moves no row and asks GitHub nothing', async () => {
    here.stars = ['R_3'];
    open('/projects/browse?org=acme');
    await screen.findByRole('heading', { name: 'Starred' });
    const before = names();
    fireEvent.click(screen.getByRole('button', { name: 'Star repo-1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unstar repo-3' }));
    await waitFor(() => expect([pressed('repo-1'), pressed('repo-3')]).toEqual([true, false]));
    await waitFor(() => expect(posted).toEqual([
      ['/api/github/organizations/star', { id: 'R_1', owner: 'acme', starred: true }],
      ['/api/github/organizations/star', { id: 'R_3', owner: 'acme', starred: false }],
    ]));
    expect(names()).toEqual(before);
    expect(asked).toEqual([REPOSITORIES]);
    // A page that is read afterwards does not undo it.
    click('Show more');
    await waitFor(() => expect(names().length).toBeGreaterThan(100));
    expect([pressed('repo-1'), pressed('repo-3')]).toEqual([true, false]);
    click('Refresh');
    await waitFor(() => expect(rowsOf('Starred')).toEqual(['repo-1']));
  });

  it('puts the star back when it cannot be saved, also after two quick clicks', async () => {
    here.refuseStars = true;
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-1');
    fireEvent.click(screen.getByRole('button', { name: 'Star repo-1' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not save the star.'));
    await waitFor(() => expect(pressed('repo-1')).toBe(false));
    fireEvent.click(screen.getByTestId('browse-star-repo-1'));
    await waitFor(() => expect(pressed('repo-1')).toBe(true));
    fireEvent.click(screen.getByTestId('browse-star-repo-1'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(pressed('repo-1')).toBe(false));
  });

  it("shows and changes the project's star for a repository that is a project", async () => {
    here.projects = [{ key: 'one', name: 'One', path: '/p/one', githubRepo: 'Acme/Repo-1' }];
    Object.assign(here, { projectStars: ['one'], stars: ['R_1'] });
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-1');
    await waitFor(() => expect(pressed('repo-1')).toBe(true));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Starred' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Unstar repo-1' }));
    await waitFor(() => expect(pressed('repo-1')).toBe(false));
    await waitFor(() => expect(posted).toEqual([['/api/registered-projects/personal/star', { key: 'one', starred: false }]]));
  });
});

describe('Work on it here', () => {
  it('opens the clone form with the address, and a cancelled form leaves the page as it was', async () => {
    github.repositories = [repository(0), repository(1), repository(2, { isArchived: true })];
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-0');
    fireEvent.click(screen.getByLabelText('Archived'));
    await screen.findByTestId('browse-repository-repo-2');
    const [before, requests] = [names(), [...asked]];
    click('Work on it here repo-1');
    expect(await screen.findByLabelText('Repository URL')).toHaveValue('git@github.com:acme/repo-1.git');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clone repository' })).toBeEnabled());
    expect(posted).toEqual([]);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(names()).toEqual(before);
    expect(screen.getByLabelText('Archived')).toBeChecked();
    expect(asked).toEqual(requests);
    expect(posted).toEqual([]);
  });

  it.each([[['R_1'], ['repo-1']], [[], []]])('stars %j of the repository become the stars %j of the project', async (stars, projectStars) => {
    here.stars = stars;
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-1');
    click('Work on it here repo-1');
    const clone = await screen.findByRole('button', { name: 'Clone repository' });
    await waitFor(() => expect(clone).toBeEnabled());
    fireEvent.click(clone);
    await waitFor(() => expect(screen.queryByTestId('browse-organization')).not.toBeInTheDocument());
    await waitFor(() => expect(here).toMatchObject({ stars: [], projectStars }));
    expect(posted.filter(([path]) => path === '/api/projects')).toHaveLength(1);
    expect(posted.filter(([path]) => path !== '/api/projects')).toHaveLength(2 * stars.length);
  });

  it('is "Open" for a repository that is a project here, in any case', async () => {
    here.projects = [{ key: 'one', name: 'One', path: '/p/one', githubRepo: 'Acme/REPO-1' }, { key: 'two', name: 'Two', path: '/p/two', githubRepo: 'acme/repo-1' }];
    open('/projects/browse?org=acme');
    fireEvent.click(await screen.findByRole('button', { name: 'Open repo-1' }));
    expect(navigated).toEqual([{ method: 'selectProject', projectName: 'One', opts: undefined }]);
    expect(screen.queryByRole('button', { name: 'Work on it here repo-1' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Work on it here repo-0' })).toBeInTheDocument();
  });
});

describe('the search', () => {
  const LAST = 'browse-repository-repo-379';
  const type = (text: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search the organization' }), { target: { value: text } });
  const status = () => screen.getByRole('status').textContent;
  /** Every answer takes 50 ms, and two at once fail the test. */
  // In small steps: `act` shows the page only at its end, and a page asks for the next one when it is shown.
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 10) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 10)); });
  };
  let running: number;

  beforeEach(async () => {
    vi.useFakeTimers({ now: Date.parse(READ_AT) });
    running = 0;
    github.repositories = Array.from({ length: 380 }, (_, i) => repository(i));
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST' || !input.startsWith('/api/github/')) return local(input, init);
      asked.push(input);
      running += 1;
      expect(running).toBe(1);
      await new Promise((done) => setTimeout(done, 50)); // wall-clock-ok: fake timers
      running -= 1;
      return Response.json(answer(new URL(input, 'http://localhost')));
    }));
  });
  afterEach(() => vi.useRealTimers());
  const start = async () => {
    open('/projects/browse?org=acme');
    await pass(100);
    expect(names()).toHaveLength(100);
  };

  it('reads the three missing pages one after the other, and none for the next search', async () => {
    await start();
    type('r');
    await pass(1000);
    expect(asked).toHaveLength(1);
    expect(status()).toBe('100 found in 100 of 380');

    type('repo-37');
    await pass(299);
    expect(asked).toHaveLength(1);
    expect(status()).toBe('1 found in 100 of 380, reading the rest…');
    await pass(2);
    expect(asked).toHaveLength(2);
    await pass(60);
    expect(status()).toBe('1 found in 200 of 380, reading the rest…');
    await pass(500);
    expect(asked).toEqual([REPOSITORIES, ...[100, 200, 300].map((after) => `${REPOSITORIES}&after=${after}`)]);
    expect(status()).toBe('11 found');
    expect(screen.getByTestId(LAST)).toBeInTheDocument();

    type('no such thing');
    expect(status()).toBe('Nothing found. Archived and forks are not searched.');
    await pass(1000);
    expect(asked).toHaveLength(4);
    type('');
    expect(names()).toHaveLength(100);
  });

  it('stops after 10 pages, and Search more reads 10 more', async () => {
    github.repositories = Array.from({ length: 2300 }, (_, i) => repository(i));
    await start();
    type('zzz');
    await pass(1500);
    expect(asked).toHaveLength(11);
    expect(status()).toBe('0 found in 1100 of 2300');
    click('Search more');
    expect(screen.queryByRole('button', { name: 'Search more' })).not.toBeInTheDocument();
    await pass(1500);
    expect(asked).toHaveLength(21);
    expect(status()).toBe('0 found in 2100 of 2300');
    click('Search more');
    await pass(1500);
    expect(asked).toHaveLength(23);
    expect(status()).toBe('Nothing found. Archived and forks are not searched.');
  });

  it('finds the repository of a link, reads no further, and Paste a link takes the link', async () => {
    await start();
    type('https://github.com/acme/repo-150');
    await pass(1000);
    expect(names()).toEqual(['repo-150']);
    expect(status()).toBe('1 found');
    expect(asked).toHaveLength(2);
    click('Paste a link');
    expect(useAddProjectDialog.getState()).toMatchObject({ open: true, mode: 'clone', initialUrl: 'https://github.com/acme/repo-150' });
  });

  it('keeps what it found when a page fails, and goes on after Try again', async () => {
    await start();
    type('repo-1');
    await pass(355);
    expect(asked).toHaveLength(3);
    github.problem = { reason: 'offline' };
    await pass(1000);
    expect(asked).toHaveLength(3);
    expect(screen.getByTestId('browse-problem')).toHaveTextContent('GitHub could not be reached.');
    expect(status()).toBe('111 found in 200 of 380');
    expect(names()).toHaveLength(100);
    github.problem = null;
    click('Try again');
    await pass(1000);
    expect(asked).toHaveLength(5);
    expect(status()).toBe('111 found');

    type('');
    github.problem = { reason: 'no-access', account: 'me' };
    click('Refresh');
    await pass(1000);
    expect(names()).toEqual([]);
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  });

  it('a page that GitHub refuses during a search takes the list away', async () => {
    await start();
    type('repo');
    github.problem = { reason: 'no-access', message: 'SAML', account: 'me' };
    await pass(500);
    expect(asked).toHaveLength(2);
    expect(names()).toEqual([]);
    expect(screen.getByTestId('browse-problem')).toHaveTextContent('GitHub does not show acme to me.SAML');
  });

  it('goes on in a new list when a filter changes', async () => {
    github.repositories = [...Array.from({ length: 150 }, (_, i) => repository(i)), repository(900, { isArchived: true })];
    await start();
    type('repo-900');
    await pass(1000);
    expect(status()).toBe('Nothing found. Archived and forks are not searched.');
    fireEvent.click(screen.getByLabelText('Archived'));
    await pass(1000);
    expect(names()).toEqual(['repo-900']);
    expect(asked.slice(2)).toEqual([`${REPOSITORIES}&archived=1`, `${REPOSITORIES}&after=100&archived=1`]);
  });
});

describe('a read without an answer', () => {
  const UNTIL = '2026-12-27T13:05:00.000Z';
  const pause = new Date(UNTIL).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const cached = () => JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data ?? null));

  it.each<[CatalogProblem, string]>([
    [{ reason: 'signed-out' }, 'GitHub is not signed in on this computer. Run gh auth login, then try again.'],
    [{ reason: 'not-found' }, 'There is no organization acme on GitHub, or this account cannot see it.'],
    [{ reason: 'no-access', message: 'SAML', account: 'me' }, 'GitHub does not show acme to me.SAML'],
  ])('%o takes every name away, once', async (problem, words) => {
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-0');
    github.problem = problem;
    click('Refresh');
    expect(await screen.findByTestId('browse-problem')).toHaveTextContent(words);
    expect(names()).toEqual([]);
    expect(cached()).not.toContain('repo-');
    expect(client.isMutating()).toBe(0);
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); }); // wall-clock-ok: time for a read that must not come
    expect(asked).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Open a folder' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name or link of an organization')).toBeInTheDocument();
    click('Paste a link');
    expect(useAddProjectDialog.getState()).toMatchObject({ open: true, mode: 'clone' });

    github.problem = null;
    click('Try again');
    expect(await screen.findByTestId('browse-repository-repo-0')).toBeInTheDocument();
    expect(asked).toHaveLength(3);
  });

  it.each<[CatalogProblem, string]>([
    [{ reason: 'limit', until: UNTIL }, `GitHub asked for a pause until ${pause}.`],
    [{ reason: 'offline' }, 'GitHub could not be reached.'],
    [{ reason: 'offline', message: 'api.github.com not asked: too many requests are waiting' }, 'api.github.com not asked: too many requests are waiting'],
    [{ reason: 'failed', message: 'HTTP 502' }, 'GitHub did not answer as expected.HTTP 502'],
  ])('%o keeps the rows, and Try again repeats the read', async (problem, words) => {
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-0');
    github.problem = problem;
    click('Refresh');
    expect(await screen.findByTestId('browse-problem')).toHaveTextContent(words);
    expect(names()).toHaveLength(100);
    expect(screen.getByRole('button', { name: 'Paste a link' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open a folder' })).toBeInTheDocument();
    github.problem = null;
    click('Try again');
    await waitFor(() => expect(screen.queryByTestId('browse-problem')).not.toBeInTheDocument());
    expect(asked).toEqual([REPOSITORIES, REPOSITORIES, REPOSITORIES]);

    github.problem = problem;
    click('Show more');
    await screen.findByTestId('browse-problem');
    github.problem = null;
    click('Try again');
    await waitFor(() => expect(names()).toHaveLength(200));
    expect(asked.slice(3)).toEqual([`${REPOSITORIES}&after=100`, `${REPOSITORIES}&after=100`]);
  });

  it('starts over when the next page comes from another account', async () => {
    open('/projects/browse?org=acme');
    await screen.findByTestId('browse-repository-repo-0');
    Object.assign(github, { account: 'somebody-else', repositories: Array.from({ length: 150 }, (_, i) => repository(i + 500)) });
    click('Show more');
    await screen.findByTestId('browse-repository-repo-500');
    expect(names().some((name) => /^repo-\d{1,2}$/.test(name))).toBe(false);
    expect(cached()).not.toContain('acme/repo-0"');
    expect(asked).toEqual([REPOSITORIES, `${REPOSITORIES}&after=100`, REPOSITORIES]);
  });

  it('does not blame GitHub when Overdeck itself does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Only a person can do this' }, { status: 403 })));
    open('/projects/browse?org=acme');
    expect(await screen.findByTestId('browse-problem')).toHaveTextContent('Overdeck could not read the list.Only a person can do this');
  });
});
