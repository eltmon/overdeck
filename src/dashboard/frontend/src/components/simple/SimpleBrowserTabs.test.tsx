/** PAN-7797 WI-5: the sign-ins and open browser tabs of one issue in the simple view. */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentRequestRow } from '../../lib/useDecisions';
import { SimpleBrowserTabs } from './SimpleBrowserTabs';

vi.mock('../mobile/browser/MobileBrowserTab', () => ({
  MobileBrowserTab: ({ tabId, onBack }: { tabId: string; onBack: () => void }) => <button type="button" onClick={onBack}>{`viewer ${tabId}`}</button>,
}));

const tab = (tabId: string, url: string, title: string) => ({ tabId, navStatus: { _tag: 'Success', url, title } }) as unknown as BrowserTabSnapshot;
const signIn: AgentRequestRow = {
  id: 'request-1', kind: 'sign-in', agentId: 'agent-pan-7', agentKind: 'agent', issueId: 'PAN-7', label: 'agent-pan-7 · PAN-7', name: 'Slack',
  prompt: 'To create the Slack app', tabId: 'tab-1', createdAt: '2026-12-28T10:00:00.000Z', expiresAt: '2026-12-29T10:00:00.000Z',
};

function renderTabs(answers: { tabs?: BrowserTabSnapshot[]; tabsStatus?: number; requests?: AgentRequestRow[] }, signIns?: boolean) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/agent-requests') return Response.json({ requests: answers.requests ?? [] });
    if (url === '/api/browser/tabs?issue=PAN-7') return Response.json({ tabs: answers.tabs ?? [] }, { status: answers.tabsStatus ?? 200 });
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><SimpleBrowserTabs issueId="PAN-7" signIns={signIns} /></QueryClientProvider>);
  return { ...view, fetchMock, client };
}

const settled = (client: QueryClient) => waitFor(() => {
  expect(client.isFetching()).toBe(0);
  expect(client.getQueryState(['simple-issue-browser-tabs', 'PAN-7'])?.status).not.toBe('pending');
});

afterEach(() => vi.unstubAllGlobals());

describe('SimpleBrowserTabs', () => {
  it('lists the open tabs with title and host, and a plain click shows one over the page', async () => {
    renderTabs({ tabs: [tab('tab-1', 'https://api.slack.com/apps', 'Slack API'), tab('tab-2', 'http://localhost:5173/', '')] });
    const section = await screen.findByRole('region', { name: 'Open browser tabs' });
    const links = within(section).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['Slack APIapi.slack.com', 'http://localhost:5173/localhost:5173']);
    expect(links[0]).toHaveAttribute('href', '/m/browser?tab=tab-1');

    expect(fireEvent.click(links[0]!, { ctrlKey: true })).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();

    expect(fireEvent.click(links[0]!)).toBe(false);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'viewer tab-1' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([['an issue without tabs', {}], ['a failed read', { tabsStatus: 503 }]])('shows nothing for %s', async (_name, answers) => {
    const { container, client } = renderTabs(answers);
    await settled(client);
    expect(container).toBeEmptyDOMElement();
  });

  it('leaves the sign-ins out where another place shows them (PAN-8026)', async () => {
    renderTabs({ tabs: [tab('tab-1', 'https://slack.com/', 'Slack')], requests: [signIn] }, false);
    expect(await screen.findByRole('region', { name: 'Open browser tabs' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Sign in to Slack for PAN-7' })).toBeNull();
  });

  it("shows this issue's pending sign-in first, and no other issue's", async () => {
    const other = { ...signIn, id: 'request-2', issueId: 'PAN-8', name: 'GitHub' };
    renderTabs({ tabs: [tab('tab-1', 'https://slack.com/', 'Slack')], requests: [other, signIn] });
    const tabs = await screen.findByRole('region', { name: 'Open browser tabs' });
    const request = await screen.findByRole('region', { name: 'Sign in to Slack for PAN-7' });
    expect(within(request).getByRole('button', { name: "Open in Overdeck's browser" })).toBeInTheDocument();
    expect(request.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/GitHub/)).toBeNull();
  });
});
