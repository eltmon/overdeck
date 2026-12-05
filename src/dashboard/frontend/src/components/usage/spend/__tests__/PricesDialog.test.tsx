import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UsageModelRow } from '../../usageTypes';
import { PricesDialog } from '../PricesDialog';

// PAN-6056 WI-21: the Model prices dialog writes usage.model_prices.

let fetchMock: ReturnType<typeof vi.fn>;
let saved: Record<string, unknown> | null;

const SETTINGS = {
  models: { default_conversation_model: 'claude-opus-5-5' },
  usage: { claude_polling: true, refresh_minutes: 5, model_prices: { 'old-model': { input: 1, output: 2 }, alias: { map_to: 'gpt-5.5' } } },
};

beforeEach(() => {
  saved = null;
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/settings' && init?.method === 'PUT') {
      saved = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({ success: true });
    }
    if (url === '/api/settings') return Response.json(SETTINGS);
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const model = (name: string, over: Partial<UsageModelRow> = {}): UsageModelRow => ({
  rank: 1, model: name, provider: 'custom', cost: 1, tokens: 10, share: 1, unpricedTokens: 0, unpriced: false, inferred: false, planShare: 0, ...over,
});

function show(models: UsageModelRow[] = [model('m1'), model('lite-1', { inferred: true })], focusModel: string | null = null) {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const onClose = vi.fn();
  render(<QueryClientProvider client={client}><PricesDialog models={models} focusModel={focusModel} onClose={onClose} /></QueryClientProvider>);
  return { invalidate, onClose };
}

describe('PricesDialog', () => {
  it('lists seen models and configured overrides with their badges', async () => {
    show();
    const dialog = await screen.findByTestId('usage-prices-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('price-row-old-model')).toBeTruthy());
    const badge = (name: string) => within(screen.getByTestId(`price-row-${name}`)).queryByTestId('price-badge')?.textContent ?? null;
    expect(badge('old-model')).toBe('override');
    expect(badge('alias')).toBe('mapped');
    expect(badge('lite-1')).toBe('inferred');
    expect(badge('m1')).toBeNull();
    expect(dialog.textContent).toContain('This machine');
  });

  it('saves a new row and refreshes the usage and summary queries', async () => {
    const { invalidate, onClose } = show();
    const input = await screen.findByLabelText('m1 input');
    fireEvent.change(input, { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('m1 output'), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const usage = (saved as { usage: { model_prices: Record<string, unknown>; claude_polling: boolean } }).usage;
    expect(usage.model_prices['m1']).toEqual({ input: 2, output: 8 });
    expect(usage.claude_polling).toBe(true);
    expect((saved as { models: unknown }).models).toEqual(SETTINGS.models);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['usage-spend'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['costs-summary'] });
  });

  it('drops a row reset to automatic from the saved map', async () => {
    const { onClose } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Reset old-model to automatic' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const prices = (saved as { usage: { model_prices: Record<string, unknown> } }).usage.model_prices;
    expect(prices).not.toHaveProperty('old-model');
    expect(prices['alias']).toEqual({ map_to: 'gpt-5.5' });
  });

  it('refuses a negative rate without saving', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('m1 input'), { target: { value: '-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('m1: input must be a number ≥ 0');
    expect(saved).toBeNull();
  });

  it('focuses the requested model', async () => {
    show(undefined, 'm1');
    const input = await screen.findByLabelText('m1 input');
    await waitFor(() => expect(document.activeElement).toBe(input));
  });
});
