import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { HomeComposerProjectChip, pickerProjects, type HomeComposerProjectChipProps } from '../HomeComposerProjectChip';
import { useAddProjectDialog } from '../../project/new/addProjectDialogStore';
import { useDashboardStore } from '../../../lib/store';
import type { ProjectData } from '../../CommandDeck/projectsData';

const working: Record<string, number> = {};
vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({
    rows: Object.entries(working).flatMap(([projectKey, count]) => Array.from({ length: count }, () => ({ projectKey }))),
  }),
}));

let personal = { stars: [] as string[], lastUsed: {} as Record<string, number>, open: [] };

const PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/home/user/Projects/overdeck' },
  { key: 'myn', name: 'MYN', path: '/home/user/Projects/myn' },
];

function renderChip(props: Partial<HomeComposerProjectChipProps> = {}, deck: ProjectData[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], deck);
  client.setQueryData(['project-personal'], personal);
  client.setQueryData(['registered-projects'], props.projects ?? PROJECTS);
  const onChange = vi.fn();
  const view = render(
    <QueryClientProvider client={client}>
      <HomeComposerProjectChip projects={PROJECTS} value={undefined} onChange={onChange} {...props} />
    </QueryClientProvider>,
  );
  return { onChange, container: view.container };
}

beforeEach(() => {
  personal = { stars: [], lastUsed: {}, open: [] };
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

describe('HomeComposerProjectChip', () => {
  it('lists every project with its status word, the no-project choice, and Add a project', () => {
    renderChip();
    fireEvent.click(screen.getByTestId('home-composer-project'));

    expect(screen.getByTestId('home-project-row-overdeck')).toHaveTextContent('Overdeck');
    expect(screen.getByTestId('home-project-row-overdeck')).toHaveTextContent('idle');
    expect(screen.getByTestId('home-project-row-myn')).toHaveTextContent('MYN');
    expect(screen.getByTestId('home-project-row-myn')).toHaveTextContent('idle');
    expect(screen.getByRole('menuitem', { name: /Not in a project/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Add a project…' })).toBeInTheDocument();
  });

  it('renders the menu outside the chip so overflow cannot clip it, and pointerdown inside keeps it open', () => {
    const { onChange, container } = renderChip();
    fireEvent.click(screen.getByTestId('home-composer-project'));

    const menu = screen.getByRole('menu');
    expect(container.contains(menu)).toBe(false);
    expect(menu.style.position).toBe('fixed');

    const item = screen.getByTestId('home-project-row-myn');
    fireEvent.pointerDown(item);
    fireEvent.click(item);
    expect(onChange).toHaveBeenCalledWith('myn');
  });

  it('pointerdown outside closes the menu', () => {
    renderChip();
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('choosing no project reports undefined', () => {
    const { onChange } = renderChip({ value: 'overdeck' });
    fireEvent.click(screen.getByTestId('home-composer-project'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Not in a project/ }));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it('both modes use the catalog copy', () => {
    renderChip({ projects: [] });
    expect(screen.getByTestId('home-composer-project')).toHaveTextContent('Not in a project');
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.getByRole('menuitem', { name: 'Add a project…' })).toBeTruthy();
  });

  it('Add a project opens the Add-project dialog without leaving Home (PAN-4281)', () => {
    useAddProjectDialog.getState().hide();
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    renderChip();
    fireEvent.click(screen.getByTestId('home-composer-project'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add a project…' }));

    expect(useAddProjectDialog.getState().open).toBe(true);
    expect(pushStateSpy).not.toHaveBeenCalled();
    pushStateSpy.mockRestore();
    useAddProjectDialog.getState().hide();
  });

  it('reads "In <project>" when a project is chosen, and avoids pickerBtn classes (PAN-6032)', () => {
    renderChip({ value: 'myn' });
    const chip = screen.getByTestId('home-composer-project');
    expect(chip).toHaveTextContent('In MYN');
    expect(chip.className).not.toContain('pickerBtn');
  });

  it('filter matches key and name above 8 projects, placeholder "Filter projects"', () => {
    const projects = [
      { key: 'p0', path: '/p/p0' },
      { key: 'p1', path: '/p/p1' },
      { key: 'p2', path: '/p/p2' },
      { key: 'p3', path: '/p/p3' },
      { key: 'p4', path: '/p/p4' },
      { key: 'p5', path: '/p/p5' },
      { key: 'p6', path: '/p/p6' },
      { key: 'p7', path: '/p/p7' },
      { key: 'zz-target', name: 'Zed', path: '/p/zz' },
    ];
    renderChip({ projects });
    fireEvent.click(screen.getByTestId('home-composer-project'));
    const filter = screen.getByTestId('home-project-filter');
    expect(filter).toHaveAttribute('placeholder', 'Filter projects');
    fireEvent.change(filter, { target: { value: 'target' } });
    expect(screen.getByTestId('home-project-row-zz-target')).toBeInTheDocument();
    expect(screen.queryByTestId('home-project-row-p0')).not.toBeInTheDocument();
  });

  it('lists all ten projects with no Show all row', () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ key: `p${i}`, path: `/p/${i}` }));
    renderChip({ projects: ten });
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.queryByText('Recent')).toBeNull();
    expect(screen.queryByText(/Show all/)).toBeNull();
    for (let i = 0; i < 10; i += 1) expect(screen.getByTestId(`home-project-row-p${i}`)).toBeInTheDocument();
  });

  it('rows show "2 working" / "1 in review" / "idle" through the shared status word', () => {
    working.alpha = 2;
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'BET-1': { state: 'in-review' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const deck: ProjectData[] = [
      { key: 'alpha', name: 'Alpha', path: '/p/alpha', features: [{ issueId: 'ALP-1' } as ProjectData['features'][number]] },
      { key: 'beta', name: 'Beta', path: '/p/beta', features: [{ issueId: 'BET-1' } as ProjectData['features'][number]] },
      { key: 'gamma', name: 'Gamma', path: '/p/gamma', features: [] },
    ];
    renderChip({ projects: [
      { key: 'alpha', name: 'Alpha', path: '/p/alpha' },
      { key: 'beta', name: 'Beta', path: '/p/beta' },
      { key: 'gamma', name: 'Gamma', path: '/p/gamma' },
    ] }, deck);
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.getByTestId('project-status-Alpha')).toHaveTextContent('2 working');
    expect(screen.getByTestId('project-status-Beta')).toHaveTextContent('1 in review');
    expect(screen.getByTestId('project-status-Gamma')).toHaveTextContent('idle');
  });

  it('the selected row shows its status word and the check', () => {
    working.beta = 2;
    renderChip({ projects: [{ key: 'beta', name: 'Beta', path: '/p/beta' }], value: 'beta' },
      [{ key: 'beta', name: 'Beta', path: '/p/beta', features: [] }]);
    fireEvent.click(screen.getByTestId('home-composer-project'));
    const row = screen.getByTestId('home-project-row-beta');
    expect(row).toHaveTextContent('2 working');
    expect(row.querySelector('svg.lucide-check')).not.toBeNull();
  });

  it('groups projects by owner with headers', () => {
    renderChip({ projects: [
      { key: 'alpha', name: 'Alpha', path: '/p/alpha', githubRepo: 'acme/alpha' },
      { key: 'beta', name: 'Beta', path: '/p/beta', githubRepo: 'zen/beta' },
    ] });
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.getByTestId('sidebar-owner-acme')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-owner-zen')).toBeInTheDocument();
  });

  it('puts stars first, and works with the keyboard alone (PAN-7679)', async () => {
    personal = { stars: ['overdeck'], lastUsed: {}, open: [] };
    renderChip();
    fireEvent.click(screen.getByTestId('home-composer-project'));
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    expect(screen.getByTestId('home-project-row-overdeck')).toHaveFocus();
    press('ArrowRight');
    expect(screen.getByRole('menuitemcheckbox', { name: 'Unstar Overdeck' })).toHaveFocus();
    press('ArrowDown');
    expect(screen.getByTestId('home-project-row-myn')).toHaveFocus();
    press('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('home-composer-project')).toHaveFocus());
  });

  it('Enter in the filter picks the first match and reports its key', () => {
    const projects = [
      { key: 'p0', path: '/p/p0' },
      { key: 'p1', path: '/p/p1' },
      { key: 'p2', path: '/p/p2' },
      { key: 'p3', path: '/p/p3' },
      { key: 'p4', path: '/p/p4' },
      { key: 'p5', path: '/p/p5' },
      { key: 'p6', path: '/p/p6' },
      { key: 'p7', path: '/p/p7' },
      { key: 'zz-target', name: 'Zed', path: '/p/zz' },
    ];
    const { onChange } = renderChip({ projects });
    fireEvent.click(screen.getByTestId('home-composer-project'));
    fireEvent.change(screen.getByTestId('home-project-filter'), { target: { value: 'target' } });
    fireEvent.keyDown(screen.getByTestId('home-project-filter'), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('zz-target');
  });

  it('pickerProjects drops issue-only groups and falls back to registered fields when the deck list is empty', () => {
    const registered = [{ key: 'alpha', name: 'Alpha', path: '/p/alpha' }];
    expect(pickerProjects(registered, [])).toEqual([
      { key: 'alpha', name: 'Alpha', path: '/p/alpha', githubRepo: undefined, gitlabRepo: undefined, owner: undefined, features: [] },
    ]);

    const deckWithIssueOnlyGroup: ProjectData[] = [
      { key: 'issue-only', name: 'IssueOnly', path: '', features: [{ issueId: 'X-1' } as ProjectData['features'][number]] },
    ];
    expect(pickerProjects(registered, deckWithIssueOnlyGroup)).toEqual([
      { key: 'alpha', name: 'Alpha', path: '/p/alpha', githubRepo: undefined, gitlabRepo: undefined, owner: undefined, features: [] },
    ]);
  });
});
