/** PAN-6126 WI-1: the shared project-picker row, status hook and list. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectPickerList, projectStatusWord } from '../ProjectPickerList';
import { useDashboardStore } from '../../../lib/store';
import type { ProjectData } from '../../CommandDeck/projectsData';

const working: Record<string, number> = {};
vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: (opts?: { projectKey?: string }) => ({ count: working[opts?.projectKey ?? ''] ?? 0, byRole: {}, rows: [] }),
}));

const project = (name: string, key?: string, githubRepo: string | null = null): ProjectData => ({
  key: key ?? name.toLowerCase(),
  name,
  path: `/home/u/Projects/${name.toLowerCase()}`,
  githubRepo,
  features: [],
});

function renderList(
  projects: ProjectData[],
  options: { selected?: string; showCheck?: boolean; starRole?: 'menuitemcheckbox' } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], projects.filter((p) => p.key !== 'not-registered').map(({ key, name, path }) => ({ key, name, path })));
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
      />
    </QueryClientProvider>,
  );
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
  it('shows a filter input above 8 projects, with the "Filter projects" hint and aria-label', () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India'];
    renderList(names.map((name) => project(name)));
    const filter = screen.getByTestId('picker-filter');
    expect(filter).toHaveAttribute('placeholder', 'Filter projects');
    expect(filter).toHaveAttribute('aria-label', 'Filter projects');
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
    expect(onPick).toHaveBeenCalledWith(projects.find((p) => p.name === 'Krux'));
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
    const onPick = renderList([project('Charlie'), project('Bravo'), project('Alpha')]);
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
