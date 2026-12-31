/**
 * PAN-7480 WI-1: the bar at the far left. Its entries have their own tests
 * (LeftNav, LeftColumnFooter); this covers the two widths and what they keep.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../../lib/store';
import { mixedSnapshot } from '../../plan-usage/__tests__/fixtures';
import { TooltipProvider } from '../../shared/Tooltip';
import { LeftMenu } from '../LeftMenu';
import { LEFT_MENU_OPEN_KEY } from '../sidePanelFit';

const onTabChange = vi.fn();

function renderMenu() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['backend-health'], { version: '0.90.0' });
  client.setQueryData(['settings', 'experimental-features'], false);
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <LeftMenu
          activeTab="flywheel"
          selectedProject="alpha"
          onTabChange={onTabChange}
          onOpenProjectHome={vi.fn()}
          onOpenProjectDeck={vi.fn()}
          onOpenUpdater={vi.fn()}
          onOpenShortcuts={vi.fn()}
          drawer={false}
          drawerOpen={false}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const ENTRIES = [
  'Project home', 'Files', 'Work', 'Flywheel', 'Backlog', 'Usage', 'More', 'Machines', 'Bots', 'Settings', 'Help',
];
const names = () => screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'));

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('overdeck:bots-hint-seen', '1');
  onTabChange.mockClear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ links: [] })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useDashboardStore.setState({ planUsage: null });
});

describe('LeftMenu (PAN-7480 FR-1)', () => {
  it('starts 52 px wide with icons only; every entry has a name for screen readers', () => {
    renderMenu();
    expect(screen.getByTestId('left-menu').style.width).toBe('52px');
    expect(names()).toEqual(['Show names', ...ENTRIES]);
    for (const button of screen.getAllByRole('button')) expect(button).toHaveTextContent('');
  });

  it('"Show names" opens it to 204 px, keeps the focus, and a reload keeps the state', () => {
    const view = renderMenu();
    const toggle = screen.getByRole('button', { name: 'Show names' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    toggle.focus();
    fireEvent.click(toggle);
    expect(screen.getByTestId('left-menu').style.width).toBe('204px');
    expect(screen.getByRole('button', { name: 'Hide names' })).toBe(toggle);
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    for (const label of ENTRIES) expect(screen.getByRole('button', { name: label })).toHaveTextContent(label);
    expect(localStorage.getItem(LEFT_MENU_OPEN_KEY)).toBe('true');
    view.unmount();

    renderMenu();
    expect(screen.getByTestId('left-menu').style.width).toBe('204px');
    fireEvent.click(screen.getByRole('button', { name: 'Hide names' }));
    expect(localStorage.getItem(LEFT_MENU_OPEN_KEY)).toBe('false');
  });

  it('a narrow entry shows its name in a tooltip on the keyboard focus and on hover; an open one does not', async () => {
    renderMenu();
    const backlog = screen.getByTestId('sidebar-backlog');
    act(() => backlog.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Backlog');
    act(() => backlog.blur());
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());

    const usage = screen.getByTestId('sidebar-usage');
    fireEvent.pointerMove(usage, { pointerType: 'mouse' });
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Usage');
    fireEvent.pointerLeave(usage);

    fireEvent.click(screen.getByRole('button', { name: 'Show names' }));
    act(() => backlog.focus());
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('More opens a popup from the icon, and unfolds in place when the names show', () => {
    renderMenu();
    fireEvent.click(screen.getByTestId('left-nav-more'));
    expect(screen.getByRole('menu', { name: 'More views' })).toContainElement(screen.getByTestId('sidebar-awaiting-merge'));
    fireEvent.click(screen.getByTestId('sidebar-awaiting-merge'));
    expect(onTabChange).toHaveBeenCalledWith('awaiting-merge');
    expect(screen.queryByTestId('sidebar-awaiting-merge')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show names' }));
    fireEvent.click(screen.getByTestId('left-nav-more'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByTestId('left-nav')).toContainElement(screen.getByTestId('sidebar-awaiting-merge'));
    expect(screen.getByTestId('left-nav-more')).toHaveAttribute('aria-expanded', 'true');
  });

  it('has no tooltip over an icon that gets the focus back from its popup, until the focus has left it', async () => {
    renderMenu();
    const more = screen.getByTestId('left-nav-more');
    fireEvent.click(more);
    fireEvent.keyDown(screen.getByRole('menu', { name: 'More views' }), { key: 'Escape' });
    expect(more).toHaveFocus();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    // Nor when a dialog takes the focus from it.
    act(() => more.blur());
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    act(() => more.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('More');
  });

  it('shows plan usage above the bottom part: a ring per provider when narrow, chips when open, with one refresh', () => {
    useDashboardStore.setState({ planUsage: mixedSnapshot() });
    renderMenu();
    const footer = screen.getByTestId('left-column-footer');
    expect(screen.getByTestId('plan-usage-widget-rail').nextElementSibling).toBe(footer);
    expect(screen.getByTestId('plan-usage-ring-claude')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show names' }));
    expect(screen.getByTestId('plan-usage-widget').nextElementSibling).toBe(footer);
    expect(screen.getByTestId('plan-usage-chip-claude')).toBeInTheDocument();
    const refreshes = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/plan-usage/refresh'));
    expect(refreshes.length).toBeLessThanOrEqual(1);
  });
});
