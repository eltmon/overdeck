import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-4714 / PAN-8088: a plain click on the link to the tracker page of an own
// issue opens the issue drawer instead of a new tab, in a conversation and in
// every other text; modified clicks, unresolved links, PR links and links in a
// host that doesn't mount <IssueDrawer /> keep today's new-tab behaviour.

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../lib/wsTransport', () => ({ getTransport: () => ({ request: vi.fn(), resolveFilePathExists: vi.fn() }) }));

import { ChatMarkdown } from '../ChatMarkdown';
import { ConversationPullRequestProvider } from '../TranscriptPullRequestLink';
import { IssueDrawerAvailableContext } from '../../drawer/issueDrawerAvailableContext';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';

const REGISTERED_PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/p', linearTeam: 'PAN', githubRepo: 'eltmon/overdeck', tracker: 'github' },
  { key: 'lexerra', name: 'Lexerra', path: '/l', linearTeam: 'LEX', githubRepo: 'eltmon/lexerra', tracker: 'linear' },
  { key: 'mind-your-now', name: 'MYN', path: '/m', linearTeam: 'MIN', githubRepo: null, tracker: 'linear' },
];

const originalOpenIssue = useDashboardStore.getState().openIssue;
const originalIssuesRaw = useDashboardStore.getState().issuesRaw;
const openIssueMock = vi.fn();
const fetchMock = vi.fn();

function renderIn(children: ReactNode, { inConversation = true, drawerAvailable = true, projectsRead = true } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The main layout holds the registered projects; a tracker link reads them from the cache.
  if (projectsRead) client.setQueryData(['registered-projects'], REGISTERED_PROJECTS);
  const tree = inConversation
    ? <ConversationPullRequestProvider conversation={{ name: 'conv-a', pullRequest: null }}>{children}</ConversationPullRequestProvider>
    : children;
  render(
    <QueryClientProvider client={client}>
      <IssueDrawerAvailableContext.Provider value={drawerAvailable}>
        {tree}
      </IssueDrawerAvailableContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  openIssueMock.mockReset();
  useDashboardStore.setState({ openIssue: openIssueMock });
  fetchMock.mockReset();
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/registered-projects')) return Promise.resolve(Response.json(REGISTERED_PROJECTS));
    return Promise.resolve(Response.json({ ok: true }));
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(window, 'open').mockReturnValue(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useDashboardStore.setState({ openIssue: originalOpenIssue, issuesRaw: originalIssuesRaw });
});

describe('ChatMarkdown issue links (PAN-4714)', () => {
  let unregister = () => {};
  beforeEach(() => { unregister = registerDrawerHost(); });
  afterEach(() => unregister());

  it('opens the issue drawer on a plain click', async () => {
    renderIn(<ChatMarkdown text="See [PAN-4645](https://github.com/eltmon/overdeck/issues/4645) please." />);
    const link = await screen.findByRole('link', { name: 'PAN-4645' });

    expect(fireEvent.click(link)).toBe(false);

    expect(openIssueMock).toHaveBeenCalledOnce();
    expect(openIssueMock).toHaveBeenCalledWith('PAN-4645', undefined, 'https://github.com/eltmon/overdeck/issues/4645', undefined);
    expect(window.open).not.toHaveBeenCalled();
  });

  it('opens the issue drawer on a plain click of a resolvable Linear URL', async () => {
    renderIn(<ChatMarkdown text="See [MIN-663](https://linear.app/mindyournow/issue/min-663/some-title) please." />);
    const link = await screen.findByRole('link', { name: 'MIN-663' });

    expect(fireEvent.click(link)).toBe(false);

    expect(openIssueMock).toHaveBeenCalledOnce();
    expect(openIssueMock).toHaveBeenCalledWith('MIN-663', undefined, 'https://linear.app/mindyournow/issue/min-663/some-title', undefined);
  });

  it('keeps the new tab on every modifier and middle-click', async () => {
    renderIn(<ChatMarkdown text="See [PAN-4645](https://github.com/eltmon/overdeck/issues/4645) please." />);
    const link = await screen.findByRole('link', { name: 'PAN-4645' });

    expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
    expect(fireEvent.click(link, { metaKey: true })).toBe(true);
    expect(fireEvent.click(link, { shiftKey: true })).toBe(true);
    expect(fireEvent.click(link, { altKey: true })).toBe(true);
    // Browsers fire `auxclick`, not `click`, for the middle button; `onClick`
    // never runs, so the default anchor navigation always applies.
    expect(fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 1 }))).toBe(true);

    expect(openIssueMock).not.toHaveBeenCalled();
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('href', 'https://github.com/eltmon/overdeck/issues/4645');
  });

  it("keeps today's behaviour for an unregistered repo and a tracker mismatch", async () => {
    renderIn(
      <ChatMarkdown text={[
        '[unregistered](https://github.com/someone/else/issues/7)',
        '[mismatch](https://github.com/eltmon/lexerra/issues/1)',
        '[control](https://github.com/eltmon/overdeck/issues/4645)',
      ].join(' ')} />,
    );
    const control = await screen.findByRole('link', { name: 'control' });

    expect(fireEvent.click(screen.getByRole('link', { name: 'unregistered' }))).toBe(true);
    expect(fireEvent.click(screen.getByRole('link', { name: 'mismatch' }))).toBe(true);
    expect(openIssueMock).not.toHaveBeenCalled();
    expect(fireEvent.click(control)).toBe(false);
    expect(openIssueMock).toHaveBeenCalledOnce();
  });

  it('tracker-issue-link.ac3: opens a comment address, not the drawer', async () => {
    renderIn(<ChatMarkdown text="See [a comment](https://github.com/eltmon/overdeck/issues/4645#issuecomment-1)." />);
    fireEvent.click(screen.getByRole('link', { name: 'a comment' }));
    expect(openIssueMock).not.toHaveBeenCalled();
    expect(window.open).toHaveBeenCalledWith('https://github.com/eltmon/overdeck/issues/4645#issuecomment-1', '_blank', 'noopener,noreferrer');
  });

  it('keeps a Jira address of a foreign site on its way through the browser policy', () => {
    renderIn(<ChatMarkdown text="See [their ticket](https://other.example/browse/ABC-1)." />);
    expect(fireEvent.click(screen.getByRole('link', { name: 'their ticket' }))).toBe(false);
    expect(openIssueMock).not.toHaveBeenCalled();
    expect(window.open).toHaveBeenCalledWith('https://other.example/browse/ABC-1', '_blank', 'noopener,noreferrer');
  });

  it('keeps the PR link menu and routes a plain click through the browser policy', async () => {
    renderIn(<ChatMarkdown text="See [the PR](https://github.com/eltmon/overdeck/pull/42) please." />);
    const link = screen.getByRole('link', { name: 'the PR' });

    fireEvent.contextMenu(link);
    expect(await screen.findByText('Attach PR to this conversation')).toBeInTheDocument();

    expect(fireEvent.click(link)).toBe(false);
    expect(openIssueMock).not.toHaveBeenCalled();
    expect(window.open).toHaveBeenCalledWith('https://github.com/eltmon/overdeck/pull/42', '_blank', 'noopener,noreferrer');
  });

  it('tracker-issue-link.ac1: opens the drawer outside a conversation too', () => {
    renderIn(<ChatMarkdown text="See [PAN-4645](https://github.com/eltmon/overdeck/issues/4645) please." />, { inConversation: false });

    expect(fireEvent.click(screen.getByRole('link', { name: 'PAN-4645' }))).toBe(false);

    expect(openIssueMock).toHaveBeenCalledWith('PAN-4645', undefined, 'https://github.com/eltmon/overdeck/issues/4645', undefined);
  });

  it('keeps a plain link in a conversation host with no issue drawer mounted', async () => {
    renderIn(<ChatMarkdown text="See [PAN-4645](https://github.com/eltmon/overdeck/issues/4645) please." />, { drawerAvailable: false });
    const link = screen.getByRole('link', { name: 'PAN-4645' });

    expect(fetchMock).not.toHaveBeenCalledWith('/api/registered-projects');
    expect(fireEvent.click(link)).toBe(true);
    expect(openIssueMock).not.toHaveBeenCalled();
  });

  it('opens the drawer for an issue absent from the store snapshot (PAN-4717)', async () => {
    useDashboardStore.setState({
      issuesRaw: [{
        id: 'PAN-4645',
        identifier: 'PAN-4645',
        title: 'Present issue',
        status: 'Todo',
        priority: 3,
        labels: [],
        url: 'https://github.com/eltmon/overdeck/issues/4645',
        createdAt: '2026-05-18T00:00:00.000Z',
        updatedAt: '2026-05-18T00:00:00.000Z',
      }],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    renderIn(<ChatMarkdown text={[
      '[PAN-3659](https://github.com/eltmon/overdeck/issues/3659)',
      '[PAN-4645](https://github.com/eltmon/overdeck/issues/4645)',
    ].join(' ')} />);
    const absentLink = await screen.findByRole('link', { name: 'PAN-3659' });
    const presentLink = screen.getByRole('link', { name: 'PAN-4645' });

    expect(fireEvent.click(absentLink)).toBe(false);
    expect(fireEvent.click(presentLink)).toBe(false);

    expect(openIssueMock).toHaveBeenCalledWith('PAN-3659', undefined, 'https://github.com/eltmon/overdeck/issues/3659', undefined);
    expect(openIssueMock).toHaveBeenCalledWith('PAN-4645', undefined, 'https://github.com/eltmon/overdeck/issues/4645', undefined);
    expect(window.open).not.toHaveBeenCalled();
  });
});

describe.each([false, true])('ChatMarkdown issue numbers (PAN-8027, useStreamdown=%s)', (useStreamdown) => {
  let unregister = () => {};
  beforeEach(async () => {
    if (useStreamdown) await import('streamdown');
    unregister = registerDrawerHost();
  });
  afterEach(() => unregister());

  it('opens the drawer from a number in the text and from one as inline code; a modified click keeps the new tab', async () => {
    renderIn(<ChatMarkdown useStreamdown={useStreamdown} text="Look at PAN-4645, then `LEX-7`." />);
    for (const issueId of ['PAN-4645', 'LEX-7']) {
      const link = await screen.findByRole('link', { name: issueId });
      expect(link).toHaveAttribute('href', `/issues/${issueId}`);
      expect(link).toHaveAttribute('target', '_blank');
      expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
      expect(fireEvent.click(link, { metaKey: true })).toBe(true);
      expect(openIssueMock).not.toHaveBeenCalled();
      expect(fireEvent.click(link)).toBe(false);
      expect(openIssueMock).toHaveBeenCalledWith(issueId, undefined, undefined, undefined);
      openIssueMock.mockClear();
    }
    expect(screen.getByRole('link', { name: 'LEX-7' }).querySelector('code')).not.toBeNull();
  });

  it('opens the tracker page of the issue in the drawer, but its tab when the link names one (PAN-8072)', async () => {
    const drawer = useDashboardStore.getState().drawer;
    useDashboardStore.setState({
      drawer: { issueId: 'LEX-7', tab: 'plan' },
      issuesRaw: [{ identifier: 'LEX-7', title: 'Seven', url: 'https://linear.app/lexerra/issue/LEX-7' }],
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderIn(<ChatMarkdown useStreamdown={useStreamdown} text="Look at LEX-7, [its files](/issues/LEX-7?tab=files) and MIN-9." />);

    expect(fireEvent.click(await screen.findByRole('link', { name: 'LEX-7' }))).toBe(false);
    expect(window.open).toHaveBeenCalledExactlyOnceWith('https://linear.app/lexerra/issue/LEX-7', '_blank', 'noopener,noreferrer');
    expect(openIssueMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: 'its files' }));
    expect(openIssueMock).toHaveBeenLastCalledWith('LEX-7', 'files', undefined, undefined);

    // Nobody knows the tracker address of this one.
    useDashboardStore.setState({ drawer: { issueId: 'MIN-9', tab: 'plan' } });
    fireEvent.click(screen.getByRole('link', { name: 'MIN-9' }));
    expect(openIssueMock).toHaveBeenLastCalledWith('MIN-9', undefined, undefined, undefined);
    expect(window.open).toHaveBeenCalledOnce();
    useDashboardStore.setState({ drawer });
  });

  it('links the numbers of a message that was shown before the project list came', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    renderIn(<ChatMarkdown useStreamdown={useStreamdown} text="PAN-4645 is next." />, { projectsRead: false });
    expect(await screen.findByText('PAN-4645 is next.')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    await waitFor(() => expect(answer).toBeDefined());
    answer(Response.json(REGISTERED_PROJECTS));
    expect(await screen.findByRole('link', { name: 'PAN-4645' })).toBeInTheDocument();
  });

  it('links nothing that is no issue of a known project', async () => {
    const text = ['Known PAN-1.', 'UTF-8 and #123 and ABC-9.', 'See https://example.com/PAN-2 and PAN-3.md.', '```\nPAN-4\n```'].join('\n\n');
    renderIn(<ChatMarkdown useStreamdown={useStreamdown} text={text} />);
    expect(await screen.findByRole('link', { name: 'PAN-1' })).toBeInTheDocument();
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(links.filter((href) => href?.startsWith('/issues/'))).toEqual(['/issues/PAN-1']);
  });

  it('keeps the new tab in a window without the drawer, and reads no projects outside a conversation', async () => {
    renderIn(<ChatMarkdown useStreamdown={useStreamdown} text="PAN-4645 here" />, { drawerAvailable: false });
    expect(fireEvent.click(await screen.findByRole('link', { name: 'PAN-4645' }))).toBe(true);
    expect(openIssueMock).not.toHaveBeenCalled();

    fetchMock.mockClear();
    renderIn(<ChatMarkdown useStreamdown={useStreamdown} text="PAN-99 there" />, { inConversation: false });
    expect(await screen.findByText('PAN-99 there')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
