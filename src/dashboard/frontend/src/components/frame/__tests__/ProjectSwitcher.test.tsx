/**
 * PAN-5293 WI-7: the left column's project switcher. Replaces the Sidebar's
 * owner-group and project/No-project cases.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSwitcher, projectInitials, tildeHomePath } from '../ProjectSwitcher';
import { TooltipProvider } from '../../shared/Tooltip';
import { useDashboardStore } from '../../../lib/store';
import { COLLAPSED_OWNERS_KEY } from '../../sidebar/projectOwners';
import { ALL_PROJECTS_KEY, NO_PROJECT_KEY, type ProjectData } from '../../CommandDeck/projectsData';

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/wsTransport')>(),
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test-csrf-token' }),
}));
const working: Record<string, number> = {};
vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({
    rows: Object.entries(working).flatMap(([projectKey, count]) => Array.from({ length: count }, () => ({ projectKey }))),
  }),
}));

let personal: { stars: string[]; lastUsed: Record<string, number>; open: string[] };

const project = (name: string, githubRepo: string | null = null, features: string[] = []): ProjectData => ({
  key: name.toLowerCase(),
  name,
  path: `/home/u/Projects/${name.toLowerCase()}`,
  githubRepo,
  features: features.map((issueId) => ({ issueId }) as ProjectData['features'][number]),
});

let props: {
  onSelectProject: ReturnType<typeof vi.fn>;
  onNewProject: ReturnType<typeof vi.fn>;
  onNewWorkspace: ReturnType<typeof vi.fn>;
};

function renderSwitcher(projects: ProjectData[] | undefined, selectedProject: string | null = null, conversations?: Array<{ name: string; sessionAlive: boolean }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], projects);
  client.setQueryData(['project-personal'], personal);
  if (projects) client.setQueryData(['registered-projects'], projects);
  if (conversations) client.setQueryData(['conversations'], conversations);
  const view = render(
    <QueryClientProvider client={client}>
      <ProjectSwitcher selectedProject={selectedProject} collapsed={false} {...props} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId('project-switcher'));
  return view;
}

beforeEach(() => {
  localStorage.clear();
  personal = { stars: [], lastUsed: {}, open: [] };
  for (const key of Object.keys(working)) delete working[key];
  props = { onSelectProject: vi.fn(), onNewProject: vi.fn(), onNewWorkspace: vi.fn() };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  useDashboardStore.setState({
    issuesRaw: [],
    agentsById: {},
    derivedIssueStateByIssueId: {},
  } as Parameters<typeof useDashboardStore.setState>[0]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ProjectSwitcher without a project list (PAN-7251)', () => {
  const menu = () => screen.getByTestId('project-switcher-menu');

  it('says it is loading, not that there are no projects', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    renderSwitcher(undefined, null, [{ name: 'c', sessionAlive: true }]);
    expect(menu()).toHaveTextContent('Loading projects…');
    expect(menu()).not.toHaveTextContent('No projects');
    expect(screen.getByTestId('project-switcher-row-all-projects')).toHaveTextContent(/^✱?All projects1 active$/);
  });

  it('says so when the list could not be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 500 })));
    renderSwitcher(undefined, null, []);
    await waitFor(() => expect(menu()).toHaveTextContent('Projects could not be loaded.'));
    expect(menu()).not.toHaveTextContent('0 projects');
  });

  it('says no projects only when the server answered that there are none', () => {
    renderSwitcher([], null, []);
    expect(menu()).toHaveTextContent('No projects');
    expect(screen.getByTestId('project-switcher-row-all-projects')).toHaveTextContent('0 projects · 0 active');
  });
});

describe('ProjectSwitcher (PAN-5293 F-D7)', () => {
  it('shows the selected project mark and name, and its home-shortened path in the tooltip (PAN-7480)', () => {
    renderSwitcher([project('Overdeck')], 'Overdeck');
    const trigger = screen.getByTestId('project-switcher');
    expect(trigger).toHaveTextContent('OV');
    expect(trigger).toHaveTextContent('Overdeck');
    expect(trigger).toHaveAttribute('title', 'Overdeck · ~/Projects/overdeck');
  });

  it('reads "Choose a project" with no project selected', () => {
    renderSwitcher([project('Overdeck')]);
    expect(screen.getByTestId('project-switcher')).toHaveTextContent('Choose a project');
  });

  // PAN-5335 WI-9: every project row and the selected button carry a colored initials mark.
  it('shows a colored initials mark on the selected button and on every menu row', () => {
    renderSwitcher([project('Overdeck', 'eltmon/overdeck'), project('Krux', 'eltmon/krux')], 'Overdeck');
    const trigger = screen.getByTestId('project-switcher');
    const triggerMark = trigger.querySelector('[aria-hidden="true"]');
    expect(triggerMark).toHaveTextContent('OV');
    expect(triggerMark).toHaveStyle({ backgroundColor: '#4d7c0f' });

    const krux = screen.getByTestId('project-switcher-row-Krux');
    const kruxMark = krux.querySelector('[aria-hidden="true"]');
    expect(kruxMark).toHaveTextContent('KR');
    expect(kruxMark).toHaveStyle({ backgroundColor: '#0369a1' });
  });

  it('collapses an owner group and remembers it across remounts', () => {
    const projects = [project('MYN', 'mindyournow/myn-cli'), project('Overdeck', 'eltmon/overdeck')];
    const first = renderSwitcher(projects);
    const header = screen.getByTestId('sidebar-owner-mindyournow');
    fireEvent.click(header);
    expect(screen.queryByTestId('project-switcher-row-MYN')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher-row-Overdeck')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(COLLAPSED_OWNERS_KEY) ?? '[]')).toEqual(['mindyournow']);

    first.unmount();
    renderSwitcher(projects);
    expect(screen.getByTestId('sidebar-owner-mindyournow')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('project-switcher-row-MYN')).not.toBeInTheDocument();
  });

  it('renders no owner headers when every project has one owner', () => {
    renderSwitcher([project('Overdeck', 'eltmon/overdeck'), project('Krux', 'eltmon/krux')]);
    expect(screen.getByTestId('project-switcher-row-Overdeck')).toBeInTheDocument();
    expect(screen.queryByTestId(/^sidebar-owner-/)).not.toBeInTheDocument();
  });

  it('picks a project by name, and No project by NO_PROJECT_KEY', () => {
    renderSwitcher([project('Overdeck')]);
    fireEvent.click(screen.getByTestId('project-switcher-row-Overdeck'));
    expect(props.onSelectProject).toHaveBeenCalledWith('Overdeck');
    expect(screen.queryByTestId('project-switcher-menu')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('project-switcher'));
    fireEvent.click(screen.getByTestId('project-switcher-row-no-project'));
    expect(props.onSelectProject).toHaveBeenLastCalledWith(NO_PROJECT_KEY);
  });

  // PAN-5343 H-D2: the All projects door.
  it('lists All projects first with its project and active-conversation counts', () => {
    renderSwitcher([project('Overdeck'), project('DFAI')], 'Overdeck', [
      { name: 'a', sessionAlive: true },
      { name: 'b', sessionAlive: false },
    ]);
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toBe(screen.getByTestId('project-switcher-row-all-projects'));
    expect(items[0]).toHaveTextContent('All projects');
    expect(items[0]).toHaveTextContent('2 projects · 1 active');
    expect(items[0].querySelector('[aria-hidden="true"]')).toHaveTextContent('✱');
  });

  it('picks All projects by ALL_PROJECTS_KEY', () => {
    renderSwitcher([project('Overdeck')]);
    fireEvent.click(screen.getByTestId('project-switcher-row-all-projects'));
    expect(props.onSelectProject).toHaveBeenCalledWith('__all-projects__');
  });

  it('shows the All projects mark and name on the closed button when selected, and its counts in the tooltip', () => {
    renderSwitcher([project('Overdeck'), project('DFAI')], '__all-projects__', [{ name: 'a', sessionAlive: true }]);
    const trigger = screen.getByTestId('project-switcher');
    expect(screen.getByTestId('project-switcher-name')).toHaveTextContent('All projects');
    expect(trigger.querySelector('[aria-hidden="true"]')).toHaveTextContent('✱');
    expect(trigger).toHaveAttribute('title', 'All projects · 2 projects · 1 active');
    expect(screen.getByTestId('project-switcher-row-all-projects')).toHaveAttribute('aria-current', 'true');
  });

  it('reads "2 working", "1 in review" and "idle" (F-D8)', () => {
    working.alpha = 2;
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'BET-1': { state: 'in-review' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderSwitcher([project('Alpha', null, ['ALP-1']), project('Beta', null, ['BET-1', 'BET-2']), project('Gamma', null, ['GAM-1'])]);
    expect(screen.getByTestId('project-status-Alpha')).toHaveTextContent('2 working');
    expect(screen.getByTestId('project-status-Beta')).toHaveTextContent('1 in review');
    expect(screen.getByTestId('project-status-Gamma')).toHaveTextContent('idle');
  });

  it('shows a filter input above 8 projects and filters by name', () => {
    const names = ['Alpha', 'Krux', 'Kraken', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
    renderSwitcher(names.map((name) => project(name)));
    fireEvent.change(screen.getByTestId('project-switcher-filter'), { target: { value: 'kr' } });
    expect(screen.getByTestId('project-switcher-row-Krux')).toBeInTheDocument();
    expect(screen.getByTestId('project-switcher-row-Kraken')).toBeInTheDocument();
    expect(screen.queryByTestId('project-switcher-row-Alpha')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-switcher-row-India')).not.toBeInTheDocument();
  });

  it('shows no filter input with 8 projects or fewer', () => {
    renderSwitcher(['A1', 'B2'].map((name) => project(name)));
    expect(screen.queryByTestId('project-switcher-filter')).not.toBeInTheDocument();
  });

  it('matches the filter against key as well as name', () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];
    const projects = [...names.map((name) => project(name)), { ...project('Zeta'), key: 'zz-repo' }];
    renderSwitcher(projects);
    fireEvent.change(screen.getByTestId('project-switcher-filter'), { target: { value: 'repo' } });
    expect(screen.getByTestId('project-switcher-row-Zeta')).toBeInTheDocument();
    for (const name of names) expect(screen.queryByTestId(`project-switcher-row-${name}`)).not.toBeInTheDocument();
  });

  it('puts the filter before the All projects row in DOM order and focuses it', () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
    renderSwitcher(names.map((name) => project(name)));
    const filter = screen.getByTestId('project-switcher-filter');
    const allProjects = screen.getByTestId('project-switcher-row-all-projects');
    expect(filter.compareDocumentPosition(allProjects) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.activeElement).toBe(filter);
  });

  it('Browse an organization opens the page, and GitHub is not asked before (PAN-7686)', () => {
    renderSwitcher([project('Overdeck')], 'Overdeck');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith('/api/github/organizations'))).toBe(false);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse an organization' }));
    expect(window.location.pathname).toBe('/projects/browse');
    expect(screen.queryByTestId('project-switcher-menu')).not.toBeInTheDocument();
    window.history.replaceState(null, '', '/');
  });

  it('Add a project and New workspace call their callbacks', () => {
    renderSwitcher([project('Overdeck')], 'Overdeck');
    fireEvent.click(screen.getByTestId('project-switcher-add-project'));
    expect(props.onNewProject).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('project-switcher'));
    const newWorkspace = screen.getByTestId('project-switcher-new-workspace');
    expect(newWorkspace).toHaveTextContent('New workspace in Overdeck…');
    fireEvent.click(newWorkspace);
    expect(props.onNewWorkspace).toHaveBeenCalledWith('overdeck');
  });

  // PAN-6703: the branch review page entry point.
  it('Review branches opens /review for the selected project in a new window', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderSwitcher([project('Overdeck')], 'Overdeck');
    const item = screen.getByTestId('project-switcher-review-branches');
    expect(item).toHaveTextContent('Review branches in Overdeck…');
    fireEvent.click(item);
    expect(open).toHaveBeenCalledWith('/review?project=overdeck', '_blank', 'width=1200,height=850');
    expect(screen.queryByTestId('project-switcher-menu')).not.toBeInTheDocument();
    open.mockRestore();
  });

  it('lists the projects that only another machine has', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(String(url).endsWith('/api/fleet/projects')
      ? { combine: true, projects: [{ gitOrigin: 'git@example.test:a/far.git', name: 'Far', local: null, machines: [{ environmentId: 'env-1', label: 'laptop', state: 'online', key: 'far', name: 'Far' }] }] }
      : { self: { label: 'desk' }, machines: [] })));
    renderSwitcher([project('Overdeck')], 'Overdeck', []);
    expect(await screen.findByTestId('sidebar-remote-project-Far')).toHaveTextContent('on laptop');
    expect(screen.getByTestId('project-switcher-menu')).toContainElement(screen.getByTestId('sidebar-remote-project-Far'));
  });

  it('shows no Review branches item for All projects or No project', () => {
    renderSwitcher([project('Overdeck')], ALL_PROJECTS_KEY);
    expect(screen.queryByTestId('project-switcher-review-branches')).not.toBeInTheDocument();
    cleanup();
    renderSwitcher([project('Overdeck')], NO_PROJECT_KEY);
    expect(screen.queryByTestId('project-switcher-review-branches')).not.toBeInTheDocument();
  });
});

describe('ProjectSwitcher in the narrow menu (PAN-7480 D-3)', () => {
  it('is the mark alone, named by the project, and opens the same menu', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['command-deck-projects'], [project('Overdeck')]);
    client.setQueryData(['project-personal'], personal);
    client.setQueryData(['conversations'], []);
    render(
      <QueryClientProvider client={client}>
        <TooltipProvider><ProjectSwitcher selectedProject="Overdeck" collapsed {...props} /></TooltipProvider>
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Overdeck' });
    expect(within(trigger).getByText('OV')).toBeInTheDocument();
    expect(within(trigger).getByText('Overdeck')).toHaveClass('sr-only');
    act(() => trigger.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Overdeck · ~/Projects/overdeck');
    fireEvent.click(trigger);
    expect(screen.getByTestId('project-switcher-row-Overdeck')).toBeInTheDocument();
    // The mark has no room for a name, so the field stands in a card beside the menu.
    fireEvent.click(screen.getByTestId('project-switcher-rename'));
    expect(within(screen.getByTestId('project-rename-card')).getByRole('textbox', { name: 'Rename Overdeck' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Overdeck' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByTestId('project-rename-card')).not.toBeInTheDocument();
  });
});

describe('the selected project in the switcher menu (PAN-7480)', () => {
  const RECORD = {
    projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'abcdef1234567890', observedAt: '2026-12-26T00:00:00Z',
    suites: { 1: { suiteId: 1, name: 'CI', status: 'completed', conclusion: 'success', url: 'https://example.test/1', updatedAt: '2026-12-26T00:00:00Z' } },
  };

  it('shows its CI state, and no facts line for All projects', () => {
    useDashboardStore.setState({ ciByProjectKey: { overdeck: RECORD } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderSwitcher([project('Overdeck')], 'Overdeck');
    expect(screen.getByTestId('project-facts')).toContainElement(screen.getByTestId('project-ci-chip'));
    cleanup();
    renderSwitcher([project('Overdeck')], ALL_PROJECTS_KEY);
    expect(screen.queryByTestId('project-facts')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-switcher-rename')).not.toBeInTheDocument();
    useDashboardStore.setState({ ciByProjectKey: {} });
  });

  it('copies the project name', () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderSwitcher([project('Overdeck')], 'Overdeck');
    fireEvent.click(screen.getByTestId('project-switcher-copy-name'));
    expect(writeText).toHaveBeenCalledWith('Overdeck');
    expect(screen.queryByTestId('project-switcher-menu')).not.toBeInTheDocument();
  });

  function rename() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['command-deck-projects'], [project('Overdeck')]);
    client.setQueryData(['project-personal'], personal);
    client.setQueryData(['conversations'], []);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <ProjectSwitcher selectedProject="Overdeck" collapsed={false} {...props} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId('project-switcher'));
    fireEvent.click(screen.getByTestId('project-switcher-rename'));
    return { invalidate, input: screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename Overdeck' }) };
  }

  it('opens a focused and selected name field in the project line, without selecting a project', () => {
    const { input } = rename();
    expect(input).toHaveValue('Overdeck');
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'Overdeck'.length]);
    expect(screen.queryByTestId('project-switcher')).not.toBeInTheDocument();
    expect(props.onSelectProject).not.toHaveBeenCalled();
  });

  it('posts an Enter rename once, refreshes the project-name queries and keeps the project selected', async () => {
    const fetchMock = vi.fn(async () => Response.json({ key: 'overdeck', name: 'Overdeck App' }));
    vi.stubGlobal('fetch', fetchMock);
    const { input, invalidate } = rename();
    fetchMock.mockClear();
    fireEvent.change(input, { target: { value: 'Overdeck App' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);

    await waitFor(() => expect(props.onSelectProject).toHaveBeenCalledWith('Overdeck App'));
    const posts = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).endsWith('/rename')) as unknown as Array<[string, RequestInit]>;
    expect(posts).toHaveLength(1);
    expect(posts[0]![0]).toBe('/api/projects/overdeck/rename');
    expect(posts[0]![1]).toMatchObject({ method: 'POST', headers: { 'x-overdeck-csrf-token': 'test-csrf-token' }, body: JSON.stringify({ name: 'Overdeck App' }) });
    for (const key of ['command-deck-projects', 'registered-projects', 'session-trees']) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: [key] });
    }
    expect(screen.queryByTestId('project-rename')).not.toBeInTheDocument();
  });

  it('Escape cancels and an unchanged name saves nothing', () => {
    const renames = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/rename'));
    fireEvent.keyDown(rename().input, { key: 'Escape' });
    expect(screen.queryByTestId('project-rename')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toBeInTheDocument();
    cleanup();
    fireEvent.blur(rename().input);
    expect(screen.queryByTestId('project-rename')).not.toBeInTheDocument();
    expect(renames()).toHaveLength(0);
  });

  it('keeps the field and the draft after an error', async () => {
    const conflict = "Project name 'Krux' conflicts with existing project 'krux'";
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).endsWith('/rename') ? Response.json({ error: conflict }, { status: 409 }) : Response.json({}))));
    const { input } = rename();
    fireEvent.change(input, { target: { value: 'Krux' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent(conflict);
    expect(screen.getByRole('textbox', { name: 'Rename Overdeck' })).toHaveValue('Krux');
    expect(props.onSelectProject).not.toHaveBeenCalled();
  });
});

describe('ProjectSwitcher order and keys (PAN-7679)', () => {
  it('asks for stars and last use only when there are projects', async () => {
    const asked = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/personal')).length;
    renderSwitcher([], null, []);
    await act(async () => {});
    expect(asked()).toBe(0);
    cleanup();
    renderSwitcher([project('Overdeck')], null, []);
    await waitFor(() => expect(asked()).toBe(1));
  });

  const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];

  it('shows Starred, Used lately and the rest, and is wide enough for a name and its state', () => {
    personal = { stars: ['golf'], lastUsed: { echo: 5, bravo: 9 }, open: [] };
    renderSwitcher(NAMES.map((name) => project(name)));
    expect(within(screen.getByRole('group', { name: 'Starred' })).getByTestId('project-switcher-row-Golf')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Used lately' })).getAllByTestId(/^project-switcher-row-/).map((row) => row.dataset.testid))
      .toEqual(['project-switcher-row-Bravo', 'project-switcher-row-Echo']);
    expect(screen.getByTestId('project-switcher-menu')).toHaveClass('w-[460px]', 'max-w-[calc(100vw-16px)]');
  });

  it('works with the keyboard alone, and Escape gives the focus back to its button', () => {
    renderSwitcher(NAMES.map((name) => project(name)));
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    expect(screen.getByTestId('project-switcher-filter')).toHaveFocus();
    press('ArrowDown');
    expect(screen.getByTestId('project-switcher-row-all-projects')).toHaveFocus();
    press('ArrowDown');
    expect(screen.getByTestId('project-switcher-row-Alpha')).toHaveFocus();
    press('ArrowRight');
    expect(screen.getByTestId('project-star-alpha')).toHaveFocus();
    press('Escape');
    expect(screen.queryByTestId('project-switcher-menu')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toHaveFocus();
  });
});

describe('ProjectSwitcher helpers', () => {
  it('projectInitials takes two words or two letters', () => {
    expect(projectInitials('mind-your-now')).toBe('MY');
    expect(projectInitials('overdeck')).toBe('OV');
  });

  it('tildeHomePath shortens /home/<user> and /Users/<user>', () => {
    expect(tildeHomePath('/home/u/Projects/x')).toBe('~/Projects/x');
    expect(tildeHomePath('/Users/u')).toBe('~');
    expect(tildeHomePath('/srv/x')).toBe('/srv/x');
  });
});

it('opens the page Projects from "Manage projects", below "Add a project" (PAN-7684)', () => {
  renderSwitcher([project('Alpha')]);
  const manage = screen.getByTestId('project-switcher-manage-projects');
  expect(screen.getByTestId('project-switcher-add-project').nextElementSibling).toBe(manage);
  const heard = vi.fn();
  window.addEventListener('popstate', heard);
  fireEvent.click(manage);
  window.removeEventListener('popstate', heard);
  expect(window.location.pathname).toBe('/projects');
  expect(heard).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('project-switcher-menu')).toBeNull();
  window.history.replaceState(null, '', '/');
});
