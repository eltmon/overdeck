/** PAN-7679 WI-2: what a page tells the server about the projects it names. The clock is a fake; the server is the fetch stub. */
import { useRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setTabHidden } from '../../test-utils/tabVisibility';
import { useConversationReadReports } from '../../lib/conversationReadReports';
import { forgetInput, useOpenClaim, type OpenBody, type OpenClaim } from '../../lib/openProjects';
import { ALL_PROJECTS_KEY, NO_PROJECT_KEY } from '../CommandDeck/projectsData';
import { ProjectOpenSync } from '../ProjectOpenSync';

const PROJECTS = [
  { key: 'a-key', name: 'Alpha', path: '/p/alpha', issuePrefixes: ['ALP'] },
  { key: 'b-key', name: 'Beta', path: '/p/beta', issuePrefixes: ['BET'] },
];

let client: QueryClient;
let posts: { body: OpenBody; keepalive: boolean }[];
let answer: () => Promise<Response>;
let intersect: (isIntersecting: boolean) => void;

class FakeIntersectionObserver {
  constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    intersect = (isIntersecting) => act(() => callback([{ isIntersecting }]));
  }
  observe() {}
  disconnect() {}
}

function Surface({ claim }: { claim: OpenClaim | null }) {
  useOpenClaim(claim);
  return null;
}
function Panel({ cwd }: { cwd: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // id 0: a conversation that sends no read report, so only the claim is under test.
  useConversationReadReports({ id: 0, name: 'conv', cwd }, ref, true);
  return <div ref={ref} />;
}
const page = (claim: OpenClaim | null, extra?: React.ReactNode) => (
  <QueryClientProvider client={client}>
    <Surface claim={claim} />
    {extra}
    <ProjectOpenSync />
  </QueryClientProvider>
);
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
/** The notes since the last look, without page and seq. */
const notes = () => posts.splice(0).map(({ body: { projects, used } }) => ({ projects, used }));

beforeEach(() => {
  vi.useFakeTimers();
  forgetInput();
  posts = [];
  answer = async () => Response.json({ stars: ['a-key'], lastUsed: { 'a-key': 9 }, open: ['a-key'] });
  client = new QueryClient();
  client.setQueryData(['registered-projects'], PROJECTS);
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url !== '/api/registered-projects/personal/open') throw new Error(`unexpected request ${url}`);
    posts.push({ body: JSON.parse(String(init.body)) as OpenBody, keepalive: init.keepalive === true });
    return answer();
  }));
});
afterEach(() => {
  setTabHidden(false);
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ProjectOpenSync', () => {
  it('names the project of a direct link at once; only the first input makes it used, and later input again', async () => {
    render(page({ deck: 'Alpha' }));
    await settle(30_000);
    expect(notes()).toEqual([{ projects: ['a-key'], used: [] }]);
    fireEvent.pointerDown(document.body);
    expect(notes()).toEqual([{ projects: ['a-key'], used: ['a-key'] }]);
    await settle(600_000);
    expect(notes().every((note) => note.used.length === 0)).toBe(true);
    fireEvent.wheel(document.body);
    await settle(40_000);
    expect(notes()).toEqual([{ projects: ['a-key'], used: ['a-key'] }]);
  });

  it.each([
    ['a workspace', { project: 'b-key' }], ['an issue', { issue: 'BET-7' }], ['a conversation', { conversation: { cwd: '/p/beta/src' } }],
  ] as [string, OpenClaim][])('names the project of %s', async (_name, claim) => {
    render(page(claim));
    await settle();
    expect(notes()).toEqual([{ projects: ['b-key'], used: [] }]);
  });

  it('sends nothing for All projects, No project, Home and a hover, however long the page is open', async () => {
    const view = render(page({ deck: ALL_PROJECTS_KEY }, <button type="button">Beta</button>));
    fireEvent.pointerEnter(view.getByText('Beta'));
    fireEvent.pointerMove(view.getByText('Beta'));
    fireEvent.pointerDown(view.getByText('Beta'));
    await settle(200_000);
    view.rerender(page({ deck: NO_PROJECT_KEY }));
    view.rerender(page(null));
    await settle(200_000);
    expect(notes()).toEqual([]);
  });

  it('names the project of a conversation on screen in the All projects deck, and not of a hidden tab', async () => {
    render(page({ deck: ALL_PROJECTS_KEY }, <Panel cwd="/p/beta" />));
    await settle();
    expect(notes()).toEqual([]);
    intersect(true);
    await settle();
    expect(notes()).toEqual([{ projects: ['b-key'], used: [] }]);
    intersect(false);
    await settle();
    expect(notes()).toEqual([{ projects: [], used: [] }]);
  });

  it('says that a hidden page names nothing, stays silent, and tells all when it is shown again', async () => {
    render(page({ deck: 'Alpha' }));
    await settle();
    posts = [];
    act(() => setTabHidden(true));
    expect(posts[0]!.keepalive).toBe(true);
    await settle(200_000);
    expect(notes()).toEqual([{ projects: [], used: [] }]);
    act(() => setTabHidden(false));
    expect(notes()).toEqual([{ projects: ['a-key'], used: [] }]);
  });

  it('a tab restored in the background names nothing until it is shown', async () => {
    setTabHidden(true);
    render(page({ deck: 'Alpha' }));
    await settle(200_000);
    expect(notes()).toEqual([]);
    act(() => setTabHidden(false));
    expect(notes()).toEqual([{ projects: ['a-key'], used: [] }]);
  });

  it('says goodbye once when the page closes, and tells all when the browser brings it back', async () => {
    render(page({ deck: 'Alpha' }));
    await settle();
    notes();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    act(() => setTabHidden(true));
    expect(posts.map((post) => post.keepalive)).toEqual([true]);
    expect(notes()).toEqual([{ projects: [], used: [] }]);
    act(() => setTabHidden(false));
    act(() => { window.dispatchEvent(new Event('pageshow')); });
    expect(notes()).toEqual([{ projects: ['a-key'], used: [] }]);
  });

  it('a click that opens another project makes that project used; an agent\'s command does not', async () => {
    const view = render(page({ deck: 'Alpha' }));
    await settle(10_000);
    notes();
    fireEvent.pointerDown(document.body);
    view.rerender(page({ deck: 'Beta' }));
    expect(notes()).toEqual([{ projects: ['a-key'], used: ['a-key'] }, { projects: ['b-key'], used: ['b-key'] }]);
    fireEvent.keyDown(document.body);
    forgetInput(); // what useUiCommands does before `pan open` acts
    view.rerender(page({ deck: 'Alpha' }));
    expect(notes()).toEqual([{ projects: ['a-key'], used: [] }]);
  });

  it('puts the answer into the cache of the project lists', async () => {
    render(page({ deck: 'Alpha' }));
    await settle();
    // An older server says nothing of the last three (PAN-7684).
    expect(client.getQueryData(['project-personal'])).toEqual({ asleep: {}, tags: {}, filters: [], stars: ['a-key'], lastUsed: { 'a-key': 9 }, open: ['a-key'] });
  });

  it.each([401, 403, 404])('stops until the page loads again after a %i', async (status) => {
    answer = async () => new Response('{}', { status });
    const view = render(page({ deck: 'Alpha' }));
    await settle(200_000);
    fireEvent.pointerDown(document.body);
    view.rerender(page({ deck: 'Beta' }));
    await settle(200_000);
    expect(notes()).toEqual([{ projects: ['a-key'], used: [] }]);
  });

  it('goes on with the next renewal after a network error', async () => {
    answer = async () => { throw new TypeError('Failed to fetch'); };
    render(page({ deck: 'Alpha' }));
    await settle(40_000);
    expect(notes()).toHaveLength(2);
  });

  it('two tabs report under their own ids, and closing one leaves the other alone', async () => {
    const openTab = async (deck: string) => {
      vi.resetModules();
      const [rtl, query, open, sync] = await Promise.all([
        import('@testing-library/react'), import('@tanstack/react-query'), import('../../lib/openProjects'), import('../ProjectOpenSync'),
      ]);
      const tabClient = new query.QueryClient();
      tabClient.setQueryData(['registered-projects'], PROJECTS);
      const Tab = () => { open.useOpenClaim({ deck }); return null; };
      return rtl.render(<query.QueryClientProvider client={tabClient}><Tab /><sync.ProjectOpenSync /></query.QueryClientProvider>);
    };
    await openTab('Alpha');
    const second = await openTab('Beta');
    await settle();
    const [first, other] = posts.splice(0).map((post) => post.body);
    expect([first!.projects, other!.projects]).toEqual([['a-key'], ['b-key']]);
    expect(first!.page).not.toBe(other!.page);
    second.unmount();
    expect(posts.splice(0).map(({ body }) => [body.page, body.projects])).toEqual([[other!.page, []]]);
  });
});
