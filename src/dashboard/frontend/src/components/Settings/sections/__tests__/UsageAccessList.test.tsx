import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UsageAccessList } from '../UsageAccessList';
import { usageSetup } from './usageSetupFixture';

// PAN-6055 WI-23: "Usage access per agent".

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('UsageAccessList', () => {
  it('lists every provider that reads something, Antigravity included (PAN-6434)', () => {
    render(<UsageAccessList setup={usageSetup()} onSetup={vi.fn()} />);
    const rows = screen.getAllByTestId(/^usage-access-/).filter((el) => el.dataset.testid !== 'usage-access-list');
    expect(rows).toHaveLength(12);
    expect(within(screen.getByTestId('usage-access-antigravity')).getByText('Runs agy login --status and agy usage')).toBeTruthy();
    expect(within(screen.getByTestId('usage-access-copilot')).getByText('Not asked yet')).toBeTruthy();
  });

  it("sends Don't allow for Kimi Code and takes the answer", async () => {
    const answer = usageSetup();
    const fetchMock = vi.fn(async () => Response.json(answer));
    vi.stubGlobal('fetch', fetchMock);
    const onSetup = vi.fn();
    render(<UsageAccessList setup={usageSetup()} onSetup={onSetup} />);
    fireEvent.click(within(screen.getByTestId('usage-access-kimi')).getByRole('radio', { name: "Don't allow" }));
    expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/access/kimi', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ access: 'denied' }),
    }));
    await waitFor(() => expect(onSetup).toHaveBeenCalledWith(answer));
  });

  it("shows the server's error", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'untrusted origin' }, { status: 403 })));
    render(<UsageAccessList setup={usageSetup()} onSetup={vi.fn()} />);
    fireEvent.click(within(screen.getByTestId('usage-access-grok')).getByRole('radio', { name: 'Allow' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('untrusted origin');
  });
});
