import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../../lib/store';
import { account, provider, snapshot } from '../../../plan-usage/__tests__/fixtures';
import { UsageSourcesList } from '../UsageSourcesList';
import { usageSetup } from './usageSetupFixture';

// PAN-6055 WI-24: "Usage-limit sources".

const HUB_KEY = ['hub', 'dialog', 'fixture', '3c3c'].join('-');

const withSource = () => usageSetup({
  sources: [{ id: '3f9c2a1b', kind: 'hub', url: 'https://hub.example.ts.net:8318', label: 'Home hub', secretSet: true, status: 'error', error: 'Hub unreachable', accounts: 2 }],
});

beforeEach(() => {
  useDashboardStore.setState({
    planUsage: snapshot([provider('codex', [account({ key: 'codex:native' }), account({ key: 'codex:pool:work.json', label: 'work' })])]),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useDashboardStore.setState({ planUsage: null });
});

describe('UsageSourcesList', () => {
  it('lists the local CLIProxy and each source with its status', () => {
    render(<UsageSourcesList setup={withSource()} onSetup={vi.fn()} />);
    expect(screen.getByTestId('usage-source-local').textContent).toContain('CLI Proxy · 1 accounts');
    const row = screen.getByTestId('usage-source-3f9c2a1b');
    expect(row.textContent).toContain('Home hub');
    expect(row.textContent).toContain('https://hub.example.ts.net:8318');
    expect(row.textContent).toContain('Hub unreachable');
  });

  it('adds a hub through the dialog', async () => {
    const answer = withSource();
    const fetchMock = vi.fn(async () => Response.json(answer));
    vi.stubGlobal('fetch', fetchMock);
    const onSetup = vi.fn();
    render(<UsageSourcesList setup={usageSetup()} onSetup={onSetup} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add hub' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Hub URL'), { target: { value: 'https://hub.example.ts.net:8318' } });
    fireEvent.change(within(dialog).getByLabelText('Management key'), { target: { value: HUB_KEY } });
    fireEvent.change(within(dialog).getByLabelText('Label (optional)'), { target: { value: 'Home hub' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add hub' }));
    expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/sources', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ kind: 'hub', url: 'https://hub.example.ts.net:8318', secret: HUB_KEY, label: 'Home hub' }),
    }));
    await waitFor(() => expect(onSetup).toHaveBeenCalledWith(answer));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("keeps the dialog open with the server's error", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Management key is required' }, { status: 400 })));
    render(<UsageSourcesList setup={usageSetup()} onSetup={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add hub' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Hub URL'), { target: { value: 'https://hub.example.ts.net:8318' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add hub' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Management key is required');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('removes a source after Yes', async () => {
    const fetchMock = vi.fn(async () => Response.json(usageSetup()));
    vi.stubGlobal('fetch', fetchMock);
    const onSetup = vi.fn();
    render(<UsageSourcesList setup={withSource()} onSetup={onSetup} />);
    const row = screen.getByTestId('usage-source-3f9c2a1b');
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByRole('button', { name: 'Yes' }));
    expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/sources/3f9c2a1b', expect.objectContaining({ method: 'DELETE' }));
    await waitFor(() => expect(onSetup).toHaveBeenCalled());
  });
});
