/**
 * PAN-6126 WI-4 — the project switcher and the Home composer's project chip
 * must show the same status word for the same project, polyrepo included.
 * Nothing here mocks agentsWorking or projectOf: both menus run the real
 * selectors over one seeded fixture.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import { ProjectPickerList } from '../ProjectPickerList';
import { ProjectSwitcher } from '../ProjectSwitcher';
import { HomeComposerProjectChip } from '../../home/HomeComposerProjectChip';
import { useDashboardStore } from '../../../lib/store';
import type { ProjectData } from '../../CommandDeck/projectsData';

function agent(overrides: Partial<AgentSnapshot> & Pick<AgentSnapshot, 'id'>): AgentSnapshot {
  return {
    runtime: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'running',
    startedAt: '2026-12-05T11:00:00.000Z',
    lastActivity: '2026-12-05T11:50:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  } as AgentSnapshot;
}

const REGISTERED = [
  { key: 'od-registry', name: 'overdeck', path: '/p/overdeck', linearTeam: 'PAN' },
  { key: 'mind-your-now', name: 'mind-your-now', path: '/p/myn', linearTeam: 'MIN', gitlabRepo: 'eltmon/mind-your-now', owner: 'mindyournow' },
  { key: 'dfai', name: 'DFAI', path: '/p/dfai', linearTeam: 'DFAI' },
];

function deck(): ProjectData[] {
  return [
    { key: 'od-registry', name: 'overdeck', path: '/p/overdeck', features: [{ issueId: 'PAN-1' } as ProjectData['features'][number]] },
    { key: 'mind-your-now', name: 'mind-your-now', path: '/p/myn', gitlabRepo: 'eltmon/mind-your-now', owner: 'mindyournow', features: [{ issueId: 'MIN-1' } as ProjectData['features'][number], { issueId: 'MIN-2' } as ProjectData['features'][number]] },
    { key: 'dfai', name: 'DFAI', path: '/p/dfai', features: [{ issueId: 'DFAI-1' } as ProjectData['features'][number]] },
  ];
}

const CONVERSATIONS = [
  { name: 'conv-myn-fe', isWorking: true, cwd: '/p/myn/workspaces/feature-min-3/frontend' },
  { name: 'conv-dfai', isWorking: true, projectKey: 'dfai', cwd: '/p/dfai-gauntlet' },
  { name: 'conv-overdeck', isWorking: true, cwd: '/p/overdeck' },
];

const personal = { stars: ['dfai'], lastUsed: { 'mind-your-now': 5 }, open: [] };

function statusMap(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const el of document.querySelectorAll<HTMLElement>('[data-testid^="project-status-"]')) {
    const name = el.getAttribute('data-testid')!.replace('project-status-', '');
    map[name] = el.textContent ?? '';
  }
  return map;
}

function renderSwitcherStatuses(deckProjects: ProjectData[], conversations: typeof CONVERSATIONS = CONVERSATIONS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], REGISTERED);
  client.setQueryData(['command-deck-projects'], deckProjects);
  client.setQueryData(['project-personal'], personal);
  client.setQueryData(['conversations'], conversations);
  render(
    <QueryClientProvider client={client}>
      <ProjectSwitcher selectedProject={null} onSelectProject={() => {}} onNewProject={() => {}} onNewWorkspace={() => {}} collapsed={false} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId('project-switcher'));
  return statusMap();
}

function renderHomeStatuses(deckProjects: ProjectData[], conversations: typeof CONVERSATIONS = CONVERSATIONS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], REGISTERED);
  client.setQueryData(['command-deck-projects'], deckProjects);
  client.setQueryData(['project-personal'], personal);
  client.setQueryData(['conversations'], conversations);
  render(
    <QueryClientProvider client={client}>
      <HomeComposerProjectChip projects={REGISTERED} value={undefined} onChange={() => {}} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId('home-composer-project'));
  return statusMap();
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useDashboardStore.setState({ issuesRaw: [], agentsById: {}, derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
});

describe('ProjectPickerList status parity (PAN-6126 WI-4)', () => {
  it('shows identical working counts in both menus for a polyrepo fixture', () => {
    useDashboardStore.setState({
      issuesRaw: [],
      agentsById: {
        'agent-min-1': agent({ id: 'agent-min-1', issueId: 'MIN-1', role: 'work' }),
        'agent-pan-1': agent({ id: 'agent-pan-1', issueId: 'PAN-1', role: 'work' }),
      },
      derivedIssueStateByIssueId: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const switcherStatuses = renderSwitcherStatuses(deck());
    cleanup();
    const homeStatuses = renderHomeStatuses(deck());

    const expected = { overdeck: '2 working', 'mind-your-now': '2 working', DFAI: '1 working' };
    expect(switcherStatuses).toEqual(expected);
    expect(homeStatuses).toEqual(expected);
    // Both start with the star (PAN-7679).
    expect([Object.keys(switcherStatuses)[0], Object.keys(homeStatuses)[0]]).toEqual(['DFAI', 'DFAI']);
  });

  it('shows "2 in review" for mind-your-now in both menus with no working sessions (the 2026-12-05 symptom)', () => {
    useDashboardStore.setState({
      issuesRaw: [],
      agentsById: {},
      derivedIssueStateByIssueId: {
        'MIN-1': { issueId: 'MIN-1', state: 'in-review' },
        'MIN-2': { issueId: 'MIN-2', state: 'in-review' },
      },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);

    const switcherStatuses = renderSwitcherStatuses(deck(), []);
    cleanup();
    const homeStatuses = renderHomeStatuses(deck(), []);

    expect(switcherStatuses['mind-your-now']).toBe('2 in review');
    expect(homeStatuses['mind-your-now']).toBe('2 in review');
  });

  it('reads agents, conversations and linked machines once for the list, not once for each row (PAN-7679)', () => {
    const observers = (projects: ProjectData[]) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      client.setQueryData(['project-personal'], personal);
      client.setQueryData(['conversations'], CONVERSATIONS);
      const subscribe = vi.spyOn(useDashboardStore, 'subscribe');
      render(
        <QueryClientProvider client={client}>
          <ProjectPickerList projects={projects} isSelected={() => false} onPick={() => {}} rowTestId={(p) => p.key} filterTestId="filter" />
        </QueryClientProvider>,
      );
      const count = (key: string) => client.getQueryCache().find({ queryKey: [key] })!.getObserversCount();
      const counts = { store: subscribe.mock.calls.length, conversations: count('conversations'), machines: count('fleet-projects') };
      subscribe.mockRestore();
      cleanup();
      return counts;
    };
    const one = observers(deck().slice(0, 1));
    expect(one.machines).toBe(1);
    expect(observers(deck())).toEqual(one);
  });
});
