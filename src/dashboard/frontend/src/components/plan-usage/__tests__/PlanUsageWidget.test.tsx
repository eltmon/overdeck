import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { PlanUsageWidget } from '../PlanUsageWidget';
import { OPEN_PLAN_USAGE_EVENT } from '../ProviderLimitRows';
import { PLAN_USAGE_PREFS_KEY } from '../usePlanUsagePrefs';
import { NOW, account, antigravityProvider, cursorProvider, deepseekProvider, groupedProvider, kimiProvider, mixedSnapshot, provider, snapshot, win, withQueryClient } from './fixtures';

// PAN-6054 WI-13: the lower-left plan-usage widget.

let fetchMock: ReturnType<typeof vi.fn>;

function setPrefs(prefs: Record<string, unknown>): void {
  window.localStorage.setItem(PLAN_USAGE_PREFS_KEY, JSON.stringify(prefs));
}

function stubResizeObserver(width: number): void {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      this.callback([{ target, contentRect: { width } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
    unobserve() {}
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('ResizeObserver', undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
  useDashboardStore.setState({ planUsage: null });
});

function show(planUsage = mixedSnapshot()) {
  useDashboardStore.setState({ planUsage });
  return render(withQueryClient(<PlanUsageWidget collapsed={false} />));
}

describe('PlanUsageWidget (PAN-6054)', () => {
  it('shows one chip per provider with the headline value', () => {
    show();
    expect(screen.getByTestId('plan-usage-chip-claude')).toHaveTextContent('42%');
    expect(screen.getByTestId('plan-usage-chip-codex')).toHaveTextContent('61%');
  });

  it('shows Remaining values when the unit is left', () => {
    setPrefs({ unit: 'left' });
    show();
    expect(screen.getByTestId('plan-usage-chip-claude')).toHaveTextContent('58%');
    expect(screen.getByText('Left')).toBeInTheDocument();
  });

  it('shows a countdown near the limit, warns when exhausted and marks stale and loading accounts', () => {
    show(snapshot([
      provider('claude', [account({ key: 'claude:native', stale: true, status: 'error', error: 'HTTP 500 from provider', windows: [win({ id: 'session', usedPercent: 85 }, 125)] })]),
      provider('codex', [account({ key: 'codex:native', windows: [win({ id: 'session', usedPercent: 100, limitReached: true }, 60)] })]),
    ]));
    const claude = screen.getByTestId('plan-usage-chip-claude');
    expect(claude).toHaveTextContent('85%');
    expect(claude).toHaveTextContent('· 2h 5m');
    expect(screen.getByTestId('plan-usage-stale')).toBeInTheDocument();
    const codex = screen.getByTestId('plan-usage-chip-codex');
    expect(codex.querySelector('.text-warning-foreground')).not.toBeNull();
  });

  it('shows ··· while loading and the error as the chip title', () => {
    show(snapshot([
      provider('claude', [account({ key: 'claude:native', status: 'fetching', windows: [] })]),
      provider('codex', [account({ key: 'codex:native', status: 'error', error: 'Sign-in expired — open Codex to refresh it', windows: [] })]),
    ]));
    expect(screen.getByTestId('plan-usage-chip-claude')).toHaveTextContent('···');
    expect(screen.getByTestId('plan-usage-chip-codex')).toHaveAttribute('title', 'Codex: Sign-in expired — open Codex to refresh it');
  });

  it('renders both lines per provider in detailed mode', () => {
    setPrefs({ mode: 'detailed' });
    show();
    const row = screen.getByTestId('plan-usage-row-claude');
    expect(row).toHaveTextContent('Claude');
    expect(row).toHaveTextContent('42% 3h 54m');
    expect(row).toHaveTextContent('3% Fable');
  });

  it('hides a provider that is not set up, and renders nothing without a snapshot', () => {
    show(snapshot([
      provider('claude', [account({ key: 'claude:native', windows: [win({ id: 'session', usedPercent: 42 })] })]),
      provider('codex', [account({ key: 'codex:native', status: 'not_configured', windows: [] })]),
    ]));
    expect(screen.queryByTestId('plan-usage-chip-codex')).toBeNull();
    cleanup();
    useDashboardStore.setState({ planUsage: null });
    render(withQueryClient(<PlanUsageWidget collapsed={false} />));
    expect(screen.queryByTestId('plan-usage-widget')).toBeNull();
  });

  it('collapses calm chips into +N when the row is narrow and keeps the near chip', () => {
    stubResizeObserver(80);
    show(snapshot([
      provider('claude', [account({ key: 'claude:native', windows: [win({ id: 'session', usedPercent: 42 })] })]),
      provider('codex', [account({ key: 'codex:native', windows: [win({ id: 'session', usedPercent: 85 }, 125)] })]),
    ]));
    expect(screen.getByTestId('plan-usage-more')).toHaveTextContent('+1');
    expect(screen.queryByTestId('plan-usage-chip-claude')).toBeNull();
    expect(screen.getByTestId('plan-usage-chip-codex')).toHaveTextContent('85%');
  });

  it('posts one refresh on mount and never polls', async () => {
    show();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/refresh?opened=1', { method: 'POST' });
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('renders a ring per provider in the narrow menu with a readable label', () => {
    useDashboardStore.setState({ planUsage: mixedSnapshot() });
    render(withQueryClient(<PlanUsageWidget collapsed />));
    const rail = screen.getByTestId('plan-usage-widget-rail');
    expect(rail.querySelectorAll('button')).toHaveLength(2);
    expect(screen.getByTestId('plan-usage-ring-claude')).toHaveAttribute('aria-label', 'Claude · 42% used · 5-hour resets in 3h 54m');
    expect(screen.queryByTestId('plan-usage-widget')).toBeNull();
  });

  it('marks an errored account with a dashed ring and !, and a ring click opens the popover', () => {
    useDashboardStore.setState({ planUsage: snapshot([
      provider('claude', [account({ key: 'claude:native', status: 'error', error: 'HTTP 500 from provider', windows: [] })]),
    ]) });
    render(withQueryClient(<PlanUsageWidget collapsed />));
    const ring = screen.getByTestId('plan-usage-ring-claude');
    expect(ring.querySelector('[data-ring="dashed"]')).not.toBeNull();
    expect(ring).toHaveTextContent('!');
    expect(ring).toHaveAttribute('aria-expanded', 'false');
    act(() => { ring.click(); });
    expect(ring).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens the popup from the narrow menu when another place asks for it (PAN-7480)', () => {
    useDashboardStore.setState({ planUsage: mixedSnapshot() });
    render(withQueryClient(<PlanUsageWidget collapsed />));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_PLAN_USAGE_EVENT)); });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('PlanUsageWidget S2 providers (PAN-6055)', () => {
  it('shows a prepaid account as its balances, with no percent', () => {
    show(snapshot([deepseekProvider()]));
    const chip = screen.getByTestId('plan-usage-chip-deepseek');
    expect(chip.querySelector('.font-mono-ui')!.textContent).toBe('¥110.00 · $4.20');
    expect(chip.textContent).not.toContain('%');
  });

  it('hides an unavailable provider from the widget', () => {
    show(snapshot([kimiProvider(), antigravityProvider()]));
    expect(screen.getByTestId('plan-usage-chip-kimi')).toBeTruthy();
    expect(screen.queryByTestId('plan-usage-chip-antigravity')).toBeNull();
  });

  it("shows a pool headline name first, preferring the provider's preferred window", () => {
    show(snapshot([cursorProvider()]));
    expect(screen.getByTestId('plan-usage-chip-cursor').querySelector('.font-mono-ui')!.textContent).toBe('Cursor 64%');
  });

  it('splits grouped windows in the detailed row with a divider between groups', () => {
    setPrefs({ mode: 'detailed' });
    show(snapshot([groupedProvider()]));
    const row = screen.getByTestId('plan-usage-row-http:0a1b2c3d');
    const groups = row.querySelectorAll('[data-testid="plan-usage-window-group"]');
    expect(groups).toHaveLength(2);
    expect([...row.querySelectorAll('[data-testid="plan-usage-group-name"]')].map((name) => name.textContent)).toEqual(['Gemini', 'Claude']);
    expect(row.querySelectorAll('[data-testid="plan-usage-group-divider"]')).toHaveLength(1);
  });

  it('renders nothing when every provider has nothing to show', () => {
    const { container } = show(snapshot([antigravityProvider()]));
    expect(container.querySelector('[data-testid="plan-usage-widget"]')).toBeNull();
  });

  it('shows Codex when its active account comes from an HTTP source', () => {
    const codex = provider('codex', [
      account({ key: 'codex:native', status: 'not_configured', windows: [] }),
      account({ key: 'http:0a1b2c3d:codex', label: 'Team', source: 'http', isNative: false, windows: [win({ id: 'weekly', usedPercent: 33 })] }),
    ], { activeAccountKey: 'http:0a1b2c3d:codex' });
    show(snapshot([codex]));
    expect(screen.getByTestId('plan-usage-chip-codex').textContent).toContain('33');
  });
});

