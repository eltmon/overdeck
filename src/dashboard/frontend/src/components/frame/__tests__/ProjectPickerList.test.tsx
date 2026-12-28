/** PAN-6126 WI-1: the shared project-picker rows and list. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectFreshnessBody } from '@overdeck/contracts';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectPickerList, projectStatusWord } from '../ProjectPickerList';
import { useDashboardStore } from '../../../lib/store';
import type { ProjectData } from '../../CommandDeck/projectsData';

const working: Record<string, number> = {};
vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({
    rows: Object.entries(working).flatMap(([projectKey, count]) => Array.from({ length: count }, () => ({ projectKey }))),
  }),
}));

const project = (name: string, key?: string, githubRepo: string | null = null): ProjectData => ({
  key: key ?? name.toLowerCase(),
  name,
  path: `/home/u/Projects/${name.toLowerCase()}`,
  githubRepo,
  features: [],
});

interface PersonalBody { stars: string[]; lastUsed: Record<string, number>; open: string[]; asleep?: Record<string, number>; tags?: Record<string, string[]> }
let lastClient: QueryClient;

function renderList(
  projects: ProjectData[],
  options: { selected?: string; showCheck?: boolean; starRole?: 'menuitemcheckbox'; personal?: PersonalBody | null; freshness?: ProjectFreshnessBody; header?: ReactNode } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], projects.filter((p) => p.key !== 'not-registered').map(({ key, name, path }) => ({ key, name, path })));
  const { personal = { stars: [], lastUsed: {}, open: [] } } = options;
  if (personal) client.setQueryData(['project-personal'], personal);
  if (options.freshness) client.setQueryData(['project-freshness'], options.freshness);
  const onPick = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <ProjectPickerList
        projects={projects}
        isSelected={(p) => p.name === options.selected}
        onPick={onPick}
        rowTestId={(p) => `row-${p.name}`}
        filterTestId="picker-filter"
        showCheck={options.showCheck}
        starRole={options.starRole}
        header={options.header}
      />
    </QueryClientProvider>,
  );
  lastClient = client;
  return onPick;
}

beforeEach(() => {
  localStorage.clear();
  for (const key of Object.keys(working)) delete working[key];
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

describe('projectStatusWord', () => {
  it('returns "2 working", "1 in review" and "idle"', () => {
    expect(projectStatusWord(2, 0)).toBe('2 working');
    expect(projectStatusWord(0, 1)).toBe('1 in review');
    expect(projectStatusWord(0, 0)).toBe('idle');
  });
});

describe('ProjectPickerList (PAN-6126 WI-1)', () => {
  it('shows a filter input above 8 projects, with a hint of what it finds', () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
    renderList(names.map((name) => project(name)));
    const filter = screen.getByTestId('picker-filter');
    expect(filter).toHaveAttribute('placeholder', 'Name, issue number, path or a pasted link');
    expect(filter).toHaveAttribute('aria-label', 'Search projects');
  });

  it('a sleeper is only found by search, unless it is starred (PAN-7684)', () => {
    working.bravo = 1;
    renderList(['Alpha', 'Bravo', 'Charlie', 'Delta'].map((name) => project(name)), {
      personal: { stars: ['charlie'], lastUsed: { alpha: 9 }, open: [], asleep: { alpha: 1, bravo: 1, charlie: 1 }, tags: { alpha: ['payments'] } },
    });
    expect(screen.queryAllByTestId(/^row-/).map((row) => row.dataset.testid)).toEqual(['row-Charlie', 'row-Delta']);
    expect(screen.getByTestId('project-status-Charlie').textContent).toBe('asleep');
    fireEvent.change(screen.getByTestId('picker-filter'), { target: { value: 'payments' } });
    expect(screen.getByTestId('row-Alpha')).toBeInTheDocument();
    expect(screen.getByTestId('project-status-Alpha').textContent).toBe('asleep');
    fireEvent.change(screen.getByTestId('picker-filter'), { target: { value: 'bravo' } });
    expect(screen.getByTestId('project-status-Bravo').textContent).toBe('1 working');
  });

  it('shows no filter input with 8 projects', () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];
    renderList(names.map((name) => project(name)));
    expect(screen.queryByTestId('picker-filter')).not.toBeInTheDocument();
  });

  it('matches the filter against key as well as name, and Enter picks the first visible row', () => {
    const names = ['Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
    const projects = [...names.map((name) => project(name)), project('Zeta', 'alpha-repo')];
    const onPick = renderList(projects);
    fireEvent.change(screen.getByTestId('picker-filter'), { target: { value: 'alpha' } });
    expect(screen.getByTestId('row-Zeta')).toBeInTheDocument();
    expect(screen.queryByTestId('row-Alpha')).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('picker-filter'), { key: 'Enter' });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(projects.find((p) => p.name === 'Zeta'));
  });

  it('Enter with a non-empty filter picks the first visible match', () => {
    const names = ['Alpha', 'Krux', 'Kraken', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
    const projects = names.map((name) => project(name));
    const onPick = renderList(projects);
    fireEvent.change(screen.getByTestId('picker-filter'), { target: { value: 'kr' } });
    fireEvent.keyDown(screen.getByTestId('picker-filter'), { key: 'Enter' });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(projects.find((p) => p.name === 'Kraken'));
  });

  it('Enter with an empty filter does nothing', () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
    const onPick = renderList(names.map((name) => project(name)));
    fireEvent.keyDown(screen.getByTestId('picker-filter'), { key: 'Enter' });
    expect(onPick).not.toHaveBeenCalled();
  });

  it('renders owner headers with two owners and none with one', () => {
    renderList([project('MYN', 'myn', 'mindyournow/myn-cli'), project('Overdeck', 'overdeck', 'eltmon/overdeck')]);
    expect(screen.getByTestId('sidebar-owner-mindyournow')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-owner-eltmon')).toBeInTheDocument();

    cleanup();
    renderList([project('Overdeck', 'overdeck', 'eltmon/overdeck'), project('Krux', 'krux', 'eltmon/krux')]);
    expect(screen.queryByTestId(/^sidebar-owner-/)).not.toBeInTheDocument();
  });

  it('shows the Check icon only on the selected row when showCheck is set', () => {
    renderList([project('Alpha'), project('Bravo')], { selected: 'Bravo', showCheck: true });
    expect(screen.getByTestId('row-Bravo').querySelector('svg.lucide-check')).not.toBeNull();
    expect(screen.getByTestId('row-Alpha').querySelector('svg.lucide-check')).toBeNull();
  });

  it('reads "2 working", "1 in review" and "idle" through the shared status word', () => {
    working.alpha = 2;
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'BET-1': { state: 'in-review' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const alpha = { ...project('Alpha'), features: [{ issueId: 'ALP-1' } as ProjectData['features'][number]] };
    const beta = { ...project('Beta'), features: [{ issueId: 'BET-1' } as ProjectData['features'][number]] };
    const gamma = project('Gamma');
    renderList([alpha, beta, gamma]);
    expect(screen.getByTestId('project-status-Alpha')).toHaveTextContent('2 working');
    expect(screen.getByTestId('project-status-Beta')).toHaveTextContent('1 in review');
    expect(screen.getByTestId('project-status-Gamma')).toHaveTextContent('idle');
  });

  it('shows the age of a project that was not checked lately in place of "idle" (PAN-7680)', () => {
    working.busy = 1;
    const asOf = Date.now();
    const known = (key: string, gap: 'old' | 'failed' | null, at: number | null) => ({ key, repositories: [], gap, plan: null, facts: { issues: { at, failure: null } } });
    const fiveHoursAgo = asOf - 5 * 3_600_000;
    renderList([project('Busy'), project('Old'), project('Never'), project('Broken'), project('Fresh'), { ...project('Scan'), scan: 'waiting' }], {
      freshness: { asOf, projects: [
        known('busy', 'old', fiveHoursAgo), known('old', 'old', fiveHoursAgo), known('never', 'old', null),
        known('broken', 'failed', fiveHoursAgo), known('fresh', null, asOf), known('scan', 'old', fiveHoursAgo),
      ] },
    });
    const words = Object.fromEntries(['Busy', 'Old', 'Never', 'Broken', 'Fresh', 'Scan'].map((name) => [name, screen.getByTestId(`project-status-${name}`).textContent]));
    expect(words).toEqual({ Busy: '1 working', Old: 'checked 5 hours ago', Never: 'never checked', Broken: 'not checked', Fresh: 'idle', Scan: 'loading' });
  });

  it('renders no rows and no text for an empty project list', () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })}>
        <ProjectPickerList projects={[]} isSelected={() => false} onPick={vi.fn()} rowTestId={() => 'row'} filterTestId="picker-filter" />
      </QueryClientProvider>,
    );
    expect(container.textContent).toBe('');
  });
});

describe('the star of a row (PAN-7679)', () => {
  const personal = { stars: ['bravo'], lastUsed: {}, open: [] };
  const rowOrder = () => screen.getAllByTestId(/^row-/).map((row) => row.dataset.testid);

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(
      url.endsWith('/personal/star') ? { ...personal, stars: ['alpha', 'bravo'] } : url.endsWith('/personal') ? personal : {},
    )));
  });

  it('turns on at once, picks nothing, moves no row and sits beside the row button', async () => {
    const onPick = renderList([project('Charlie'), project('Bravo'), project('Alpha')], { personal });
    const star = await screen.findByRole('button', { name: 'Star Alpha' });
    expect(screen.getByRole('button', { name: 'Unstar Bravo' })).toHaveAttribute('aria-pressed', 'true');
    const before = rowOrder();
    fireEvent.click(star);
    await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'true'));
    expect(star).toHaveAccessibleName('Unstar Alpha');
    expect(rowOrder()).toEqual(before);
    expect(onPick).not.toHaveBeenCalled();
    expect(document.querySelector('button button')).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/registered-projects/personal/star', expect.objectContaining({ body: '{"key":"alpha","starred":true}' })));
  });

  it('is a checkbox item inside a menu', async () => {
    renderList([project('Alpha'), project('Bravo')], { starRole: 'menuitemcheckbox' });
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Unstar Bravo' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('menuitemcheckbox', { name: 'Star Alpha' })).toHaveAttribute('aria-checked', 'false');
  });

  it('is absent on a row that is not a registered project', async () => {
    renderList([project('Alpha'), project('Loose', 'not-registered')]);
    await screen.findByTestId('project-star-alpha');
    expect(screen.queryByTestId('project-star-not-registered')).not.toBeInTheDocument();
  });
});

describe('the order of the rows (PAN-7679)', () => {
  const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
  const rowOrder = () => screen.getAllByTestId(/^row-/).map((row) => row.dataset.testid!.slice(4));

  it('waits for the stars and the last use, so that no row jumps after the first rows show', async () => {
    let answer!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => (url.endsWith('/personal') ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(Response.json({})))));
    renderList(NAMES.map((name) => project(name)), { personal: null });
    expect(screen.queryByTestId(/^row-/)).not.toBeInTheDocument();
    expect(screen.getByText('Loading projects…')).toBeInTheDocument();
    expect(screen.getByTestId('picker-filter')).toHaveFocus();
    await act(async () => answer(Response.json({ stars: ['india'], lastUsed: { hotel: 3 }, open: [] })));
    await waitFor(() => expect(rowOrder().slice(0, 3)).toEqual(['India', 'Hotel', 'Alpha']));
    expect(screen.queryByText('Loading projects…')).not.toBeInTheDocument();
  });

  it('shows the rows by owner when stars and last use cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 500 })));
    renderList(NAMES.map((name) => project(name)), { personal: null });
    await waitFor(() => expect(rowOrder()).toEqual(NAMES));
  });

  it('moves no row while it is open: not for a star, not for a newer last use', async () => {
    renderList(NAMES.map((name) => project(name)), { personal: { stars: ['golf'], lastUsed: { echo: 5, bravo: 9 }, open: [] } });
    const before = rowOrder();
    expect(before).toEqual(['Golf', 'Bravo', 'Echo', 'Alpha', 'Charlie', 'Delta', 'Foxtrot', 'Hotel', 'India']);
    act(() => { lastClient.setQueryData(['project-personal'], { stars: ['alpha'], lastUsed: { echo: 50, bravo: 9, india: 60 }, open: [] }); });
    expect(await screen.findByRole('button', { name: 'Unstar Alpha' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Star Golf' })).toBeInTheDocument();
    expect(rowOrder()).toEqual(before);
  });

  it('mounts at most 100 of 500 rows, and a button adds 40 of its group', () => {
    const many = Array.from({ length: 500 }, (_, i) => project(`P${String(i).padStart(3, '0')}`, undefined, `owner${String(i % 10)}/repo${i}`));
    renderList(many, { personal: { stars: many.slice(0, 70).map((p) => p.key), lastUsed: Object.fromEntries(many.slice(70, 90).map((p, i) => [p.key, i + 1])), open: [] } });
    // 60 of the stars, 8 used, and two owner groups with 12. A third would make 104.
    expect(rowOrder()).toHaveLength(92);
    const groups = screen.getAllByRole('group');
    expect(groups).toHaveLength(12);
    expect(within(screen.getByRole('group', { name: 'Starred' })).getByRole('button', { name: '10 more in Starred' })).toHaveTextContent('10 more');
    const last = screen.getByRole('group', { name: 'owner9' });
    expect(within(last).queryByTestId(/^row-/)).not.toBeInTheDocument();
    const size = Number(within(last).getByText(/^\d+ more$/).textContent!.split(' ')[0]);
    fireEvent.click(within(last).getByText(/ more$/));
    const shown = within(last).getAllByTestId(/^row-/);
    expect(shown).toHaveLength(Math.min(40, size));
    expect(shown[0]).toHaveFocus();
    // Nothing else moved.
    expect(rowOrder()).toHaveLength(92 + shown.length);
  });

  it('adds 40 rows to the 12 of a long owner group', () => {
    renderList(Array.from({ length: 60 }, (_, i) => project(`P${String(i).padStart(2, '0')}`)));
    expect(rowOrder()).toHaveLength(12);
    fireEvent.click(screen.getByText('48 more'));
    expect(rowOrder()).toHaveLength(52);
    expect(screen.getByTestId('row-P12')).toHaveFocus();
    fireEvent.click(screen.getByText('8 more'));
    expect(rowOrder()).toHaveLength(60);
    expect(screen.getByTestId('row-P52')).toHaveFocus();
    expect(screen.queryByText(/ more$/)).not.toBeInTheDocument();
  });

  it('moves with the arrow keys', () => {
    renderList(NAMES.map((name) => project(name, undefined, name < 'E' ? 'acme/x' : 'zen/x')), {
      personal: { stars: ['golf'], lastUsed: {}, open: [] },
      header: <button type="button" role="menuitem" data-testid="all">All projects</button>,
    });
    const search = screen.getByTestId('picker-filter');
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    expect(search).toHaveFocus();
    press('ArrowDown');
    expect(screen.getByTestId('all')).toHaveFocus();
    press('ArrowDown');
    expect(screen.getByTestId('row-Golf')).toHaveFocus();
    press('ArrowRight');
    expect(screen.getByTestId('project-star-golf')).toHaveFocus();
    press('ArrowLeft');
    expect(screen.getByTestId('row-Golf')).toHaveFocus();
    press('ArrowDown'); // over the heading of acme
    expect(screen.getByTestId('row-Alpha')).toHaveFocus();
    press('End');
    expect(screen.getByTestId('row-India')).toHaveFocus();
    press('ArrowDown');
    expect(screen.getByTestId('row-India')).toHaveFocus();
    press('ArrowRight');
    press('ArrowUp');
    expect(screen.getByTestId('row-Hotel')).toHaveFocus();
    press('Home');
    expect(screen.getByTestId('all')).toHaveFocus();
    press('ArrowUp');
    expect(search).toHaveFocus();
    expect(fireEvent.keyDown(search, { key: 'Home' })).toBe(true); // the caret moves
  });
});

describe('the search (PAN-7679)', () => {
  const many = Array.from({ length: 60 }, (_, i) => project(`Site ${String(i).padStart(2, '0')}`, `site-${i}`, `acme/shop-${i}`));
  const rowOrder = () => screen.getAllByTestId(/^row-/).map((row) => row.dataset.testid!.slice(4));
  const type = (value: string) => fireEvent.change(screen.getByTestId('picker-filter'), { target: { value } });

  it('says how many it found, mounts 40 rows without sections, and asks no server for a letter', async () => {
    renderList(many, { personal: { stars: ['site-7'], lastUsed: {}, open: [] } });
    await act(async () => {}); // the reads of the open list
    vi.mocked(fetch).mockClear();
    for (const text of ['s', 'si', 'sit', 'site']) type(text);
    expect(screen.getByRole('status')).toHaveTextContent('60 found');
    expect(rowOrder()).toHaveLength(40);
    expect(rowOrder()[0]).toBe('Site 07');
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    await act(async () => {});
    expect(fetch).not.toHaveBeenCalled();
  });

  it('opens the project of a pasted link with Enter, and shows the repository under its name', () => {
    const onPick = renderList(many);
    type('  https://github.com/ACME/shop-12/pull/9?w=1#top ');
    expect(screen.getByRole('status')).toHaveTextContent('1 found');
    expect(screen.getByTestId('row-Site 12')).toHaveTextContent('acme/shop-12');
    // False: the key is used up, so it cannot press the menu's button after the menu closed.
    expect(fireEvent.keyDown(screen.getByTestId('picker-filter'), { key: 'Enter' })).toBe(false);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(many[12]);
  });

  it('says that nothing was found, and Enter then does nothing', () => {
    const onPick = renderList(many);
    type('https://github.com/acme/unknown');
    expect(screen.getByRole('status')).toHaveTextContent('Nothing found.');
    expect(screen.queryByTestId(/^row-/)).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('picker-filter'), { key: 'Enter' });
    expect(onPick).not.toHaveBeenCalled();
  });

  it('a star moves no result; the next text does, and an empty field brings the sections back as they were', async () => {
    renderList(many, { personal: { stars: ['site-3'], lastUsed: {}, open: [] } });
    const before = rowOrder();
    type('site 1');
    const found = rowOrder();
    act(() => { lastClient.setQueryData(['project-personal'], { stars: ['site-3', 'site-15'], lastUsed: {}, open: [] }); });
    expect(await screen.findByRole('button', { name: 'Unstar Site 15' })).toBeInTheDocument();
    expect(rowOrder()).toEqual(found);
    type('site');
    expect(rowOrder().slice(0, 2)).toEqual(['Site 03', 'Site 15']);
    type('');
    expect(rowOrder()).toEqual(before);
  });

  it('Down goes from the search to the first result', () => {
    renderList(many);
    type('site 05');
    fireEvent.keyDown(screen.getByTestId('picker-filter'), { key: 'ArrowDown' });
    expect(screen.getByTestId('row-Site 05')).toHaveFocus();
  });
});
