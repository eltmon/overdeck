/**
 * PAN-5293 WI-15: the left column footer.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tab } from '../../Header';
import { LeftColumnFooter } from '../LeftColumnFooter';

vi.mock('../../FreshnessIndicator', () => ({ FreshnessIndicator: () => <span data-testid="freshness-indicator" /> }));

let props: { onTabChange: ReturnType<typeof vi.fn>; onOpenUpdater: ReturnType<typeof vi.fn>; onOpenShortcuts: ReturnType<typeof vi.fn> };

function renderFooter(version: { version: string; isDev?: boolean }, view: { activeTab?: Tab; collapsed?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['backend-health'], version);
  client.setQueryData(['anywhere-machines'], { links: [] });
  return render(
    <QueryClientProvider client={client}>
      <LeftColumnFooter activeTab={view.activeTab ?? 'home'} collapsed={view.collapsed ?? false} {...props} />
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

describe('LeftColumnFooter (PAN-5293 F-D19)', () => {
  it('Settings changes tab and ? opens the shortcuts sheet', () => {
    renderFooter({ version: '0.90.0' });
    fireEvent.click(screen.getByTestId('sidebar-settings-pinned'));
    expect(props.onTabChange).toHaveBeenCalledWith('settings');
    fireEvent.click(screen.getByTestId('left-column-shortcuts'));
    expect(props.onOpenShortcuts).toHaveBeenCalledTimes(1);
  });

  it('names a source checkout on the version button and offers Rebuild there', () => {
    renderFooter({ version: '0.90.0', isDev: true });
    const version = screen.getByTestId('left-column-version');
    expect(version).toHaveTextContent('v0.90.0');
    expect(version.getAttribute('title')).toContain('Running from a source checkout');
    expect(screen.getByTestId('sidebar-rebuild')).toBeInTheDocument();
  });

  it('offers no Rebuild outside a source checkout', () => {
    renderFooter({ version: '0.90.0', isDev: false });
    expect(screen.getByTestId('left-column-version')).toHaveAttribute('title', 'Click to check for updates');
    expect(screen.queryByTestId('sidebar-rebuild')).not.toBeInTheDocument();
  });

  it('reads the version of the health poll and sends no GET /api/version of its own (PAN-7369)', () => {
    renderFooter({ version: '0.90.0' });
    expect(screen.getByTestId('left-column-version')).toHaveTextContent('v0.90.0');
    expect(fetch).not.toHaveBeenCalledWith('/api/version');
  });

  it('the version button opens the updater; Machines and freshness render', () => {
    renderFooter({ version: '0.90.0' });
    fireEvent.click(screen.getByTestId('left-column-version'));
    expect(props.onOpenUpdater).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sidebar-machines')).toBeInTheDocument();
    expect(screen.getByTestId('freshness-indicator')).toBeInTheDocument();
  });
});

describe('Bots footer icon (PAN-6218 FR-1, D-17)', () => {
  const HINT = 'New: Bots. Connect Grok Bot, Hermes and other bots to this machine.';

  it('opens the Bots page and marks the hint seen', () => {
    renderFooter({ version: '0.90.0' });
    expect(screen.getByTestId('sidebar-bots')).toHaveAttribute('aria-label', 'Bots');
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

  it('shows the hint only until the page has been opened, and only the ring when collapsed', () => {
    renderFooter({ version: '0.90.0' }, { collapsed: true });
    expect(screen.getByTestId('sidebar-bots-ring')).toBeInTheDocument();
    expect(screen.queryByRole('note')).toBeNull();
    cleanup();

    window.localStorage.setItem('overdeck:bots-hint-seen', '1');
    renderFooter({ version: '0.90.0' });
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByTestId('sidebar-bots-ring')).toBeNull();
  });
});
