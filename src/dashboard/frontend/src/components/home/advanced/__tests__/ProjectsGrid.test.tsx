/** PAN-6033 WI-17b, PAN-7679 — the Projects grid: stars, last used, then by owner, the busiest first. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectData } from '../../../CommandDeck/projectsData';
import { useAddProjectDialog } from '../../../project/new/addProjectDialogStore';
import { ProjectsGrid } from '../ProjectsGrid';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let personal: { stars: string[]; lastUsed: Record<string, number>; open: string[] };
let client: QueryClient;

beforeEach(() => {
  personal = { stars: [], lastUsed: {}, open: [] };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(personal)));
});

function project(name: string, features = 0, specOnly = 0): ProjectData {
  return {
    key: name,
    name,
    path: `/p/${name}`,
    features: [
      ...Array.from({ length: features }, (_, i) => ({ issueId: `${name}-${i}`, specOnlyPlanned: false })),
      ...Array.from({ length: specOnly }, (_, i) => ({ issueId: `${name}-s${i}`, specOnlyPlanned: true })),
    ],
  } as unknown as ProjectData;
}

const grid = (props: Partial<Parameters<typeof ProjectsGrid>[0]>) => (
  <QueryClientProvider client={client}>
    <ProjectsGrid projects={[]} isLoading={false} isError={false} showPlannedBacklog {...props} />
  </QueryClientProvider>
);

function renderGrid(props: Partial<Parameters<typeof ProjectsGrid>[0]>) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['project-personal'], personal);
  client.setQueryData(['registered-projects'], props.projects ?? []);
  return render(grid(props));
}

const tileNames = () => screen.getAllByTestId(/^home-project-(?!active)/).filter((el) => el.tagName === 'BUTTON').map((el) => el.getAttribute('data-testid'));

describe('ProjectsGrid', () => {
  it('says on a tile what changed there, as links that open no project, and moves no tile (PAN-7685)', async () => {
    const news = (key: string, count: number) => ({
      key, repositories: ['o/r'], quietMain: false, since: { lookedAtMs: 1, seenToMs: 1 }, seenToMs: 9, unread: [], checkedAtMs: 9,
      merges: { count, atLeast: false, knownFromMs: null, href: 'https://github.com/o/r/pull/1' }, reviews: { count: 0, href: null },
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url === '/api/registered-projects/news' ? { asOf: 10, projects: [news('alpha', 1), news('bravo', 0)] } : personal)));
    const onSelectProject = vi.fn();
    renderGrid({ projects: [project('alpha'), project('bravo', 4)], onSelectProject });
    const before = tileNames();
    const link = await screen.findByRole('link', { name: '1 merge since you were here' });
    expect(tileNames()).toEqual(before);
    fireEvent.click(link);
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(link).toHaveAttribute('href', 'https://github.com/o/r/pull/1');
    expect(link.closest('button')).toBeNull();
    expect(screen.getAllByTestId('project-news-links')).toHaveLength(1);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/news'))).toHaveLength(1);
  });

  it('orders projects busiest first, then by name', () => {
    renderGrid({ projects: [project('alpha', 1), project('bravo', 23), project('charlie', 3)] });
    expect(tileNames()).toEqual(['home-project-bravo', 'home-project-charlie', 'home-project-alpha']);
  });

  it('says from when a number is that is older than the server\'s start (PAN-7251)', () => {
    const keptAt = new Date(new Date().setHours(6, 12, 0, 0)).toISOString();
    renderGrid({ projects: [{ ...project('alpha', 2), scan: 'waiting', keptAt }, project('bravo', 1)] });
    expect(screen.getAllByTestId('home-project-active-count').map((el) => el.textContent)).toEqual(['2 at 06:12', '1']);
    expect(screen.getByTestId('home-project-alpha')).toHaveAttribute('title', '/p/alpha · as of 06:12, being checked');
  });

  it('opens a project deck when its tile is clicked', () => {
    const onSelectProject = vi.fn();
    renderGrid({ projects: [project('overdeck')], onSelectProject });
    fireEvent.click(screen.getByTestId('home-project-overdeck'));
    expect(onSelectProject).toHaveBeenCalledWith('overdeck');
  });

  it('shows nine tiles and Show 3 more for twelve projects', () => {
    renderGrid({ projects: Array.from({ length: 12 }, (_, i) => project(`p${String(i).padStart(2, '0')}`)) });
    expect(tileNames()).toHaveLength(9);
    expect(screen.getByRole('button', { name: 'Show 3 more' })).toBeInTheDocument();
  });

  it('counts spec-only planned rows only when the planned backlog is shown', () => {
    const { rerender } = renderGrid({ projects: [project('overdeck', 0, 1)] });
    expect(screen.getByTestId('home-project-active-count')).toHaveTextContent('1');
    rerender(grid({ projects: [project('overdeck', 0, 1)], showPlannedBacklog: false }));
    expect(screen.queryByTestId('home-project-active-count')).not.toBeInTheDocument();
  });

  it('shows the empty state with a New project button', () => {
    const onNewProject = vi.fn();
    renderGrid({ onNewProject });
    expect(screen.getByTestId('home-projects-empty')).toHaveTextContent('No projects yet.');
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('home-new-project-empty'));
    expect(onNewProject).toHaveBeenCalled();
  });

  it('keeps the loading error inside the section', () => {
    renderGrid({ isError: true });
    expect(screen.getByRole('alert')).toHaveTextContent('Projects could not be loaded. The rest of Home is still available.');
  });

  it('Clone from GitHub opens the add-project dialog in clone mode', () => {
    const show = vi.fn();
    vi.spyOn(useAddProjectDialog, 'getState').mockReturnValue({ ...useAddProjectDialog.getState(), show });
    renderGrid({});
    fireEvent.click(screen.getByRole('button', { name: 'Clone from GitHub' }));
    expect(show).toHaveBeenCalledWith('clone');
  });

  it('shows Starred, Used lately and Other projects, no project twice', () => {
    personal = { stars: ['p03'], lastUsed: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${String(i).padStart(2, '0')}`, i + 1])), open: [] };
    renderGrid({ projects: Array.from({ length: 12 }, (_, i) => project(`p${String(i).padStart(2, '0')}`)) });
    const names = (section: string) => within(screen.getByRole('region', { name: section })).getAllByTestId(/^home-project-/).map((el) => el.textContent);
    expect(names('Starred')).toEqual(['p03']);
    expect(names('Used lately')).toEqual(['p09', 'p08', 'p07', 'p06', 'p05', 'p04', 'p02', 'p01']);
    expect(names('Other projects')).toEqual(['p00', 'p10', 'p11']);
  });

  it('shows no heading without stars and without a last use', () => {
    renderGrid({ projects: [project('alpha')] });
    expect(screen.queryByText('Other projects')).not.toBeInTheDocument();
  });

  it('waits for the stars and the last use', () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(grid({ projects: [project('alpha')] }));
    expect(screen.getByText('Loading projects…')).toBeInTheDocument();
  });

  it('a star is saved, does not open the project, and moves the tile only after pointer and focus left', async () => {
    const onSelectProject = vi.fn();
    renderGrid({ projects: [project('alpha', 2), project('bravo', 1)], onSelectProject });
    const tiles = screen.getByTestId('home-project-alpha').closest('section')!.parentElement!;
    const star = screen.getByRole('button', { name: 'Star bravo' });
    personal = { ...personal, stars: ['bravo'] };
    fireEvent.pointerEnter(tiles);
    act(() => star.focus());
    fireEvent.click(star);
    await waitFor(() => expect(star).toHaveAccessibleName('Unstar bravo'));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/registered-projects/personal/star', expect.objectContaining({ body: '{"key":"bravo","starred":true}' })));
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(tileNames()).toEqual(['home-project-alpha', 'home-project-bravo']);
    fireEvent.pointerLeave(tiles);
    expect(tileNames()).toEqual(['home-project-alpha', 'home-project-bravo']);
    act(() => star.blur());
    expect(tileNames()).toEqual(['home-project-bravo', 'home-project-alpha']);
  });

  it('holds the order after a tap, also in a browser that does not focus the button', async () => {
    renderGrid({ projects: [project('alpha', 2), project('bravo', 1)] });
    const star = screen.getByRole('button', { name: 'Star bravo' });
    personal = { ...personal, stars: ['bravo'] };
    fireEvent.click(star); // no pointer inside, and fireEvent moves no focus
    await waitFor(() => expect(star).toHaveAccessibleName('Unstar bravo'));
    expect(tileNames()).toEqual(['home-project-alpha', 'home-project-bravo']);
    act(() => star.blur());
    expect(tileNames()).toEqual(['home-project-bravo', 'home-project-alpha']);
  });
});
