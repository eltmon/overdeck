/** PAN-7684: the page Projects. The rows, the store and the filters are real; only the server and the two counts are not. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectFreshness, SavedProjectFilter } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const waiting = vi.hoisted(() => ({ needsMe: [] as string[], working: [] as string[] }));
vi.mock('../lib/selectors/needsYou', async (original) => ({ ...(await original<object>()), useNeedsYouItems: () => waiting.needsMe.map((projectKey) => ({ projectKey })) }));
vi.mock('../lib/selectors/agentsWorking', () => ({ useAgentsWorking: () => ({ rows: waiting.working.map((projectKey) => ({ projectKey })) }) }));

import type { ProjectData } from '../components/CommandDeck/projectsData';
import { useOpenClaims } from '../lib/openProjects';
import type { ProjectPersonalBody } from '../lib/projectPersonal';
import { ProjectsPage } from './ProjectsPage';

const HOUR = 60 * 60_000;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const project = (key: string, owner = 'acme'): ProjectData => ({ key, name: key, path: `/p/${key}`, githubRepo: `${owner}/${key}`, features: [] });
const fresh = (key: string, over: Partial<ProjectFreshness> = {}): ProjectFreshness => ({
  key, repositories: [`acme/${key}`], gap: null, plan: null, facts: { issues: { at: NOW - 3 * 24 * HOUR, failure: null } }, ...over,
});

/** What the server has stored; `respond` changes it as the server does. */
let server: ProjectPersonalBody;
let requests: Array<{ url: string; body: unknown }>;
let client: QueryClient;
const onOpenProject = vi.fn();

function respond(url: string, body: Record<string, any> | undefined): Response {
  if (url === '/api/registered-projects/personal/filters') {
    const filters = body?.save
      ? [...server.filters.filter(({ name }) => name !== body.save.name), { id: `id-${body.save.name}`, ...body.save } as SavedProjectFilter]
      : server.filters.filter(({ id }) => id !== body?.remove);
    if (filters.length > 2) return Response.json({ error: 'Remove a saved filter first' }, { status: 400 });
    server = { ...server, filters };
  }
  return Response.json(server);
}

function show(projects: ProjectData[], { freshness = [] as ProjectFreshness[], search = '' } = {}) {
  window.history.replaceState(null, '', `/projects${search}`);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], projects);
  client.setQueryData(['registered-projects'], projects.map(({ key, name, path }) => ({ key, name, path })));
  client.setQueryData(['project-freshness'], { asOf: NOW, projects: freshness });
  client.setQueryData(['project-personal'], server);
  return render(<QueryClientProvider client={client}><ProjectsPage onOpenProject={onOpenProject} /></QueryClientProvider>);
}
const rows = () => screen.queryAllByTestId(/^projects-row-/).map((row) => row.dataset.testid!.slice('projects-row-'.length));
const row = (key: string) => within(screen.getByTestId(`projects-row-${key}`));
const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
const press = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  Object.assign(waiting, { needsMe: [], working: [] });
  server = { stars: [], lastUsed: {}, open: [], asleep: {}, tags: {}, filters: [] };
  requests = [];
  onOpenProject.mockClear();
  // The virtualizer asks for the size of the window; happy-dom lays nothing out.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1200);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: String(input), body });
    return respond(String(input), body);
  }));
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the page Projects (PAN-7684)', () => {
  it('filters by what needs the person and a tag over two owners, and a saved filter does the same after a reload', async () => {
    waiting.needsMe = ['shop', 'bank', 'blog'];
    server.tags = { shop: ['payments'], bank: ['payments'], till: ['payments'] };
    const all = [project('shop'), project('bank', 'other'), project('till'), project('blog')];
    const page = show(all);
    expect(heading()).toBe('4 projects. 3 need you.');
    press(/^Needs me/);
    press(/^payments/);
    expect(rows()).toEqual(['bank', 'shop']);
    expect(window.location.search).toBe('?show=needs-me&tag=payments');

    press('Save this filter');
    fireEvent.change(screen.getByLabelText('Name of the filter'), { target: { value: ' Money ' } });
    press('Save');
    await screen.findByRole('button', { name: /^Money/ });
    expect(screen.queryByText('Save this filter')).toBeNull();

    page.unmount();
    show(all);
    expect(rows()).toHaveLength(4);
    press(/^Money/);
    expect(rows()).toEqual(['bank', 'shop']);
    press('Remove the saved filter Money');
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Money/ })).toBeNull());
  });

  it('says why the server does not save a filter', async () => {
    const { toast } = await import('sonner');
    const said = vi.spyOn(toast, 'error');
    server.filters = ['a', 'b'].map((name) => ({ id: name, name, condition: 'working', tags: [name], text: '' }));
    show([project('shop')], { search: '?show=starred' });
    press('Save this filter');
    fireEvent.change(screen.getByLabelText('Name of the filter'), { target: { value: 'c' } });
    press('Save');
    await waitFor(() => expect(said).toHaveBeenCalledWith('Remove a saved filter first'));
  });

  it('takes the filter from the address, and shows a tag that no project has any more', () => {
    server.stars = ['shop'];
    show([project('shop'), project('bank')], { search: '?show=starred&q=sh' });
    expect(rows()).toEqual(['shop']);
    expect(screen.getByTestId('projects-filter')).toHaveValue('sh');
    cleanup();
    show([project('shop')], { search: '?tag=gone' });
    expect(screen.getByText('No project matches.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^gone/ })).toHaveAttribute('aria-pressed', 'true');
    press('Show all');
    expect(rows()).toEqual(['shop']);
    expect(window.location.search).toBe('');
  });

  it('typing and filtering ask no server, and no project counts as open', async () => {
    show([project('shop'), project('bank')]);
    await act(async () => { await Promise.resolve(); });
    requests = [];
    for (const text of ['s', 'sh', 'shop', '']) fireEvent.change(screen.getByTestId('projects-filter'), { target: { value: text } });
    for (const name of [/^Needs me/, /^Working/, /^Main failing/, /^New since/, /^Starred/, /^Asleep/, /^All/]) press(name);
    await act(async () => { await Promise.resolve(); });
    expect(requests).toEqual([]);
    expect(useOpenClaims.getState().claims).toEqual([]);
  });

  it('500 projects mount at most 60 rows', () => {
    show(Array.from({ length: 500 }, (_, index) => project(`p${index}`)));
    expect(heading()).toBe('500 projects.');
    expect(rows().length).toBeGreaterThan(10);
    expect(screen.getAllByRole('row').length).toBeLessThanOrEqual(60);
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '501');
  });

  it('says what still runs in a sleeping project, and when another one was last checked', () => {
    server.asleep = { busy: 5, quiet: 5 };
    waiting.working = ['busy'];
    show([project('busy'), project('quiet'), project('awake')], {
      freshness: [
        fresh('busy', { sleep: { sinceMs: 5, stillRuns: ['agent'] } }),
        fresh('quiet', { sleep: { sinceMs: 5, stillRuns: [] } }),
        fresh('awake', { plan: { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR } }),
      ],
    });
    expect(heading()).toBe('3 projects. 2 are asleep.');
    expect(row('busy').getByText('asleep, still checked: an agent works in it')).toBeInTheDocument();
    expect(row('busy').getByText('1 working')).toBeInTheDocument();
    expect(row('quiet').getByText('not while asleep, last checked 3 days ago')).toBeInTheDocument();
    expect(row('awake').getByText('checked 3 days ago').title).toContain('Planned pace: every 6 hours, because nothing is under way in it. Overdeck does not use this pace yet.');
    expect(screen.queryByText(/Automatic merges/)).toBeNull();
    press(/^Asleep/);
    expect(rows()).toEqual(['busy', 'quiet']);
    expect(screen.getByText(/Automatic merges, reviews and close-outs wait there until you wake them/)).toBeInTheDocument();
  });

  it('keeps the order while the pointer is in the table, and opens a project by its name', () => {
    const page = show([project('a'), project('b')]);
    expect(rows()).toEqual(['a', 'b']);
    fireEvent.pointerEnter(screen.getByRole('table'));
    waiting.needsMe = ['b'];
    const again = () => page.rerender(<QueryClientProvider client={client}><ProjectsPage onOpenProject={onOpenProject} /></QueryClientProvider>);
    again();
    expect(row('b').getByText('1 needs you')).toBeInTheDocument();
    expect(rows()).toEqual(['a', 'b']);
    fireEvent.pointerLeave(screen.getByRole('table'));
    again();
    expect(rows()).toEqual(['b', 'a']);
    fireEvent.click(row('b').getByTitle('/p/b'));
    expect(onOpenProject).toHaveBeenCalledWith('b');
  });
});
