/** PAN-7685 WI-5: Home's section about the projects that changed. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProjectNews } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePanesStore } from '../../lib/panesStore';
import { useDashboardStore } from '../../lib/store';
import { HomeProjectNews, useHomeNews } from './HomeProjectNews';

const NOW = 1_800_000_000_000;
const news = (key: string, over: Partial<ProjectNews> = {}): ProjectNews => ({
  key, repositories: ['o/r'], quietMain: false, since: { lookedAtMs: NOW, seenToMs: NOW }, seenToMs: NOW,
  merges: { count: 0, atLeast: false, knownFromMs: null, href: null }, reviews: { count: 0, href: null }, unread: [], ...over,
});
const merged = { merges: { count: 2, atLeast: false, knownFromMs: null, href: 'https://github.com/search?merged' } };
const waiting = { reviews: { count: 1, href: 'https://github.com/o/r/pull/7' } };
const PROJECTS = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((name) => ({ key: `${name.toLowerCase()}-key`, name }));

let answer: ProjectNews[];

const News = ({ projects }: { projects: typeof PROJECTS }) => <HomeProjectNews news={useHomeNews(projects).rows} />;
function show(projects = PROJECTS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><News projects={projects} /></QueryClientProvider>);
}
const names = () => screen.getAllByTestId(/^home-news-/).map((row) => within(row).getByRole('button').textContent);

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ asOf: NOW, projects: answer })));
  useDashboardStore.setState({
    ciByProjectKey: { 'charlie-key': { projectKey: 'charlie-key', repo: 'o/r', branch: 'main', headSha: 'abcdef1', updatedAt: '', suites: { 1: { status: 'completed', conclusion: 'failure', htmlUrl: 'https://x/run' } } } as never },
  });
});
afterEach(() => {
  cleanup();
  useDashboardStore.setState({ ciByProjectKey: {} });
  window.history.replaceState({}, '', '/');
  vi.unstubAllGlobals();
});

describe('HomeProjectNews', () => {
  it('shows the most urgent projects first, three of them and then the rest, and none that only has a gap', async () => {
    answer = [news('alpha-key', merged), news('bravo-key', { ...merged, ...waiting }), news('charlie-key'), news('delta-key', waiting), news('echo-key', { repositories: ['o/r', 'o/s'], unread: ['o/s'] })];
    show();
    expect(await screen.findByRole('region', { name: 'Since you were there' })).toBeInTheDocument();
    expect(names()).toEqual(['Bravo', 'Delta', 'Charlie']);
    fireEvent.click(screen.getByRole('button', { name: /1 more/ }));
    expect(names()).toEqual(['Bravo', 'Delta', 'Charlie', 'Alpha']);
    expect(within(screen.getByTestId('home-news-bravo-key')).getAllByRole('link').map((link) => link.textContent)).toEqual(['1 pull request to review', '2 merges since you were here']);
    expect(screen.getByRole('link', { name: 'main is failing' })).toHaveAttribute('href', 'https://x/run');
  });

  it('opens the project page on its Home tab, not on the tab that was open last', async () => {
    answer = [news('alpha-key', merged)];
    const deck = usePanesStore.getState();
    deck.ensureHome('Alpha');
    deck.addPane('Alpha', { paneType: 'agent', label: 'Work', conversationId: 'c1' });
    const heard = vi.fn();
    window.addEventListener('popstate', heard);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Alpha' }));
    window.removeEventListener('popstate', heard);
    expect(window.location.pathname).toBe('/command-deck/Alpha');
    expect(heard).toHaveBeenCalledTimes(1);
    const { panesByWorkspace, activePaneByWorkspace } = usePanesStore.getState();
    expect(panesByWorkspace.Alpha!.find((pane) => pane.paneId === activePaneByWorkspace.Alpha)?.paneType).toBe('home');
  });

  it('renders nothing without news, and asks nothing without a project', async () => {
    useDashboardStore.setState({ ciByProjectKey: {} });
    answer = PROJECTS.map(({ key }) => news(key));
    const { container } = show();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
    cleanup();
    vi.mocked(fetch).mockClear();
    show([]);
    expect(fetch).not.toHaveBeenCalled();
  });
});
