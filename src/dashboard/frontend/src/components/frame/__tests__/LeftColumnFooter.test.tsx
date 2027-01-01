/**
 * PAN-5293 WI-15, PAN-7480: the bottom part of the left menu, and its Help menu.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HomeViewState, TrialState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tab } from '../../Header';
import { TooltipProvider } from '../../shared/Tooltip';
import { LeftColumnFooter } from '../LeftColumnFooter';
import { HOME_VIEW_QUERY_KEY } from '../../../lib/homeView';
import { useTrialView } from '../../../lib/trial';
import { consumePendingSettingsSection } from '../../../lib/settingsSection';

vi.mock('../../FreshnessIndicator', () => ({ FreshnessIndicator: () => <span data-testid="freshness-indicator" /> }));

let props: { onTabChange: ReturnType<typeof vi.fn>; onOpenUpdater: ReturnType<typeof vi.fn>; onOpenShortcuts: ReturnType<typeof vi.fn> };

function renderFooter(version: { version: string; isDev?: boolean; newerVersion?: string }, view: { activeTab?: Tab; open?: boolean; links?: unknown[]; homeView?: HomeViewState } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['backend-health'], version);
  client.setQueryData(['anywhere-machines'], { links: view.links ?? [] });
  if (view.homeView) client.setQueryData(HOME_VIEW_QUERY_KEY, view.homeView);
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <LeftColumnFooter activeTab={view.activeTab ?? 'home'} open={view.open ?? false} {...props} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.localStorage.removeItem('overdeck:bots-hint-seen');
  props = { onTabChange: vi.fn(), onOpenUpdater: vi.fn(), onOpenShortcuts: vi.fn() };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ links: [] })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const openHelp = () => fireEvent.click(screen.getByTestId('left-menu-help'));

describe('LeftColumnFooter (PAN-5293 F-D19)', () => {
  it('holds Machines, Bots, Settings and Help, in that order (PAN-7480)', () => {
    renderFooter({ version: '0.90.0' }, { open: true });
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Machines', 'Bots', 'Settings', 'Help']);
  });

  it('Settings changes tab and is the current page there', () => {
    renderFooter({ version: '0.90.0' }, { activeTab: 'settings' });
    const settings = screen.getByTestId('sidebar-settings-pinned');
    expect(settings).toHaveAttribute('aria-current', 'page');
    fireEvent.click(settings);
    expect(props.onTabChange).toHaveBeenCalledWith('settings');
  });

  it('has Appearance as its first entry, which asks for the section and opens Settings (PAN-7928)', () => {
    consumePendingSettingsSection();
    renderFooter({ version: '0.90.0' });
    openHelp();
    const [first, second] = screen.getAllByRole('menuitem');
    expect(first).toHaveTextContent('Appearance');
    expect(second).toHaveTextContent('What the colors mean');
    fireEvent.click(first!);
    expect(props.onTabChange).toHaveBeenCalledWith('settings');
    expect(consumePendingSettingsSection()).toBe('appearance');
    expect(screen.queryByTestId('left-menu-help-menu')).not.toBeInTheDocument();
  });

  it('opens the color table in a dialog, and Escape gives the focus back to Help (PAN-7928)', () => {
    renderFooter({ version: '0.90.0' });
    openHelp();
    fireEvent.click(screen.getByTestId('left-menu-colors'));
    expect(screen.queryByTestId('left-menu-help-menu')).not.toBeInTheDocument();
    const dialog = screen.getByRole('dialog', { name: 'What the colors mean' });
    expect(within(dialog).getAllByRole('rowheader')).toHaveLength(6);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('left-menu-help')).toHaveFocus();
  });

  it('Help opens the shortcuts sheet and closes itself', () => {
    renderFooter({ version: '0.90.0' });
    openHelp();
    const shortcuts = screen.getByTestId('left-column-shortcuts');
    expect(shortcuts).toHaveTextContent('Keyboard shortcuts?');
    fireEvent.click(shortcuts);
    expect(props.onOpenShortcuts).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('left-menu-help-menu')).not.toBeInTheDocument();
  });

  it('names a source checkout on the version entry and offers Rebuild there', () => {
    renderFooter({ version: '0.90.0', isDev: true });
    openHelp();
    const version = screen.getByTestId('left-column-version');
    expect(version).toHaveTextContent('v0.90.0');
    expect(version.getAttribute('title')).toContain('Running from a source checkout');
    expect(screen.getByTestId('sidebar-rebuild')).toBeInTheDocument();
  });

  it('offers no Rebuild outside a source checkout', () => {
    renderFooter({ version: '0.90.0', isDev: false });
    openHelp();
    expect(screen.getByTestId('left-column-version')).toHaveAttribute('title', 'Click to check for updates');
    expect(screen.queryByTestId('sidebar-rebuild')).not.toBeInTheDocument();
  });

  it('reads the version of the health poll and sends no GET /api/version of its own (PAN-7369)', () => {
    renderFooter({ version: '0.90.0' });
    openHelp();
    expect(screen.getByTestId('left-column-version')).toHaveTextContent('v0.90.0');
    expect(fetch).not.toHaveBeenCalledWith('/api/version');
  });

  it('the version entry opens the updater; the age of the data shows in Help', () => {
    renderFooter({ version: '0.90.0' });
    openHelp();
    expect(screen.getByTestId('freshness-indicator')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('left-column-version'));
    expect(props.onOpenUpdater).toHaveBeenCalledTimes(1);
  });

  it('shows a newer version on the version entry (PAN-7787)', () => {
    renderFooter({ version: '0.90.0', newerVersion: '0.91.0' });
    openHelp();
    const version = screen.getByRole('menuitem', { name: 'Version 0.91.0 is available, open the updater' });
    expect(version).toHaveTextContent('v0.91.0 available');
    fireEvent.click(version);
    expect(props.onOpenUpdater).toHaveBeenCalledTimes(1);
  });

  it('opens the changelog at the running version in a new tab (PAN-7787)', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderFooter({ version: '0.90.0' });
    openHelp();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Changelog of version 0.90.0' }));
    expect(open).toHaveBeenCalledWith('https://docs.overdeck.ai/changelog#v0-90-0', '_blank', 'noopener');
    expect(screen.queryByTestId('left-menu-help-menu')).not.toBeInTheDocument();
    open.mockRestore();
  });

  it('keeps a rebuild and its failure on the entry while Help is closed (PAN-7480)', async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    renderFooter({ version: '0.90.0', isDev: true });
    openHelp();
    fireEvent.click(screen.getByTestId('sidebar-rebuild'));
    await waitFor(() => expect(screen.getByTestId('sidebar-rebuild')).toHaveTextContent('Building…'));
    fireEvent.keyDown(screen.getByTestId('left-menu-help-menu'), { key: 'Escape' });
    const help = screen.getByTestId('left-menu-help');
    expect(help).toHaveAccessibleName('Help, rebuilding');
    expect(screen.getByTestId('left-menu-help-dot')).toHaveClass('bg-activity');

    await act(async () => { answer(Response.json({ error: 'tsc failed' }, { status: 500 })); });
    await waitFor(() => expect(help).toHaveAccessibleName('Help, rebuild failed'));
    expect(screen.getByTestId('left-menu-help-dot')).toHaveClass('bg-destructive');
    openHelp();
    expect(screen.getByTestId('sidebar-rebuild')).toHaveTextContent('Build failed: tsc failed · try again');
  });
});

describe('the way back to the simple Home (PAN-8315)', () => {
  const EVERYTHING = { view: 'everything', choice: { view: 'everything', at: '2026-12-31T10:00:00.000Z' }, answered: false, offerSimple: false };
  const answerWith = (get: unknown, put: () => Response) => vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== '/api/home-view') return Response.json({ links: [], csrfToken: 'token' });
    return init?.method === 'PUT' ? put() : Response.json(get);
  }));

  const puts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [url, init!.body]);

  it.each([
    ['somebody who never made a choice', null],
    ['somebody who made one', EVERYTHING.choice],
  ])('stores the choice of %s, then closes the menu and opens Home', async (_who, choice) => {
    answerWith({ ...EVERYTHING, choice }, () => Response.json({ ...EVERYTHING, view: 'simple' }));
    renderFooter({ version: '0.90.0' }, { activeTab: 'settings' });
    openHelp();
    await act(async () => {});
    fireEvent.click(screen.getByRole('menuitem', { name: 'Back to the simple view' }));
    await waitFor(() => expect(props.onTabChange).toHaveBeenCalledWith('home'));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(puts()).toEqual([['/api/home-view', '{"view":"simple"}']]);
  });

  it('only opens Home when the view is simple already (PAN-8326)', async () => {
    const simple: HomeViewState = { view: 'simple', choice: null, answered: false, offerSimple: false };
    answerWith(simple, () => Response.json({}));
    renderFooter({ version: '0.90.0' }, { activeTab: 'settings', homeView: simple });
    openHelp();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Back to the simple view' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(props.onTabChange).toHaveBeenCalledWith('home');
    expect(puts()).toEqual([]);
  });

  it('asks the server, because the page can still hold a simple view that somebody has left', async () => {
    answerWith(EVERYTHING, () => Response.json({ ...EVERYTHING, view: 'simple' }));
    renderFooter({ version: '0.90.0' }, { homeView: { view: 'simple', choice: null, answered: false, offerSimple: false } });
    openHelp();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Back to the simple view' }));
    await waitFor(() => expect(props.onTabChange).toHaveBeenCalledWith('home'));
    expect(puts()).toEqual([['/api/home-view', '{"view":"simple"}']]);
  });

  it('says when it did not work, and stays where it is', async () => {
    answerWith(EVERYTHING, () => Response.json({ error: 'EACCES' }, { status: 500 }));
    renderFooter({ version: '0.90.0' }, { activeTab: 'settings' });
    openHelp();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Back to the simple view' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^That did not work\. Try again\.$/);
    expect(props.onTabChange).not.toHaveBeenCalled();
  });
});

describe('Bots footer icon (PAN-6218 FR-1, D-17)', () => {
  const HINT = 'New: Bots. Connect Grok Bot, Hermes and other bots to this machine.';

  it('opens the Bots page and marks the hint seen', () => {
    renderFooter({ version: '0.90.0' });
    expect(screen.getByTestId('sidebar-bots')).toHaveAccessibleName('Bots');
    expect(screen.getByRole('note')).toHaveTextContent(HINT);
    fireEvent.click(screen.getByTestId('sidebar-bots'));
    expect(props.onTabChange).toHaveBeenCalledWith('bots');
    expect(window.localStorage.getItem('overdeck:bots-hint-seen')).toBe('1');
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByTestId('sidebar-bots-ring')).toBeNull();
  });

  it('marks the Bots page as the current page', () => {
    renderFooter({ version: '0.90.0' }, { activeTab: 'bots' });
    expect(screen.getByTestId('sidebar-bots')).toHaveAttribute('aria-current', 'page');
    cleanup();
    renderFooter({ version: '0.90.0' });
    expect(screen.getByTestId('sidebar-bots')).not.toHaveAttribute('aria-current');
  });

  it('shows the hint beside the narrow and the open menu, only until the page has been opened (PAN-7480)', () => {
    for (const open of [false, true]) {
      renderFooter({ version: '0.90.0' }, { open });
      expect(screen.getByTestId('sidebar-bots-ring')).toBeInTheDocument();
      // The menu clips, so the hint is not inside it.
      expect(screen.getByTestId('left-column-footer')).not.toContainElement(screen.getByRole('note'));
      cleanup();
    }

    window.localStorage.setItem('overdeck:bots-hint-seen', '1');
    renderFooter({ version: '0.90.0' });
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByTestId('sidebar-bots-ring')).toBeNull();
  });
});

describe('the trial of the first day in the Help menu (PAN-8467)', () => {
  const MADE = { conversations: { names: [], total: 0 }, files: { names: [], total: 0 } };
  const answerTrial = (state: TrialState) => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/trial')) { asked.push(String(input)); return Response.json(state); }
      return Response.json({ links: [] });
    }));
    return asked;
  };
  const entries = () => screen.queryAllByRole('menuitem').map((item) => item.textContent).filter((text) => /trial|first day/.test(text ?? ''));
  const at = (hostname: string) => vi.spyOn(window.location, 'hostname', 'get').mockReturnValue(hostname);
  afterEach(() => {
    vi.restoreAllMocks();
    delete document.documentElement.dataset.trial;
    useTrialView.setState({ follows: false, asksDelete: false });
  });

  it.each<[TrialState, string[]]>([
    [{ kind: 'none' }, ['Try the first day']],
    [{ kind: 'starting' }, ['Your trial starts…']],
    [{ kind: 'running', url: 'http://127.0.0.1:4001' }, ['Go on with your trial']],
    [{ kind: 'left', made: MADE }, ['Go on with your trial', 'Delete the trial']],
    [{ kind: 'ended', made: MADE }, ['Go on with your trial', 'Delete the trial']],
  ])('has the entries of $kind', async (state, labels) => {
    const asked = answerTrial(state);
    renderFooter({ version: '0.90.0' });
    expect(asked).toEqual([]);
    openHelp();
    await waitFor(() => expect(entries()).toEqual(labels));
  });

  it('asks before it deletes', async () => {
    const asked = answerTrial({ kind: 'left', made: MADE });
    renderFooter({ version: '0.90.0' });
    openHelp();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete the trial' }));
    expect(useTrialView.getState().asksDelete).toBe(true);
    expect(asked).toEqual(['/api/trial']);
  });

  it.each(['laptop.tail1234.ts.net', '192.168.1.20'])('has none on a page of another computer (%s)', async (hostname) => {
    const asked = answerTrial({ kind: 'none' });
    at(hostname);
    renderFooter({ version: '0.90.0' });
    openHelp();
    await act(async () => {});
    expect(asked).toEqual([]);
    expect(entries()).toEqual([]);
  });

  it('has none in a trial, and none on the phone', async () => {
    const asked = answerTrial({ kind: 'none' });
    document.documentElement.dataset.trial = 'inside';
    renderFooter({ version: '0.90.0' });
    openHelp();
    await act(async () => {});
    expect(entries()).toEqual([]);
    cleanup();
    delete document.documentElement.dataset.trial;
    vi.stubGlobal('__OVERDECK_NATIVE__', true);
    renderFooter({ version: '0.90.0' });
    openHelp();
    await act(async () => {});
    expect(entries()).toEqual([]);
    expect(asked).toEqual([]);
  });
});
