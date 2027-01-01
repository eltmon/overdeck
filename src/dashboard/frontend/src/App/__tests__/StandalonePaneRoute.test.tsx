/**
 * PAN-6387 — the pane window (/popout/pane): a private popout deck seeded from
 * the dashboard's stored deck, presence through the pane-window lock, and the
 * messages it sends back to the dashboard.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePane } from '../../lib/panesStore';

const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const readFileAtPath = vi.hoisted(() => vi.fn());
const inboxSpy = vi.hoisted(() => vi.fn(() => null));

vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('../../lib/fileAtPath', () => ({ readFileAtPath, writeFileAtPath: vi.fn() }));
vi.mock('../../hooks/useCodexAutoRetry', () => ({ useCodexAutoRetry: () => undefined }));
vi.mock('../../components/EventRouter', () => ({ EventRouter: () => null }));
vi.mock('../../components/NewBuildBanner', () => ({ NewBuildBanner: () => null }));
vi.mock('../../components/Stage/BrowserFloatingPlayer', () => ({ BrowserFloatingPlayer: () => null }));
vi.mock('../../components/Stage/renderPane', () => ({
  renderPane: (pane: WorkspacePane) => <PaneBody label={pane.label} />,
}));
vi.mock('../../components/Stage/paneWindows/PaneWindowInbox', () => ({ PaneWindowInbox: inboxSpy }));
vi.mock('../../components/Stage/paneWindows/PaneWindowDeckBody', () => ({
  PaneWindowDeckBody: ({ pane, deckKey }: { pane: WorkspacePane; deckKey: string }) => (
    <div data-testid="deck-body" data-deck={deckKey}>
      {pane.label}
    </div>
  ),
}));

import { ADOPT_CONFIRM_MS, StandalonePaneRoute } from '../StandalonePaneRoute';
import { useStageDeckActions } from '../../components/Stage/StageDeckContext';
import { openTimelapsePane } from '../../components/timelapse/openTimelapsePane';
import { useFileOverlayStore } from '../../lib/fileOverlayStore';
import { flushPanesPersistence, usePanesStore } from '../../lib/panesStore';
import { draftKey, useCodeDrafts } from '../../components/explorer/code/code-drafts';
import { takePendingPreviewScroll } from '../../components/explorer/code/preview-scroll';
import { registerCodeEditor, resetViewStateRegistryForTests } from '../../components/explorer/code/view-state-registry';
import { setPaneWindowLinkForTests } from '../../components/Stage/paneWindows/link';
import { createFakePaneWindowLink, type FakePaneWindowLink } from '../../components/Stage/paneWindows/__tests__/fakeLink';
import { usePlanDrafts } from '../../components/xbrief/planDrafts';

// Load the lazy chunk up front, so the first test does not wait for it on a busy machine.
await import('../../components/xbrief/PlanWindowPage');

function PaneBody({ label }: { label: string }) {
  const deck = useStageDeckActions();
  return (
    <>
      <div data-testid="pane-body">{label}</div>
      <button onClick={() => deck!.openOrFocusEditorPane('/repo/a.md', 'a.md', 'conv-a')}>Open a.md</button>
    </>
  );
}

const HOME = { paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1 };
const CODE = {
  paneId: 'p1',
  paneType: 'code',
  label: 'overview.md',
  createdAt: 2,
  explorerRootId: 'project:proj',
  explorerPath: 'wiki/overview.md',
  explorerView: 'preview',
};
const SEEDED = JSON.stringify([HOME, CODE]);

let link: FakePaneWindowLink;
let closeSpy: ReturnType<typeof vi.spyOn>;

function popoutPanes(): WorkspacePane[] {
  return usePanesStore.getState().panesByWorkspace['popout:p1'] ?? [];
}

/** Render the route and let the lock request settle. */
async function renderRoute() {
  const view = render(<StandalonePaneRoute />);
  await act(async () => {
    await Promise.resolve();
  });
  return view;
}

function dirtyTheDraft() {
  const key = draftKey('project:proj', 'wiki/overview.md');
  useCodeDrafts.getState().loaded(key, '# Overview\n', 'sig-a');
  useCodeDrafts.getState().edited(key, '# Overview!\n');
}

beforeEach(() => {
  localStorage.clear();
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
  useCodeDrafts.setState({ drafts: {} });
  usePlanDrafts.setState({ drafts: {} });
  window.history.pushState({}, '', '/popout/pane?deck=proj&pane=p1');
  localStorage.setItem('pan-panes:proj', SEEDED);
  link = createFakePaneWindowLink();
  setPaneWindowLinkForTests(link);
  closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
});

afterEach(() => {
  setPaneWindowLinkForTests(null);
  closeSpy.mockRestore();
  toastMock.error.mockReset();
  takePendingPreviewScroll('p1');
});

describe('StandalonePaneRoute (PAN-6387)', () => {
  it('renders the stored pane from a private deck with the same pane id', async () => {
    await renderRoute();
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md');
    const copy = popoutPanes().find((p) => p.paneId === 'p1');
    expect(copy?.explorerView).toBe('preview');
    expect(usePanesStore.getState().panesByWorkspace.proj).toBeUndefined();
  });

  it('has one main area, and one main heading with the name of the tab (PAN-8432)', async () => {
    await renderRoute();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 1 }).map((heading) => heading.textContent)).toEqual(['overview.md']);
  });

  it('keeps both when the address names no tab (PAN-8432)', async () => {
    window.history.pushState({}, '', '/popout/pane');
    await renderRoute();
    expect(screen.getByRole('main')).toHaveTextContent('Missing tab.');
    expect(screen.getByRole('heading', { level: 1, name: 'Dashboard tab' })).toBeTruthy();
  });

  it('never writes the dashboard deck', async () => {
    await renderRoute();
    act(() => usePanesStore.getState().updatePane('popout:p1', 'p1', { explorerPath: 'wiki/b.md' }));
    flushPanesPersistence();
    expect(localStorage.getItem('pan-panes:proj')).toBe(SEEDED);
  });

  it('ignores a stale popout deck in storage', async () => {
    localStorage.setItem('pan-panes:popout:p1', JSON.stringify([HOME, { ...CODE, label: 'old.md', explorerPath: 'old.md' }]));
    await renderRoute();
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md');
    expect(popoutPanes().find((p) => p.paneId === 'p1')?.explorerPath).toBe('wiki/overview.md');
  });

  it("keeps a floating browser pane's group", async () => {
    const browser = { paneId: 'p1', paneType: 'browser', label: 'Web', createdAt: 2, browserOwner: { kind: 'floating' } };
    localStorage.setItem('pan-panes:proj', JSON.stringify([HOME, browser]));
    await renderRoute();
    expect(popoutPanes().find((p) => p.paneId === 'p1')?.browserOwner).toEqual({ kind: 'floating' });
  });

  it('renders no pane while the lock request is pending', async () => {
    link.hold = (name) => {
      link.holds.push(name);
      return new Promise<boolean>(() => {});
    };
    await renderRoute();
    expect(screen.queryByTestId('pane-body')).toBeNull();
    expect(screen.getByTestId('pane-window-pending')).toBeTruthy();
    expect(link.posted).toEqual([]);
  });

  it('says hello after taking the lock', async () => {
    await renderRoute();
    expect(link.holds).toEqual(['overdeck.pane-window:proj:p1']);
    expect(link.posted).toContainEqual({ kind: 'hello', deckKey: 'proj', paneId: 'p1' });
  });

  it('takes the lock once under StrictMode and still renders the pane', async () => {
    render(
      <StrictMode>
        <StandalonePaneRoute />
      </StrictMode>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(link.holds).toEqual(['overdeck.pane-window:proj:p1']);
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md');
  });

  it('shows the duplicate message when the lock is taken', async () => {
    link.holdResult = false;
    await renderRoute();
    expect(screen.getByText('This tab is already open in another window.')).toBeTruthy();
    expect(screen.queryByTestId('pane-body')).toBeNull();
    expect(link.posted).toEqual([]);
  });

  it('shows the missing message when the pane is not stored', async () => {
    window.history.pushState({}, '', '/popout/pane?deck=proj&pane=nope');
    await renderRoute();
    expect(screen.getByText('This tab is no longer open in the dashboard.')).toBeTruthy();
  });

  it('opens a Markdown file over this window and sends nothing to the dashboard (PAN-7869)', async () => {
    await renderRoute();
    const sent = link.posted.length;
    fireEvent.click(screen.getByRole('button', { name: 'Open a.md' }));
    expect(useFileOverlayStore.getState().target).toEqual({ path: '/repo/a.md', label: 'a.md', citeConversationName: 'conv-a' });
    expect(link.posted).toHaveLength(sent);
    useFileOverlayStore.getState().close();
  });

  it('sends the spec when the local pane changes', async () => {
    await renderRoute();
    act(() => usePanesStore.getState().updatePane('popout:p1', 'p1', { explorerPath: 'wiki/b.md' }));
    expect(link.posted).toContainEqual({
      kind: 'spec',
      deckKey: 'proj',
      paneId: 'p1',
      spec: expect.objectContaining({ explorerPath: 'wiki/b.md' }),
    });
  });

  it('forwards a pane a component adds and keeps showing its own', async () => {
    await renderRoute();
    act(() => {
      usePanesStore.getState().addPane('popout:p1', { paneType: 'docs', label: 'Docs', issueId: 'PAN-1' });
    });
    expect(link.posted).toContainEqual({ kind: 'adopt', deckKey: 'proj', spec: expect.objectContaining({ paneType: 'docs', issueId: 'PAN-1' }) });
    expect(link.posted.filter((m) => m.kind === 'adopt')).toHaveLength(1);
    expect(popoutPanes().filter((p) => p.paneType !== 'home').map((p) => p.paneId)).toEqual(['p1']);
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md');
  });

  it('forwards a timelapse opened in the window, with its target (PAN-8079)', async () => {
    await renderRoute();
    act(() => {
      openTimelapsePane('popout:p1', { kind: 'workspace', workspaceId: 'ws-1' }, 'issue:PAN-1', 'Timelapse · feature-pan-1');
    });
    expect(link.posted.filter((m) => m.kind === 'adopt')).toEqual([
      { kind: 'adopt', deckKey: 'proj', spec: expect.objectContaining({ paneType: 'timelapse', timelapseKind: 'workspace', timelapseId: 'ws-1', timelapseRootId: 'issue:PAN-1' }) },
    ]);
    expect(localStorage.getItem('pan-panes:proj')).toBe(SEEDED);
  });

  it('posts closed when the local pane is closed', async () => {
    await renderRoute();
    act(() => usePanesStore.getState().closePane('popout:p1', 'p1'));
    expect(link.posted).toContainEqual({ kind: 'closed', deckKey: 'proj', paneId: 'p1' });
    expect(closeSpy).toHaveBeenCalled();
  });

  it('a dock message closes the window', async () => {
    await renderRoute();
    act(() => link.deliver({ kind: 'dock', deckKey: 'proj', paneId: 'p1' }));
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('Return to dashboard closes the window', async () => {
    await renderRoute();
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('with unsaved text, Return to dashboard and a dock message keep the window open and show a Save toast', async () => {
    await renderRoute();
    dirtyTheDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    act(() => link.deliver({ kind: 'dock', deckKey: 'proj', paneId: 'p1' }));
    expect(closeSpy).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledTimes(2);
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringMatching(/^Save overview\.md/));
  });

  it('with an edited copy, Return to dashboard keeps the window open and shows the copy message', async () => {
    await renderRoute();
    const key = draftKey('project:proj', 'wiki/overview.md');
    usePlanDrafts.setState({ drafts: { [key]: { doc: {}, base: {}, text: '', signature: '', copy: { name: 'other.xbrief.json', base: {} } } } });
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    act(() => link.deliver({ kind: 'dock', deckKey: 'proj', paneId: 'p1' }));
    expect(closeSpy).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith(
      'overview.md holds edits to the copy other.xbrief.json. Export the copy to keep them, then choose Review edits and Reset draft before returning it to the dashboard.',
    );
  });

  it('with unsaved text, beforeunload is prevented', async () => {
    await renderRoute();
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    dirtyTheDraft();
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it('the route never mounts the inbox', async () => {
    await renderRoute();
    expect(inboxSpy).not.toHaveBeenCalled();
  });

  it('the scroll parameter is queued for the pane', async () => {
    window.history.pushState({}, '', '/popout/pane?deck=proj&pane=p1&scroll=0.5');
    await renderRoute();
    expect(takePendingPreviewScroll('p1')).toBe(0.5);
  });

  it("pagehide stashes a code tab's view state (PAN-6404 D11)", async () => {
    resetViewStateRegistryForTests();
    const unregister = registerCodeEditor(draftKey('project:proj', 'wiki/overview.md'), {
      saveViewState: () => ({ cursor: 3 }),
      restoreViewState: () => {},
      hasTextFocus: () => false,
      focus: () => {},
    } as unknown as Parameters<typeof registerCodeEditor>[1]);
    await renderRoute();
    window.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(localStorage.getItem('overdeck.pane-view-state:p1') ?? 'null')).toMatchObject({ viewState: { cursor: 3 }, focused: false });
    expect(link.posted).toContainEqual(expect.objectContaining({ kind: 'bye', deckKey: 'proj', paneId: 'p1' }));
    unregister();
  });

  it('pagehide posts bye and removes the popout keys', async () => {
    await renderRoute();
    act(() => usePanesStore.getState().updatePane('popout:p1', 'p1', { explorerPath: 'wiki/b.md' }));
    flushPanesPersistence();
    expect(localStorage.getItem('pan-panes:popout:p1')).not.toBeNull();
    window.dispatchEvent(new Event('pagehide'));
    expect(link.posted).toContainEqual({ kind: 'bye', deckKey: 'proj', paneId: 'p1', previewScroll: undefined });
    expect(localStorage.getItem('pan-panes:popout:p1')).toBeNull();
    expect(localStorage.getItem('pan-active-pane:popout:p1')).toBeNull();
    expect(localStorage.getItem('pan-panes:proj')).toBe(SEEDED);
  });
});

describe('StandalonePaneRoute deck-data tabs (PAN-6404)', () => {
  it('a Home tab seeds the private deck with that pane alone and renders the deck body', async () => {
    localStorage.setItem('pan-panes:proj', JSON.stringify([{ paneId: 'p1', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true }]));
    await renderRoute();
    expect(popoutPanes().map((p) => p.paneId)).toEqual(['p1']);
    const body = await screen.findByTestId('deck-body');
    expect(body.textContent).toBe('Home');
    expect(body.dataset.deck).toBe('proj');
    expect(screen.queryByTestId('pane-body')).toBeNull();
  });

  it('an issue tab renders the deck body', async () => {
    localStorage.setItem('pan-panes:proj', JSON.stringify([HOME, { paneId: 'p1', paneType: 'issue', label: 'PAN-1', createdAt: 2, issueId: 'PAN-1' }]));
    await renderRoute();
    expect((await screen.findByTestId('deck-body')).textContent).toBe('PAN-1');
    expect(screen.queryByTestId('pane-body')).toBeNull();
  });

  it('a code tab still renders through renderPane', async () => {
    await renderRoute();
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md');
    expect(screen.queryByTestId('deck-body')).toBeNull();
  });
});

describe('StandalonePaneRoute restore from the URL (PAN-6404 D9, D10)', () => {
  const DOCS = { paneType: 'docs', label: 'Docs', issueId: 'PAN-1' };

  function openWithSpec(spec: unknown) {
    localStorage.removeItem('pan-panes:proj');
    window.history.replaceState({}, '', `/popout/pane?deck=proj&pane=p1&spec=${encodeURIComponent(JSON.stringify(spec))}`);
  }

  function urlSpec(): unknown {
    const raw = new URLSearchParams(window.location.search).get('spec');
    return raw === null ? null : JSON.parse(raw);
  }

  it('with no stored tab, a spec parameter seeds the tab', async () => {
    openWithSpec(DOCS);
    await renderRoute();
    expect(screen.getByTestId('pane-body').textContent).toBe('Docs');
    expect(popoutPanes().find((p) => p.paneId === 'p1')).toMatchObject(DOCS);
    expect(localStorage.getItem('pan-panes:proj')).toBeNull();
  });

  it('a stored tab wins over the spec parameter', async () => {
    window.history.replaceState({}, '', `/popout/pane?deck=proj&pane=p1&spec=${encodeURIComponent(JSON.stringify(DOCS))}`);
    await renderRoute();
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md');
  });

  it('a browser spec in the URL shows "no longer open"', async () => {
    openWithSpec({ paneType: 'browser', label: 'Browser', browserInitialUrl: 'https://example.com' });
    await renderRoute();
    expect(screen.getByText('This tab is no longer open in the dashboard.')).toBeTruthy();
    expect(popoutPanes()).toEqual([]);
  });

  it('the URL gets a spec parameter after seeding and after a spec change', async () => {
    await renderRoute();
    expect(window.location.pathname).toBe('/popout/pane');
    expect(urlSpec()).toMatchObject({ paneType: 'code', explorerPath: 'wiki/overview.md' });
    act(() => usePanesStore.getState().updatePane('popout:p1', 'p1', { explorerPath: 'wiki/b.md' }));
    expect(urlSpec()).toMatchObject({ paneType: 'code', explorerPath: 'wiki/b.md' });
    expect(new URLSearchParams(window.location.search).get('deck')).toBe('proj');
  });

  it('Return from a restored window posts return-adopt and closes only once the dashboard confirms', async () => {
    openWithSpec(DOCS);
    await renderRoute();
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    const returns = link.posted.filter((m) => m.kind === 'return-adopt');
    expect(returns).toEqual([{ kind: 'return-adopt', deckKey: 'proj', paneId: 'p1', spec: expect.objectContaining(DOCS) }]);
    expect(closeSpy).not.toHaveBeenCalled();
    act(() => link.deliver({ kind: 'adopted', deckKey: 'proj', paneId: 'other' }));
    expect(closeSpy).not.toHaveBeenCalled();
    act(() => link.deliver({ kind: 'adopted', deckKey: 'proj', paneId: 'p1' }));
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('with no dashboard to confirm, Return keeps the restored window open and says so', async () => {
    vi.useFakeTimers();
    try {
      openWithSpec(DOCS);
      await renderRoute();
      fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ADOPT_CONFIRM_MS);
      });
      expect(closeSpy).not.toHaveBeenCalled();
      expect(toastMock.error).toHaveBeenCalledWith('The dashboard is not open. Open it, then click Return to dashboard again.');
      fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
      expect(link.posted.filter((m) => m.kind === 'return-adopt')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Return from a restored code window stashes its view state for the adopted tab, not under the old pane id', async () => {
    const CODE_SPEC = { paneType: 'code', label: 'overview.md', explorerRootId: 'project:proj', explorerPath: 'wiki/overview.md' };
    resetViewStateRegistryForTests();
    const unregister = registerCodeEditor(draftKey('project:proj', 'wiki/overview.md'), {
      saveViewState: () => ({ cursor: 4 }),
      restoreViewState: () => {},
      hasTextFocus: () => true,
      focus: () => {},
    } as unknown as Parameters<typeof registerCodeEditor>[1]);
    openWithSpec(CODE_SPEC);
    await renderRoute();
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    act(() => link.deliver({ kind: 'adopted', deckKey: 'proj', paneId: 'p1' }));
    window.dispatchEvent(new Event('pagehide'));
    const adopted = localStorage.getItem(`overdeck.pane-view-state:adopt:${draftKey('project:proj', 'wiki/overview.md')}`);
    expect(JSON.parse(adopted ?? 'null')).toMatchObject({ viewState: { cursor: 4 }, focused: true });
    expect(localStorage.getItem('overdeck.pane-view-state:p1')).toBeNull();
    expect(link.posted).toContainEqual({ kind: 'return-adopt', deckKey: 'proj', paneId: 'p1', spec: expect.objectContaining(CODE_SPEC) });
    unregister();
  });

  it('Return from a restored Home window posts no adopt', async () => {
    openWithSpec({ paneType: 'home', label: 'Home' });
    await renderRoute();
    expect(popoutPanes()).toEqual([expect.objectContaining({ paneId: 'p1', paneType: 'home', isPermanent: true })]);
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    expect(link.posted.some((m) => m.kind === 'adopt' || m.kind === 'return-adopt')).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('Return from a normal window posts no adopt', async () => {
    await renderRoute();
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }));
    expect(link.posted.some((m) => m.kind === 'adopt' || m.kind === 'return-adopt')).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('a restored window posts nothing to the channel that changes a deck until Return', async () => {
    openWithSpec(DOCS);
    await renderRoute();
    act(() => usePanesStore.getState().updatePane('popout:p1', 'p1', { label: 'Docs 2' }));
    expect(new Set(link.posted.map((m) => m.kind))).toEqual(new Set(['hello', 'spec']));
  });
});

describe('a plan window (PAN-7200)', () => {
  const show = (plan: unknown, place?: unknown) => {
    const params = new URLSearchParams({ plan: JSON.stringify(plan) });
    if (place) params.set('place', JSON.stringify(place));
    window.history.pushState({}, '', `/popout/pane?${params.toString()}`);
    return renderRoute();
  };

  it('shows a plan file at the given item, without a close or window button', async () => {
    const items = ['a', 'b'].map((id) => ({ id, title: `Title ${id}`, status: 'pending' }));
    const text = JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { title: 'Plan', status: 'draft', items } });
    readFileAtPath.mockResolvedValue({ text, mtimeMs: 1, writable: true, lang: 'json', totalLines: 1 });
    await show({ file: '/home/me/two.json' }, { page: 'item', path: ['plan', 'items', '1'], zoom: 'fit' });
    const host = await screen.findByRole('region', { name: 'two.json xBRIEF viewer' });
    await waitFor(() => expect(host.shadowRoot?.querySelector('h1')).toBeTruthy());
    const viewer = within(host.shadowRoot as unknown as HTMLElement);
    expect(viewer.getByRole('heading', { level: 1 })).toHaveTextContent('Title b');
    expect(viewer.queryByRole('button', { name: 'Close document' })).toBeNull();
    expect(viewer.queryByRole('button', { name: 'Open in its own window' })).toBeNull();
    expect(readFileAtPath).toHaveBeenCalledWith('/home/me/two.json');
    expect(document.title).toBe('two.json — Overdeck');
    expect(link.posted).toEqual([]);
    expect(link.holds).toEqual([]);
  });

  describe('of an issue', () => {
    const live = { issue: 'PAN-1', view: 'live' };
    const planWith = (live: string, status = 'pending') => ({
      source: JSON.stringify({
        xBRIEFInfo: { version: '0.8' },
        plan: { title: 'Plan', status: 'running', items: [{ id: 'a', title: 'Title a', status }] },
      }),
      statuses: { a: live },
      criticalPath: [],
    });
    let client: QueryClient;
    const showIssue = (plan: unknown) => {
      window.history.pushState({}, '', `/popout/pane?${new URLSearchParams({ plan: JSON.stringify(plan) }).toString()}`);
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <StandalonePaneRoute />
        </QueryClientProvider>,
      );
    };
    const viewerNamed = async (name: string) => {
      const host = await screen.findByRole('region', { name });
      await waitFor(() => expect(host.shadowRoot?.querySelector('h1')).toBeTruthy());
      return host.shadowRoot!;
    };
    afterEach(() => vi.unstubAllGlobals());

    it('shows the live plan read only and follows a refetch', async () => {
      let answer = planWith('pending');
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(answer)));
      showIssue(live);
      const root = await viewerNamed('PAN-1 plan');
      const viewer = within(root as unknown as HTMLElement);
      fireEvent.click(root.querySelector('nav .item')!);
      expect(root.querySelector('.state')).toHaveTextContent('Pending');
      expect(viewer.getByText('Plan of PAN-1')).toBeInTheDocument();
      expect(viewer.queryAllByRole('button', { name: /^(Edit|Add|Manage|Organize)/ })).toHaveLength(0);
      expect(viewer.queryByRole('button', { name: 'Open in its own window' })).toBeNull();
      answer = planWith('in_progress');
      await act(() => client.refetchQueries());
      await waitFor(() => expect(root.querySelector('.state')).toHaveTextContent('In progress'));
    });

    it('says why there is nothing to show', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
      showIssue(live);
      expect(await screen.findByText('This issue has no plan.')).toBeInTheDocument();
      cleanup();
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(planWith('pending', 'someday'))));
      showIssue(live);
      expect(await screen.findByText(/isn’t a valid xBRIEF plan: .*must be one of/)).toBeInTheDocument();
      cleanup();
      vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
      showIssue(live);
      expect(await screen.findByText('Failed to load the plan.')).toBeInTheDocument();
    });

    it('edits a copy without a close or window button', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(planWith('pending'))));
      showIssue({ issue: 'PAN-1', view: 'copy' });
      const viewer = within((await viewerNamed('PAN-1 xBRIEF editor')) as unknown as HTMLElement);
      expect(viewer.getByText(/^Editing a copy/)).toBeInTheDocument();
      expect(viewer.getByRole('button', { name: 'Add work item' })).toBeInTheDocument();
      expect(viewer.queryByRole('button', { name: 'Close document' })).toBeNull();
      expect(viewer.queryByRole('button', { name: 'Open in its own window' })).toBeNull();
    });
  });

  it('refuses an address that names no plan', async () => {
    readFileAtPath.mockClear();
    for (const plan of [{}, { file: '../two.json' }, { issue: 'PAN-1/x', view: 'live' }]) {
      const view = await show(plan);
      expect(screen.getByText('This plan link is not valid.')).toBeInTheDocument();
      view.unmount();
    }
    expect(readFileAtPath).not.toHaveBeenCalled();
  });
});
