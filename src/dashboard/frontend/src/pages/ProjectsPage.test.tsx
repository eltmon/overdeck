/** PAN-7684: the page Projects. The rows, the store and the filters are real; only the server and the two counts are not. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectCiSnapshot, ProjectFreshness, ProjectNews, SavedProjectFilter } from '@overdeck/contracts';
import { toast, Toaster } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const waiting = vi.hoisted(() => ({ needsMe: [] as string[], working: [] as string[] }));
vi.mock('../lib/selectors/needsYou', async (original) => ({ ...(await original<object>()), useNeedsYouItems: () => waiting.needsMe.map((projectKey) => ({ projectKey })) }));
vi.mock('../lib/selectors/agentsWorking', () => ({ useAgentsWorking: () => ({ rows: waiting.working.map((projectKey) => ({ projectKey })) }) }));

import type { ProjectData } from '../components/CommandDeck/projectsData';
import { navigateToProjects } from '../lib/navigateToProjects';
import { beginFirstAnswers, useNeedsYouPush } from '../lib/needsYouPush';
import { useOpenClaims } from '../lib/openProjects';
import type { ProjectPersonalBody } from '../lib/projectPersonal';
import { useDashboardStore } from '../lib/store';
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

let news: ProjectNews[];
/** Keys of sleeping projects in which something runs. */
let stillRuns: string[];
let refuses = false;

function respond(url: string, body: Record<string, any> | undefined): Response {
  if (refuses) return Response.json({ error: 'Only a person can do this' }, { status: 500 });
  if (url === '/api/registered-projects/news') return Response.json({ asOf: NOW, projects: news });
  if (url === '/api/registered-projects/freshness') {
    return Response.json({ asOf: NOW, projects: Object.keys(server.asleep).map((key) => fresh(key, { sleep: { sinceMs: 5, stillRuns: stillRuns.includes(key) ? ['agent'] : [] } })) });
  }
  if (url === '/api/registered-projects/personal/change') {
    const { keys, change } = body as { keys: string[]; change: { kind: string; tag: string } };
    const has = (key: string) => (change.kind.endsWith('star') ? server.stars.includes(key) : change.kind.endsWith('tag') ? server.tags[key]?.includes(change.tag) === true : key in server.asleep);
    const isOn = ['star', 'tag', 'sleep'].includes(change.kind);
    const changed = keys.filter((key) => has(key) !== isOn);
    for (const key of changed) {
      if (change.kind.endsWith('star')) server = { ...server, stars: isOn ? [...server.stars, key] : server.stars.filter((star) => star !== key) };
      else if (change.kind.endsWith('tag')) server = { ...server, tags: { ...server.tags, [key]: isOn ? [...server.tags[key] ?? [], change.tag] : server.tags[key]!.filter((tag) => tag !== change.tag) } };
      else server = { ...server, asleep: isOn ? { ...server.asleep, [key]: 7 } : Object.fromEntries(Object.entries(server.asleep).filter(([other]) => other !== key)) };
    }
    return Response.json({ ...server, changed });
  }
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
  return render(<QueryClientProvider client={client}><ProjectsPage onOpenProject={onOpenProject} /><Toaster /></QueryClientProvider>);
}
const rows = () => screen.queryAllByTestId(/^projects-row-/).map((row) => row.dataset.testid!.slice('projects-row-'.length));
const row = (key: string) => within(screen.getByTestId(`projects-row-${key}`));
const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
const press = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  Object.assign(waiting, { needsMe: [], working: [] });
  server = { stars: [], lastUsed: {}, open: [], asleep: {}, tags: {}, filters: [] };
  requests = [];
  stillRuns = [];
  news = [];
  useDashboardStore.setState({ ciByProjectKey: {} });
  refuses = false;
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
  toast.dismiss();
  cleanup();
  useNeedsYouPush.setState({ firstAnswers: null });
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the page Projects (PAN-7684)', () => {
  it('never says 0 or "nothing" of a project with known items while other sources are read (PAN-7795)', async () => {
    waiting.needsMe = ['shop', 'bank'];
    beginFirstAnswers();
    show([project('till'), project('shop'), project('bank')], { search: '?show=needs-me' });
    await waitFor(() => expect(rows().sort()).toEqual(['bank', 'shop']));
    expect(heading()).toContain('2 need you');
    for (const key of ['bank', 'shop']) expect(row(key).getByText('1 needs you')).toBeInTheDocument();
  });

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

  it('follows the address on Back and on Manage projects', () => {
    server.asleep = { bank: 5 };
    show([project('shop'), project('bank')], { search: '?show=asleep' });
    expect(rows()).toEqual(['bank']);
    act(() => navigateToProjects());
    expect(rows()).toHaveLength(2);
    act(() => {
      window.history.replaceState(null, '', '/projects?show=asleep');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(rows()).toEqual(['bank']);
  });

  it('says why the server does not save a filter', async () => {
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
    expect(row('awake').getByText('checked 3 days ago').title).toContain('Details are read every 6 hours, because nothing is under way in it. Opening the project reads them at once.');
    expect(screen.queryByText(/Automatic merges/)).toBeNull();
    press(/^Asleep/);
    expect(rows()).toEqual(['busy', 'quiet']);
    expect(screen.getByText(/Automatic merges, reviews and close-outs wait there until you wake them/)).toBeInTheDocument();
  });

  it('filters by a failing main branch and by merges since the last look, from the news of the projects', async () => {
    const newsOf = (key: string, count: number): ProjectNews => ({
      key, repositories: [`acme/${key}`], quietMain: false, since: { lookedAtMs: NOW - HOUR, seenToMs: NOW - HOUR }, seenToMs: NOW, unread: [],
      merges: { count, atLeast: false, knownFromMs: null, href: null }, reviews: { count: 0, href: null },
    });
    news = [newsOf('red', 0), newsOf('merged', 2), newsOf('same', 0)];
    const failed = { repo: 'acme/red', branch: 'main', headSha: 'a', suites: { 1: { status: 'completed', conclusion: 'failure' } } } as unknown as ProjectCiSnapshot;
    useDashboardStore.setState({ ciByProjectKey: { red: failed } });
    show([project('red'), project('merged'), project('same')]);
    expect(await row('red').findByText('main fails')).toBeInTheDocument();
    expect(row('merged').getByText('new merges')).toBeInTheDocument();
    press(/^Main failing/);
    expect(rows()).toEqual(['red']);
    press(/^New since last visit/);
    expect(rows()).toEqual(['merged']);
  });

  it('counts no failing main and no new merges of a project of others, unless it has a star (PAN-8099)', async () => {
    server.stars = ['starred'];
    news = ['own', 'theirs', 'starred'].map((key) => ({
      key, repositories: [`them/${key}`], ...(key === 'own' ? {} : { ofOthers: true }), quietMain: false, since: { lookedAtMs: 1, seenToMs: 1 }, seenToMs: NOW,
      merges: { count: 2, atLeast: false, knownFromMs: null, href: null }, reviews: { count: 0, href: null }, unread: [],
    }));
    const failed = (key: string) => ({ repo: `them/${key}`, branch: 'main', headSha: 'a', suites: { 1: { status: 'completed', conclusion: 'failure' } } }) as unknown as ProjectCiSnapshot;
    useDashboardStore.setState({ ciByProjectKey: { own: failed('own'), theirs: failed('theirs'), starred: failed('starred') } });
    show([project('own'), project('theirs'), project('starred')]);
    expect(await row('own').findByText('main fails')).toBeInTheDocument();
    expect(row('theirs').queryByText('main fails')).toBeNull();
    press(/^Main failing/);
    expect(rows().sort()).toEqual(['own', 'starred']);
    press(/^New since/);
    expect(rows().sort()).toEqual(['own', 'starred']);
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

describe('several projects at once (PAN-7684)', () => {
  const names = Array.from({ length: 12 }, (_, index) => `p${String(index).padStart(2, '0')}`);
  const all = names.map((name) => project(name));
  const box = (name: string) => screen.getByRole('checkbox', { name });
  const pick = (...keys: string[]) => { for (const key of keys) fireEvent.click(box(`Select ${key}`)); };
  const bar = () => within(screen.getByTestId('projects-selection'));
  const says = (text: string) => screen.findByText(text);

  it('puts projects to sleep, and Undo wakes only those that were awake', async () => {
    server.asleep = { p00: 1, p01: 2, p02: 3 };
    stillRuns = ['p04', 'p05'];
    show(all);
    fireEvent.click(box('Select all projects that match'));
    expect(bar().getByRole('status').textContent).toBe('12 selected');
    expect(bar().getByRole('button', { name: 'Put to sleep' }).title).toBe('No checks, automatic merges, reviews or close-outs there until you wake them');
    press('Put to sleep');
    await says('9 projects put to sleep. 2 are still checked, because something runs there. 3 were asleep already.');
    expect(screen.getByText('Automatic merges, reviews and close-outs wait there until you wake them.')).toBeInTheDocument();
    expect(heading()).toBe('12 projects. 12 are asleep.');
    press('Undo');
    await says('9 projects woken up.');
    expect(server.asleep).toEqual({ p00: 1, p01: 2, p02: 3 });
    expect(heading()).toBe('12 projects. 3 are asleep.');
    expect(requests.filter(({ url }) => url.endsWith('/change')).map(({ body }) => body)).toEqual([
      { keys: names, change: { kind: 'sleep' } }, { keys: names.slice(3), change: { kind: 'wake' } },
    ]);
  });

  it('counts hidden ones, and a range, and clears', () => {
    show(all);
    pick('p02');
    fireEvent.click(box('Select p05'), { shiftKey: true });
    expect(bar().getByRole('status').textContent).toBe('4 selected');
    expect(box('Select all projects that match')).toHaveProperty('indeterminate', true);
    fireEvent.change(screen.getByTestId('projects-filter'), { target: { value: 'p05' } });
    expect(bar().getByRole('status').textContent).toBe('4 selected, 3 not shown');
    fireEvent.keyDown(screen.getByTestId('projects-filter'), { key: 'Escape' });
    expect(screen.getByTestId('projects-selection')).toBeInTheDocument();
    fireEvent.click(box('Select all projects that match'));
    expect(bar().getByRole('status').textContent).toBe('3 selected, 3 not shown');
    fireEvent.keyDown(box('Select p05'), { key: 'Escape' });
    expect(screen.queryByTestId('projects-selection')).toBeNull();
  });

  it('tags, takes a tag and a star away, and never merges, closes or deletes', async () => {
    server.tags = { p01: ['web'] };
    server.stars = ['p01'];
    show(all);
    pick('p00', 'p01');
    press('Add a tag');
    fireEvent.change(screen.getByLabelText('Tag to add'), { target: { value: ' pay,ments ' } });
    press('Add');
    await says('payments added to 2 projects.');
    expect(server.tags).toEqual({ p00: ['payments'], p01: ['web', 'payments'] });
    press('More');
    expect(bar().getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Star', 'Add a tag', 'Put to sleep', 'Wake up', 'More', 'Clear', 'Remove star', 'Remove the tag payments', 'Remove the tag web',
    ]);
    press('Remove the tag web');
    await says('web removed from 1 project. 1 did not have the tag.');
    press('Remove star');
    await says('Star removed from 1 project. 1 had no star.');
    press('Wake up');
    await says('2 were awake already.');
    expect(server).toMatchObject({ stars: [], tags: { p00: ['payments'], p01: ['payments'] }, asleep: {} });
  });

  it('says that the server refused a change, and shows the state of the server again', async () => {
    show(all);
    pick('p00');
    refuses = true;
    press('Star');
    await says('Could not change the projects.');
    refuses = false;
    server.stars = ['p03'];
    await act(() => client.invalidateQueries({ queryKey: ['project-personal'] }));
    await waitFor(() => expect(screen.getByTestId('projects-star-p03')).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByTestId('projects-star-p00')).toHaveAttribute('aria-pressed', 'false');
    expect(requests.filter(({ url }) => url === '/api/registered-projects/personal').length).toBeGreaterThanOrEqual(2);
  });

  it('offers no change of a project that is not registered', async () => {
    show([project('p00')]);
    act(() => { client.setQueryData(['registered-projects'], []); });
    await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
    expect(rows()).toEqual(['p00']);
    expect(screen.queryByTestId('projects-star-p00')).toBeNull();
  });
});
