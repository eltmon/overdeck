/** PAN-8168 (WI-2): the address of an issue while the project list is slow or fails, with the retries of the real page. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TestDeckNavigationProvider } from '../components/frame/deck/deckNavigation';
import { recoveryRetryDelayMs } from '../lib/queryRecovery';
import { IssueAddressRoute, OPENING_LIMIT_MS } from './IssueAddressRoute';

vi.mock('../components/drawer/IssueDrawer', () => ({ IssueDrawer: () => null }));

const LIST = [{ key: 'od', name: 'overdeck', path: '/p', issuePrefixes: ['PAN'] }];
const held = () => new Promise<Response>(() => {});
const failure = async () => new Response(null, { status: 500 });

let answerList: () => Promise<Response>;
const openInDeck = vi.fn();
const onNoProject = vi.fn();
const onDone = vi.fn();
const pageMounts = vi.fn();
const pageUnmounts = vi.fn();
let goTo: (issueId: string | null) => void = () => {};

function LastPage() {
  useEffect(() => { pageMounts(); return () => { pageUnmounts(); }; }, []);
  return <div data-testid="last-page" />;
}
/** Holds the address as App does. */
function Host({ address }: { address: string | null }) {
  const [issueId, setIssueId] = useState(address);
  useEffect(() => { goTo = setIssueId; }, []);
  return (
    <IssueAddressRoute issueId={issueId} onNoProject={onNoProject} onDone={() => { onDone(); setIssueId(null); }}>
      <LastPage />
    </IssueAddressRoute>
  );
}
function show(address: string | null = 'PAN-101', known = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryDefaults(['registered-projects'], { retry: 5, retryDelay: recoveryRetryDelayMs });
  if (known) client.setQueryData(['registered-projects'], LIST);
  return render(
    <QueryClientProvider client={client}>
      <TestDeckNavigationProvider navigation={{ openInDeck }}><Host address={address} /></TestDeckNavigationProvider>
    </QueryClientProvider>,
  );
}
const line = () => screen.queryByRole('status');
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Answers the list after `ms`. */
const answersAfter = (ms: number, body: unknown = LIST) => () => new Promise<Response>((resolve) => { setTimeout(() => resolve(Response.json(body)), ms); });

beforeEach(() => {
  vi.useFakeTimers();
  for (const spy of [openInDeck, onNoProject, onDone, pageMounts, pageUnmounts]) spy.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input) === '/api/registered-projects' ? answerList() : Response.json([]))));
  window.history.replaceState(null, '', '/issues/PAN-101');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('IssueAddressRoute (PAN-8168)', () => {
  it('shows the line at the first render, with the focus, and not the last page', () => {
    answerList = held;
    show();
    expect(line()).toHaveTextContent('Opening PAN-101…');
    expect(line()).toHaveFocus();
    expect(pageMounts).not.toHaveBeenCalled();
  });

  it.each([['never answers', held], ['fails', failure]])('opens the drawer once after 5 seconds when the list %s', async (_name, answer) => {
    answerList = answer;
    show();
    await pass(OPENING_LIMIT_MS - 100);
    expect(onNoProject).not.toHaveBeenCalled();
    expect(line()).toBeInTheDocument();
    expect(pageMounts).not.toHaveBeenCalled();

    await pass(100);
    expect(onNoProject).toHaveBeenCalledExactlyOnceWith('PAN-101');
    expect(line()).toBeNull();
    expect(screen.getByTestId('last-page')).toBeInTheDocument();
    await pass(60_000);
    expect(onNoProject).toHaveBeenCalledOnce();
    expect(line()).toBeNull();
  });

  it('opens the full page and no drawer for a list that answers after 3 seconds, and never mounts the last page before', async () => {
    answerList = answersAfter(3_000);
    window.history.replaceState(null, '', '/issues/PAN-101?tab=terminal&agent=agent-pan-101');
    onDone.mockImplementation(() => expect(pageMounts).not.toHaveBeenCalled());
    openInDeck.mockImplementation(() => expect(pageMounts).not.toHaveBeenCalled());
    show();
    await pass(2_900);
    expect(openInDeck).not.toHaveBeenCalled();
    await pass(200);
    expect(openInDeck).toHaveBeenCalledExactlyOnceWith({ projectKey: 'overdeck', issueId: 'PAN-101', tab: 'terminal', agentId: 'agent-pan-101' });
    expect(onDone).toHaveBeenCalledOnce();
    expect(line()).toBeNull();
    await pass(10_000);
    expect(onNoProject).not.toHaveBeenCalled();
  });

  it('opens nothing more for a list that answers after 6 seconds', async () => {
    answerList = answersAfter(6_000);
    show();
    await pass(5_000);
    expect(onNoProject).toHaveBeenCalledOnce();
    await pass(5_000);
    expect(openInDeck).not.toHaveBeenCalled();
    expect(onNoProject).toHaveBeenCalledOnce();
    expect(pageMounts).toHaveBeenCalledOnce();
    expect(pageUnmounts).not.toHaveBeenCalled();
  });

  it('opens the drawer at once for an issue without a project, when the list is read', async () => {
    answerList = answersAfter(1_000, []);
    show();
    await pass(900);
    expect(onNoProject).not.toHaveBeenCalled();
    await pass(200);
    expect(onNoProject).toHaveBeenCalledExactlyOnceWith('PAN-101');
  });

  it.each([['another page', '/context'], ['another issue in the drawer', '/issues/PAN-101?issue=PAN-7']])('gives way within 100 ms when the person opens %s, and opens nothing later', async (_name, path) => {
    answerList = held;
    show();
    await pass(1_050);
    window.history.pushState(null, '', path);
    await pass(100);
    expect(screen.getByTestId('last-page')).toBeInTheDocument();
    expect(line()).toBeNull();
    await pass(10_000);
    expect(onNoProject).not.toHaveBeenCalled();
    expect(openInDeck).not.toHaveBeenCalled();
  });

  it('starts the 5 seconds again for the address of another issue', async () => {
    answerList = held;
    show();
    await pass(4_000);
    act(() => { window.history.replaceState(null, '', '/issues/PAN-102'); goTo('PAN-102'); });
    expect(line()).toHaveTextContent('Opening PAN-102…');
    await pass(4_900);
    expect(onNoProject).not.toHaveBeenCalled();
    await pass(100);
    expect(onNoProject).toHaveBeenCalledExactlyOnceWith('PAN-102');
  });

  it('keeps the page mounted on Back to an address whose project is known', async () => {
    answerList = async () => Response.json(LIST);
    show(null, true);
    await pass(10);
    act(() => goTo('PAN-101'));
    await pass(10);
    expect(openInDeck).toHaveBeenCalledExactlyOnceWith({ projectKey: 'overdeck', issueId: 'PAN-101', tab: undefined, agentId: undefined });
    expect(pageMounts).toHaveBeenCalledOnce();
    expect(pageUnmounts).not.toHaveBeenCalled();
  });
});
