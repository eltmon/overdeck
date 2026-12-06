import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsSection } from '../AccountsSection';
import { NOW, account, kimiProvider, provider, s2Provider, win } from './fixtures';

// PAN-6058 WI-16: the drill-in accounts list — groups, switching, sign-in.

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }) }));
const terminal = vi.hoisted(() => ({ popoutTerminal: vi.fn() }));
vi.mock('../../TerminalPanel', () => terminal);

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn(async () => Response.json({ snapshot: null, changed: true, stillOnOld: [], note: null }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const CODEX = provider('codex', [
  account({ key: 'codex:native', plan: 'Pro 200', windows: [win({ id: 'session', usedPercent: 85 })] }),
  account({ key: 'codex:pool:work.json', label: 'work', plan: 'Plus', routingRank: 2, source: 'pool', windows: [win({ id: 'weekly', usedPercent: 12 })] }),
  account({ key: 'codex:pool:new.json', label: 'new', status: 'fetching', checkedAt: null, lastGoodAt: null, source: 'pool' }),
  account({ key: 'codex:pool:expired.json', label: 'expired', status: 'error', error: 'HTTP 401 from provider', needsSignIn: true, source: 'pool' }),
  account({ key: 'codex:pool:off.json', label: 'off', status: 'unavailable', error: 'Disabled in CLIProxy', source: 'pool' }),
]);

function body(call: number): unknown {
  return JSON.parse(String((fetchMock.mock.calls[call]![1] as RequestInit).body));
}

describe('AccountsSection (PAN-6058)', () => {
  it('sorts accounts into the main list and the Not checked, Signed out and Usage unavailable groups', () => {
    render(<AccountsSection provider={CODEX} unit="used" />);
    const accounts = screen.getByTestId('plan-usage-accounts');
    expect(within(accounts).getByTestId('plan-usage-account-codex:native')).toBeTruthy();
    expect(within(accounts).getByTestId('plan-usage-account-codex:pool:work.json').textContent).toContain('routing rank 2');
    expect(within(screen.getByTestId('plan-usage-accounts-not-checked')).getByText('new')).toBeTruthy();
    const signedOut = screen.getByTestId('plan-usage-accounts-signed-out');
    expect(within(signedOut).getByText('expired')).toBeTruthy();
    expect(within(signedOut).getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(within(screen.getByTestId('plan-usage-accounts-unavailable')).getByText('Disabled in CLIProxy')).toBeTruthy();
  });

  it('switches to a pool account and hands the result to onSwitched', async () => {
    const onSwitched = vi.fn();
    render(<AccountsSection provider={CODEX} unit="used" onSwitched={onSwitched} />);
    fireEvent.click(screen.getByTestId('plan-usage-account-codex:pool:work.json'));
    await waitFor(() => expect(onSwitched).toHaveBeenCalledWith({ snapshot: null, changed: true, stillOnOld: [], note: null }));
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/plan-usage/accounts/switch');
    expect(body(0)).toEqual({ provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ 'x-overdeck-csrf-token': 'csrf' });
  });

  it('shows the server error in a toast when the switch is refused', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Disabled in CLIProxy' }, { status: 409 }));
    const onSwitched = vi.fn();
    render(<AccountsSection provider={CODEX} unit="used" onSwitched={onSwitched} />);
    fireEvent.click(screen.getByTestId('plan-usage-account-codex:pool:work.json'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Disabled in CLIProxy'));
    expect(onSwitched).not.toHaveBeenCalled();
  });

  it('marks the pinned account and clears the pin with Use automatic order', async () => {
    const pinned = { ...CODEX, activeAccountKey: 'codex:pool:work.json', preferredAccountKey: 'codex:pool:work.json' };
    render(<AccountsSection provider={pinned} unit="used" />);
    expect(screen.getByTestId('plan-usage-account-codex:pool:work.json').textContent).toContain('pinned, routes first');
    fireEvent.click(screen.getByRole('button', { name: 'Use automatic order' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(body(0)).toEqual({ provider: 'codex', accountKey: null });
  });

  it('opens a pool sign-in terminal from Sign in', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ sessionName: 'reauth-1' }));
    render(<AccountsSection provider={CODEX} unit="used" />);
    fireEvent.click(within(screen.getByTestId('plan-usage-accounts-signed-out')).getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(terminal.popoutTerminal).toHaveBeenCalledWith('reauth-1', 'Sign in to Codex'));
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/plan-usage/accounts/sign-in');
    expect(body(0)).toEqual({ provider: 'codex', target: 'pool' });
  });

  it('offers no account action for a provider other than Claude and Codex (review)', () => {
    const kimi = kimiProvider();
    const withMore = s2Provider('kimi', 'Kimi Code', [
      ...kimi.accounts,
      account({ key: 'kimi:key', label: 'Kimi key', isNative: false, status: 'not_configured', error: null, source: null }),
    ], { activeAccountKey: 'kimi:native' });
    render(<AccountsSection provider={withMore} unit="used" />);
    const accounts = screen.getByTestId('plan-usage-accounts');
    expect(accounts.querySelectorAll('button')).toHaveLength(0);
    expect(within(accounts).getByTestId('plan-usage-account-kimi:native').textContent).toContain('47%');
    expect(screen.queryByText('Add account')).toBeNull();
  });

  it('lists an account whose usage access is off as unavailable, with no Sign in', () => {
    const off = provider('codex', [
      account({ key: 'codex:native', status: 'not_configured', error: 'Usage access is off', windows: [] }),
    ]);
    render(<AccountsSection provider={off} unit="used" />);
    expect(screen.queryByTestId('plan-usage-accounts-signed-out')).toBeNull();
    expect(within(screen.getByTestId('plan-usage-accounts-unavailable')).getByText('Usage access is off')).toBeTruthy();
  });

  it('renders no button at all when read-only', () => {
    const pinned = { ...CODEX, preferredAccountKey: 'codex:pool:work.json' };
    render(<AccountsSection provider={pinned} unit="used" readOnly />);
    expect(screen.getByTestId('plan-usage-accounts').querySelectorAll('button')).toHaveLength(0);
  });
});
