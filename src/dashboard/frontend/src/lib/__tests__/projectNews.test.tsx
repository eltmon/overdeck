/** PAN-7685 WI-3: the texts, the rule for a failing default branch, the two reads, and when a look is sent. */
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import type { ProjectCiSnapshot, ProjectNews } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setTabHidden } from '../../test-utils/tabVisibility';
import { createOpenReporter, forgetInput } from '../openProjects';
import { newsParts, useFailingMains, useListNews, useOneProjectNews, useProjectNews, useQuietNews, useReportLook, type NewsPart } from '../projectNews';
import { PROJECT_PERSONAL_QUERY_KEY } from '../projectPersonal';
import { useDashboardStore } from '../store';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Noon, so a day has the same name in every time zone of a test machine near UTC. */
const NOW = new Date(2026, 11, 28, 12).getTime();

type Merges = NonNullable<ProjectNews['merges']>;
const merges = (over: Partial<Merges> = {}): Merges => ({ count: 0, atLeast: false, knownFromMs: null, href: null, ...over });
const news = (over: Partial<ProjectNews> = {}): ProjectNews => ({
  key: 'od', repositories: ['o/r'], quietMain: false, since: { lookedAtMs: NOW - 3 * HOUR, seenToMs: NOW - 3 * HOUR }, seenToMs: NOW - 60_000,
  merges: merges(), reviews: { count: 0, href: null }, unread: [], ...over,
});
const texts = (over: Partial<ProjectNews>, main: NewsPart | null = null) => ({
  page: newsParts(news(over), main, NOW, 'page').map((part) => part.text),
  list: newsParts(news(over), main, NOW, 'list').map((part) => part.text),
});
const THREE = ['o/r', 'o/s', 'o/t'];
const RED: NewsPart = { kind: 'main', text: 'main is failing', href: 'https://x/run' };

afterEach(() => {
  cleanup();
  useDashboardStore.setState({ ciByProjectKey: {}, activityFeedByKey: {} });
});

describe('newsParts', () => {
  it.each<[string, Partial<ProjectNews>, string[], string[]]>([
    ['merges', { merges: merges({ count: 3 }) }, ['3 merges since you were here 3h ago'], ['3 merges since you were here']],
    ['one merge', { merges: merges({ count: 1 }) }, ['1 merge since you were here 3h ago'], ['1 merge since you were here']],
    ['a lower limit', { since: { lookedAtMs: NOW - 3 * DAY, seenToMs: 0 }, merges: merges({ count: 34, atLeast: true, knownFromMs: NOW - DAY }) },
      ['at least 34 merges since you were here 3d ago'], ['at least 34 merges since you were here']],
    ['a look long ago', { since: { lookedAtMs: NOW - 25 * DAY, seenToMs: 0 }, merges: merges({ count: 2 }) }, ['2 merges since you were here on Dec 3'], ['2 merges since you were here']],
    ['none, and complete', {}, ['Nothing merged since you were here 3h ago'], []],
    ['none since a day', { merges: merges({ atLeast: true, knownFromMs: NOW - 7 * DAY }) },
      ['No merges since Dec 21, earlier ones are not known'], ['merges before Dec 21 not known']],
    ['none, and not known', { merges: merges({ atLeast: true }) }, ['Merges since you were here 3h ago are not known'], ['merges not known']],
    ['never looked', { since: null, merges: null }, ['Your first visit. Next time this line says what merged since.'], []],
    ['reviews', { reviews: { count: 2, href: 'x' } }, ['Nothing merged since you were here 3h ago', '2 pull requests to review'], ['2 pull requests to review']],
    ['one review', { reviews: { count: 1, href: 'x' } }, ['Nothing merged since you were here 3h ago', '1 pull request to review'], ['1 pull request to review']],
    ['all unread', { unread: ['o/r'], merges: merges({ atLeast: true }) }, ['Merges and pull requests are not known'], ['merges and pull requests not known']],
    ['some unread', { repositories: THREE, unread: ['o/t'], merges: merges({ count: 2, atLeast: true }) },
      ['at least 2 merges since you were here 3h ago', '1 of 3 repositories is not known'], ['at least 2 merges since you were here', '1 of 3 repositories is not known']],
    ['two unread', { repositories: THREE, unread: ['o/s', 'o/t'], merges: merges({ count: 2, atLeast: true }) },
      ['at least 2 merges since you were here 3h ago', '2 of 3 repositories are not known'], ['at least 2 merges since you were here', '2 of 3 repositories are not known']],
    ['no GitHub repository', { repositories: [], merges: merges({ atLeast: true }) }, ['Merges are only known for GitHub repositories'], []],
  ])('%s', (_, over, page, list) => {
    expect(texts(over)).toEqual({ page, list });
  });

  it('says what is not known on a first visit, and in a list only what is known', () => {
    const first = { since: null, merges: null, reviews: { count: 1, href: 'x' }};
    expect(texts({ ...first, repositories: THREE, unread: ['o/t'] })).toEqual({
      page: ['Your first visit. Next time this line says what merged since.', '1 pull request to review', '1 of 3 repositories is not known'],
      list: ['1 pull request to review'],
    });
    expect(texts({ since: null, merges: null, unread: ['o/r']})).toEqual({
      page: ['Your first visit. Next time this line says what merged since.', 'Merges and pull requests are not known'], list: [],
    });
  });

  it('starts a list with the most urgent and the page with the merges, and never says "Nothing merged" for a guess', () => {
    const all = { merges: merges({ count: 3, href: 'm' }), reviews: { count: 2, href: 'r' }, repositories: THREE, unread: ['o/t'] };
    const kinds = (place: 'list' | 'page') => newsParts(news(all), RED, NOW, place).map(({ kind, href }) => [kind, href]);
    expect(kinds('list')).toEqual([['reviews', 'r'], ['main', RED.href], ['merges', 'm'], ['gap', null]]);
    expect(kinds('page')).toEqual([['merges', 'm'], ['main', RED.href], ['reviews', 'r'], ['gap', null]]);
    for (const guess of [merges({ atLeast: true }), merges({ atLeast: true, knownFromMs: NOW - HOUR })]) expect(texts({ merges: guess }).page.join()).not.toContain('Nothing');
  });
});

describe('a project of others (PAN-8099)', () => {
  const said = { merges: merges({ count: 2 }), reviews: { count: 1, href: 'r' }, repositories: ['them/app'] };
  const all = {
    page: ['2 merges since you were here 3h ago', 'main is failing', '1 pull request to review'],
    list: ['1 pull request to review', 'main is failing', '2 merges since you were here'],
  };
  const quiet = { page: ['Repository of them', ...all.page], list: ['1 pull request to review'] };

  const wrapper = (stars: string[]) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnMount: false } } });
    client.setQueryData(PROJECT_PERSONAL_QUERY_KEY, { stars, lastUsed: {}, open: [] });
    return { client, Wrapper: ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> };
  };
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each<[string, boolean | undefined, string[], typeof all]>([
    ['own', undefined, [], all],
    ['of others', true, [], quiet],
    ['of others and starred', true, ['od'], all],
    ['not known', false, [], all],
  ])('%s', (_, ofOthers, stars, expected) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const { Wrapper } = wrapper(stars);
    const shown = news({ ...said, ...(ofOthers === undefined ? {} : { ofOthers }) });
    const { result } = renderHook(() => useQuietNews(ofOthers === true), { wrapper: Wrapper });
    const textsOf = (place: 'list' | 'page') => newsParts(shown, RED, NOW, place, result.current(shown)).map((part) => part.text);
    expect({ page: textsOf('page'), list: textsOf('list') }).toEqual(expected);
  });

  it('names the owner with a link for one repository, and only the owners for several', () => {
    const [one] = newsParts(news({ ...said, ofOthers: true }), null, NOW, 'page', true);
    expect(one).toEqual({ kind: 'gap', text: 'Repository of them', href: 'https://github.com/them/app', title: expect.stringMatching(/^You cannot push here/) });
    const [several] = newsParts(news({ repositories: ['acme/a', 'vercel/b', 'acme/c'], ofOthers: true }), null, NOW, 'page', true);
    expect(several).toMatchObject({ text: 'Repositories of acme, vercel', href: null });
  });

  it('takes no failure from an old entry of the patrol', () => {
    useDashboardStore.setState({ activityFeedByKey: {
      'entry:red-main:them/app:7:again': { kind: 'entry', key: 'entry:red-main:them/app:7:again', message: 'It failed twice.', link: 'https://x/red', at: '2026-12-28T00:00:00.000Z' },
    } as never });
    const { result } = renderHook(() => useFailingMains());
    expect(result.current(news({ repositories: ['them/app'] }))).not.toBeNull();
    expect(result.current(news({ repositories: ['them/app'], ofOthers: true }))).toBeNull();
  });

  it('says in a list at once what a new star changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ asOf: NOW, projects: [news({ ...said, ofOthers: true })] })));
    const { client, Wrapper } = wrapper([]);
    const { result } = renderHook(() => useListNews(true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current('od').map((part) => part.text)).toEqual(quiet.list));
    act(() => { client.setQueryData(PROJECT_PERSONAL_QUERY_KEY, { stars: ['od'], lastUsed: {}, open: [] }); });
    await waitFor(() => expect(result.current('od').map((part) => part.text)).toEqual(['1 pull request to review', '2 merges since you were here']));
  });
});

describe('useFailingMains', () => {
  const record = (conclusion: string, over: Partial<ProjectCiSnapshot> = {}) => ({
    projectKey: 'od', repo: 'o/r', branch: 'trunk', headSha: 'abcdef1234', updatedAt: '2026-12-28T00:00:00.000Z',
    suites: { 1: { status: 'completed', conclusion, htmlUrl: 'https://x/run' } }, ...over,
  }) as unknown as ProjectCiSnapshot;
  const redRow = (name = 'again') => ({
    [`entry:red-main:O/R:7:${name}`]: { kind: 'entry', key: `entry:red-main:O/R:7:${name}`, message: 'It failed twice.', link: 'https://x/red', at: '2026-12-28T00:00:00.000Z' },
  });
  const partOf = (state: { ci?: ProjectCiSnapshot; rows?: object }, over: Partial<ProjectNews> = {}) => {
    useDashboardStore.setState({ ciByProjectKey: state.ci ? { od: state.ci } : {}, activityFeedByKey: (state.rows ?? {}) as never });
    const { result, unmount } = renderHook(() => useFailingMains());
    const part = result.current(news(over));
    unmount();
    return part;
  };

  it('names the branch and links the failing run', () => {
    expect(partOf({ ci: record('failure') })).toMatchObject({ kind: 'main', text: 'trunk is failing', href: 'https://x/run' });
    expect(partOf({ ci: record('success') })).toBeNull();
    expect(partOf({ ci: record('failure', { suites: {} }) })).toBeNull();
    expect(partOf({})).toBeNull();
  });

  it('knows a red branch from its row, also before a CI result', () => {
    expect(partOf({ rows: redRow() })).toEqual({ kind: 'main', text: 'main is failing', href: 'https://x/red', title: 'It failed twice.' });
    expect(partOf({ rows: redRow(), ci: record('success') })).toMatchObject({ text: 'trunk is failing', href: 'https://x/red' });
    expect(partOf({ rows: redRow('other') })).toBeNull();
    expect(partOf({ rows: redRow() }, { repositories: ['o/else'] })).toBeNull();
  });

  it('says that a result is from before the restart, and nothing about a red branch that Overdeck leaves alone', () => {
    expect(partOf({ ci: record('failure', { lastKnown: true }) })).toMatchObject({ text: 'trunk was failing before the restart' });
    expect(partOf({ ci: record('failure'), rows: redRow() }, { quietMain: true })).toBeNull();
  });
});

describe('the reads and the look', () => {
  let client: QueryClient;
  let looks: unknown[];
  let reads: string[];
  let answer: () => Response;
  let intersect: (isIntersecting: boolean) => void;
  /** What `ProjectOpenSync` holds; it notes the input of the page. */
  const reporter = createOpenReporter({ send: () => undefined, now: () => Date.now() });

  class FakeIntersectionObserver {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      intersect = (isIntersecting) => act(() => callback([{ isIntersecting }]));
    }
    observe() {}
    disconnect() {}
  }

  function Line({ shown }: { shown: ProjectNews | undefined }) {
    const root = useRef<HTMLDivElement>(null);
    useReportLook(root, shown);
    return shown ? <div ref={root} /> : null;
  }
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    forgetInput();
    client = new QueryClient();
    looks = [];
    reads = [];
    answer = () => Response.json({ ok: true });
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        looks.push(JSON.parse(String(init.body)));
        return answer();
      }
      reads.push(url);
      return Response.json({ asOf: NOW - 5, projects: [news()] });
    }));
  });
  afterEach(() => {
    setTabHidden(false);
    cleanup();
    client.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['a click', () => fireEvent.pointerDown(document.body)],
    ['a key', () => fireEvent.keyDown(document.body, { key: 'a' })],
    ['a wheel turn', () => fireEvent.wheel(document.body)],
  ])('sends one look for an answer at %s while the line is on the screen, and nothing before it', async (_, act1) => {
    render(<Line shown={news()} />, { wrapper });
    intersect(true);
    await settle(20 * 60_000);
    expect(looks).toEqual([]);
    act1();
    act1();
    await settle();
    act1();
    await settle();
    expect(looks).toEqual([{ key: 'od', seenToMs: NOW - 60_000 }]);
  });

  it('counts input at most 5 s before the line appeared, but not what `pan open` opens', async () => {
    const appearsAfter = async (ms: number, forget = false) => {
      reporter.input();
      if (forget) forgetInput();
      await settle(ms);
      const view = render(<Line shown={news()} />, { wrapper });
      intersect(true);
      await settle();
      view.unmount();
      return looks.splice(0).length;
    };
    expect(await appearsAfter(5_000)).toBe(1);
    expect(await appearsAfter(5_001)).toBe(0);
    expect(await appearsAfter(0, true)).toBe(0);
  });

  it('sends nothing without an answer, off the screen or in a hidden tab, and looks again when the line shows', async () => {
    const { rerender } = render(<Line shown={undefined} />, { wrapper });
    fireEvent.pointerDown(document.body);
    rerender(<Line shown={news()} />);
    intersect(false);
    fireEvent.pointerDown(document.body);
    setTabHidden(true);
    intersect(true);
    fireEvent.keyDown(document.body, { key: 'a' });
    await settle();
    expect(looks).toEqual([]);
    reporter.input();
    act(() => setTabHidden(false));
    await settle();
    expect(looks).toHaveLength(1);
  });

  it('sends the next answer again, and reads the lists again but not the page', async () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { rerender } = render(<Line shown={news()} />, { wrapper });
    intersect(true);
    fireEvent.pointerDown(document.body);
    await settle();
    expect(invalidate.mock.calls).toEqual([[{ queryKey: ['project-news'], exact: true }]]);
    await settle(300_000);
    rerender(<Line shown={news({ seenToMs: NOW })} />);
    intersect(true);
    await settle();
    expect(looks).toHaveLength(1);
    fireEvent.pointerDown(document.body);
    await settle();
    expect(looks).toEqual([{ key: 'od', seenToMs: NOW - 60_000 }, { key: 'od', seenToMs: NOW }]);
  });

  it('tries a failed look again at the next input, and stops after a refusal', async () => {
    answer = () => new Response('{}', { status: 500 });
    render(<Line shown={news()} />, { wrapper });
    intersect(true);
    fireEvent.pointerDown(document.body);
    await settle(60_000);
    expect(looks).toHaveLength(1);
    answer = () => new Response('{}', { status: 403 });
    fireEvent.pointerDown(document.body);
    await settle();
    fireEvent.pointerDown(document.body);
    await settle();
    expect(looks).toHaveLength(2);
  });

  it('counts the line as shown where the browser cannot tell', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    render(<Line shown={news()} />, { wrapper });
    fireEvent.pointerDown(document.body);
    await settle();
    expect(looks).toHaveLength(1);
  });

  it('reads all projects once and one project by its key, every 5 minutes while the tab is visible', async () => {
    const list = renderHook(() => useProjectNews(true), { wrapper });
    const page = renderHook(() => useOneProjectNews('a/b'), { wrapper });
    expect(list.result.current).toEqual({ byKey: new Map(), nowMs: 0, answered: false });
    await settle();
    expect(reads.splice(0).sort()).toEqual(['/api/registered-projects/news', '/api/registered-projects/news?project=a%2Fb']);
    expect(list.result.current).toEqual({ byKey: new Map([['od', news()]]), nowMs: NOW - 5, answered: true });
    expect(page.result.current).toEqual({ news: news(), nowMs: NOW - 5, answered: true });
    // Each answer is a look of its own, also when it says the same.
    const first = page.result.current.news;
    await settle(300_000);
    await settle(1);
    expect(reads.splice(0)).toHaveLength(2);
    expect(page.result.current.news).not.toBe(first);
    act(() => setTabHidden(true));
    await settle(900_000);
    expect(reads).toEqual([]);
    act(() => setTabHidden(false));
    await settle();
    expect(reads).toHaveLength(2);
  });

  it('asks nothing while it is not enabled', async () => {
    renderHook(() => useProjectNews(false), { wrapper });
    await settle(600_000);
    expect(reads).toEqual([]);
  });
});
