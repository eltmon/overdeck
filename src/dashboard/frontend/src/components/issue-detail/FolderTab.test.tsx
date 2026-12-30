/** PAN-8030: the tab "Folder": each function calls its route, each failed read is said, and none is asked again without a pause. */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../XTerminal', () => ({
  XTerminal: ({ sessionName }: { sessionName: string }) => <div data-testid="xterm" data-session={sessionName} />,
}));

import { usePanesStore } from '../../lib/panesStore';
import { DeckNavigationProvider } from '../frame/deck/deckNavigation';
import { issueWorkspaceRows, useWorkspaceRegistryRead } from '../frame/workspaceRegistry';
import type { WorkspaceRegistryRow } from '../frame/workspaceRows';
import { rememberRunSession } from '../workspace/WorkspaceActionBand';
import { FolderTab } from './FolderTab';

const ROW: WorkspaceRegistryRow = { id: 'ws-1', projectId: 'api', kind: 'issue', origin: 'pipeline', name: 'feature-pan-1', issueId: 'PAN-1', isFavorite: false, isArchived: false, title: null, lastAccessedAt: 1 };
const DETAIL = {
  id: 'ws-1', projectId: 'api', kind: 'issue', name: 'feature-pan-1', path: '/w/feature-pan-1', issueId: 'PAN-1', layoutConfig: null, title: null, isFavorite: false,
  isGitRepository: true, runCommand: 'npm run dev', runCommandDefault: null, runCommandOptions: [], openInEditorConfigured: true,
};
const GIT = {
  branch: 'feature/pan-1', detached: false, dirtyFiles: 0, ahead: 0, behind: 0, hasUpstream: true, upstreamRef: 'origin/feature/pan-1',
  recentRemoteCommits: [], fetchedAt: 1, fetchFailed: false, target: { branch: 'main', behind: 3 },
};
const NOTES = { headline: null, status: { headline: 'Built the tab', summary: 's', phase: 'building', nextSteps: [] }, observations: [] };
const LIST = '/api/workspace-registry';

let answers: Record<string, () => unknown>;
let requests: string[];
const failed = () => Response.json({ error: 'no answer' }, { status: 500 });
const count = (request: string) => requests.filter((entry) => entry === request).length;

beforeEach(() => {
  requests = [];
  answers = {
    [LIST]: () => ({ workspaces: [ROW] }),
    [`${LIST}/ws-1`]: () => DETAIL,
    [`${LIST}/ws-1/git`]: () => ({ git: GIT }),
    [`${LIST}/ws-1/memory`]: () => NOTES,
    [`${LIST}/ws-1/run`]: () => ({ sessionName: 'ws-run-1' }),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    // A tab that asks without a pause never lets the test go on, so the server stops answering after 60 requests.
    if (requests.length > 60) return new Promise<Response>(() => {});
    const answer = answers[url.split('?')[0]!]?.() ?? {};
    return answer instanceof Response ? answer : Response.json(answer);
  }));
});

afterEach(() => {
  cleanup();
  act(() => rememberRunSession('ws-1', null));
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The tab as `IssueDetail` feeds it: the list is read above the tab. */
function Host({ terminal }: { terminal: React.ReactNode }) {
  const list = useWorkspaceRegistryRead();
  const row = issueWorkspaceRows(list.rows, 'PAN-1')[0];
  return <FolderTab folder={row ?? (list.state === 'failed' ? 'failed' : 'loading')} onRetry={list.refetch} terminal={terminal} />;
}

function open(terminal: React.ReactNode = <div data-testid="agent-terminal" />) {
  const navigation = { openInDeck: vi.fn(), selectProject: vi.fn() };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DeckNavigationProvider value={navigation}><Host terminal={terminal} /></DeckNavigationProvider>
    </QueryClientProvider>,
  );
  return navigation;
}

describe('FolderTab', () => {
  it('shows the git state, the app, the ways to open it, the agent terminal and the notes', async () => {
    open();
    expect(await screen.findByTestId('workspace-band-git-target')).toHaveTextContent('3 commits behind main');
    expect(screen.getByTestId('workspace-band-run-command')).toHaveTextContent('npm run dev');
    expect(screen.getByTestId('workspace-band-open-file-manager')).toBeInTheDocument();
    expect(within(screen.getByTestId('folder-agent-terminal')).getByTestId('agent-terminal')).toBeInTheDocument();
    expect(await screen.findByText('Built the tab')).toBeInTheDocument();
    expect(screen.queryByTestId('workspace-view-run-terminal')).not.toBeInTheDocument();
  });

  it('says that there is no agent terminal when the issue shows no session', async () => {
    open(null);
    expect(await screen.findByTestId('folder-no-agent')).toHaveTextContent('No agent works on this issue, so there is no agent terminal.');
    expect(screen.queryByTestId('folder-agent-terminal')).not.toBeInTheDocument();
  });

  it.each([
    ['workspace-band-git-pull', 'POST /api/issues/PAN-1/sync-main'],
    ['workspace-band-git-refresh', `GET ${LIST}/ws-1/git?fetch=refresh`],
    ['workspace-band-run-start', `POST ${LIST}/ws-1/run`],
    ['workspace-band-open-file-manager', `POST ${LIST}/ws-1/open`],
    ['workspace-band-open-editor', `POST ${LIST}/ws-1/open`],
  ])('%s sends its request', async (button, request) => {
    open();
    await screen.findByTestId('workspace-band-git-target');
    fireEvent.click(screen.getByTestId(button));
    await waitFor(() => expect(count(request)).toBe(1));
  });

  it('saves the run command, shows the terminal of the app beside the agent, and stops it', async () => {
    open();
    fireEvent.click(await screen.findByTestId('workspace-band-run-edit'));
    fireEvent.change(screen.getByTestId('workspace-band-run-input'), { target: { value: 'bun dev' } });
    fireEvent.click(screen.getByTestId('workspace-band-run-save'));
    await waitFor(() => expect(count(`PUT ${LIST}/ws-1/run-command`)).toBe(1));

    fireEvent.click(await screen.findByTestId('workspace-band-run-start'));
    const terminal = await screen.findByTestId('workspace-view-run-terminal');
    expect(within(terminal).getByTestId('xterm')).toHaveAttribute('data-session', 'ws-run-1');
    expect(screen.getByTestId('agent-terminal')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('workspace-band-run-stop'));
    await waitFor(() => expect(count('DELETE /api/terminals/ws-run-1')).toBe(1));
    await waitFor(() => expect(screen.queryByTestId('workspace-view-run-terminal')).not.toBeInTheDocument());
  });

  it('brings the terminal of the app into view for each run that was asked for, and not when the tab opens', async () => {
    const shown = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    open();
    fireEvent.click(await screen.findByTestId('workspace-band-run-start'));
    await screen.findByTestId('workspace-view-run-terminal');
    expect(shown).toHaveBeenCalledTimes(1);
    // It stands above the terminal of the agent.
    expect(screen.getByTestId('workspace-view-run-terminal').compareDocumentPosition(screen.getByTestId('agent-terminal'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // The palette asks for a run that is live already: the same session, shown again.
    act(() => rememberRunSession('ws-1', 'ws-run-1'));
    expect(shown).toHaveBeenCalledTimes(2);
    cleanup();
    open();
    await screen.findByTestId('workspace-view-run-terminal');
    expect(shown).toHaveBeenCalledTimes(2);
    shown.mockRestore();
  });

  it('opens the time lapse of the folder', async () => {
    const navigation = open();
    fireEvent.click(await screen.findByTestId('folder-timelapse'));
    const pane = (usePanesStore.getState().panesByWorkspace.api ?? []).find((entry) => entry.paneType === 'timelapse');
    expect(pane).toMatchObject({ timelapseId: 'ws-1', timelapseRootId: 'issue:PAN-1' });
    expect(navigation.openInDeck).toHaveBeenCalledWith({ projectKey: 'api' });
  });

  it('has no time lapse and no git card for a folder without git', async () => {
    answers[`${LIST}/ws-1`] = () => ({ ...DETAIL, isGitRepository: false });
    open();
    await screen.findByTestId('workspace-band-run');
    expect(screen.queryByTestId('folder-timelapse')).not.toBeInTheDocument();
    expect(screen.queryByTestId('workspace-band-git')).not.toBeInTheDocument();
  });
});

describe('FolderTab reads that fail', () => {
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it.each([
    ['list', LIST, `GET ${LIST}`, 10_000, 'folder-list-failed'],
    ['git', `${LIST}/ws-1/git`, `GET ${LIST}/ws-1/git?fetch=0`, 30_000, 'workspace-band-git-read-failed'],
    ['notes', `${LIST}/ws-1/memory`, `GET ${LIST}/ws-1/memory`, 15_000, 'workspace-view-memory-failed'],
  ])('says that the %s could not be read and asks once in each poll interval', async (_name, url, request, interval, message) => {
    answers[url] = failed;
    vi.useFakeTimers();
    open();
    await advance(interval - 1_000);
    expect(screen.getByTestId(message)).toBeInTheDocument();
    expect(count(request)).toBe(1);
    await advance(2_000);
    expect(count(request)).toBe(2);
    expect(screen.getByTestId(message)).toBeInTheDocument();
    await advance(interval);
    expect(count(request)).toBe(3);
  });

  it('reads the detail of the folder again every 30 seconds until it answers, and after a press', async () => {
    answers[`${LIST}/ws-1`] = failed;
    vi.useFakeTimers();
    open();
    await advance(29_000);
    expect(screen.getByTestId('folder-detail-failed')).toHaveTextContent('Could not read this folder');
    expect(count(`GET ${LIST}/ws-1`)).toBe(1);
    // The terminal and the notes do not need it.
    expect(screen.getByTestId('agent-terminal')).toBeInTheDocument();
    expect(screen.getByText('Built the tab')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('folder-detail-failed-retry'));
    await advance(1_000);
    expect(count(`GET ${LIST}/ws-1`)).toBe(2);
    expect(screen.getByTestId('folder-detail-failed')).toBeInTheDocument();

    answers[`${LIST}/ws-1`] = () => DETAIL;
    await advance(31_000);
    expect(screen.queryByTestId('folder-detail-failed')).not.toBeInTheDocument();
    expect(count(`GET ${LIST}/ws-1`)).toBe(3);
    await advance(60_000);
    expect(count(`GET ${LIST}/ws-1`)).toBe(3);
  });

  it('Try again reads the list once more and then shows the folder', async () => {
    answers[LIST] = failed;
    vi.useFakeTimers();
    open();
    await advance(1_000);
    answers[LIST] = () => ({ workspaces: [ROW] });
    fireEvent.click(screen.getByTestId('folder-list-failed-retry'));
    await advance(1_000);
    expect(count(`GET ${LIST}`)).toBe(2);
    expect(screen.getByTestId('folder-tab')).toBeInTheDocument();
  });

  it('keeps the terminal mounted while reads fail and answer again', async () => {
    let mounts = 0;
    function Terminal() {
      useState(() => { mounts += 1; });
      return <div data-testid="agent-terminal" />;
    }
    vi.useFakeTimers();
    open(<Terminal />);
    await advance(1_000);
    answers[LIST] = failed;
    answers[`${LIST}/ws-1/git`] = failed;
    await advance(40_000);
    expect(screen.getByTestId('workspace-band-git-read-failed')).toBeInTheDocument();
    answers[`${LIST}/ws-1/git`] = () => ({ git: GIT });
    await advance(40_000);
    expect(screen.getByTestId('workspace-band-git-target')).toBeInTheDocument();
    expect(mounts).toBe(1);
  });
});
