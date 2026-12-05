import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UsageCredentialsList } from '../UsageCredentialsList';
import { usageSetup } from './usageSetupFixture';

// PAN-6055 WI-23: "Provider keys".

const TYPED = ['sk', 'typed', 'fixture', '77aa'].join('-');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('UsageCredentialsList', () => {
  it('saves a DeepSeek key, clears the field and never shows the value', async () => {
    const saved = usageSetup();
    saved.providers.find((p) => p.id === 'deepseek')!.credential!.set = true;
    const fetchMock = vi.fn(async () => Response.json(saved));
    vi.stubGlobal('fetch', fetchMock);
    const onSetup = vi.fn();
    const { container, rerender } = render(<UsageCredentialsList setup={usageSetup()} onSetup={onSetup} zaiSite="z.ai" onZaiSite={vi.fn()} />);
    const row = screen.getByTestId('usage-credential-deepseek');
    const input = within(row).getByLabelText('DeepSeek API key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: TYPED } });
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
    expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/credentials/deepseek', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ value: TYPED }),
    }));
    expect(input.value).toBe('');
    await waitFor(() => expect(onSetup).toHaveBeenCalledWith(saved));
    rerender(<UsageCredentialsList setup={saved} onSetup={onSetup} zaiSite="z.ai" onZaiSite={vi.fn()} />);
    expect(within(screen.getByTestId('usage-credential-deepseek')).getByText('Saved')).toBeTruthy();
    expect(container.innerHTML).not.toContain(TYPED);
  });

  it('removes a saved key and picks the z.ai host', () => {
    const fetchMock = vi.fn(async () => Response.json(usageSetup()));
    vi.stubGlobal('fetch', fetchMock);
    const setup = usageSetup();
    setup.providers.find((p) => p.id === 'zai')!.credential!.set = true;
    const onZaiSite = vi.fn();
    render(<UsageCredentialsList setup={setup} onSetup={vi.fn()} zaiSite="z.ai" onZaiSite={onZaiSite} />);
    const row = screen.getByTestId('usage-credential-zai');
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/credentials/zai', expect.objectContaining({ method: 'DELETE' }));
    fireEvent.click(within(row).getByRole('radio', { name: 'bigmodel.cn' }));
    expect(onZaiSite).toHaveBeenCalledWith('bigmodel');
  });

  it('lists only providers with a key to save', () => {
    vi.stubGlobal('fetch', vi.fn());
    render(<UsageCredentialsList setup={usageSetup()} onSetup={vi.fn()} zaiSite="z.ai" onZaiSite={vi.fn()} />);
    expect(screen.getAllByTestId(/^usage-credential-/).map((el) => el.dataset.testid)).toEqual([
      'usage-credential-zai', 'usage-credential-opencode-go', 'usage-credential-cursor', 'usage-credential-minimax', 'usage-credential-deepseek',
    ]);
  });
});
