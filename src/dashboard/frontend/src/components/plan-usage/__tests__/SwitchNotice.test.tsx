import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsSection } from '../AccountsSection';
import { restartSummary, SwitchNotice } from '../SwitchNotice';
import { account, provider, win } from './fixtures';

// PAN-6058 WI-17: the restart prompt after a switch.

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }) }));
vi.mock('../../TerminalPanel', () => ({ popoutTerminal: vi.fn() }));

const STILL_ON_OLD = [
  { name: 'conv-a', title: 'A', busy: false },
  { name: 'conv-b', title: 'B', busy: true },
  { name: 'conv-c', title: 'C', busy: false },
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => Response.json({ restarted: ['conv-a', 'conv-c'], busy: ['conv-b'], gone: [], failed: [] }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('SwitchNotice (PAN-6058)', () => {
  it('restarts only the idle conversations and reports the busy one', async () => {
    const onDone = vi.fn();
    render(<SwitchNotice providerName="Codex" fromLabel="Codex sign-in" stillOnOld={STILL_ON_OLD} onDone={onDone} />);
    expect(screen.getByTestId('plan-usage-switch-notice').textContent).toContain('3 Codex conversations are still on Codex sign-in.');
    fireEvent.click(screen.getByRole('button', { name: 'Restart 2 idle conversations' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/plan-usage/accounts/restart-sessions');
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({ names: ['conv-a', 'conv-c'] });
    expect(toast).toHaveBeenCalledWith('Restarted 2. 1 busy conversation keeps the old account until it restarts.');
  });

  it('disables Restart when every conversation is busy', () => {
    render(<SwitchNotice providerName="Codex" fromLabel="work" stillOnOld={[{ name: 'conv-b', title: null, busy: true }]} onDone={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Restart 0 idle conversations' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('All of them are busy; restart them when they finish');
  });

  it('renders nothing for an empty list', () => {
    const { container } = render(<SwitchNotice providerName="Codex" fromLabel="work" stillOnOld={[]} onDone={vi.fn()} />);
    expect(container.innerHTML).toBe('');
  });

  it('words the summary for one and many', () => {
    expect(restartSummary(1, 2, 1)).toBe('Restarted 1. 2 busy conversations keep the old account until they restart. 1 could not restart.');
    expect(restartSummary(3, 0, 0)).toBe('Restarted 3.');
  });

  it('appears in the accounts list after a switch that leaves conversations behind', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ snapshot: null, changed: true, stillOnOld: STILL_ON_OLD, note: null }));
    const codex = provider('codex', [
      account({ key: 'codex:native', windows: [win({ id: 'session', usedPercent: 10 })] }),
      account({ key: 'codex:pool:work.json', label: 'work', source: 'pool', windows: [win({ id: 'weekly', usedPercent: 12 })] }),
    ]);
    render(<AccountsSection provider={codex} unit="used" />);
    fireEvent.click(screen.getByTestId('plan-usage-account-codex:pool:work.json'));
    await waitFor(() => expect(screen.getByTestId('plan-usage-switch-notice').textContent).toContain('still on Codex sign-in'));
  });
});
